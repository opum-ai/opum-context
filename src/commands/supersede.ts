/**
 * commands/supersede.ts — `lore supersede <oldId> <newId> [--rewrite-links] [--dry-run]`.
 *
 * The thin, side-effecting layer that records a supersession relationship between two existing
 * concepts (cli-surface §supersede, the third of LORE-35's refactoring commands; LORE-35 AC: the
 * supersede half). Unlike {@link runRename}, it **preserves the old file** as history — nothing
 * moves or is deleted — and only edits frontmatter:
 *
 * - on the **old** concept: `superseded_by: <newId>` plus the lifecycle marker — `status:
 *   deprecated` on every OKF version since DEC-192, or the value the active profile's lifecycle
 *   enum uses for a superseded document when it does not contain `deprecated` (DEC-192 (4)/(6),
 *   LCLI-723; see {@link resolveSupersededStatus});
 * - on the **new** concept: `supersedes: <oldId>`, **appended** to any existing entry (a concept may
 *   supersede several) rather than clobbering it.
 *
 * Both writes go through {@link serializeConcept} under the bundle's effective versioned profile,
 * so the lifecycle value is validated before writing,
 * in canonical key order with the frozen YAML config, so an already-canonical concept's other
 * frontmatter and its whole body round-trip byte-for-byte and the wiring is the only diff (ADR-0011).
 *
 * With `--rewrite-links` it additionally repoints **inbound body links** to the successor via the
 * shared pure {@link rewriteInbound} engine in place-only (`move:false`) mode, with two restrictions
 * that distinguish supersede from rename (whose machinery it reuses):
 *
 * - `rewriteFrontmatterRefs:false` — because the old file is **preserved**, a third party's
 *   `supersedes`/`superseded_by`/`specs` ref to it remains a true historical record; repointing it
 *   would fabricate a relationship that never happened. Only navigational body links are redirected.
 * - `exclude` the two **principals** and the machine-owned `index.md`/`log.md` hubs — the old doc's
 *   own (historical) body links and the new doc's legitimate links *to* its predecessor must stay
 *   intact (else the successor links to itself), and a generated hub is never hand-rewritten (its
 *   file listing is unchanged, since supersede moves nothing).
 *
 * Every retargeted link is still repointed to the successor — but when its visible text still names
 * the OLD id (e.g. `[ADR-0005](…)`, now pointing at ADR-0006 — a supersession doc frequently cites
 * its predecessor by name to explain the change), that would silently leave the prose and the link
 * disagreeing. The engine flags each such {@link LinkTextMismatch} in the plan; this command renders
 * one stderr `warning:` line per mismatch via {@link renderLinkTextMismatchWarning} (LORE-262) — the
 * retarget and the exit code are unaffected, so this is purely advisory.
 *
 * Validation lives here, because the engine's `move:false` path checks only that `oldId` exists (its
 * conflict guard is move-only): both ids must name concepts (`not_found`, exit 3); neither may be a
 * reserved hub name (`usage`, exit 2); and the old concept must not already be superseded —
 * the legacy `status: superseded` marker (any case) **or** an already-recorded `superseded_by` —
 * which would otherwise
 * be silently overwritten (`conflict`, exit 5). All file I/O is here
 * ({@link writeManyAtomicOrRollback}, overwrite in place with cross-file rollback); every
 * link/ref judgement stays pure in `core/rewrite.ts`.
 */

