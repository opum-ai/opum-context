/**
 * commands/link.ts — `lore link <id> <taskId…> [--no-back-ref]` and its inverse `lore unlink`
 * (LORE-24, [ADR-0009] §1–§2).
 *
 * The thin, side-effecting layer that wires the two independent, single-purpose coupling
 * references ADR-0009 defines: the concept's own `tasks:` frontmatter list (doc → task, edited
 * here directly) and the queryable `doc:<conceptId>` Backlog label (task → doc, edited through
 * the LORE-21 {@link BacklogAdapter}) plus the free-text `--doc` display annotation.
 *
 * `link` validates every task id exists (`adapter.viewTask`) **before** writing anything, so a
 * bad id never leaves a partial edit. `unlink` does not: per cli-surface's exit table it has no
 * task-not-found case — a task already deleted from Backlog is tolerated, the doc-side reference
 * is still cleaned up, and the back-reference edit is simply skipped for that id.
 *
 * `unlink --allow-missing` tolerates `id` itself not resolving to a live concept — the recovery
 * path for a concept relocated **outside** `lore rename` (`git mv`, an IDE refactor, a hand edit):
 * `lore link <newId> <taskId>` only ever adds its own label, with no notion of a previous id to
 * remove, so the old `doc:<id>` label and stale `--doc` entry would otherwise be permanently
 * un-cleanable (see ADR-0009 §2). In this mode there is no concept file to write `tasks:` on, so
 * only the Backlog-side label/`--doc` removal runs, computed directly from the given `id` string;
 * the case-collision guard still applies (a *live* concept whose id collides with `id` is still
 * protected, since Backlog's label store can't tell the two apart either).
 *
 * `--doc` is a SET/REPLACE accumulator (backlog-cli-contract §2.4): repassing it replaces the
 * task's whole `documentation:` array, so both commands read the task's current array — freshly,
 * right before the edit, never reusing an earlier snapshot (see below) — and compute the full
 * desired array: `link` never clobbers an existing unrelated doc reference, and `unlink` never
 * disturbs a *different* doc's reference on a multiply-referenced task. When removal would leave
 * the array empty, `unlink` omits `--doc` entirely: Backlog's CLI cannot clear it via an empty
 * value (§2.4), so the stale annotation cosmetically lingers until the next `lore link` — an
 * accepted ADR-0009 tradeoff, not a bug this command works around.
 *
 * **Per-task back-reference edits are independent, freshly-read, and run sequentially.** The
 * doc-side `tasks:` write never depends on any Backlog edit succeeding (existence is already
 * validated up front for `link`; `unlink`'s doc-side removal needs no Backlog round-trip at all),
 * so a single edit failure is caught and its per-task outcome recorded (`backRef: "failed"`)
 * rather than aborting the rest or leaving an opaque, uncaught exception. When any edit (or the
 * `backlog/` commit) failed, the command throws a `drift` (exit 6) `LoreError` instead of emitting
 * a success-shaped envelope (LORE-58) — cli-contract §4's "stdout parses or stays silent" invariant
 * applies to every command uniformly, including a *partial* failure here, so stdout stays empty and
 * the per-task detail moves into the `ErrorEnvelope`'s `input` field on stderr; the failure is never
 * silently swallowed, and a transient Backlog error on one task id never blocks or corrupts the
 * others. This is the
 * ADR-0009 "two references can disagree" tradeoff made visible and reported rather than an
 * all-or-nothing transaction lore cannot actually provide across two independent systems (a local
 * file write and N Backlog subprocess calls). Each edit re-reads its task **fresh** right before
 * writing (never the up-front existence-check's snapshot), closing a race where the task changed
 * out-of-band in between — and every edit runs **one at a time**, never concurrently: ADR-0012 §5
 * is a locked decision that `lore` does not run concurrent mutating Backlog commands within one
 * invocation, so a multi-task `link`/`unlink` serializes its `editTask` calls (see
 * {@link runSequentially}) even though each one's *outcome* is still independent of the others'.
 *
 * [ADR-0009]: ../../docs/adr/0009-story-task-coupling-reconciliation.md
 */

import { join } from "node:path";
import type { BacklogAdapter, BacklogTaskDetail, EditTaskPatch } from "../adapters/backlog";
import { assertWorkspaceWritable } from "../adapters/data-directory";
import type { GitPreflightSpawn } from "../adapters/git-preflight";
import { isQuestActorContextFailure, referenceKey } from "../adapters/quest";
import { createConfiguredTrackerAdapter } from "../adapters/tracker";
import type { TrackerBackend } from "../config";
import { type BundleGraph, conceptNotInBundle, loadBundle, toRefList } from "../core/bundle";
import { inStartedName } from "../core/command-name";
import { type Concept, frontmatterCodec, idFromPath, serializeConcept } from "../core/concept";
import { qualifyDecisionRef, resolveDecisionQualifier } from "../core/decision-ref";
import { editFrontmatter, REMOVE } from "../core/frontmatter-edit";
import { isAbsent, listOf } from "../core/okf-fields";
import { okfCapabilities } from "../core/okf-version";
import { loadProfile, type Profile, profileForBundle, profileTypeDeclaresField } from "../core/profile";
import { DOCS_DIR } from "../core/scaffold";
import { EXIT_OK, LoreError, WarningCollector, type Writer } from "../errors";
import { emit, type OutputContext, type Renderable } from "../output";
import { type BacklogCommitResult, type GitSpawn, renderBacklogCommitLine } from "../state";
import { persistTrackerWrites, resolveSelectedBackend, type TrackerWriteRef } from "../tracker-persistence";
import { assertNotReservedStem, optionValues, parseCommandArgs, singleOptionValue, usage } from "./args";
// The pure worker-pool + shared cap live in the neutral `./concurrency` module (LORE-233), not
// `./reconcile-shared` — `reconcile-shared.ts` already imports `verifiedViewTask`/`dedupeTaskIds`/
// `defaultAdapter` FROM this file, so importing back from it here would create a
// `link -> reconcile-shared -> link` cycle.
import { mapWithConcurrency, TASK_DETAILS_CONCURRENCY } from "./concurrency";
import { writeFileOverwriting } from "./fswrite";
import { assertPageIsUtf8Text, assertPagesUnchanged } from "./page-guard";
import { spacedFenceTargetError, warnSpacedFencePages } from "./spaced-fence";
import { assertWriterSeesCheckVersion } from "./writer-version";

/** Options shared by {@link runLink} and {@link runUnlink}; `root`, the streams, and `adapter` are injectable for tests. */
export interface LinkOptions {
  /** The repo root the `docs/` bundle resolves against. */
  root: string;
  /** The resolved output mode/color (from `output.ts`). */
  output: OutputContext;
  /** The command's normalized positional + flag tokens from Commander. */
  args: readonly string[];
  /** stdout sink; defaults to `process.stdout`. */
  stdout?: Writer;
  /** stderr sink for bundle-load advisories; defaults to `process.stderr`. */
  stderr?: Writer;
  /** The Backlog adapter; defaults to the real `backlog` binary on PATH. Injected in tests so they touch no subprocess. */
  adapter?: BacklogAdapter;
  /** The git-write seam (`state.ts`) for committing `backlog/` after a back-reference edit; defaults to the real `git` binary. Injected in tests. */
  gitSpawn?: GitSpawn;
  /**
   * Explicit tracker-backend override (LCLI-333.1): production resolves the backend from
   * `resolveTrackerSelection`; tests/CI pin one to keep fixtures honest. Never used as a runtime
   * fallback — when absent, selection is single-valued and fail-loud.
   */
  backend?: TrackerBackend;
  /** Synchronous git seam for reading the decision qualifier from `origin`; injected in tests. */
  qualifierSpawn?: GitPreflightSpawn;
  /** Test seam: runs once immediately after the bundle load, before the loaded bytes are used. */
  afterLoad?: () => void;
}

/** The parsed form of `link`/`unlink`'s arguments. `allowMissing` is `unlink`-only (see {@link parseLinkArgs}). */
interface LinkArgs {
  /** The concept id (or path) being linked/unlinked. */
  id: string;
  /** One or more Backlog task ids. Readonly for the same reason {@link decisions} is: this is the parsed form, and nothing downstream writes back into it. */
  readonly taskIds: readonly string[];
  /**
   * `--decision <id…>` (LCLI-670, DEC-192 (2)): decision ids to link instead of task ids. The write
   * is DOC-SIDE ONLY — there is no tracker back-reference for a decision — and every stored entry is
   * repository-qualified `<repo>:DEC-N`.
   */
  decisions: readonly string[];
  /** `--repo <name>` (DEC-192 (5)): the repository qualifier for a bare decision id; always wins. */
  repo?: string;
  /** `--no-back-ref`: skip the Backlog-side label/`--doc` edit entirely. */
  noBackRef: boolean;
  /** `unlink --allow-missing`: tolerate `id` not resolving to a live concept — see {@link runUnlink}. Always `false` for `link`. */
  allowMissing: boolean;
}

/** One task's outcome in a {@link LinkReport}. */
export interface LinkedTask {
  /** The task id as given (case as typed; Backlog accepts either case on input). */
  readonly task: string;
  /** Whether the concept's `tasks:` frontmatter gained this id or already carried it. */
  readonly status: "added" | "already-linked";
  /** Whether the task's `doc:<conceptId>` label was written, already present, the edit was skipped (`--no-back-ref`), or the edit failed. */
  readonly backRef: "added" | "already-present" | "skipped" | "failed";
  /** A one-line reason, present only when `backRef` is `"failed"`. */
  readonly error?: string;
}

/** One decision's outcome in a {@link LinkReport} (LCLI-670). Doc-side only: no back-reference exists. */
export interface LinkedDecision {
  /** The decision id AS STORED: repository-qualified `<repo>:DEC-N`. */
  readonly decision: string;
  /** Whether the concept's `decisions:` frontmatter gained this id or already carried it. */
  readonly status: "added" | "already-linked";
}

/** The `link.result` payload. */
export interface LinkReport {
  /** The concept's repo-relative path. */
  readonly concept: string;
  /** Every task id passed, in argument order, deduplicated case-insensitively. */
  readonly tasks: readonly LinkedTask[];
  /** Present only for a `--decision` link (LCLI-670); absent from a task link's result. */
  readonly decisions?: readonly LinkedDecision[];
  /** Whether the concept file was written (false when every id was already linked). */
  readonly changed: boolean;
  /** The `backlog/` commit outcome — `{committed: false, files: []}` when no back-reference edit was made (`--no-back-ref`, or every id already linked). */
  readonly backlogCommit: BacklogCommitResult;
}

