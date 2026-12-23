/**
 * commands/scaffold.ts — `lore scaffold <target> [--force]`: generate a downstream documentation
 * consumer's config, additively — only adding files, never moving, renaming, or rewriting authored
 * bundle content (cli-surface §"Consumer scaffolding", ADR-0010 §2). Additive does not mean outside
 * `docs/`: mkdocs adds `docs/tags.md` and obsidian adds `docs/.obsidian/*` (LCLI-357).
 *
 * The thin, side-effecting layer over the pure {@link buildMkdocsScaffold} / {@link buildDocusaurusScaffold} /
 * {@link buildObsidianScaffold} (`core/consumer-scaffold.ts`): it resolves the repo root, the active profile, and a clock, asks core for the exact bytes, and
 * applies them via `fswrite.ts`'s shared {@link writeAllOrRollback}. Unlike `lore init` (which
 * silently skips an already-present file), scaffolding is **never-silent-clobber**: a planned file
 * whose on-disk bytes would differ from what this run would generate blocks the whole run with a
 * `conflict` error (exit 5) naming every such collision, and writes nothing — `--force` is required
 * to overwrite. But a planned file that already exists with **byte-identical** content is not a
 * collision at all (LORE-263): re-running `lore scaffold <target>` on an already-scaffolded,
 * untouched bundle is idempotent — exit `0`, nothing written, mirroring `lore sync`'s own
 * "0 files changed" no-op model — rather than making the user hand-edit the file or remember
 * `--force` just to re-assert a config nothing actually changed. The classification (via
 * `fswrite.ts`'s {@link classifyExistingFile}) is per-file, so a partially-recreated bundle (one
 * generated file present and unchanged, its sibling separately deleted) recreates only the missing
 * file rather than refusing the whole run. This is still all-or-nothing where it matters — the
 * plan-wide pre-flight below, backstopped by `writeAllOrRollback`'s own atomic per-file create and
 * rollback — so a partial *collision*, or a mid-run I/O failure (e.g. a read-only `docs/`), can
 * never leave one scaffolded file refreshed and its sibling stale.
 *
 * `mkdocs`'s `docs/tags.md` stamps a `timestamp` into its own frontmatter (a real wall-clock read
 * by default — see {@link ScaffoldOptions.clock}), which would otherwise defeat the idempotent
 * byte-compare above on every real (non-test) bare re-run: two runs a second apart regenerate
 * different bytes purely because time moved forward, even though the user touched nothing, so
 * `classifyExistingFile` would report "differs" and the run would still hard-error. A bare
 * (non `--force`) `mkdocs` run avoids that by reusing the on-disk `docs/tags.md`'s own `timestamp`
 * field (via {@link preservedTagsTimestamp}) instead of a fresh `clock()` read, so an otherwise
 * untouched bundle compares byte-identical regardless of how much wall-clock time has passed.
 * `--force` is unaffected — it always stamps a fresh timestamp, since its whole point is to
 * regenerate the file.
 *
 * `mkdocs`, `docusaurus`, and `obsidian` are implemented; any other target string is a `usage`
 * error (exit 2).
 */

import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { assertWorkspaceWritable, dataPath } from "../adapters/data-directory";
import { loadBundleStateOrLegacy, profileForWrittenFile } from "../core/bundle";
import { inStartedName } from "../core/command-name";
import { tryReadFrontmatter } from "../core/concept";
import {
  buildDocusaurusScaffold,
  buildMkdocsScaffold,
  buildObsidianScaffold,
  type ConsumerScaffoldFile,
  type ConsumerScaffoldOptions,
  type ConsumerScaffoldPlan,
  TAGS_INDEX_REL_PATH,
  withOldHeader,
} from "../core/consumer-scaffold";
import { loadProfile } from "../core/profile";
import { DOCS_DIR } from "../core/scaffold";
import { SCHEMAS_DIR } from "../core/schema";
import { EXIT_OK, LoreError, type Writer } from "../errors";
import { emit, type OutputContext, type Renderable } from "../output";
import { parseCommandArgs, usage } from "./args";
import { classifyExistingFile, writeAllOrRollback } from "./fswrite";
import { assertWriterSeesCheckVersion } from "./writer-version";