import { join, posix } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { assertWorkspaceWritable, dataPath } from "../adapters/data-directory";
import { conceptNotInBundle, loadBundle, resolveRef, UNREADABLE_DIRECTORY_WARNING } from "../core/bundle";
import { inStartedName } from "../core/command-name";
import { type Concept, frontmatterCodec, idFromPath, parseConcept, serializeConcept } from "../core/concept";
import { type EditCodec, editFrontmatter, type FrontmatterEdit } from "../core/frontmatter-edit";
import { type BundleState, okfCapabilities } from "../core/okf-version";
import {
  BUILTIN_LIFECYCLE_STATUS,
  loadProfile,
  PROFILE_REL_PATH,
  type Profile,
  profileForBundle,
} from "../core/profile";
import { renderLinkTextMismatchWarning, rewriteInbound, rootPath } from "../core/rewrite";
import { DOCS_DIR, RESERVED_STEMS } from "../core/scaffold";
import { canonicalType } from "../core/schema";
import { EXIT_OK, LoreError, readBytesIfPresent, WarningCollector, type Writer } from "../errors";
import { emit, type OutputContext, type Renderable } from "../output";
import { assertNotReservedStem, parseCommandArgs, usage } from "./args";
import {
  type AtomicRollbackWrite,
  assertFileWritable,
  assertNoSymlinkInAnyPath,
  writeManyAtomicOrRollback,
} from "./fswrite";
import { assertWriterSeesCheckVersion } from "./writer-version";

// DEC-192 (LCLI-669) retired the legacy OKF 0.1 `status` value "superseded" this command used to
// write: it was never a legal lifecycle value, `lore supersede` writes the effective enum's
// superseded value on both versions (DEC-192 (4)/(6), LCLI-723), and nothing reads the old spelling.
// A document still carrying it fails validation
// (exit 6); the CHANGELOG names the one-line fix.

/** Options for {@link runSupersede}; `root` and the streams are injectable for tests. */
export interface SupersedeOptions {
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
  /** Test/CI bundle-state override; production resolves it from the bundle-root index. */
  readonly bundleState?: BundleState;
}

/** The parsed form of `lore supersede`'s arguments. */
interface SupersedeArgs {
  /** The concept id (or path) being superseded. */
  oldId: string;
  /** The successor concept id (or path). */
  newId: string;
  /** `--rewrite-links`: also repoint inbound body links to the successor. */
  rewriteLinks: boolean;
  /** `--dry-run`: report what would change, write nothing. */
  dryRun: boolean;
}

/** One written file, for the report. */
interface ChangedFile {
  /** Repo-relative POSIX path of the written file. */
  readonly path: string;
}

/** The `supersede.result` payload: the wired relationship and every file written. */
export interface SupersedeReport {
  /** The superseded concept's repo-relative path. */
  readonly old: string;
  /** The successor concept's repo-relative path. */
  readonly new: string;
  /** Every file written (the principals that changed, plus any repointed inbound files), ascending. */
  readonly files: readonly ChangedFile[];
  /** How many files changed (== `files.length`). */
  readonly filesChanged: number;
  /** Whether any inbound body link was actually repointed (not merely whether `--rewrite-links` was passed). */
  readonly rewroteLinks: boolean;
  /** Whether this was a `--dry-run` (nothing was written). */
  readonly dryRun: boolean;
}

/**
 * Run `lore supersede`: parse the arguments, load the bundle and active profile, validate both
 * concepts exist and the old one is not already superseded, wire the supersession frontmatter both
 * ways, optionally repoint inbound body links to the successor, write the changed files (unless
 * `--dry-run`), emit the `supersede.result`, and return `0`. A bad flag / self-supersede / reserved
 * id throws a `usage` {@link LoreError} (exit `2`); a missing id a `not_found` (exit `3`); an
 * already-superseded old id a `conflict` (exit `5`).
 */