/** One task's outcome in an {@link UnlinkReport}. */
export interface UnlinkedTask {
  /** The task id as given. */
  readonly task: string;
  /** Whether the concept's `tasks:` frontmatter lost this id or never carried it — always `"not-linked"` under `--allow-missing` (there is no `tasks:` list to check). */
  readonly status: "removed" | "not-linked";
  /** Whether the task's `doc:<conceptId>` label was removed, was already absent, the edit was skipped (`--no-back-ref`, or the task no longer exists in Backlog), or the edit failed. */
  readonly backRef: "removed" | "already-absent" | "skipped" | "failed";
  /** A one-line reason, present only when `backRef` is `"failed"`. */
  readonly error?: string;
}

/** The `unlink.result` payload. */
export interface UnlinkReport {
  /** The concept's repo-relative path — reconstructed from the given id (`docs/<id>.md`) under `--allow-missing`, since there is then no live concept to read a real path from. */
  readonly concept: string;
  /** Every task id passed, in argument order, deduplicated case-insensitively. */
  readonly tasks: readonly UnlinkedTask[];
  /** Whether the concept file was written; always `false` under `--allow-missing` (no concept file exists to write). */
  readonly changed: boolean;
  /** The `backlog/` commit outcome — `{committed: false, files: []}` when no back-reference edit was made (`--no-back-ref`, or every id already absent). */
  readonly backlogCommit: BacklogCommitResult;
}

/**
 * The repo file to record for a candidate tracker write, scoped to what {@link persistTrackerWrites}
 * actually decides: whether LORE ITSELF needs to `git commit` something. Only `backlog`'s task files
 * live in this repository under lore's own git ownership; every other backend's `detail.file` is
 * informational metadata about where THAT backend stores its own record (LCLI-428 — Quest 0.3.2
 * began reporting a real `.quest/tasks/<id>.json` path there, wanted for `lore sync`'s task
 * hyperlinks), never a path lore should try to commit. Before this (LCLI-433), a non-backlog
 * `detail.file` was passed straight through and `persistTrackerWrites` refused it as drift — AFTER
 * the doc-side write and the tracker edit had both already landed, on every quest-backed
 * `link`/`unlink`/`rename`. Collapsing it to `null` here, at the point each write is recorded,
 * removes the false rejection instead of just moving where it's reported.
 */
function commitFileFor(backend: TrackerBackend, file: string | null): string | null {
  return backend === "backlog" ? file : null;
}

/**
 * Print the frontmatter lint for ONE document this run WRITES (DEC-171/LCLI-691). `lintByPath` is the
 * per-path capture the bundle load filled; `concept` is the document `link`/`unlink` just wrote. A
 * writer prints (a) for the files it touches and never bundle-wide, so a `lore sync` invoked from a
 * hook after every Quest write does not repeat the whole bundle's lint.
 */
function flushWrittenConceptLint(
  lintByPath: ReadonlyMap<string, readonly string[]>,
  concept: Concept,
  options: { readonly output: OutputContext; readonly stderr?: Writer },
): void {
  const messages = lintByPath.get(concept.path);
  if (messages === undefined || messages.length === 0) {
    return;
  }
  const warnings = new WarningCollector();
  for (const message of messages) {
    warnings.add(message);
  }
  warnings.flush({ color: options.output.color, stderr: options.stderr });
}

/**
 * Run `lore link`: add every `taskId` to the concept's `tasks:` frontmatter (case-insensitive
 * dedup, stored lowercase per ADR-0009 §1) and, unless `--no-back-ref`, record the back-reference
 * on each task — a `doc:<conceptId>` label plus the concept's repo-relative path via `--doc`
 * (preserving any other existing `documentation` entry). Every task id is validated to exist
 * (`not_found`, exit 3) before any write, so a bad id never leaves a partial edit; the doc write
 * never depends on that validation succeeding for anything BUT existence, so an individual
 * back-reference edit failing afterward cannot corrupt or block it — see the module doc.
 *
 * @returns `0` when every back-reference edit (if any ran) succeeded, after emitting the
 *   `link.result` envelope. When at least one edit (or the `backlog/` commit) failed, throws a
 *   `drift` (exit 6) {@link LoreError} instead — see {@link backRefFailure}.
 */
export async function runLink(options: LinkOptions): Promise<number> {
  const { concept, id, taskIds, decisions, repo, noBackRef, docsRoot, profile, lintByPath, conceptBytes } =
    await prepare(options, "link");
  if (concept === undefined) {
    // Unreachable: `--allow-missing` is `unlink`-only (see `parseLinkArgs`), so `prepare` always
    // resolves `id` to a live concept or throws `not_found` for `link`.
    throw conceptNotInBundle(id);
  }
  // LCLI-670: the decision arm is a DIFFERENT write from the task arm — a different field, and no
  // tracker back-reference — so it branches BEFORE `assertTaskCouplingSupported`. An ADR declares no
  // `tasks:` field, so the task gate would refuse a decision link for entirely the wrong reason.
  if (decisions.length > 0) {
    return runLinkDecisions(options, {
      concept,
      conceptBytes,
      decisions,
      ...(repo === undefined ? {} : { repo }),
      docsRoot,
      profile,
      lintByPath,
    });
  }
  assertTaskCouplingSupported(concept, profile);
  const adapter = options.adapter ?? defaultAdapter(options.root);
  // Resolved ONCE, up front — reused below both to decide which backend-reported files are
  // git-committable (LCLI-433) and, unchanged, at the `persistTrackerWrites` call.
  const backend = resolveSelectedBackend(options.root, options.backend);
  const docPath = repoRelativePath(concept.path);
  const label = backRefLabel(concept.id);

  // Validate every task exists BEFORE any write — a missing id fails the whole command loud,
  // rather than leaving the doc half-linked. `preflightBackRefs` reads every task through
  // `verifiedViewTask` with bounded concurrency, scans in argument order for the first rejection
  // or missing task, and runs the adapter's pre-write check when an edit is needed. With
  // `--no-back-ref` no edit is ever needed, so the adapter write-readiness check is skipped.
  await preflightBackRefs(adapter, taskIds, {
    missing: "refuse",
    needsEdit: noBackRef
      ? () => false
      : (detail) => !hasLabel(detail, label) || !containsCaseInsensitive(detail.documentation, docPath),
    willCommit: (detail) => backend === "backlog" && !noBackRef && commitFileFor(backend, detail.file) !== null,
  });

  const existingTasks = toRefList(concept.frontmatter.tasks, profile.okfVersion);
  assertListWritable(concept, "tasks", profile);
  const tasks: LinkedTask[] = taskIds.map((taskId) => {
    const alreadyLinked = containsTaskReference(existingTasks, taskId);
    return { task: taskId, status: alreadyLinked ? "already-linked" : "added", backRef: "skipped" };
  });
  const nextTasks = [...existingTasks, ...tasks.filter((t) => t.status === "added").map((t) => t.task.toLowerCase())];

  const changed = writeTasksIfChanged(docsRoot, concept, existingTasks, nextTasks, profile, () => {
    assertPagesUnchanged(docsRoot, new Map([[concept.path, conceptBytes]]), "link");
    assertPageIsUtf8Text(`${DOCS_DIR}/${concept.path}`, conceptBytes, "link");
  });
  if (changed) {
    // DEC-171: the write-time frontmatter lint for the document just written — and no other.
    flushWrittenConceptLint(lintByPath, concept, options);
  }

  let anyBackRefFailed = false;
  // Populated below when the per-task loop ran — kept outside its block so the throw site can
  // check it for an actor-context failure (LCLI-459) alongside `anyBackRefFailed`.
  let backRefOutcomes: readonly PromiseSettledResult<"already-present" | "added">[] = [];
  // The candidate tracker-side writes this run's persistence stages — never a bundle-wide sweep.
  // Populated inside the loop after either a successful edit, or an "already-present" no-edit
  // outcome whose file might still carry a prior run's uncommitted drift (LORE-121); either way,
  // `persistTrackerWrites`'s backlog branch's own `git status` (scoped to exactly these paths) is
  // what decides which of them, if any, are actually dirty and worth staging — a failed edit never
  // reaches either push, so it stays excluded (see the "partial back-ref failure" test).
  const refs: TrackerWriteRef[] = [];
  if (!noBackRef) {
    // Guarded like unlink and rename's move (LCLI-614): `doc` is a whole-list REPLACE computed from
    // this read, so an unguarded edit racing a competing `--doc`/label writer would silently drop
    // that writer's entry — the LCLI-522 exposure this path had been left with. The precondition
    // makes that race refuse instead, and `withConflictRetry` re-reads and re-decides.
    const outcomes = await runSequentially(taskIds, (taskId) =>
      withConflictRetry(async () => {
        // Re-read fresh right before editing (not the up-front validation snapshot): matches
        // runUnlink's freshness and closes a narrow race where the task changed out-of-band
        // between the existence check above and this edit. `verifiedViewTask` (LORE-177) also
        // refuses a detail whose own `id` doesn't match `taskId` — never used to compute
        // `desiredDocs`/labels below, which would otherwise borrow another task's data.
        const detail = await verifiedViewTask(adapter, taskId);
        if (detail === null) {
          throw new Error(`task "${taskId}" no longer exists in Backlog`);
        }
        const wasPresent = hasLabel(detail, label);
        // Matched case-insensitively, like `hasLabel` and `removeBackRefs`'s `hadDoc` — an existing
        // documentation entry that differs from `docPath` only by case (a hand-edit or out-of-band
        // move) already reflects this link, so it must not be treated as changed (which would force
        // an unnecessary edit) nor fall through to `addDoc` appending a casing-variant duplicate.
        const docChanged = !containsCaseInsensitive(detail.documentation, docPath);
        if (wasPresent && !docChanged) {
          // Both the label and --doc already reflect this link, so there is no Backlog edit to make
          // — but the task's file can still be dirty and uncommitted on disk if a PRIOR `lore link`
          // run already applied that same edit and then its own `commitBacklogFiles` call failed
          // (e.g. a rejected pre-commit hook, LORE-121). Recording the path here, even though this
          // run makes no edit, lets `commitBacklogFiles`'s own `git status` (scoped to exactly this
          // path) decide whether there is real drift to stage and commit: a clean file reports
          // nothing dirty and stays a true no-op (AC#3), while a dirty one gets picked up and
          // committed by this retry (AC#1/#2) instead of silently no-opping forever.
          if (detail.file) {
            refs.push({ taskId, file: commitFileFor(backend, detail.file) });
          }
          return "already-present" as const;
        }
        const desiredDocs = addDoc(detail.documentation, docPath);
        await guardedEditTask(adapter, taskId, detail, { addLabels: [label], doc: desiredDocs });
        // Only after a successful editTask. `commitFileFor` collapses `detail.file` to `null` for
        // every backend but backlog (LCLI-433) — a non-null Quest `file` is real, wanted metadata
        // about where QUEST stores the record (LCLI-428), not a path lore itself needs to commit.
        refs.push({ taskId, file: commitFileFor(backend, detail.file) });
        return "added" as const;
      }),
    );
    backRefOutcomes = outcomes;
    outcomes.forEach((outcome, i) => {
      const entry = tasks[i] as LinkedTask;
      if (outcome.status === "fulfilled") {
        tasks[i] = { ...entry, backRef: outcome.value };
      } else {
        anyBackRefFailed = true;
        tasks[i] = { ...entry, backRef: "failed", error: describeError(outcome.reason) };
      }
    });
  }

  // Persist this run's candidate tracker writes through the selected backend — under `backlog`,
  // whatever of `refs` is actually dirty gets committed (lore remains the sole committer of
  // `backlog/`, ADR-0012 §1, unrelated dirty files never swept); under any other backend zero git
  // runs, and `commitFileFor` above already collapsed every ref's file to `null`, so nothing here
  // can trip the drift refusal (LCLI-333.1 / LCLI-433). Scoped to `refs`, so a `--no-back-ref` run
  // (empty) persists nothing and a genuinely clean run stays a true no-op.
  const backlogCommit = await persistTrackerWrites(backend, refs, {
    root: options.root,
    message: LINK_COMMIT_MESSAGE,
    gitSpawn: options.gitSpawn,
  });
  const report: LinkReport = { concept: docPath, tasks, changed, backlogCommit };
  // A captured commit failure (backlogCommit.error) is drift too — routed through the same
  // ErrorEnvelope as a failed edit (LORE-58), never the success envelope on a nonzero exit.
  if (anyBackRefFailed || backlogCommit.error !== undefined) {
    throw actorContextFailure(backRefOutcomes) ?? backRefFailure("link", report);
  }
  emit(reportRenderable("link.result", report, renderTaskReport), options.output, options.stdout);
  return EXIT_OK;
}

