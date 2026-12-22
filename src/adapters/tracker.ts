/** Backend-neutral tracker contract and construction seam. */

import { realpathSync } from "node:fs";
import { parse, resolve, sep } from "node:path";
import {
  CONFIG_REL_PATH,
  type JiraTrackerConfig,
  loadConfig,
  type TrackerBackend,
  type TrackerConfig,
} from "../config";
import { resolveTrackerBinary, startedName, tasksName, tasksRunAdvice } from "../core/command-name";
import type { StatusFlowHints } from "../core/reconcile";
import { LoreError } from "../errors";
import { resolveTrackerSelection } from "../tracker-selection";
import {
  type BacklogTask,
  type BacklogTaskDetail,
  bunBacklogSpawn,
  type CreateTaskInput,
  createBacklogAdapter,
  type EditTaskPatch,
  type ListTasksOptions,
} from "./backlog";
import { dataPath } from "./data-directory";
import { createJiraAdapter, type JiraAdapterOptions } from "./jira";
import { createQuestAdapter, type QuestAdapterOptions } from "./quest";
import { resolveQuestDataDirectory } from "./quest-data-directory";

/** The minimum capability shape commands consume after a backend-specific fail-loud probe. */
export interface TrackerCapability {
  readonly version: string;
  /** Optional backend-specific machine contract version (Backlog.md exposes its JSON schema). */
  readonly schemaVersion?: number;
}

/**
 * The four fields the `lore:tasks` managed rollup renders for a linked task (LCLI-791).
 * `file` is the task record's repo-relative path, or null when the backend reports none.
 */
export interface TaskRollupRow {
  readonly id: string;
  readonly title: string;
  readonly status: string;
  readonly file: string | null;
}

/**
 * A rollup read, queryable by the id a concept links. `lookup` resolves a canonical id or an alias
 * (as `viewTask` does), returns `undefined` for an id the tracker does not hold, and throws what
 * `viewTask` would throw for an id it refuses or a record it cannot parse. Only the looked-up
 * records are validated, so one malformed record that nothing links does not fail the rollup.
 */
export interface TaskRollupIndex {
  lookup(id: string): TaskRollupRow | undefined;
}

/**
 * The behavior every tracker backend must provide.
 *
 * Implementations fail loud on capability and transport errors. Callers preserve bounded
 * concurrency around per-task fan-out and verify that a viewed task's returned id matches the id
 * requested; those safeguards remain obligations of this interface even though they live above it.
 *
 * Repository persistence is deliberately NOT part of this data contract (LCLI-333.1): whether a
 * command run commits anything to this repository's git tree — and what domain it may commit — is
 * owned by `tracker-persistence.ts`, keyed off the same single
 * `resolveTrackerSelection`/`resolveSelectedBackend` decision that constructed this adapter. Do
 * not re-add a per-adapter commit seam here.
 */