export function runSupersede(options: SupersedeOptions): number {
  const parsed = parseSupersedeArgs(options.args);
  const oldId = idFromPath(parsed.oldId);
  const newId = idFromPath(parsed.newId);
  if (oldId === newId) {
    throw new LoreError("usage", "a concept cannot supersede itself", "pass a different successor id", {
      id: oldId,
    });
  }
  assertNotReservedStem(oldId, "supersede");
  assertNotReservedStem(newId, "supersede");
  // OCTX-833: the first workspace access, after this command's own argument validation, so a
  // malformed `lore supersede` exits 2 (usage) even on a repository the guard would refuse.
  assertWorkspaceWritable(options.root, "supersede", options.args);

  const docsRoot = join(options.root, DOCS_DIR);
  if (!parsed.dryRun && options.bundleState === undefined) assertWriterSeesCheckVersion(docsRoot);
  const advisories = new WarningCollector();
  const producerProfile = loadProfile({ root: options.root });
  const lintByPath = new Map<string, readonly string[]>();
  const graph = loadBundle(docsRoot, {
    warnings: advisories,
    frontmatterLintByPath: lintByPath,
    profile: producerProfile,
    ...(options.bundleState !== undefined ? { state: options.bundleState } : {}),
  });
  const profile = profileForBundle(producerProfile, graph.state);
  // Flushed immediately (not at the end, as this command previously did) so a skipped-directory
  // warning naming the exact path/reason survives on the fail-loud `--rewrite-links` path below it
  // feeds (LORE-82), mirroring how `context.ts`/`graph.ts` flush before a load-warning-explained
  // not_found throw.
  advisories.flush({ color: options.output.color, stderr: options.stderr });

  // The command owns all validation: the engine's `move:false` path checks only that `oldId` exists.
  const oldConcept = graph.concepts.get(oldId);
  if (oldConcept === undefined) {
    throw conceptNotInBundle(oldId);
  }
  const newConcept = graph.concepts.get(newId);
  if (newConcept === undefined) {
    throw conceptNotInBundle(newId);
  }
  assertNotAlreadySuperseded(oldConcept, okfCapabilities(graph.state.okfVersion).pathFields === "okf-paths");

  // Optionally repoint inbound body links to the successor. The principals and the machine-owned
  // hubs are excluded (the engine never even parses them), and frontmatter refs are left intact —
  // the old file is preserved, so a ref to it is valid history, not a dead pointer.
  const writes = new Map<string, string>();
  let rewroteLinks = false;
  if (parsed.rewriteLinks) {
    // rewriteInbound can only repoint the inbound links it can SEE — a directory `loadBundle` had
    // to skip (unreadable) may hide a concept that links to `oldId`, so committing this rewrite
    // would silently report success while leaving that concept's link stale/broken. Refuse rather
    // than guess: the graph is not the complete bundle, so no rewrite over it is safe to commit
    // (LORE-82). Gated on `--rewrite-links` specifically — without it, supersede only edits the two
    // principals' own frontmatter, which has no dependency on the rest of the bundle being visible.
    if (advisories.has(UNREADABLE_DIRECTORY_WARNING)) {
      throw new LoreError(
        "validation",
        "the bundle graph is incomplete: an unreadable directory was skipped while loading it",
        "fix filesystem permissions on the directory named in the warning above and retry — --rewrite-links cannot safely repoint inbound links without a complete view of the bundle",
        { docsRoot },
      );
    }
    const plan = rewriteInbound(graph, oldId, newId, {
      move: false,
      rewriteFrontmatterRefs: false,
      exclude: excludedFromRewrite(graph, oldConcept.path, newConcept.path),
      profile,
    });
    for (const w of plan.writes) {
      writes.set(w.path, w.bytes);
    }
    rewroteLinks = writes.size > 0;

    // Every retargeted inbound link is still repointed exactly as before (LORE-262 AC#2 — no
    // regression); a link whose visible text still names the OLD id is additionally called out as a
    // stderr warning so the author can review the prose, rather than the mismatch shipping silently
    // (LORE-262 AC#1). A FRESH collector, not `advisories` — that one was already flushed above
    // (LORE-82's ordering), and `flush()` is non-draining, so reusing it here would re-print the
    // earlier bundle-load warnings a second time.
    if (plan.textMismatches.length > 0) {
      const mismatchWarnings = new WarningCollector();
      for (const mismatch of plan.textMismatches) {
        mismatchWarnings.add(renderLinkTextMismatchWarning(mismatch));
      }
      mismatchWarnings.flush({ color: options.output.color, stderr: options.stderr });
    }
  }

  // Wire the principals' frontmatter (cloned, never mutating the graph snapshot) and serialize under
  // the active profile. The old doc always changes (it gains the lifecycle keys); the new doc is
  // written only when its `supersedes` actually changes, so a no-op append is not reported as a write.
  // DEC-192 (LCLI-669): the old end goes to a valid lifecycle value on every OKF version. It used to
  // write the invalid `status: superseded` on a 0.1 bundle — never a legal value there either, and
  // silently unchecked until the enum began running on 0.1.
  // DEC-192 (4)/(6) (LCLI-723): WHICH value is the effective enum's business, not this command's.
  const supersededLifecycle = resolveSupersededStatus(profile, oldConcept, options.root);
  if (oldConcept.raw !== undefined && newConcept.raw !== undefined) {
    const codec = frontmatterCodec(graph.state.okfVersion);
    const oldEdits = supersedeOldEdits(oldConcept, newConcept, supersededLifecycle);
    writes.set(oldConcept.path, applyEditsToConcept(oldConcept, oldEdits, codec, profile, graph.state));
    const newEdits = supersedeNewEdits(newConcept, oldId, graph);
    if (newEdits.length > 0) {
      writes.set(newConcept.path, applyEditsToConcept(newConcept, newEdits, codec, profile, graph.state));
    }
  } else {
    writes.set(oldConcept.path, serializeConcept(wireOld(oldConcept, newId, supersededLifecycle), { profile }));
    const wiredNew = wireNew(newConcept, oldId, graph);
    if (wiredNew !== null) {
      writes.set(newConcept.path, serializeConcept(wiredNew, { profile }));
    }
  }

  const sorted = new Map([...writes].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)));

  if (!parsed.dryRun) {
    const paths = [...sorted.keys()];
    // Check only the parts BELOW docs/ (OCTX-961): docs/ itself may be a symlink to a folder, as
    // 0.15.1 allowed, while a symlinked page or directory below it is still never written through.
    assertNoSymlinkInAnyPath(docsRoot, paths);
    for (const path of paths) {
      assertFileWritable(join(docsRoot, path), `${DOCS_DIR}/${path}`);
    }
    const rollbackWrites: AtomicRollbackWrite[] = paths.map((path) => {
      const rel = `${DOCS_DIR}/${path}`;
      const abs = join(docsRoot, path);
      return { abs, relPath: rel, before: readBytesIfPresent(abs, rel), after: sorted.get(path) ?? "" };
    });
    writeManyAtomicOrRollback(rollbackWrites);
    // DEC-171/LCLI-691: print the frontmatter lint for the principals just WRITTEN, and no other
    // document — the write-time signal an author wants, never the whole bundle's.
    const writtenLint = new WarningCollector();
    for (const path of sorted.keys()) {
      for (const message of lintByPath.get(path) ?? []) {
        writtenLint.add(message);
      }
    }
    writtenLint.flush({ color: options.output.color, stderr: options.stderr });
  }

  const report = buildReport(oldConcept, newConcept, sorted, { rewroteLinks, dryRun: parsed.dryRun });
  emit(reportRenderable(report), options.output, options.stdout);
  // Load advisories were already flushed right after loadBundle (LORE-82), not repeated here
  // (flush is non-draining — a second call would re-print the same warnings).
  return EXIT_OK;
}