/**
 * Run `lore unlink`: remove every `taskId` from the concept's `tasks:` frontmatter and, unless
 * `--no-back-ref`, remove the matching `doc:<conceptId>` label and shrink `--doc` on each task.
 * Unlike {@link runLink}, a task id no longer present in Backlog is tolerated (cli-surface's
 * unlink exit table has no task-not-found case) — the doc-side reference is still cleaned up and
 * the back-reference edit is skipped for that id. The doc-side write needs no Backlog round-trip
 * at all, so it never depends on any back-reference edit's outcome.
 *
 * With `--allow-missing`, `id` itself may not resolve to a live concept ({@link prepare} returns
 * `concept: undefined`): there is then no `tasks:` frontmatter to write (`changed` is always
 * `false`, every task's doc-side `status` is `"not-linked"`), and only the Backlog-side label/
 * `--doc` removal runs, computed straight from `id` — see the module doc.
 *
 * @returns `0` when every back-reference edit (if any ran) succeeded, after emitting the
 *   `unlink.result` envelope. When at least one edit (or the `backlog/` commit) failed, throws a
 *   `drift` (exit 6) {@link LoreError} instead — see {@link backRefFailure}.
 */
export async function runUnlink(options: LinkOptions): Promise<number> {
  const { concept, id, taskIds, noBackRef, docsRoot, profile, lintByPath, conceptBytes } = await prepare(
    options,
    "unlink",
  );
  const adapter = options.adapter ?? defaultAdapter(options.root);
  const backend = resolveSelectedBackend(options.root, options.backend);
  const docPath = concept !== undefined ? repoRelativePath(concept.path) : `${DOCS_DIR}/${id}.md`;
  const label = backRefLabel(concept?.id ?? id);

  // Read every task and check the tracker before the page is written (OCTX-961): a missing,
  // broken, legacy-only or both-present tracker refuses here with nothing written. A task that
  // genuinely no longer exists (`null`) is tolerated and has no back-reference to remove.
  if (!noBackRef) {
    await preflightBackRefs(adapter, taskIds, {
      missing: "allow",
      needsEdit: (detail) => backRefRemovalNeeded(detail, label, docPath),
      willCommit: (detail) => backend === "backlog" && commitFileFor(backend, detail.file) !== null,
    });
  }

  let tasks: UnlinkedTask[];
  let changed = false;
  if (concept !== undefined) {
    assertListWritable(concept, "tasks", profile);
    const existingTasks = toRefList(concept.frontmatter.tasks, profile.okfVersion);
    tasks = taskIds.map((taskId) => {
      const wasLinked = containsTaskReference(existingTasks, taskId);
      return { task: taskId, status: wasLinked ? "removed" : "not-linked", backRef: "skipped" };
    });
    // Folded the SAME way `containsTaskReference` decided "removed" above, or the report says removed
    // for an entry the filter then leaves in `tasks:` (`straße` stored, `STRASSE` unlinked).
    const removedKeys = new Set(tasks.filter((t) => t.status === "removed").map((t) => referenceKey(t.task)));
    const nextTasks = existingTasks.filter((t) => !removedKeys.has(referenceKey(t)));
    // Write the doc-side removal FIRST — mirrors runLink's order. The doc write needs no Backlog
    // round-trip and never depends on any back-reference edit's outcome, so committing it before
    // the per-task Backlog edits means a failure on the Backlog side can never strand it (the
    // reverse order would leave already-applied Backlog mutations unreported if this write failed).
    changed = writeTasksIfChanged(docsRoot, concept, existingTasks, nextTasks, profile, () => {
      assertPagesUnchanged(docsRoot, new Map([[concept.path, conceptBytes]]), "unlink");
      assertPageIsUtf8Text(`${DOCS_DIR}/${concept.path}`, conceptBytes, "unlink");
    });
    if (changed) {
      // DEC-171: the write-time frontmatter lint for the document just written — and no other.
      flushWrittenConceptLint(lintByPath, concept, options);
    }
  } else {
    // --allow-missing, id doesn't resolve: no concept file exists to carry a tasks: list at all.
    tasks = taskIds.map((taskId) => ({ task: taskId, status: "not-linked", backRef: "skipped" }));
  }

  let anyBackRefFailed = false;
  let refs: readonly TrackerWriteRef[] = [];
  // See runLink's `backRefOutcomes` — kept outside the block below so the throw site can check it
  // for an actor-context failure (LCLI-459) alongside `anyBackRefFailed`.
  let backRefOutcomes: readonly PromiseSettledResult<"removed" | "already-absent" | "skipped">[] = [];
  if (!noBackRef) {
    const removal = await removeBackRefs(adapter, taskIds, label, docPath, backend);
    refs = removal.refs;
    backRefOutcomes = removal.outcomes;
    removal.outcomes.forEach((outcome, i) => {
      const entry = tasks[i] as UnlinkedTask;
      if (outcome.status === "fulfilled") {
        tasks[i] = { ...entry, backRef: outcome.value };
      } else {
        anyBackRefFailed = true;
        tasks[i] = { ...entry, backRef: "failed", error: describeError(outcome.reason) };
      }
    });
  }

  const backlogCommit = await persistTrackerWrites(backend, refs, {
    root: options.root,
    message: UNLINK_COMMIT_MESSAGE,
    gitSpawn: options.gitSpawn,
  });
  const report: UnlinkReport = { concept: docPath, tasks, changed, backlogCommit };
  // A captured commit failure (backlogCommit.error) is drift too — routed through the same
  // ErrorEnvelope as a failed edit (LORE-58), never the success envelope on a nonzero exit.
  if (anyBackRefFailed || backlogCommit.error !== undefined) {
    throw actorContextFailure(backRefOutcomes) ?? backRefFailure("unlink", report);
  }
  emit(reportRenderable("unlink.result", report, renderTaskReport), options.output, options.stdout);
  return EXIT_OK;
}

/**
 * Remove `label`/`docPath` from every `taskId`'s Backlog record — the per-task removal loop shared
 * by {@link runUnlink}'s normal and `--allow-missing` (bare-id) paths, which differ only in how
 * `label`/`docPath` were derived, not in how the removal itself works.
 */