export interface TrackerAdapter {
  /**
   * This adapter's own identity, stamped onto every projection task record as
   * `sourceAdapterVersion` so a consumer can tell WHICH backend produced a record (LCLI-494).
   *
   * A **synchronous property, not a method**, on purpose: it is read while building a projection
   * from an already-fetched task list, where there is no I/O to await and no failure to handle.
   * Being part of this interface is the point — a new backend cannot be added without supplying
   * one, which is what stops the value drifting back to a literal at the projection site. It was
   * one before: every record claimed `backlog-json/1` regardless of the backend that produced it,
   * so a Quest-backed export stated a wrong answer rather than omitting one.
   *
   * The `<backend>-<transport>/<n>` shape names the ADAPTER CONTRACT, not the backend's own
   * version: `backlog-json/1` is "the Backlog.md adapter reading `--json`, first contract". Bump the
   * trailing integer when the records this adapter produces change shape, not when the tool behind
   * it releases.
   */
  readonly sourceAdapterVersion: string;
  /**
   * The reader-facing hints lore's status-flow errors carry for THIS backend (LCLI-503) — where
   * its {@link statusFlow} actually comes from and how to change it.
   *
   * A synchronous property for the same reason as {@link sourceAdapterVersion}, and added for the
   * same defect: the three throws in `core/reconcile.ts` named `backlog/config.yml` as a literal,
   * so a Quest-backed workspace was told to edit a file it does not have. Being on this interface
   * is what stops the literal coming back — a new backend cannot be added without saying where its
   * own flow lives.
   */
  readonly statusFlowHints: StatusFlowHints;
  /** Validate that the configured backend is reachable and supports the required operations. */
  probe(): Promise<TrackerCapability>;
  /** Return the backend/project's ordered workflow statuses without performing task I/O. */
  statusFlow(): Promise<readonly string[]>;
  /**
   * A non-terminal "paused"/side status this backend excludes from {@link statusFlow}'s ladder by
   * design (Quest 0.4.0's `Blocked`, LCLI-455), or `undefined` when the backend has none — never a
   * signal that no task is currently paused, only that this ladder alone classifies every status
   * the backend can report. Optional: a backend with no such concept (Backlog, Jira) omits it
   * entirely rather than implementing it as an always-`undefined` no-op.
   */
  pausedStatus?(): Promise<string | undefined>;
  /**
   * The backend's explicit terminal ("done") statuses (LCLI-633): the set whose members classify a
   * task as terminal in {@link core/reconcile.ts}'s rollup, superseding positional last-entry
   * terminality whenever the backend supplies it. Quest derives it from `quest task status-flow`'s
   * `terminalStatuses` plus its optional `closedStatus` (quest-cli QCLI-331's second terminal
   * status, detected by key PRESENCE, never by a version comparison). A member need not appear in
   * {@link statusFlow}'s ladder at all — `closedStatus` deliberately lives beside it, which is the
   * whole point of the explicit set. Optional: a backend with no explicit terminal set (Backlog,
   * Jira) omits the method entirely, and reconciliation keeps the positional "last status-flow
   * entry is terminal" contract it has always had — same shape as {@link pausedStatus}.
   */
  terminalStatuses?(): Promise<readonly string[]>;
  /**
   * Throw the error a write would throw when that error is caller configuration rather than a
   * per-task failure, so a command can refuse BEFORE it writes anything of its own (LCLI-582).
   * Quest implements it as its actor-declaration check: a missing `OPUM_CONTEXT_QUEST_ACTOR` fails every
   * write identically, so `lore link` used to write the concept's `tasks:` and only then learn that
   * no back-reference edit could land. Synchronous on purpose — it spawns nothing and writes nothing,
   * and asks only what the adapter already knows. Optional: a backend whose writes need no such
   * declaration omits it.
   */
  assertWriteReady?(): void;
  /**
   * Every task's rollup fields from ONE backend read, for `lore check` and `lore sync` (LCLI-791,
   * DEC-282 item 1). Optional: a backend without it is read with one `viewTask` per linked task.
   * An implementation may cache across runs, but only under a key that changes when the data does.
   */
  taskRollup?(): Promise<TaskRollupIndex>;
  listTasks(opts?: ListTasksOptions): Promise<BacklogTask[]>;
  viewTask(id: string): Promise<BacklogTaskDetail | null>;
  searchByLabel(label: string): Promise<BacklogTask[]>;
  searchTasks(query: string): Promise<BacklogTask[]>;
  createTask(input: CreateTaskInput): Promise<string>;
  editTask(id: string, patch: EditTaskPatch): Promise<void>;
}

/** Backends currently constructible by production code. */
export type { TrackerBackend } from "../config";

/** Resolved tracker selection and backend-specific configuration accepted by the factory. */
export interface TrackerAdapterConfig {
  readonly backend?: TrackerBackend;
  readonly jira?: JiraTrackerConfig;
}

/** Injectable backend construction seams; production callers normally omit this. */
export interface TrackerAdapterOptions {
  readonly jira?: JiraAdapterOptions;
  readonly quest?: QuestAdapterOptions;
}

/** Load the repository's resolved tracker selection and construct that backend. */
export function createConfiguredTrackerAdapter(root: string, options: TrackerAdapterOptions = {}): TrackerAdapter {
  const selection = resolveTrackerSelection(root);
  if (selection.source === "legacy-backlog") {
    const found = resolveTrackerBinary() ?? null;
    const then = `then \`${startedName()} init --tracker quest --migrate-backlog\`; or pin Backlog with \`${startedName()} init --tracker backlog\``;
    throw new LoreError(
      "validation",
      "this bundle has Backlog tasks but no explicit tracker backend",
      `run \`${tasksName(found)} init\`, ${then}`,
      { backend: selection.backend, source: selection.source },
      `${tasksRunAdvice("init", found)}, ${then}`,
    );
  }
  const config: TrackerConfig = loadConfig({ root }).tracker;
  if (config.backend === "none") {
    throw new LoreError(
      "validation",
      "this bundle has issue-tracker coupling disabled",
      `select a tracker with \`${startedName()} init --tracker quest\`, \`${startedName()} init --tracker backlog\`, or \`${startedName()} init --tracker jira\``,
      { backend: "none" },
    );
  }
  return createTrackerAdapter(root, { ...config, backend: selection.backend }, options);
}