/**
 * The concept ids `--rewrite-links` must never touch: the two principals (the command wires their
 * frontmatter itself) and every machine-owned `index.md`/`log.md` hub in the bundle (regenerated by
 * `lore sync`, not hand-rewritten — and since supersede moves nothing, their listings are unchanged).
 */
function excludedFromRewrite(
  graph: { concepts: ReadonlyMap<string, Concept> },
  oldPath: string,
  newPath: string,
): ReadonlySet<string> {
  const ids = new Set<string>([idFromPath(oldPath), idFromPath(newPath)]);
  for (const id of graph.concepts.keys()) {
    if (RESERVED_STEMS.has(posix.basename(id))) {
      ids.add(id);
    }
  }
  return ids;
}

// ── Frontmatter wiring ─────────────────────────────────────────────────────────

/**
 * The old concept with its version-selected lifecycle status and `superseded_by: <newId>` (the
 * bare-id successor, lore's canonical ref form). Returns a clone — the
 * graph snapshot is never mutated. The body is carried over verbatim, so re-serializing the
 * already-canonical concept changes only these two keys. Safe to overwrite `superseded_by`
 * unconditionally because {@link assertNotAlreadySuperseded} has already rejected a concept that
 * carries one.
 */
function wireOld(concept: Concept, newId: string, lifecycleStatus: string): Concept {
  return {
    ...concept,
    frontmatter: { ...concept.frontmatter, status: lifecycleStatus, superseded_by: newId },
  };
}