/** Options for {@link runScaffold}; `root`, `clock`, and the stream are injectable for tests. */
export interface ScaffoldOptions {
  /** The repo root to scaffold into. */
  root: string;
  /** The resolved output mode/color (from `output.ts`). */
  output: OutputContext;
  /** The command's normalized positional + flag tokens from Commander. */
  args: readonly string[];
  /** stdout sink; defaults to `process.stdout`. */
  stdout?: Writer;
  /**
   * Clock seam for `docs/tags.md`'s timestamp; defaults to the real wall clock. Only actually
   * consulted for a fresh stamp on a `--force` run, or on a bare run with no usable on-disk
   * `docs/tags.md` timestamp to preserve — see {@link preservedTagsTimestamp}.
   */
  clock?: () => Date;
}

/** One file the scaffold wrote (or, under `--force`, overwrote). */
export interface ScaffoldResultFile {
  /** Repo-relative POSIX path. */
  readonly path: string;
  /** Whether this run created the file fresh or overwrote a pre-existing one (`--force` only). */
  readonly action: "created" | "updated";
}

/** The result of a `lore scaffold` run. */
export interface ScaffoldResult {
  /** The target that was scaffolded (`"mkdocs"`, `"docusaurus"`, or `"obsidian"`). */
  readonly target: string;
  /** Whether `--force` was passed. */
  readonly force: boolean;
  /**
   * Every file this run actually wrote, in scaffold order. A planned file already on disk with
   * byte-identical content is never included here (LORE-263) — it was left untouched, not written —
   * so an idempotent no-op re-run (every planned file already matches) reports an empty array here,
   * exactly like `lore sync`'s own "0 files changed".
   */
  readonly files: readonly ScaffoldResultFile[];
  /** Extra guidance lines to print after the summary (empty unless the target's plan carries any — see {@link ConsumerScaffoldPlan.notes}). */
  readonly notes: readonly string[];
}

/**
 * Every implemented target's pure plan builder — the single source of truth for which targets
 * `lore scaffold` can actually build. {@link TARGETS} is *derived* from this map's keys, so a
 * target can never be accepted by argument validation without a registered builder to route to —
 * the failure mode a hand-written per-target `if`/ternary chain invites the moment a third target
 * is added.
 */
const BUILDERS: Record<string, (options: ConsumerScaffoldOptions) => ConsumerScaffoldPlan> = {
  mkdocs: buildMkdocsScaffold,
  docusaurus: buildDocusaurusScaffold,
  obsidian: buildObsidianScaffold,
};

/** The consumer targets `lore scaffold` recognizes as valid (derived from {@link BUILDERS}'s own keys). */
export const TARGETS = new Set(Object.keys(BUILDERS));

/** The validated arguments {@link applyScaffold} needs — `root`/`target`/`force` plus an injectable clock. */
export interface ApplyScaffoldOptions {
  /** The repo root to scaffold into. */
  root: string;
  /** One of {@link TARGETS} (`"mkdocs"`, `"docusaurus"`, `"obsidian"`). */
  target: string;
  /** `--force`: overwrite an existing generated config, skipping the collision preflight. */
  force: boolean;
  /** Clock seam for `docs/tags.md`'s timestamp; defaults to the real wall clock. */
  clock?: () => Date;
}

/**
 * Build `target`'s plan, then — unless `force` — classify every planned file against what's already
 * on disk (LORE-263) and write it: the pure side-effecting core of `lore scaffold`, extracted
 * (LORE-260) so `lore init`'s wizard/flags can fold a downstream-consumer scaffold into one
 * onboarding run without going through `runScaffold`'s own arg-parsing/emit (which would print a
 * second, separate envelope onto the SAME stdout `lore init` owns — the `--json` contract requires
 * stdout be exclusively `init`'s own envelope, cli-contract §4).
 *
 * - any planned file whose on-disk bytes DIFFER from what this run would generate, or a
 *   structural directory blocker, refuses the whole run with a `conflict` error (exit `5`) naming
 *   every such collision and pointing at `--force`, writing nothing;
 * - otherwise, only the planned files that are genuinely ABSENT are written — a planned file
 *   already on disk with byte-identical content is left untouched, so a bare re-run of an
 *   unchanged bundle writes nothing at all and still exits `0` (idempotent no-op).
 *
 * `force` skips this classification entirely and overwrites every planned file, unchanged from
 * before. `target` must already be validated against {@link TARGETS} — an unregistered target throws
 * an internal `Error`, not a `usage` {@link LoreError} (the caller owns argument validation).
 */