/**
 * List every task the configured tracker holds, or an empty list when the backend is explicitly
 * `"none"` (LCLI-435) — a docs-only bundle genuinely has no tasks to represent, which is not the
 * same fact as the issue-tracker-coupling-disabled error a real read/write against that backend
 * would throw. For a read-only projection (`lore export`, the Ladybug indexed source builder),
 * that distinction matters: `lore validate --strict` already accepts a tracker-none bundle, so its
 * export/index should too, while any genuine tracker write still rejects disabled coupling exactly
 * as before (`defaultAdapter`/`createConfiguredTrackerAdapter`, unchanged).
 *
 * An ambiguous legacy-Backlog bundle (`resolveTrackerSelection`'s `"legacy-backlog"` source) is
 * NOT short-circuited here — that is a real configuration ambiguity, not "no tracker", so it still
 * throws via `createConfiguredTrackerAdapter`'s own check. Only an *explicit* `"none"` selection
 * short-circuits.
 */
export async function listTasksOrEmpty(
  root: string,
  adapterOverride?: TrackerAdapter,
): Promise<readonly BacklogTask[]> {
  return (await listTasksWithSource(root, adapterOverride)).tasks;
}

/**
 * How much of the configured tracker's task list this read actually obtained (OCTX-960).
 *
 * - `complete`: the tracker answered (including a configured tracker with no records), or no tracker
 *   backend is selected at all.
 * - `not-configured`: the backend is Opum Tasks but this repository has no task folder yet
 *   (`.opum/tasks/` and `.quest/` are both absent), so Context genuinely has no tasks.
 * - `unavailable`: a task folder exists but the tracker could not be read (not installed, wrong
 *   version, broken output). Reading commands continue without tasks and must warn with `reason`;
 *   caches and snapshots must not treat the result as complete.
 */
export type TaskReadState =
  | { readonly status: "complete" }
  | { readonly status: "not-configured" }
  | { readonly status: "unavailable"; readonly reason: string };

/** The identity folded into projection fingerprints and control manifests. */
export function taskReadFingerprint(taskRead: TaskReadState | undefined): string {
  if (taskRead === undefined || taskRead.status === "complete") return "complete";
  if (taskRead.status === "not-configured") return "not-configured";
  return `unavailable:${taskRead.reason}`;
}

/** Inverse of {@link taskReadFingerprint}, for rebuilding a source from a control manifest. */
export function taskReadFromFingerprint(value: string): TaskReadState {
  if (value === "complete") return { status: "complete" };
  if (value === "not-configured") return { status: "not-configured" };
  if (value.startsWith("unavailable:")) return { status: "unavailable", reason: value.slice("unavailable:".length) };
  return { status: "complete" };
}

/** A task list together with the identity of the adapter that produced it. */
export interface TrackerTaskListing {
  readonly tasks: readonly BacklogTask[];
  /**
   * The producing adapter's {@link TrackerAdapter.sourceAdapterVersion}, or `null` when no tracker
   * backend is selected — in which case {@link tasks} is necessarily empty, so there is no record
   * for the identity to stamp. The two travel together precisely so a caller cannot obtain the
   * tasks without also obtaining where they came from (LCLI-494).
   */
  readonly sourceAdapterVersion: string | null;
  /** Whether the tracker answered, this repository has no task workspace yet, or the read failed. */
  readonly taskRead: TaskReadState;
}

/**
 * The reason a failed task read reports, preferring the tracker's own diagnostic text. It is kept in
 * snapshots, snapshot keys and explorer pages, so paths under `root` are written relative to it.
 */
function taskReadFailureReason(cause: unknown, root: string): string {
  const message = cause instanceof Error && cause.message.trim() !== "" ? cause.message : String(cause);
  if (message.trim() === "") return "unknown tracker failure";
  return repositoryRelative(message, root);
}