/** The OKF 0.3 edits for the superseded page: `status` and the root-absolute `superseded_by` path. */
function supersedeOldEdits(concept: Concept, successor: Concept, lifecycleStatus: string): FrontmatterEdit[] {
  const edits: FrontmatterEdit[] = [];
  if (!isDeepStrictEqual(concept.frontmatter.status, lifecycleStatus)) {
    edits.push({ path: ["status"], value: lifecycleStatus });
  }
  const supersededBy = rootPath(successor.path);
  if (!isDeepStrictEqual(concept.frontmatter.superseded_by, supersededBy)) {
    edits.push({ path: ["superseded_by"], value: supersededBy });
  }
  return edits;
}

/** The OKF 0.3 edit for the successor page: `supersedes` appended as a bare id, or none when unchanged. */
function supersedeNewEdits(
  concept: Concept,
  oldId: string,
  graph: { concepts: ReadonlyMap<string, Concept> },
): FrontmatterEdit[] {
  const dir = posix.dirname(concept.path);
  const existing = concept.frontmatter.supersedes;
  // OKF 0.3 only: an empty string is no entry. Old bundles keep it in the list, as they always did.
  const authored = typeof existing === "string" && existing.trim() === "" ? undefined : existing;
  const next = appendSupersedes(authored, oldId, dir, graph.concepts);
  if (next === existing || isDeepStrictEqual(existing, next)) {
    return [];
  }
  return [{ path: ["supersedes"], value: next }];
}

/** Apply edits to the raw frontmatter left byte-for-byte alone elsewhere, then re-parse before returning. */
function applyEditsToConcept(
  concept: Concept,
  edits: readonly FrontmatterEdit[],
  codec: EditCodec,
  profile: Profile,
  state: BundleState,
): string {
  if (concept.raw === undefined) {
    throw new Error("applyEditsToConcept needs a concept with raw bytes");
  }
  if (edits.length === 0) {
    return concept.raw.head + concept.raw.body;
  }
  const head = editFrontmatter(`${DOCS_DIR}/${concept.path}`, concept.raw.head, edits, codec);
  const bytes = head + concept.raw.body;
  parseConcept(concept.path, bytes, { profile, bundleState: state });
  return bytes;
}

/**
 * The new concept with `oldId` appended to its `supersedes`, or `null` when that is a no-op (the
 * concept already references the old one) — so an unchanged successor is neither rewritten nor
 * counted. A concept may supersede several, so an existing entry is **preserved**: an absent
 * `supersedes` becomes the single bare id `oldId`; an existing scalar or list gains `oldId`
 * (normalized to a list when adding a second). Membership is decided by resolving each existing entry
 * to a concept id via the bundle's own {@link resolveRef}, so a path-form entry that already names
 * the old concept is not duplicated as a bare id.
 */
function wireNew(concept: Concept, oldId: string, graph: { concepts: ReadonlyMap<string, Concept> }): Concept | null {
  const dir = posix.dirname(concept.path);
  const existing = concept.frontmatter.supersedes;
  const next = appendSupersedes(existing, oldId, dir, graph.concepts);
  if (next === existing) {
    return null; // already references the old concept — nothing to write
  }
  return { ...concept, frontmatter: { ...concept.frontmatter, supersedes: next } };
}

/** Compute the new `supersedes` value, appending `oldId` (bare id) unless it is already referenced. */
function appendSupersedes(
  existing: unknown,
  oldId: string,
  dir: string,
  byId: ReadonlyMap<string, Concept>,
): string | string[] {
  if (existing === undefined || existing === null) {
    return oldId;
  }
  const list = Array.isArray(existing) ? existing : [existing];
  if (list.some((item) => typeof item === "string" && resolveRef(item, dir, byId) === oldId)) {
    return existing as string | string[]; // already references the old concept — preserve as-is
  }
  return [...list, oldId];
}