export function applyScaffold(options: ApplyScaffoldOptions): ScaffoldResult {
  const { root, target, force } = options;
  const clock = options.clock ?? (() => new Date());
  // Before any target writes, including one that never otherwise reads the bundle state.
  assertWriterSeesCheckVersion(join(root, DOCS_DIR), { legacyOnParseError: true });
  // Only mkdocs's builder reads `profile` (to decide docs/tags.md's $schema modeline and form) —
  // loading it unconditionally for every target would make `lore scaffold docusaurus` fail on a
  // malformed .lore/profile.toml/json it never reads, contradicting
  // ConsumerScaffoldOptions.profile's own "unused by buildDocusaurusScaffold" contract. A 0.3
  // bundle gets a profile made for its version so docs/tags.md writes `description`, not `summary`.
  const profile = target === "mkdocs" ? profileForWrittenFile(root, loadProfile({ root })) : undefined;
  const build = BUILDERS[target];
  if (!build) {
    // Callers validate `target` against TARGETS (derived from BUILDERS' own keys) before calling —
    // this can only fire if that invariant is ever broken.
    throw new Error(`internal: no builder registered for target "${target}"`);
  }
  // A bare mkdocs run reuses docs/tags.md's own on-disk timestamp (when there's one to preserve)
  // instead of always stamping a fresh clock() read — see the module docstring and
  // preservedTagsTimestamp's own doc for why this is load-bearing for LORE-263's idempotency
  // guarantee. --force always wants a fresh stamp (it's regenerating the file outright), and
  // docusaurus/obsidian ignore `timestamp` entirely, so neither needs this.
  const timestamp = target === "mkdocs" && !force ? preservedTagsTimestamp(root, clock) : clock().toISOString();
  const plan = build({
    timestamp,
    siteName: basename(resolve(root)),
    profile,
    // OCTX-833: docs/tags.md's `$schema` modeline must name the directory the repository actually
    // uses; a new-layout workspace pointed at a `.lore/schemas/` that does not exist.
    schemasDir: dataPath(root, SCHEMAS_DIR),
  });

  // Under --force every planned file is (re)written, exactly as before LORE-263; under a bare
  // run it narrows to only the files actually missing (below) once the collision check clears.
  let filesToWrite: readonly ConsumerScaffoldFile[] = plan.files;

  if (!force) {
    const blockedDirs = plan.dirs.filter((dir) => {
      const abs = join(root, dir);
      return existsSync(abs) && !statSync(abs).isDirectory();
    });
    // Per-file, not per-plan: classifyExistingFile tells "absent" (needs creating), "unchanged"
    // (already matches — leave it alone, not a collision) and "differs" (a real user edit — a
    // collision) apart, rather than the old plain-existence check that treated every already-there
    // file as a collision regardless of its content.
    const statuses = plan.files.map((file) => ({
      file,
      status: classifyPlanned(join(root, file.path), file.contents),
    }));
    const differingFiles = statuses.filter((s) => s.status === "differs").map((s) => s.file.path);
    const collisions = [...blockedDirs, ...differingFiles];
    if (collisions.length > 0) {
      throw new LoreError(
        "conflict",
        `${target} config already exists: ${collisions.join(", ")}`,
        conflictHint(blockedDirs.length > 0, differingFiles.length > 0),
        { target, paths: collisions },
      );
    }
    filesToWrite = statuses.filter((s) => s.status === "missing").map((s) => s.file);
  }

  const files = writeAllOrRollback(root, plan.dirs, filesToWrite, { force });

  return { target, force, files, notes: plan.notes ?? [] };
}

/**
 * {@link classifyExistingFile}, but a file equal byte for byte to the plan with the old `lore`
 * header is also `unchanged` (it is left as it is).
 */
function classifyPlanned(path: string, contents: string): ReturnType<typeof classifyExistingFile> {
  const status = classifyExistingFile(path, contents);
  if (status !== "differs") return status;
  const old = withOldHeader(contents);
  return old !== contents && classifyExistingFile(path, old) === "unchanged" ? "unchanged" : status;
}

/**
 * Run `lore scaffold <target>`: the thin CLI layer over {@link applyScaffold} — parse the arguments,
 * apply the scaffold, render the result, and return the exit code. An unknown target, or a bad
 * flag/extra argument, throws a `usage` {@link LoreError} (exit `2`) before {@link applyScaffold}
 * ever runs.
 */