async function removeBackRefs(
  adapter: BacklogAdapter,
  taskIds: readonly string[],
  label: string,
  docPath: string,
  backend: TrackerBackend,
): Promise<{
  readonly outcomes: readonly PromiseSettledResult<"removed" | "already-absent" | "skipped">[];
  readonly refs: readonly TrackerWriteRef[];
}> {
  // The candidate tracker writes for the caller's backend-owned persistence — populated after
  // either a successful `editTask`, or an "already-absent" no-edit outcome whose file might still
  // carry a prior run's uncommitted drift (LORE-121's pattern, applied here per LORE-179); the
  // backlog branch's own `git status` (scoped to exactly these paths) is what decides which of
  // them, if any, are actually dirty and worth staging (mirrors runLink's refs).
  const refs: TrackerWriteRef[] = [];
  const outcomes = await runSequentially(taskIds, (taskId) =>
    withConflictRetry(async () => {
      // `verifiedViewTask` (LORE-177) refuses a detail whose own `id` doesn't match `taskId` — never
      // used below to decide `hadLabel`/`hadDoc` or compute `removeDoc`'s result, which would
      // otherwise borrow (and remove from) another task's documentation entirely.
      const detail = await verifiedViewTask(adapter, taskId);
      if (detail === null) {
        return "skipped" as const; // the task no longer exists in Backlog — nothing to clean up
      }
      // EVERY stored case-variant, by its stored spelling, not `label`: Quest matches a removal
      // EXACTLY and fails loud on a miss (QCLI-297), while `hasLabel` matches case-insensitively --
      // and Quest will hold `doc:stories/Dup` and `doc:stories/dup` on one task side by side.
      const storedLabels = detail.labels.filter((l) => l.toLowerCase() === label.toLowerCase());
      const hadLabel = storedLabels.length > 0;
      // Matched case-insensitively, like `hasLabel` — necessary for `--allow-missing`, whose
      // `docPath` is *reconstructed* from the given id, not read from a live concept's real path, so
      // it may not match the originally-stored casing exactly. Safe because `assertNoLabelCaseCollision`
      // already ran up front and ruled out any other concept whose id (and so doc path) could
      // case-collide, so a case-insensitive match here can't strip a different concept's real entry.
      const remainingDocs = removeDoc(detail.documentation, docPath);
      // With no label to remove, an edit whose remaining `--doc` list is empty would carry no field
      // flag at all (`--doc` cannot clear, contract §2.4): it could not remove the doc entry, yet it
      // would still be a write -- bumping that record's revision -- and report `removed`
      // for a back-reference it never touched (LCLI-614 N1). The queryable back-reference is the
      // label, and it is already gone; the doc entry lingers exactly as it does after an unlink
      // that removes the label (the accepted ADR-0009 tradeoff). So this is `already-absent`, with
      // no write.
      if (!backRefRemovalNeeded(detail, label, docPath)) {
        // Neither the label nor a removable doc entry is present, so there is no Backlog edit to make — but
        // the task's file can still be dirty and uncommitted on disk if a PRIOR `lore unlink` run
        // already applied this exact removal and then its own `commitBacklogFiles` call failed (e.g.
        // a rejected pre-commit hook — LORE-121's pattern, LORE-179). Recording the path here, even
        // though this run makes no edit, lets `commitBacklogFiles`'s own `git status` (scoped to
        // exactly this path) decide whether there is real drift to stage and commit: a clean file
        // reports nothing dirty and stays a true no-op (AC#3), while a dirty one gets picked up and
        // committed by this retry (AC#1) instead of silently no-opping forever.
        if (detail.file) {
          refs.push({ taskId, file: commitFileFor(backend, detail.file) });
        }
        return "already-absent" as const; // nothing to remove — skip the edit entirely
      }
      // Alongside a label removal, an empty `remainingDocs` is not special-cased: the real adapter's `--doc` accumulator
      // (`for (const doc of patch.doc ?? [])`) sends zero flags for `[]`, identical to `undefined` —
      // Backlog is left with whatever it already had (it cannot clear `--doc` via an empty value,
      // contract §2.4), so a stale annotation cosmetically lingers either way.
      // The precondition comes from the SAME read that decided the label was present, which is
      // what makes it a guard rather than decoration (LCLI-522); `guardedEditTask` sends it.
      //
      // Remove the label only when THIS read found it (LCLI-614). A competing writer that already
      // removed the label but not the `--doc` entry leaves `hadDoc` alone to trigger this edit, and
      // asking Quest to remove an absent label is an exit-6 `validation` miss, not a no-op. That,
      // not a stale revision, is how opum-cli-e2e's same-value competing-removal row actually lost:
      // lore's read landed AFTER the competitor, so the revision it sent was current and there was
      // no race for `guardedEditTask` to recognise.
      await guardedEditTask(adapter, taskId, detail, {
        ...(hadLabel ? { removeLabels: storedLabels } : {}),
        doc: remainingDocs,
      });
      refs.push({ taskId, file: commitFileFor(backend, detail.file) });
      return "removed" as const;
    }),
  );
  return { outcomes, refs };
}

/**
 * How many times a read-modify-write cycle is re-attempted after the tracker refuses it because the
 * record moved underneath. Small and bounded: a conflict means a competing writer WON, so retrying
 * is only worth it while contention is incidental -- an unbounded loop against a busy record would
 * spin rather than converge.
 */
const CONFLICT_RETRY_LIMIT = 3;

/**
 * Run one read-modify-write cycle, retrying a bounded number of times when the tracker rejects the
 * write with a `conflict` because the record changed after the read (LCLI-522).
 *
 * `run` MUST perform its own read: the whole point is that a retry re-reads and re-decides against
 * the record's new state. Re-issuing the same patch would just lose the race again, more loudly.
 *
 * Quest deliberately does not retry a write conflict for the caller -- its own agent contract says
 * the caller should re-read and perform a bounded retry -- so this is the caller half of that
 * contract rather than a workaround for a missing feature.
 *
 * Without this, adding the precondition would trade a silent clobber for a user-visible failure on
 * a link that used to succeed. That would be more CORRECT and less USEFUL; the retry is what makes
 * the fix an improvement in both directions rather than one.
 *
 * ONLY a conflict raised by an edit that actually sent a precondition ({@link guardedConflicts}) is
 * retried, on every path — link, unlink and the move (LCLI-614). Any other `conflict` fails on the
 * first attempt: Jira maps a 429, a timeout and a failed transition to `conflict` and its hint
 * promises "Lore does not retry silently". Before LCLI-614, unlink and the move retried every
 * conflict (LCLI-522), so a Jira 429 there took up to four immediate attempts; it now takes one.
 * Each retry waits a short jittered backoff first ({@link conflictRetryDelayMs}).
 */
async function withConflictRetry<T>(run: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await run();
    } catch (error) {
      const retryable = error instanceof LoreError && error.type === "conflict" && guardedConflicts.has(error);
      if (!retryable || attempt >= CONFLICT_RETRY_LIMIT) throw error;
      await conflictRetryBackoff.sleep(conflictRetryDelayMs(attempt));
    }
  }
}

/**
 * Conflicts raised by an edit that actually SENT an `ifRevision` precondition — the tracker's own
 * exit-5 refusal of it, or a misreported race {@link guardedEditTask} reclassified. Only these say
 * "the record moved; re-read and re-decide". Jira maps a 429, a timeout and a failed transition to
 * `conflict` too, and its hint promises Lore does not retry silently, so {@link withConflictRetry}
 * retries only these, on every path (LCLI-614).
 */
const guardedConflicts = new WeakSet<LoreError>();

/** Base of the backoff between conflict retries: attempt n waits base·2ⁿ plus up to base of jitter. */
const CONFLICT_RETRY_BASE_MS = 10;

/**
 * The pause before retry `attempt` (0-based): 10–20ms, 20–30ms, 40–50ms, so the whole bounded
 * retry waits at most ~100ms. Jittered so two lore processes contending on the same Quest record do
 * not retry in lockstep and collide again (LCLI-614 N2).
 */
function conflictRetryDelayMs(attempt: number): number {
  return CONFLICT_RETRY_BASE_MS * 2 ** attempt + Math.floor(conflictRetryBackoff.random() * CONFLICT_RETRY_BASE_MS);
}

/** The backoff's clock and jitter source — replaced in tests so the suite neither sleeps nor varies. */
export const conflictRetryBackoff: { sleep: (ms: number) => Promise<void>; random: () => number } = {
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  random: Math.random,
};

/**
 * The one `editTask` call every read-modify-write back-reference edit goes through (link, unlink,
 * rename's move): it sends `detail.revision` — from the SAME read that decided the patch — as the
 * `ifRevision` precondition, and reclassifies a race the tracker misreports (LCLI-614).
 *
 * Quest 0.10.0 answers a STALE `--if-revision` whose removal target is already gone with exit-6
 * `validation` ("no entry matches") instead of the exit-5 `conflict` its own `task edit` contract
 * promises, so {@link withConflictRetry} never fired and a same-value competing removal failed the
 * whole unlink. When a guarded edit fails `validation`, this re-reads the task: if THIS task's
 * labels or documentation — the only fields any back-reference patch touches — differ from the read
 * the patch was computed from, the edit lost a race, so it is rethrown as a `conflict` (the
 * tracker's own error kept as `cause` and quoted in the message) and the caller's bounded retry
 * re-reads and re-decides — an unlink then finds the label gone and reports `already-absent`.
 *
 * NOT decided by the revision. Quest scoped `revision` to a single RECORD in 0.12.0
 * (opum-ai/quest-cli#415, QCLI-310), narrowing the WORKSPACE-WIDE hash that 0.10.0 and 0.11.0
 * returned; measured here on the released 0.12.0, a write to T-1 leaves T-2's viewed revision
 * UNMOVED (LCLI-645 AC1). It was never a safe signal either way — a same-record competing write and
 * an unrelated write are indistinguishable from the hash alone — so keying a retry on "the revision
 * moved" turned a genuine refusal into a retry and then a misleading `drift` (LCLI-614 SF1). Never
 * by message text either. A Quest actor-context failure is never converted, whatever moved. Every
 * other outcome rethrows the ORIGINAL error object: a non-`validation` error, an unguarded edit,
 * unchanged content, a record that is gone, or a re-read that itself fails.
 *
 * "Guarded" means the precondition was actually SENT: `detail.revision` is defined only when the
 * adapter will pass it on (the Quest adapter reports a revision only when its manifest advertises
 * `--if-revision`; Backlog and Jira report none). A conflict from a guarded edit is marked in
 * {@link guardedConflicts} so {@link withConflictRetry} can tell it from Jira's rate-limit conflicts.
 */
async function guardedEditTask(
  adapter: BacklogAdapter,
  taskId: string,
  detail: BacklogTaskDetail,
  patch: Omit<EditTaskPatch, "ifRevision">,
): Promise<void> {
  const sent = detail.revision;
  try {
    await adapter.editTask(taskId, sent === undefined ? patch : { ...patch, ifRevision: sent });
  } catch (error) {
    if (sent === undefined || !(error instanceof LoreError)) throw error;
    if (error.type === "conflict") {
      guardedConflicts.add(error);
      throw error;
    }
    if (error.type !== "validation" || isQuestActorContextFailure(error)) throw error;
    let current: BacklogTaskDetail | null;
    try {
      current = await verifiedViewTask(adapter, taskId);
    } catch {
      throw error;
    }
    if (current === null || !backRefFieldsDiffer(detail, current)) throw error;
    const lostRace = new LoreError(
      "conflict",
      `task "${taskId}" changed while lore was editing it; the tracker reported: ${error.message}`,
      "re-read the task and retry",
      {
        taskId,
        sentRevision: sent,
        ...(current.revision === undefined ? {} : { currentRevision: current.revision }),
        trackerError: { type: error.type, message: error.message },
      },
    );
    lostRace.cause = error;
    guardedConflicts.add(lostRace);
    throw lostRace;
  }
}

/** Whether a task's labels or documentation — as sets — differ between two reads of it. */
function backRefFieldsDiffer(before: BacklogTaskDetail, after: BacklogTaskDetail): boolean {
  const key = (values: readonly string[]) => JSON.stringify([...new Set(values)].sort());
  return key(before.labels) !== key(after.labels) || key(before.documentation) !== key(after.documentation);
}

/** One task's outcome after {@link moveBackRefs} moves its back-reference to a concept's new id/path. */
export interface MovedBackRef {
  /** The task id, as given. */
  readonly task: string;
  /** Whether the label/`--doc` already reflected the new id/path, were moved, or the move failed. */
  readonly backRef: "moved" | "already-current" | "failed";
  /** A one-line reason, present only when `backRef` is `"failed"`. */
  readonly error?: string;
}