// ── Validation ─────────────────────────────────────────────────────────────────

/**
 * Reject superseding a concept that is already superseded (`conflict`, exit 5). "Already superseded"
 * is an already-recorded `superseded_by` — the structured field {@link wireOld} would otherwise
 * silently overwrite, discarding the concept's real recorded successor.
 *
 * The legacy `status: superseded` arm is NOT dead code (LCLI-669 review F4). The ADR enum reaches
 * ADRs on 0.1, but a 0.1 NON-ADR (a Story, a Reference) keeps `status` as its task-rollup key under
 * the carve-out, so such a document carrying the legacy marker still LOADS. Without this arm
 * {@link wireOld} would clobber its rollup `status` to `deprecated`.
 */
function assertNotAlreadySuperseded(oldConcept: Concept, okfPaths: boolean): void {
  if (hasRecordedSuccessor(oldConcept, okfPaths) || statusIsSuperseded(oldConcept)) {
    throw new LoreError(
      "conflict",
      `concept "${oldConcept.id}" is already superseded`,
      "a superseded concept cannot be superseded again; if its `status` is the legacy `superseded`, apply the CHANGELOG's one-line fix (`status: superseded` -> `status: deprecated`) and set `superseded_by`, or clear it if this is intentional",
      { id: oldConcept.id },
    );
  }
}

/** Whether the concept already records a successor (`superseded_by` set to a non-empty value). */
function hasRecordedSuccessor(concept: Concept, okfPaths: boolean): boolean {
  const value = concept.frontmatter.superseded_by;
  if (value === undefined || value === null) {
    return false;
  }
  if (okfPaths) {
    if (typeof value === "string") {
      return value.trim() !== "";
    }
    if (Array.isArray(value)) {
      return value.some((item) => typeof item === "string" && item.trim() !== "");
    }
  }
  return !(Array.isArray(value) && value.length === 0);
}

/** The OKF lifecycle value that means "this document has been superseded" in the built-in enum. */
const DEPRECATED_STATUS = "deprecated";

/**
 * The legacy `status` value (`superseded`) an older `lore supersede` wrote. Never a legal lifecycle
 * value; since DEC-192 it is only ever READ here, by {@link statusIsSuperseded}.
 */
const SUPERSEDED_STATUS = "superseded";

/**
 * The `status` value {@link wireOld} writes on the concept being superseded. DEC-192 (4) makes the
 * profile the authority: the value is `deprecated` whenever the concept's type resolves to an
 * effective lifecycle enum containing it — the built-in `[draft, stable, deprecated]` for every
 * profile that declares none, which is the behaviour this command has had since LCLI-669 — and
 * otherwise the value the type's `superseded_status` profile key names (DEC-192 (6)), e.g.
 * `superseded_status = "approved"` on an ADR type whose enum is `[draft, approved]`.
 *
 * When neither exists the command refuses **by name**, quoting the enum and the key to set. That
 * refusal is the point of the ruling rather than a nicety: this command writes the value straight
 * into a document, and a value outside the enum would be a file its own `lore check` then rejects.
 * A type the profile does not declare falls back to the built-in enum, exactly as
 * `validateLifecycleStatus` judges such a concept.
 */