export function runScaffold(options: ScaffoldOptions): number {
  const parsed = parseScaffoldArgs(options.args);
  // OCTX-833: the first workspace access, after this command's own argument validation, so a
  // malformed `lore scaffold` exits 2 (usage) even on a repository the guard would refuse.
  assertWorkspaceWritable(options.root, "scaffold", options.args);
  const result = applyScaffold({
    root: options.root,
    target: parsed.target,
    force: parsed.force,
    clock: options.clock,
  });
  emit(scaffoldRenderable(result), options.output, options.stdout);
  return EXIT_OK;
}

/**
 * The timestamp a bare (non `--force`) `lore scaffold mkdocs` run stamps into `docs/tags.md`'s
 * regenerated frontmatter (LORE-263 follow-up): the on-disk file's own `timestamp` field, when
 * there's one to reuse, rather than always a fresh `clock()` read. Without this, an otherwise
 * completely untouched `docs/tags.md` would regenerate different bytes on every real re-run
 * (the timestamp always advances with the wall clock) even though nothing the user controls
 * changed, so `classifyExistingFile` would report "differs" and the run would hard-error exactly
 * the way idempotent-when-unchanged is supposed to prevent. This only decides which timestamp
 * string goes into the freshly rebuilt plan bytes — the actual byte comparison against what's on
 * disk still happens afterward via {@link classifyExistingFile}, so a file that differs for any
 * OTHER reason (a hand-edited title, body, or `$schema` modeline) is still correctly classified
 * "differs" and still blocks the run.
 *
 * Reads via the shared {@link tryReadFrontmatter} (frontmatter mapping only, no schema
 * validation) rather than the full `parseConcept`, since a file that's otherwise a byte-identical
 * regenerate is exactly the case this must handle, and schema validation is an orthogonal
 * concern. Falls back to `clock().toISOString()` — the timestamp a fresh scaffold has always
 * used — whenever there's nothing usable to reuse: `docs/tags.md` is absent or unreadable, its
 * YAML frontmatter doesn't parse at all (a genuinely malformed file must still flow through to
 * the normal "differs" collision path with *some* deterministic timestamp, not fail this whole
 * command), or it records no reusable provenance instant — see {@link onDiskProvenanceInstant},
 * which reads both the current `generated.at` and the pre-LCLI-357 legacy `timestamp` spelling.
 */
function preservedTagsTimestamp(root: string, clock: () => Date): string {
  const fresh = () => clock().toISOString();
  let raw: string;
  try {
    raw = readFileSync(join(root, TAGS_INDEX_REL_PATH), "utf8");
  } catch {
    return fresh(); // absent, or unreadable -- nothing on disk to preserve
  }
  let frontmatter: Record<string, unknown> | null;
  try {
    const version = loadBundleStateOrLegacy(join(root, DOCS_DIR)).okfVersion;
    frontmatter = tryReadFrontmatter(TAGS_INDEX_REL_PATH, raw, version);
  } catch {
    return fresh(); // unparseable YAML -- let the normal "differs" collision path handle the file itself
  }
  return onDiskProvenanceInstant(frontmatter) ?? fresh();
}

/**
 * The provenance instant recorded in an on-disk `docs/tags.md`'s frontmatter, or `undefined` when
 * there is none to reuse. Reads BOTH spellings: OKF 0.2's `generated.at` (what
 * {@link versionedProvenance} writes today) and the legacy bare `timestamp` key lore wrote into
 * this file before LCLI-357, preferring `generated.at` when both are present.
 *
 * Be precise about what the legacy read buys, because the obvious claim is wrong: it does NOT
 * preserve idempotency across the LCLI-357 upgrade. A pre-LCLI-357 `docs/tags.md` differs from
 * today's plan by the provenance *key* itself, so it can never be byte-identical and always
 * reaches the never-silent-clobber conflict no matter which instant is reused. What the legacy
 * read buys is that the conflict is **deterministic**: the plan's instant comes off disk rather
 * than off the wall clock, so a user re-running the command sees the same reported bytes each
 * time instead of a diagnostic that drifts every second. `--force` is the documented upgrade
 * path, and it re-stamps fresh by design.
 */