/** Whether a task still needs a back-reference move, is already current, or never had one. */
export type MoveState = "never-linked" | "current" | "move";

/**
 * Classify a task's back-reference against a concept's old and new ids/paths. `never-linked` is a
 * task carrying neither the old nor the new label/doc; `current` is one already fully migrated to
 * the new label/doc with no stale old label/doc left; every other shape needs `move`.
 */
export function moveState(
  detail: BacklogTaskDetail,
  oldLabel: string,
  newLabel: string,
  oldDocPath: string,
  newDocPath: string,
): MoveState {
  const hasExactNewLabel = detail.labels.includes(newLabel);
  const staleLabel = detail.labels.find((l) => l.toLowerCase() === oldLabel.toLowerCase() && l !== newLabel);
  const hasOldDoc = detail.documentation.includes(oldDocPath);
  const hasNewDoc = detail.documentation.includes(newDocPath);
  if (!hasExactNewLabel && staleLabel === undefined && !hasOldDoc && !hasNewDoc) {
    return "never-linked";
  }
  if (hasExactNewLabel && staleLabel === undefined && hasNewDoc && !hasOldDoc) {
    return "current";
  }
  return "move";
}

/**
 * Move every `taskId`'s back-reference from a concept's old id/path to its new one — the
 * Backlog-side half of `lore rename` keeping ADR-0009 §2's coupling intact across a move, called
 * by `commands/rename.ts` (this file is the single owner of the `doc:<conceptId>` label contract).
 * A task with neither the old label nor the old doc path (or one no longer present in Backlog) is
 * already current and its edit is skipped entirely — this also covers a task linked with
 * `--no-back-ref` (or one whose label was stripped by hand): it never had a back-reference for the
 * old id, so *moving* one never introduces a new one it didn't already have. Otherwise mirrors
 * `runLink`/`runUnlink`'s per-task resilience: edits run sequentially, never concurrently
 * (ADR-0012 §5), and a single task's failure is caught and reported without blocking the rest.
 *
 * Reads through {@link verifiedViewTask} (LORE-183), never a raw `adapter.viewTask` call: a
 * mismatched/ambiguous adapter detail is refused rather than trusted to compute the `editTask`
 * write below, which would otherwise borrow another task's labels/documentation while still
 * writing under the REQUESTED `taskId` — the same hazard class this function already guards
 * against for a genuinely-missing task. The refusal surfaces through the same per-task `"failed"`
 * outcome as any other rejected edit, degrading gracefully rather than corrupting the doc list.
 */
export async function moveBackRefs(
  adapter: BacklogAdapter,
  taskIds: readonly string[],
  oldConceptId: string,
  newConceptId: string,
  oldDocPath: string,
  newDocPath: string,
  backend: TrackerBackend,
): Promise<{ readonly outcomes: readonly MovedBackRef[]; readonly refs: readonly TrackerWriteRef[] }> {
  const oldLabel = backRefLabel(oldConceptId);
  const newLabel = backRefLabel(newConceptId);
  // The candidate tracker writes for the caller's backend-owned persistence — populated after a
  // successful `editTask` (a `"moved"` outcome), AND after the "already fully migrated" no-edit
  // outcome below whose file might still carry a prior run's uncommitted drift (LORE-121's
  // pattern, applied here per LORE-179); the backlog branch's own `git status` (scoped to exactly
  // these paths) is what decides which of them, if any, are actually dirty and worth staging. The
  // OTHER `already-current` outcome (no trace of a back-ref at all — never linked) contributes
  // nothing: unlike a completed migration, no prior run of *this* move could ever have applied an
  // edit here, so there is no drift of this kind for it to hide. A `failed` edit likewise
  // contributes nothing.
  const refs: TrackerWriteRef[] = [];
  const settled = await runSequentially(taskIds, (taskId) =>
    withConflictRetry(async () => {
      const detail = await verifiedViewTask(adapter, taskId);
      if (detail === null) {
        return "already-current" as const; // the task no longer exists in Backlog — nothing to move
      }
      // `hasLabel`'s case-insensitive match can't distinguish "old" from "new" when a rename is
      // case-only (oldLabel/newLabel are then the SAME domain, just differently cased) — testing them
      // independently would find the one stored label under both names and wrongly conclude both are
      // present. Use an exact match for "is the new label already correct" and a case-insensitive
      // scan (excluding anything already exactly the new label) for "is there a stale label to
      // remove" — this handles a case-only rename (fixes the stored label's casing) and a normal
      // rename that already separately carries the new label (still removes the stale old one)
      // identically and correctly.
      const state = moveState(detail, oldLabel, newLabel, oldDocPath, newDocPath);
      if (state === "never-linked") {
        // No trace of this concept's back-reference at all, old or new — the task was never given
        // one (e.g. linked with `--no-back-ref`) or had it stripped by hand. There is nothing to
        // *move*; unlike `runLink`, moving never introduces a back-reference that wasn't already
        // present under the old id, so this is left alone rather than newly adding one.
        return "already-current" as const;
      }
      if (state === "current") {
        // Already fully migrated to the new label/doc, so there is no Backlog edit to make — but the
        // task's file can still be dirty and uncommitted on disk if a PRIOR `lore rename` run already
        // applied this exact move and then its own `commitBacklogFiles` call failed (e.g. a rejected
        // pre-commit hook — LORE-121's pattern, LORE-179). Recording the path here, even though this
        // run makes no edit, lets `commitBacklogFiles`'s own `git status` (scoped to exactly this
        // path) decide whether there is real drift to stage and commit: a clean file reports nothing
        // dirty and stays a true no-op (AC#3), while a dirty one gets picked up and committed by this
        // retry (AC#2) instead of silently no-opping forever.
        if (detail.file) {
          refs.push({ taskId, file: commitFileFor(backend, detail.file) });
        }
        return "already-current" as const; // already fully migrated — nothing to move
      }
      const hasExactNewLabel = detail.labels.includes(newLabel);
      const staleLabel = detail.labels.find((l) => l.toLowerCase() === oldLabel.toLowerCase() && l !== newLabel);
      const docs = detail.documentation.filter((d) => d !== oldDocPath);
      if (!docs.includes(newDocPath)) {
        docs.push(newDocPath);
      }
      await guardedEditTask(adapter, taskId, detail, {
        addLabels: hasExactNewLabel ? undefined : [newLabel],
        removeLabels: staleLabel !== undefined ? [staleLabel] : undefined,
        doc: docs,
      });
      refs.push({ taskId, file: commitFileFor(backend, detail.file) });
      return "moved" as const;
    }),
  );
  const outcomes = taskIds.map((task, i): MovedBackRef => {
    const outcome = settled[i] as PromiseSettledResult<"moved" | "already-current">;
    if (outcome.status === "fulfilled") {
      return { task, backRef: outcome.value };
    }
    return { task, backRef: "failed" as const, error: describeError(outcome.reason) };
  });
  return { outcomes, refs };
}

// ── Shared setup ───────────────────────────────────────────────────────────────

/**
 * The configured default tracker, rooted in the selected project. Shared with `commands/rename.ts`,
 * which needs the same adapter contract to move a renamed concept's back-references (see
 * {@link moveBackRefs}) — this file is the single owner of the `doc:<conceptId>` coupling contract
 * (ADR-0009 §2), so any command that touches it goes through this module rather than re-deriving
 * the label/adapter rules itself.
 */
export function defaultAdapter(root: string): BacklogAdapter {
  return createConfiguredTrackerAdapter(root);
}

/**
 * Call `adapter.viewTask(taskId)` and verify the returned detail's own `id` matches the requested
 * `taskId` by its reference key before trusting it (originally introduced alongside
 * `reconcile-shared.ts`'s `resolveTaskDetails`, LORE-122; LCLI-807 widened the comparison from
 * `.toLowerCase()` to {@link referenceKey}, so this read path folds a non-ASCII id or alias exactly
 * as the rollup's `rollupIndex` and Quest's own `findTask` do — `straße` resolves as `STRASSE`, an
 * NFC alias resolves in NFD — instead of throwing `not_found` where `lore check`/`sync` match). A
 * misbehaving or ambiguous adapter handing back a DIFFERENT task's detail must never be trusted to
 * decide a label/`--doc` edit or
 * the `tasks:` pre-write check: every one of this module's `viewTask` consumers — the pre-write
 * existence check, the back-reference edit's fresh re-read, `unlink`'s removal read, and
 * `moveBackRefs`'s move read (LORE-183; the last of these was an unguarded gap until then) — uses
 * the RETURNED detail's own `title`/`status`/`labels`/`documentation` to decide what to write, so
 * a mismatch left unchecked would silently borrow another task's data while still writing under
 * the REQUESTED `taskId`. Exported so `commands/tasks.ts`'s `resolveRollup` (LORE-125) AND
 * `reconcile-shared.ts`'s `resolveTaskDetails` (LORE-183) share this exact guard as the ONE place
 * the comparison/`LoreError` lives, instead of each hand-maintaining its own byte-identical copy.
 *
 * Returns the verified detail, or `null` when the task genuinely doesn't exist (unchanged from
 * `adapter.viewTask`'s own contract) — a mismatch is a THIRD outcome, always a thrown `LoreError`
 * `not_found`, never folded into the `null` case (so a caller can't mistake "wrong task" for
 * "no task" and silently skip a back-reference cleanup it should have refused outright instead).
 */
export async function verifiedViewTask(adapter: BacklogAdapter, taskId: string): Promise<BacklogTaskDetail | null> {
  const detail = await adapter.viewTask(taskId);
  if (detail === null) {
    return null;
  }
  const wanted = referenceKey(taskId);
  const resolvesAlias = detail.aliases?.some((alias) => referenceKey(alias) === wanted) ?? false;
  if (referenceKey(detail.id) !== wanted && !resolvesAlias) {
    throw new LoreError(
      "not_found",
      `task "${taskId}" resolved to a different task ("${detail.id}") — refusing to use it`,
      "this points at a tracker adapter bug or an id collision, not a missing task — verify the task id with the configured tracker and report the mismatch",
      { taskId, resolvedId: detail.id },
    );
  }
  return detail;
}