function resolveSupersededStatus(profile: Profile, concept: Concept, root: string): string {
  const typeName = typeof concept.frontmatter.type === "string" ? concept.frontmatter.type : "";
  const compiled = profile.types.get(canonicalType(typeName, profile));
  const allowed = compiled?.lifecycleStatusEnum ?? BUILTIN_LIFECYCLE_STATUS;
  if (allowed.includes(DEPRECATED_STATUS)) {
    return DEPRECATED_STATUS;
  }
  if (compiled?.supersededStatus !== undefined) {
    return compiled.supersededStatus;
  }
  const list = allowed.map((value) => `"${value}"`).join(", ");
  throw new LoreError(
    "validation",
    `cannot mark "${concept.id}" superseded: the profile's lifecycle \`status\` enum for type "${typeName}" (${list}) has no "deprecated", and that type declares no \`superseded_status\``,
    `add \`superseded_status = <one of ${list}>\` to the \`[[types]]\` table for "${typeName}" in ${dataPath(root, PROFILE_REL_PATH)}, or add "deprecated" to that type's \`status\` enum; nothing was written`,
    { id: concept.id, type: typeName, key: "types.superseded_status" },
  );
}

/** Whether the concept's `status` is the legacy `superseded` marker, matched case-insensitively. */
function statusIsSuperseded(concept: Concept): boolean {
  const status = concept.frontmatter.status;
  return typeof status === "string" && status.trim().toLowerCase() === SUPERSEDED_STATUS;
}

// ── Argument parsing ───────────────────────────────────────────────────────────

/**
 * Parse `supersede`'s tokens into its two positionals (`<oldId> <newId>`), `--rewrite-links`, and
 * `--dry-run`, via the shared {@link parseCommandArgs} parser (mirrors
 * `commands/rename.ts`/`commands/link.ts`'s parsers). Positional arity is validated here since it
 * differs per command.
 */
function parseSupersedeArgs(args: readonly string[]): SupersedeArgs {
  const { positionals, flags } = parseCommandArgs(args, "supersede");

  const oldId = positionals[0];
  if (oldId === undefined) {
    throw usage(
      inStartedName("`opum-context supersede` needs an old and a new id"),
      inStartedName("run `opum-context supersede <oldId> <newId>`"),
    );
  }
  const newId = positionals[1];
  if (newId === undefined) {
    throw usage(
      inStartedName("`opum-context supersede` needs a successor id"),
      inStartedName("pass the successor id, e.g. `opum-context supersede adr/0007-old adr/0012-new`"),
    );
  }
  if (positionals.length > 2) {
    throw usage(
      `unexpected argument "${positionals[2]}"`,
      "pass exactly an old and a new id; scope nothing else (supersede wires the whole bundle)",
    );
  }
  return { oldId, newId, rewriteLinks: flags.has("rewrite-links"), dryRun: flags.has("dry-run") };
}

// ── Output ─────────────────────────────────────────────────────────────────────

/** Assemble the {@link SupersedeReport} from the principals and the merged writes (repo-relative display paths). */
function buildReport(
  oldConcept: Concept,
  newConcept: Concept,
  writes: Map<string, string>,
  flags: { rewroteLinks: boolean; dryRun: boolean },
): SupersedeReport {
  const files = [...writes.keys()].map((path) => ({ path: `${DOCS_DIR}/${path}` }));
  return {
    old: `${DOCS_DIR}/${oldConcept.path}`,
    new: `${DOCS_DIR}/${newConcept.path}`,
    files,
    filesChanged: files.length,
    rewroteLinks: flags.rewroteLinks,
    dryRun: flags.dryRun,
  };
}

/** The per-result-type rendering bundle for `supersede` (output.ts dispatches on the mode). */
function reportRenderable(data: SupersedeReport): Renderable<SupersedeReport> {
  return {
    kind: "supersede.result",
    data,
    pretty: (report) => render(report),
    plain: (report) => render(report),
  };
}

/** The supersession line, one line per other changed file, then a summary. (No color: no severities.) */
function render(data: SupersedeReport): string {
  const verb = data.dryRun ? "would supersede" : "superseded";
  const lines = [`${verb} ${data.old} -> ${data.new}`];
  for (const file of data.files) {
    if (file.path !== data.old && file.path !== data.new) {
      lines.push(`${data.dryRun ? "would update" : "updated"} ${file.path}`);
    }
  }
  const noun = data.filesChanged === 1 ? "file" : "files";
  lines.push(`${data.filesChanged} ${noun} changed${data.dryRun ? " (dry-run)" : ""}`);
  return lines.join("\n");
}