function repositoryRelative(message: string, root: string): string {
  const absolute = resolve(root);
  if (absolute === parse(absolute).root) return message;
  let real = absolute;
  try {
    real = realpathSync(absolute);
  } catch {
    // The spelling we were given is then the only one to remove.
  }
  // Longest first: one spelling can contain the other (macOS /private/var and /var).
  const spellings = [...new Set([real, absolute])].sort((a, b) => b.length - a.length);
  return spellings.reduce((text, path) => text.replaceAll(`${path}${sep}`, "").replaceAll(path, "."), message);
}

/**
 * {@link listTasksOrEmpty}, additionally returning the producing adapter's identity.
 *
 * Every projection caller uses this rather than the tasks alone. The provenance of a task record
 * has to be sourced from the same place as the record, or it becomes a guess made at the far end —
 * which is what it was: a literal `"backlog-json/1"` written at the projection site regardless of
 * the backend that had actually run.
 *
 * For the Opum Tasks backend, a repository with no task folder at all is Context alone: no adapter
 * is constructed and `not-configured` is returned without spawning anything (OCTX-960). When a task
 * folder exists but the tracker fails, the read degrades to an empty list carrying the tracker's own
 * reason instead of failing the reading command; the warning and cache/snapshot consequences live
 * with the callers. Every other backend keeps its existing fail-loud behavior.
 */
export async function listTasksWithSource(root: string, adapterOverride?: TrackerAdapter): Promise<TrackerTaskListing> {
  if (adapterOverride !== undefined) {
    return {
      tasks: await adapterOverride.listTasks(),
      sourceAdapterVersion: adapterOverride.sourceAdapterVersion,
      taskRead: { status: "complete" },
    };
  }
  const selection = resolveTrackerSelection(root);
  if (selection.source === "explicit" && selection.backend === "none") {
    return { tasks: [], sourceAdapterVersion: null, taskRead: { status: "complete" } };
  }
  if (selection.backend === "quest") {
    // A data-directory probe failure (EACCES, EIO) is not "absent": fall through so the adapter's
    // own readiness gate turns it into its classified refusal, which the catch below degrades with.
    let kind: ReturnType<typeof resolveQuestDataDirectory> | undefined;
    try {
      kind = resolveQuestDataDirectory(root);
    } catch {
      kind = undefined;
    }
    if (kind === "none") {
      return { tasks: [], sourceAdapterVersion: null, taskRead: { status: "not-configured" } };
    }
    const adapter = createConfiguredTrackerAdapter(root);
    try {
      const tasks = await adapter.listTasks();
      return { tasks, sourceAdapterVersion: adapter.sourceAdapterVersion, taskRead: { status: "complete" } };
    } catch (cause) {
      return {
        tasks: [],
        sourceAdapterVersion: null,
        taskRead: { status: "unavailable", reason: taskReadFailureReason(cause, root) },
      };
    }
  }
  const adapter = createConfiguredTrackerAdapter(root);
  return {
    tasks: await adapter.listTasks(),
    sourceAdapterVersion: adapter.sourceAdapterVersion,
    taskRead: { status: "complete" },
  };
}

/** Construct one selected tracker; configured production callers use `createConfiguredTrackerAdapter`. */
export function createTrackerAdapter(
  root: string,
  config: TrackerAdapterConfig = {},
  options: TrackerAdapterOptions = {},
): TrackerAdapter {
  const backend: unknown = config.backend ?? "quest";
  if (backend === "quest") {
    return createQuestAdapter(root, options.quest);
  }
  if (backend === "backlog") {
    return createBacklogAdapter(bunBacklogSpawn(undefined, root), root);
  }
  if (backend === "jira") {
    if (config.jira === undefined) {
      throw new LoreError(
        "validation",
        "tracker.jira configuration is required when the tracker backend is jira",
        `configure [tracker.jira] in ${dataPath(root, CONFIG_REL_PATH)} and run \`jira init --yes\``,
        { backend },
      );
    }
    return createJiraAdapter(root, config.jira, options.jira);
  }
  if (backend === "none") {
    throw new LoreError(
      "validation",
      "this bundle has issue-tracker coupling disabled",
      `select a tracker with \`${startedName()} init --tracker quest\`, \`${startedName()} init --tracker backlog\`, or \`${startedName()} init --tracker jira\``,
      { backend },
    );
  }
  throw new LoreError(
    "validation",
    `unsupported tracker backend ${JSON.stringify(backend)}`,
    'use "quest", "backlog", "jira", or "none"',
    { backend },
  );
}