/** Options for {@link preflightBackRefs}. */
export interface PreflightBackRefsOptions {
  /** `"refuse"` rejects a missing task; `"allow"` tolerates it (unlink/rename). */
  readonly missing: "refuse" | "allow";
  /** Whether a resolved task needs a back-reference edit. Missing tasks have no detail to ask. */
  readonly needsEdit: (detail: BacklogTaskDetail) => boolean;
  /**
   * Whether a resolved task will be handed to the commit step even when no edit is needed — e.g.
   * an already-right task whose file is still queued for the per-write `git status`/commit
   * (OCTX-961). The adapter's pre-write check must run for it too, or a Backlog repository outside
   * git fails only AFTER the page was written.
   */
  readonly willCommit?: (detail: BacklogTaskDetail) => boolean;
}

/**
 * Read every task through {@link verifiedViewTask} (bounded concurrency, identity-verified) before
 * any page write, throw the first rejection or — under `"refuse"` — the first missing task in
 * argument order, then run the adapter's pre-write check when any found task needs an edit or will
 * reach the commit step.
 */
export async function preflightBackRefs(
  adapter: BacklogAdapter,
  taskIds: readonly string[],
  options: PreflightBackRefsOptions,
): Promise<void> {
  const results: PromiseSettledResult<BacklogTaskDetail | null>[] = new Array(taskIds.length);
  await mapWithConcurrency(
    taskIds.map((taskId, index) => ({ taskId, index })),
    TASK_DETAILS_CONCURRENCY,
    async ({ taskId, index }) => {
      try {
        results[index] = { status: "fulfilled", value: await verifiedViewTask(adapter, taskId) };
      } catch (reason) {
        results[index] = { status: "rejected", reason };
      }
    },
  );
  const details: BacklogTaskDetail[] = [];
  for (let i = 0; i < taskIds.length; i++) {
    const taskId = taskIds[i] as string;
    const result = results[i] as PromiseSettledResult<BacklogTaskDetail | null>;
    if (result.status === "rejected") {
      throw result.reason instanceof Error ? result.reason : new Error(String(result.reason));
    }
    if (result.value === null) {
      if (options.missing === "refuse") {
        throw new LoreError("not_found", `task "${taskId}" does not exist`, "check the task id and try again", {
          taskId,
        });
      }
      continue;
    }
    details.push(result.value);
  }
  if (details.some((detail) => options.needsEdit(detail) || options.willCommit?.(detail) === true)) {
    adapter.assertWriteReady?.();
  }
}

/** The `git`-authored commit message for `lore link`'s `backlog/` writes (its `doc:` label additions). */
const LINK_COMMIT_MESSAGE = "chore(backlog): add doc back-references (lore link)";

/** The `git`-authored commit message for `lore unlink`'s `backlog/` writes (its `doc:` label removals). */
const UNLINK_COMMIT_MESSAGE = "chore(backlog): remove doc back-references (lore unlink)";

/**
 * Everything {@link runLink}/{@link runUnlink} need after parsing and loading the bundle.
 * `concept` is `undefined` only for `unlink --allow-missing` when `id` doesn't resolve to a live
 * concept — `id` is always the resolved (post-`idFromPath`) id, needed either way.
 */
interface Prepared {
  readonly concept: Concept | undefined;
  /** Raw bytes of the concept page as loaded, compared right before the write. */
  readonly conceptBytes: Buffer | undefined;
  readonly id: string;
  readonly taskIds: string[];
  /** LCLI-670: the decision arm's ids (empty on the task arm). */
  readonly decisions: readonly string[];
  /** LCLI-670: `--repo`, the decision qualifier that always wins. */
  readonly repo?: string;
  readonly noBackRef: boolean;
  readonly docsRoot: string;
  readonly profile: Profile;
  /** DEC-171: the bundle load captures frontmatter lint per document here, so `link`/`unlink` print
   * it for the concept they WRITE and for no other document. */
  readonly lintByPath: ReadonlyMap<string, readonly string[]>;
}

/**
 * Parse arguments, load the bundle, and resolve the concept — shared by both commands. Advisories
 * are flushed immediately after `loadBundle`, before the lookup that can throw `not_found`, so a
 * load warning is never lost on the failing path. `link` (and `unlink` without `--allow-missing`)
 * always resolve `id` to a live concept or throw `not_found`; `unlink --allow-missing` tolerates a
 * miss and returns `concept: undefined` instead (see {@link runUnlink}).
 */
async function prepare(options: LinkOptions, command: "link" | "unlink"): Promise<Prepared> {
  const parsed = parseLinkArgs(options.args, command);
  const id = idFromPath(parsed.id);
  // Reserved-hub-stem is checked unconditionally: the doc-side tasks: write always happens
  // (--no-back-ref only skips the Backlog side), so index.md/log.md is never a safe target either
  // way. The comma/case-collision guards below are Backlog-LABEL concerns, so one predicate says
  // whether this run sends a label at all. `--no-back-ref` never does; neither does `--decision`,
  // whose write is doc-side only — and because the two flags are mutually exclusive (see
  // `parseLinkArgs`), `--decision` ALWAYS reached these guards before LCLI-727, refusing
  // `lore link adr/0001-a,b --decision DEC-9` for a label reason that arm can never encounter.
  const sendsLabel = !parsed.noBackRef && parsed.decisions.length === 0;
  assertNotReservedStem(id, command);
  if (sendsLabel) {
    assertNoCommaInId(id, command);
  }
  // OCTX-833: the first workspace access, after this command's own argument validation, so a
  // malformed `lore link`/`lore unlink` exits 2 (usage) even on a repository the guard would refuse.
  assertWorkspaceWritable(options.root, command, options.args);
  const docsRoot = join(options.root, DOCS_DIR);
  assertWriterSeesCheckVersion(docsRoot);
  const advisories = new WarningCollector();
  const producerProfile = loadProfile({ root: options.root });
  const lintByPath = new Map<string, readonly string[]>();
  const rawBytes = new Map<string, Buffer>();
  const graph = loadBundle(docsRoot, {
    warnings: advisories,
    frontmatterLintByPath: lintByPath,
    profile: producerProfile,
    rawBytes,
  });
  options.afterLoad?.();
  const profile = profileForBundle(producerProfile, graph.state);
  warnSpacedFencePages(docsRoot, graph, advisories, () => "so it is not a concept");
  advisories.flush({ color: options.output.color, stderr: options.stderr });

  const concept = graph.concepts.get(id);
  if (concept === undefined) {
    if (parsed.allowMissing) {
      // The case-collision guard still applies: Backlog's own label store can't distinguish `id`
      // from a *live* concept whose id collides with it case-insensitively, so removing `id`'s
      // label could otherwise strip that live concept's real back-reference.
      if (sendsLabel) {
        assertNoLabelCaseCollision(graph, id, id, command);
      }
      return {
        concept: undefined,
        conceptBytes: undefined,
        id,
        taskIds: dedupeTaskIds(parsed.taskIds),
        decisions: parsed.decisions,
        ...(parsed.repo === undefined ? {} : { repo: parsed.repo }),
        noBackRef: parsed.noBackRef,
        docsRoot,
        profile,
        lintByPath,
      };
    }
    const spaced = okfCapabilities(graph.state.okfVersion).exactFences ? spacedFenceTargetError(docsRoot, id) : null;
    if (spaced !== null) throw spaced;
    throw conceptNotInBundle(id);
  }
  if (sendsLabel) {
    assertNoLabelCaseCollision(graph, concept.id, concept.id, command);
  }
  return {
    concept,
    conceptBytes: rawBytes.get(concept.path),
    id,
    taskIds: dedupeTaskIds(parsed.taskIds),
    decisions: parsed.decisions,
    ...(parsed.repo === undefined ? {} : { repo: parsed.repo }),
    noBackRef: parsed.noBackRef,
    docsRoot,
    profile,
    lintByPath,
  };
}

/**
 * Reject a concept id containing a comma as a `<action>` principal — a `usage` error. Backlog's
 * `--add-label`/`--remove-label` have no escape for an embedded comma (backlog-cli-contract §2.4;
 * `commaJoin` in `adapters/backlog.ts` now rejects one outright rather than silently splitting it
 * into two labels), so a comma-bearing id could never get a working `doc:` back-reference. Failing
 * loud here, once, up front (callers only call this when a back-ref edit will actually be
 * attempted) gives one clear reason instead of every per-task `editTask` call failing forever and
 * reporting `drift` on every future invocation for that concept. Shared by `link`/`unlink`
 * (`commands/link.ts`) and `lore rename` (`commands/rename.ts`, moving a linked concept's back-ref).
 */
export function assertNoCommaInId(id: string, action: string): void {
  if (id.includes(",")) {
    throw usage(
      `cannot ${action} "${id}": a concept id containing a comma cannot be encoded as a Backlog doc: label`,
      "Backlog's --add-label/--remove-label have no escape for an embedded comma — rename the concept so its id contains no comma",
      { id },
    );
  }
}

/**
 * Reject a `<candidateId>` that collides case-insensitively with another concept's id already in
 * `graph` (`conflict`, exit 5) — `excludeId` is the id to ignore (the concept's own current id, so
 * it never "collides with itself"; for `lore rename` this is the *old* id, since the concept is
 * still keyed under it in the graph passed in). Concept ids are case-sensitive in the graph
 * (`buildGraph`'s lookup is a plain `Map`), so two such concepts are legitimately distinct nodes —
 * but Backlog's own `--add-label`/`--remove-label` de-dup case-insensitively in its label store
 * (backlog-cli-contract §2.4), so no encoding lore sends can give them independently addressable
 * `doc:` back-references. Rather than silently let one concept's unlink (or a rename onto a
 * colliding id) strip or entangle the other's real back-reference, refuse the operation outright.
 * Shared by `link`/`unlink` (`commands/link.ts`) and `lore rename` (`commands/rename.ts`).
 */
export function assertNoLabelCaseCollision(
  graph: BundleGraph,
  candidateId: string,
  excludeId: string,
  action: string,
): void {
  for (const other of graph.concepts.values()) {
    if (other.id !== excludeId && other.id.toLowerCase() === candidateId.toLowerCase()) {
      throw new LoreError(
        "conflict",
        `cannot ${action} "${candidateId}": concept "${other.id}" has an id differing only by case`,
        "Backlog's own doc: label store de-dups case-insensitively, so these two concepts cannot have independent back-references — rename one so their ids are case-distinct",
        { id: candidateId, collidesWith: other.id },
      );
    }
  }
}

/**
 * Deduplicate a `tasks:` id list by {@link referenceKey} — the fold the rollup, `verifiedViewTask` and
 * Quest's own resolver use — keeping the first-seen spelling and argument order. The list is not
 * schema-enforced unique, so a hand-edited duplicate (`LORE-1`/`lore-1`, `STRASSE`/`straße`, or one
 * accent in NFC and NFD) would otherwise write the same edge twice. Exported for
 * `commands/rename.ts`, which dedups a concept's `tasks:` frontmatter before {@link moveBackRefs}.
 *
 * `decisions:` entries are NOT task references and use {@link dedupeDecisionRefs}.
 */