function onDiskProvenanceInstant(frontmatter: Record<string, unknown> | null): string | undefined {
  const generated = frontmatter?.generated;
  if (generated !== null && typeof generated === "object") {
    const at = (generated as { at?: unknown }).at;
    if (typeof at === "string") return at;
  }
  const legacy = frontmatter?.timestamp;
  return typeof legacy === "string" ? legacy : undefined;
}

/**
 * Build the preflight `conflict` error's remedy hint, differentiated by which kind(s) of
 * collision were found. A structural directory blocker — a plain (non-directory) file occupying
 * a path the plan needs to be a directory — is NOT fixed by `--force`: under `--force` this same
 * preflight is skipped entirely and the run reaches `writeAllOrRollback` -> `ensureDir`
 * (fswrite.ts) -> `mkdirSync(dir, { recursive: true })`, which throws `EEXIST` on the same
 * non-directory entry, remapped by `ioError` to a second `conflict` (fswrite.ts's own
 * `conflictError`). So the hint must never tell the user `--force` will overwrite a dir-blocker —
 * only removing/renaming the blocking entry does. A planned file whose on-disk bytes DIFFER from
 * what this run would generate (LORE-263 — a byte-identical match is never a collision at all, see
 * {@link classifyExistingFile}) is genuinely fixed by `--force` (writeAllOrRollback overwrites it
 * in place), so that remedy is preserved whenever at least one such file collision is present.
 */
function conflictHint(hasDirBlocker: boolean, hasFileCollision: boolean): string {
  if (hasDirBlocker && hasFileCollision) {
    return "pass --force to overwrite the existing file(s); separately, remove or rename the non-directory entry blocking the planned directory (--force cannot fix that one)";
  }
  if (hasDirBlocker) {
    return "remove or rename the non-directory entry that is blocking the planned directory, then re-run";
  }
  return "pass --force to overwrite, or remove the existing file(s) first";
}

// ── Argument parsing ───────────────────────────────────────────────────────────

/** The parsed form of `lore scaffold`'s arguments. */
interface ScaffoldArgs {
  /** The validated, implemented target (`"mkdocs"` or `"docusaurus"` today). */
  target: string;
  /** `--force`: overwrite an existing generated config. */
  force: boolean;
}

/**
 * Parse `scaffold`'s tokens into the `<target>` positional and `--force`, via the shared
 * shared Commander-backed parser every no-value-flag command uses. An unknown flag, an
 * extra positional, or a missing target is a `usage` error.
 */
function parseScaffoldArgs(args: readonly string[]): ScaffoldArgs {
  const { positionals, flags } = parseCommandArgs(args, "scaffold");

  const target = positionals[0];
  if (target === undefined) {
    throw usage(
      inStartedName("`opum-context scaffold` needs a target"),
      inStartedName("pass a target, e.g. `opum-context scaffold mkdocs` (mkdocs | docusaurus | obsidian)"),
    );
  }
  if (positionals.length > 1) {
    throw usage(
      `unexpected argument "${positionals[1]}"`,
      inStartedName("run `opum-context scaffold <target> [--force]`"),
    );
  }
  if (!TARGETS.has(target)) {
    throw usage(`unknown scaffold target "${target}"`, "valid targets are mkdocs, docusaurus, obsidian");
  }
  return { target, force: flags.has("force") };
}

// ── Output ─────────────────────────────────────────────────────────────────────

/** The per-result-type rendering bundle for `scaffold` (output.ts dispatches on the mode). */
function scaffoldRenderable(data: ScaffoldResult): Renderable<ScaffoldResult> {
  return { kind: "scaffold.result", data, pretty: render, plain: render };
}

/**
 * One `<action> <path>` line per file, then a one-line summary, then any target-specific guidance
 * notes. A bare (non `--force`) re-run where every planned file already matched what would be
 * generated (LORE-263) writes nothing at all — `files.length === 0` only happens in that idempotent
 * case, since a `--force` run always (re)writes the whole, non-empty plan — so that case gets a
 * distinct "nothing to do" line instead of reading as "scaffolded ... (0 files)", mirroring `lore
 * sync`'s own "0 files changed" no-op summary.
 */
function render(data: ScaffoldResult): string {
  const lines = data.files.map((file) => `${file.action} ${file.path}`);
  lines.push(
    data.files.length === 0
      ? `${data.target} config already up to date — nothing to do`
      : `scaffolded ${data.target} config (${data.files.length} file${data.files.length === 1 ? "" : "s"})`,
  );
  lines.push(...data.notes);
  return lines.join("\n");
}