export function dedupeTaskIds(taskIds: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const taskId of taskIds) {
    const key = referenceKey(taskId);
    if (!seen.has(key)) {
      seen.add(key);
      out.push(taskId);
    }
  }
  return out;
}

/**
 * Deduplicate qualified `decisions:` entries (`<repo>:DEC-N`) case-insensitively, keeping the
 * first-seen casing and order. This is `dedupeTaskIds`' behaviour before it folded by
 * {@link referenceKey}: decision refs are ASCII Backlog strings, not task references, so they keep
 * the plain comparison {@link containsCaseInsensitive} also applies to them.
 */
function dedupeDecisionRefs(refs: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const ref of refs) {
    const key = ref.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      out.push(ref);
    }
  }
  return out;
}

/** The concept's repo-relative path (`docs/stories/x.md`), the display value stored via `--doc`. */
function repoRelativePath(conceptPath: string): string {
  return `${DOCS_DIR}/${conceptPath}`;
}

/**
 * The queryable back-reference label (ADR-0009 §2): `doc:<conceptId>`, case-preserved. Concept ids
 * are case-sensitive throughout the graph (`buildGraph`'s lookup is a plain, case-sensitive `Map`),
 * so two concepts differing only by case are distinct nodes; lowercasing here would collapse them
 * onto the same label and let unlinking one strip the other's real back-reference.
 */
export function backRefLabel(conceptId: string): string {
  return `doc:${conceptId}`;
}

/**
 * Whether a `tasks:` list already names `taskId`, compared by {@link referenceKey} so a non-ASCII id
 * folds the way the rollup, `verifiedViewTask` and Quest's own resolver do (`STRASSE` names `straße`).
 * Labels, doc paths and decision refs keep {@link containsCaseInsensitive}: they are Backlog's own
 * strings, not task references.
 */
function containsTaskReference(list: readonly string[], taskId: string): boolean {
  const wanted = referenceKey(taskId);
  return list.some((item) => referenceKey(item) === wanted);
}

/**
 * Whether `list` contains `value`, matched case-insensitively — the comparison label, doc-path and
 * decision-ref membership use. `tasks:` membership uses {@link containsTaskReference}. */
function containsCaseInsensitive(list: readonly string[], value: string): boolean {
  return list.some((item) => item.toLowerCase() === value.toLowerCase());
}

/** Whether a task's labels already carry `label`, matched case-insensitively (Backlog's own label de-dup). */
function hasLabel(detail: BacklogTaskDetail, label: string): boolean {
  return containsCaseInsensitive(detail.labels, label);
}

/**
 * Whether removing `label`/`docPath` from `detail` would still need a tracker edit. False when the
 * label is absent and either the doc entry is absent or removing it would leave an empty list
 * (which `--doc` cannot send) — the `already-absent` no-write case.
 */
function backRefRemovalNeeded(detail: BacklogTaskDetail, label: string, docPath: string): boolean {
  const hadLabel = hasLabel(detail, label);
  const hadDoc = containsCaseInsensitive(detail.documentation, docPath);
  const remainingDocs = removeDoc(detail.documentation, docPath);
  return hadLabel || (hadDoc && remainingDocs.length > 0);
}

/**
 * The desired full `documentation` array after adding `docPath` (SET/REPLACE-safe: preserves every
 * other entry). Matched case-insensitively, like `removeDoc` — an existing entry differing from
 * `docPath` only by case covers it (no duplicate is appended) and is rewritten to `docPath`'s exact
 * casing, so a case-only rename's repair moves the stored doc path to the new id's spelling
 * (OCTX-961).
 */
function addDoc(existing: readonly string[], docPath: string): string[] {
  const lower = docPath.toLowerCase();
  const next: string[] = [];
  let found = false;
  for (const doc of existing) {
    if (doc.toLowerCase() === lower) {
      if (!found) {
        next.push(docPath);
        found = true;
      }
    } else {
      next.push(doc);
    }
  }
  if (!found) next.push(docPath);
  return next;
}

/**
 * The desired full `documentation` array after removing `docPath` (SET/REPLACE-safe: preserves
 * every other entry). Matched case-insensitively — see {@link removeBackRefs}'s `hadDoc` comment
 * for why this is safe.
 */
function removeDoc(existing: readonly string[], docPath: string): string[] {
  return existing.filter((d) => d.toLowerCase() !== docPath.toLowerCase());
}

/**
 * On 0.3 refuse to rewrite a `tasks:`/`decisions:` value that is not a list of strings: writing the
 * list back would convert what the author wrote. Earlier versions are unaffected.
 */
export function assertListWritable(concept: Concept, key: "tasks" | "decisions", profile: Profile): void {
  if (okfCapabilities(profile.okfVersion).optionalFieldProblem !== "warning") return;
  const value = concept.frontmatter[key];
  if (isAbsent(value) || (Array.isArray(value) && value.every((item) => typeof item === "string"))) return;
  const path = repoRelativePath(concept.path);
  // Only text is repeated in the hint: a number's text form may not be what the author wrote.
  const text = listOf(value).filter((item) => typeof item === "string");
  const items = (text.length > 0 ? text : ["<id>"]).map((item) => JSON.stringify(item));
  throw new LoreError(
    "validation",
    `\`${key}\` in ${path} is not a list of strings; nothing was changed`,
    `write it as a list of strings, e.g. \`${key}: [${items.join(", ")}]\`, then run the command again`,
    { path, key },
  );
}

/**
 * Write the concept's `tasks:` frontmatter when it changed, returning whether a write happened.
 * Serializes under the active profile so an already-canonical concept's other frontmatter and body
 * round-trip byte-for-byte and the `tasks:` edit is the only diff (ADR-0011).
 */
export function writeTasksIfChanged(
  docsRoot: string,
  concept: Concept,
  existingTasks: readonly string[],
  nextTasks: readonly string[],
  profile: Profile,
  beforeWrite?: () => void,
): boolean {
  const removeUnsupportedEmptyField =
    nextTasks.length === 0 &&
    Object.hasOwn(concept.frontmatter, "tasks") &&
    !profileTypeDeclaresField(concept.type, "tasks", profile);
  if (sameList(existingTasks, nextTasks) && !removeUnsupportedEmptyField) {
    return false;
  }
  const value = removeUnsupportedEmptyField ? REMOVE : [...nextTasks];
  let bytes: string;
  if (concept.raw !== undefined) {
    const head = editFrontmatter(
      repoRelativePath(concept.path),
      concept.raw.head,
      [{ path: ["tasks"], value }],
      frontmatterCodec(profile.okfVersion),
    );
    bytes = head + concept.raw.body;
  } else {
    const frontmatter = { ...concept.frontmatter };
    if (removeUnsupportedEmptyField) {
      // Recovery for links created before the capability gate existed: once the final legacy link is
      // removed, the unsupported key must disappear too or `validate --strict` remains red forever.
      delete frontmatter.tasks;
    } else {
      frontmatter.tasks = [...nextTasks];
    }
    const updated: Concept = { ...concept, frontmatter };
    bytes = serializeConcept(updated, { profile });
  }
  beforeWrite?.();
  writeFileOverwriting(join(docsRoot, concept.path), bytes, repoRelativePath(concept.path));
  return true;
}

/** Refuse new task coupling when the active profile has no schema contract for `tasks:`. */
/**
 * `lore link <adr> --decision <id…>` (LCLI-670; DEC-192 (2) and (5)): add repository-qualified
 * decision ids to the concept's `decisions:` frontmatter. The write is DOC-SIDE ONLY — a decision has
 * no tracker back-reference — and every stored entry is `<repo>:DEC-N`, with a bare `DEC-N` qualified
 * by {@link resolveDecisionQualifier}'s order.
 */
function runLinkDecisions(
  options: LinkOptions,
  context: {
    concept: Concept;
    conceptBytes: Buffer | undefined;
    decisions: readonly string[];
    repo?: string;
    docsRoot: string;
    profile: Profile;
    lintByPath: ReadonlyMap<string, readonly string[]>;
  },
): number {
  const { concept, conceptBytes, decisions, repo, docsRoot, profile, lintByPath } = context;
  assertDecisionCouplingSupported(concept, profile);
  const qualifier = resolveDecisionQualifier({
    root: options.root,
    repoFlag: repo,
    ...(options.qualifierSpawn === undefined ? {} : { spawn: options.qualifierSpawn }),
  });
  // Deduped case-insensitively BEFORE scoring, the same plain rule this list always had (task ids fold by referenceKey instead)
  // (LCLI-670 review B1): `--decision DEC-9 --decision DEC-9`, and `DEC-9` alongside the already
  // qualified `lore-cli:DEC-9`, are one entry, not two rows both reporting `added`.
  const qualified = dedupeDecisionRefs(decisions.map((raw) => qualifyDecisionRef(raw, qualifier)));
  assertListWritable(concept, "decisions", profile);
  const existing = toRefList(concept.frontmatter.decisions, profile.okfVersion);
  const rows: LinkedDecision[] = qualified.map((decision) => ({
    decision,
    status: containsCaseInsensitive(existing, decision) ? "already-linked" : "added",
  }));
  const next = [...existing, ...rows.filter((row) => row.status === "added").map((row) => row.decision)];
  const changed = writeDecisionsIfChanged(docsRoot, concept, existing, next, profile, () => {
    assertPagesUnchanged(docsRoot, new Map([[concept.path, conceptBytes]]), "link");
    assertPageIsUtf8Text(`${DOCS_DIR}/${concept.path}`, conceptBytes, "link");
  });
  if (changed) {
    flushWrittenConceptLint(lintByPath, concept, options);
  }
  const report: LinkReport = {
    concept: repoRelativePath(concept.path),
    tasks: [],
    decisions: rows,
    changed,
    backlogCommit: { committed: false, files: [] },
  };
  emit(reportRenderable("link.result", report, renderDecisionReport), options.output, options.stdout);
  return EXIT_OK;
}

/** The plain/pretty rendering of a decision link's `link.result`. */
function renderDecisionReport(data: LinkReport): string {
  const lines = (data.decisions ?? []).map((row) => `${row.decision}: decisions: ${row.status}`);
  lines.push(`${data.concept}: ${data.changed ? "updated" : "unchanged"}`);
  return lines.join("\n");
}

/** Write the concept's `decisions:` list when it changes; returns whether the file was written. */
export function writeDecisionsIfChanged(
  docsRoot: string,
  concept: Concept,
  existing: readonly string[],
  next: readonly string[],
  profile: Profile,
  beforeWrite?: () => void,
): boolean {
  if (sameList(existing, next)) {
    return false;
  }
  let bytes: string;
  if (concept.raw !== undefined) {
    const head = editFrontmatter(
      repoRelativePath(concept.path),
      concept.raw.head,
      [{ path: ["decisions"], value: [...next] }],
      frontmatterCodec(profile.okfVersion),
    );
    bytes = head + concept.raw.body;
  } else {
    const updated: Concept = { ...concept, frontmatter: { ...concept.frontmatter, decisions: [...next] } };
    bytes = serializeConcept(updated, { profile });
  }
  beforeWrite?.();
  writeFileOverwriting(join(docsRoot, concept.path), bytes, repoRelativePath(concept.path));
  return true;
}

/** Refuse a decision link when the active profile has no schema contract for `decisions:`. */
function assertDecisionCouplingSupported(concept: Concept, profile: Profile): void {
  if (profileTypeDeclaresField(concept.type, "decisions", profile)) {
    return;
  }
  throw new LoreError(
    "validation",
    `cannot link a decision to ${concept.id}: type ${JSON.stringify(concept.type)} does not declare a \`decisions\` field in the active profile`,
    "link the decision to a concept type whose profile schema declares `decisions` (the built-in ADR type), or update the active profile before retrying",
    { id: concept.id, path: repoRelativePath(concept.path), type: concept.type, field: "decisions" },
  );
}

function assertTaskCouplingSupported(concept: Concept, profile: Profile): void {
  if (profileTypeDeclaresField(concept.type, "tasks", profile)) {
    return;
  }
  throw new LoreError(
    "validation",
    `cannot link tasks to ${concept.id}: type ${JSON.stringify(concept.type)} does not declare a \`tasks\` field in the active profile`,
    "link the task to a concept type whose profile schema declares `tasks` (the built-in Story type), or update the active profile before retrying",
    { id: concept.id, path: repoRelativePath(concept.path), type: concept.type, field: "tasks" },
  );
}

/** Whether two string lists carry the same elements in the same order. */
function sameList(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

// ── Argument parsing ───────────────────────────────────────────────────────────

/**
 * Parse `link`/`unlink`'s tokens into `<id> <taskId…>` and `--no-back-ref`, via the shared
 * {@link parseCommandArgs} parser (mirrors `commands/rename.ts`/`commands/supersede.ts`'s
 * parsers). Positional arity is validated here since it differs per command (a variadic task-id
 * tail, not a fixed count).
 */
function parseLinkArgs(args: readonly string[], command: "link" | "unlink"): LinkArgs {
  const parsed = parseCommandArgs(args, command);
  const { positionals, flags } = parsed;

  const id = positionals[0];
  if (id === undefined) {
    throw usage(
      `\`${inStartedName("opum-context")} ${command}\` needs a concept id`,
      `run \`${inStartedName("opum-context")} ${command} <id> <taskId…>\``,
    );
  }
  const taskIds = positionals.slice(1);
  const decisions = optionValues(parsed, "decision");
  const repo = singleOptionValue(parsed, "repo");
  const noBackRef = flags.has("no-back-ref");
  const allowMissing = flags.has("allow-missing");
  // LCLI-670 (DEC-192 (2)): `--decision` is the OTHER arm of the same command, not a companion to a
  // task link. The two write different fields and only one of them has a tracker back-reference, so
  // mixing them is refused rather than silently half-applied.
  if (taskIds.length > 0 && decisions.length > 0) {
    throw usage(
      `\`${inStartedName("opum-context")} ${command}\` cannot mix task ids and --decision`,
      "pass task ids OR --decision ids, not both",
    );
  }
  if (taskIds.length === 0 && decisions.length === 0) {
    throw usage(
      `\`${inStartedName("opum-context")} ${command}\` needs at least one task id or --decision id`,
      `pass one or more ids, e.g. \`${inStartedName("opum-context")} ${command} ${id} task-42\` or \`${inStartedName("opum-context")} link ${id} --decision DEC-187\``,
    );
  }
  if (repo !== undefined && repo.trim() === "") {
    throw usage("--repo needs a value", "pass a repository NAME, e.g. --repo lore-cli");
  }
  if (repo !== undefined && decisions.length === 0) {
    throw usage("--repo requires --decision", "name the decision ids with --decision, or drop --repo");
  }
  if (noBackRef && decisions.length > 0) {
    throw usage("--no-back-ref is not available with --decision", "a decision link writes the document only");
  }
  // NOTE: there is deliberately NO `--decision`-with-unlink refusal here. `unlink` does not declare
  // the flag, so the argument parser rejects it before this function is reached, and a branch here
  // would be unreachable code (LCLI-670 review N3).
  return {
    id,
    taskIds,
    decisions,
    ...(repo === undefined ? {} : { repo }),
    noBackRef,
    allowMissing,
  };
}

// ── Output ─────────────────────────────────────────────────────────────────────

/** Build a `Renderable` for a link/unlink report — pretty and plain share a layout (no color; no severities). */
function reportRenderable<T>(kind: string, data: T, render: (data: T) => string): Renderable<T> {
  return { kind, data, pretty: render, plain: render };
}

/** The shape {@link renderTaskReport} needs — both {@link LinkReport} and {@link UnlinkReport} satisfy it structurally. */
interface TaskReportLike {
  readonly concept: string;
  readonly changed: boolean;
  readonly backlogCommit: BacklogCommitResult;
  readonly tasks: readonly {
    readonly task: string;
    readonly status: string;
    readonly backRef: string;
    readonly error?: string;
  }[];
}

/**
 * One line per task's doc-side + back-ref outcome (with its error, if any), the concept-write
 * line, then the `backlog/` commit line if one was made. Shared by `link` and `unlink` — the two
 * reports render identically. Both halves of each task line are named explicitly (`tasks:` for
 * the concept's own frontmatter list, `back-ref` for the Backlog `doc:<conceptId>` label/`--doc`
 * side) rather than the old bare `(doc)` qualifier, which read as unexplained shorthand without
 * already knowing the `doc:` label convention (LORE-259).
 */
function renderTaskReport(data: TaskReportLike): string {
  const lines = data.tasks.map((t) => {
    const suffix = t.error !== undefined ? ` (${t.error})` : "";
    return `${t.task}: tasks: ${t.status}, back-ref: ${t.backRef}${suffix}`;
  });
  lines.push(`${data.concept}: ${data.changed ? "updated" : "unchanged"}`);
  const commitLine = renderBacklogCommitLine(data.backlogCommit);
  if (commitLine !== undefined) {
    lines.push(commitLine);
  }
  return lines.join("\n");
}

/**
 * The first outcome that failed because of a missing/invalid Quest actor declaration (LCLI-459),
 * or `undefined` if every failure was genuine per-task drift. `resolveActor()`'s rejection is
 * identical for every task in the batch — it depends only on the caller's global actor/env
 * context, never on which task is being edited — so `runLink`/`runUnlink` re-throw this directly
 * instead of folding it into {@link backRefFailure}'s generic `drift` wrapper: a caller
 * pattern-matching on `error_type` sees `validation` for this class of failure, the same shape
 * `lore init --migrate-backlog`'s Quest apply/rollback already had.
 */
function actorContextFailure(outcomes: readonly PromiseSettledResult<unknown>[]): LoreError | undefined {
  for (const outcome of outcomes) {
    if (outcome.status === "rejected" && isQuestActorContextFailure(outcome.reason)) {
      return outcome.reason as LoreError;
    }
  }
  return undefined;
}

/**
 * Build the `drift` {@link LoreError} `runLink`/`runUnlink` throw instead of emitting a
 * success-shaped stdout envelope when any per-task back-reference edit or the `backlog/` commit
 * failed (LORE-58). The doc-side write and any successful back-reference edits already happened
 * and are never undone — only how the *outcome* is reported changes: routed through the standard
 * `--json` `ErrorEnvelope` on stderr (cli-contract §5.2) with empty stdout, uniformly with every
 * other `lore` command's nonzero exit, instead of a partial-failure envelope on stdout. `input`
 * carries the same per-task detail the old stdout report did (`concept`/`changed`/`tasks`/
 * `backlogCommit`), so a caller loses no diagnostic granularity, just its location. Never called
 * when {@link actorContextFailure} found a match — that error is re-thrown directly instead.
 */
function backRefFailure(kind: "link" | "unlink", report: TaskReportLike): LoreError {
  const failedTasks = report.tasks.filter((t) => t.backRef === "failed");
  const commitFailed = report.backlogCommit.error !== undefined;
  const summary = [
    failedTasks.length > 0 ? `${failedTasks.length} of ${report.tasks.length} task back-reference edit(s)` : undefined,
    commitFailed ? "the backlog/ commit" : undefined,
  ]
    .filter((part): part is string => part !== undefined)
    .join(" and ");
  const reasons = failedTasks.map((t) => `${t.task}: ${t.error ?? "unknown error"}`);
  if (commitFailed) {
    reasons.push(`backlog/ commit: ${report.backlogCommit.error}`);
  }
  return new LoreError(
    "drift",
    `\`${inStartedName("opum-context")} ${kind}\`: ${summary} failed`,
    `${reasons.join("; ")} — re-run \`${inStartedName("opum-context")} ${kind}\` with the same arguments to retry the failure(s)`,
    { concept: report.concept, changed: report.changed, tasks: report.tasks, backlogCommit: report.backlogCommit },
  );
}

/**
 * Run `fn` over `items` one at a time — never concurrently — collecting each result as a
 * {@link PromiseSettledResult}, exactly like `Promise.allSettled` would, but serialized: ADR-0012
 * §5 is a locked decision that `lore` does not run concurrent mutating Backlog commands within one
 * invocation. A failure on one item is still caught and does not stop the rest from running (the
 * per-task independence the round-1 fix established); only the *concurrency* is removed.
 */
async function runSequentially<T>(
  items: readonly string[],
  fn: (item: string) => Promise<T>,
): Promise<PromiseSettledResult<T>[]> {
  const results: PromiseSettledResult<T>[] = [];
  for (const item of items) {
    try {
      results.push({ status: "fulfilled", value: await fn(item) });
    } catch (reason) {
      results.push({ status: "rejected", reason });
    }
  }
  return results;
}

/** A one-line message for a rejected `editTask` call, for the report's `error` field. */
function describeError(reason: unknown): string {
  return reason instanceof Error ? reason.message : String(reason);
}
