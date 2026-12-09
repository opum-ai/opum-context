import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { lstat, mkdir, readdir, readFile, rename, rmdir, stat, writeFile } from "node:fs/promises";
import { dirname, join, posix, relative } from "node:path";
import { AGENT_BLOCK_LABEL, CLAUDE_MD_REL_PATH, SKILL_REL_PATH } from "./agent-bridge";
import { GEMINI_MD_REL_PATH } from "./antigravity-bridge";
import {
  AGENTS_MD_REL_PATH,
  CODEX_LEGACY_SKILL_REL_PATH,
  CODEX_SKILL_MARKER,
  CODEX_SKILL_REL_PATH,
} from "./codex-bridge";
import { LEGACY_DATA_DIRECTORY, NEW_DATA_DIRECTORY } from "./data-directory";
import { DOCS_DIR } from "./scaffold";

/**
 * core/migrate.ts — `opum-context migrate` (OCTX-834 / P6; DEC-317 Q3 and (a9), ADR section 11).
 *
 * Moves the legacy `.lore/` directory to `.opum/context/`, rewrites every `$schema` path in the
 * files that carry one and the managed instruction blocks, and nothing else. No backup (git is
 * the backup), never a commit, and it refuses rather than merge.
 *
 * MIRRORED FROM opum-tasks' `src/application/migration/data-directory-migrate.ts` (OTSK-602, the
 * reviewed implementation of the same ruling for the same contract), and deliberately so: Q3 is
 * one contract for both modules, and a second independent reading of it is a second behaviour to
 * qualify. The structure, the three orderings below and the failure semantics are carried over;
 * what differs is lore's own layout, its error seams and its leftover-skill rule, each called out
 * where it appears.
 *
 * Three orderings are load-bearing. Content is rewritten BEFORE the directory moves. A `.lore`
 * that is a symbolic link is refused rather than followed, and so is a `.opum` or `.opum/context`
 * destination that is one. And a `$schema` value is rewritten by resolving the file it points at,
 * never by substituting the directory name: the data directory gets one level deeper, so
 * `.lore/x.json` holding `../.lore/s` must come out as `../../.opum/context/s`, not
 * `../.opum/context/s`.
 *
 * WHERE a `$schema` is rewritten is lore's own divergence from quest (OCTX-834 F2). Quest's
 * records live inside the moved directory, so its walk sees every modeline. Lore's concepts live
 * under {@link DOCS_DIR} (`docs/`), with the schemas they name inside the data directory: the
 * files that carry modelines do NOT move, and their values do. So the planner rewrites values
 * that resolve into the legacy directory in the docs bundle too, not only in the legacy directory
 * and the root instruction files.
 *
 * The failure guarantee, stated exactly (OCTX-834 F11): a throw undoes every step this run
 * completed — each file it rewrote is restored from bytes held in memory, the parent directory it
 * created is removed, and the move does not happen. That is not the same as "the workspace is
 * exactly as it was" for a run killed mid-write (SIGINT/SIGKILL): there is no journal and no
 * backup beyond git, and the legacy tree can be left rewritten and dirty. Nothing here installs a
 * signal handler.
 */

/**
 * Files that can hold a managed `lore:agents` block, from the bridges' own constants. GEMINI.md's
 * bridge writes whole-file content and no block today, so the rewrite is a no-op there; it stays
 * in the list because a file without markers is untouched either way, and a future Antigravity
 * block would otherwise be silently missed.
 */
const INSTRUCTION_FILES = [CLAUDE_MD_REL_PATH, AGENTS_MD_REL_PATH, GEMINI_MD_REL_PATH] as const;
/**
 * The managed block this rewrites, built from the label the bridges write rather than from a
 * second copy of the marker text. Global on purpose: a file carrying two blocks is malformed (and
 * `agents --check` reports it), but migrate still rewrites every block it finds rather than
 * silently leaving the second one pointing at `.lore/`.
 */
const BLOCK = new RegExp(
  `(<!--\\s*${AGENT_BLOCK_LABEL}:begin\\s*-->)([\\s\\S]*?)(<!--\\s*${AGENT_BLOCK_LABEL}:end\\s*-->)`,
  "gu",
);
/**
 * The skill paths a pre-rename release wrote (DEC-317 (a3)): migrate only REPORTS them, and never
 * deletes one. The first two are LITERALS on purpose — deriving them from {@link SKILL_REL_PATH}
 * and {@link CODEX_SKILL_REL_PATH} would make the "legacy" set follow the current one, and the
 * whole question is which of the two a path is. The third is imported because its source constant
 * ({@link CODEX_LEGACY_SKILL_REL_PATH}) already names a path the module no longer writes; copying
 * its bytes here would be a second copy that can drift.
 *
 * DIVERGENCE from opum-tasks (Q1, ruled A 2026-12-09): quest reports these whenever the file
 * exists, which is unambiguous there because its pre-rename path differs from its post-rename one.
 * For lore it does not — today the first two literals ARE the current Claude and Codex paths — so a
 * presence test would call every repository's freshly generated skill a leftover. A path is
 * reported only when (1) the module no longer writes there, and (2) the file carries lore's own
 * generated marker. Today (1) excludes those two, and excludes nothing else: the pre-LCLI-771
 * `.codex/` path is reported whenever a marked file is still there. The remaining lines appear when
 * P10 moves the skill paths, with no change to this module.
 */
const LEGACY_SKILL_PATHS = [
  ".claude/skills/lore/SKILL.md",
  ".agents/skills/lore/SKILL.md",
  // The pre-LCLI-771 Codex path, where lore <= 0.14.1 wrote and Codex never read
  // (codex-bridge.ts; NEVER deleted). It is a genuine leftover today, so it is reported today.
  CODEX_LEGACY_SKILL_REL_PATH,
] as const;
/** The paths the module writes TODAY, from the bridges' own constants. */
const CURRENT_SKILL_PATHS: readonly string[] = [SKILL_REL_PATH, CODEX_SKILL_REL_PATH];
/** The bytes every generated skill carries; a file without one is the user's own and is never
 * called ours (DEC-317 (a3), reusing the marker the generator already writes). The Codex footer is
 * imported from its bridge rather than copied, so the third generator cannot drift out of the set
 * (OCTX-834 F5). */
const GENERATED_SKILL_MARKERS = [
  "<!-- Generated by `lore agents`",
  "Generated from src/core/agent-bridge.ts",
  CODEX_SKILL_MARKER,
] as const;
const REWRITABLE = /\.(json|toml|md|ya?ml)$/u;

export type MigrationRewriteKind = "schema-path" | "instruction-block";

export interface MigrationRewrite {
  /** Path in the migrated layout (relative to the workspace root). */
  readonly path: string;
  readonly kind: MigrationRewriteKind;
}

/**
 * `planned` is a `--dry-run` outcome (OCTX-834 F8): nothing was written, so a machine consumer
 * keying on `outcome` must not read a preview as a completed migration.
 */
export type MigrationOutcome = "migrated" | "planned" | "already-migrated" | "nothing-to-migrate";

export interface MigrationReport {
  readonly outcome: MigrationOutcome;
  readonly dryRun: boolean;
  readonly from: string;
  readonly to: string;
  readonly moves: readonly { readonly from: string; readonly to: string }[];
  readonly rewrites: readonly MigrationRewrite[];
  /** True when the move and rewrites were staged with git (a worktree). */
  readonly staged: boolean;
  readonly leftovers: readonly string[];
  /**
   * Uncommitted entries under the touched paths, always present (empty when clean). A real run
   * refuses and throws; a dry run prints the plan around them and exits 5 (OCTX-834 F7).
   */
  readonly dirty: readonly string[];
  /**
   * Files this run would rewrite that git ignores, always present (empty when none). Git cannot
   * back up such a rewrite, and staging it would be refused, so a real run refuses before writing
   * (OCTX-834 F6); a dry run lists them rather than throwing.
   */
  readonly ignored: readonly string[];
  readonly message: string;
}

/** Options for {@link migrateDataDirectory}. */
export interface MigrateOptions {
  readonly dryRun: boolean;
  /**
   * Test seam only: the content write, so a short write followed by ENOSPC can be injected
   * (OCTX-834 F3). Production always passes the default, which is `fs/promises` `writeFile`.
   */
  readonly writeFile?: (path: string, content: string) => Promise<void>;
  /**
   * Test seam only: the directory move, so a failure AFTER the destination's parent was created
   * can be injected and the cleanup proved. Production always passes the default, `rename`.
   */
  readonly move?: (from: string, to: string) => Promise<void>;
}

/** A refusal that maps to exit 5 (conflict): nothing was written. */
export class MigrationConflict extends Error {}

/**
 * The move and the rewrites succeeded, but staging them did not. Maps to exit 6 (drift): the
 * workspace changed, and re-running migrate reports it as already migrated rather than repairing
 * the index, so the remedy is the git command the message names, not a retry.
 */
export class MigrationStagingFailure extends Error {}

/**
 * `.lore` -> `.opum/context` in a path value: anything that is not a filesystem path is returned
 * untouched even when it mentions the legacy directory — any URI with a scheme (`https:`, and
 * `file:` too: OCTX-834 F9 leaves it alone rather than translating it into something the editor
 * cannot read), a protocol-relative `//host/…`, and a bare fragment. A Windows drive path is
 * checked FIRST as absolute, so `C:/…` is not read as a one-letter scheme.
 */
const URL_OR_FRAGMENT = /^(?:[A-Za-z][A-Za-z0-9+.-]*:|\/\/|#)/u;
/**
 * An absolute filesystem path, POSIX or Windows (`C:/...`), after separators are normalized. A
 * single leading slash on purpose: `//host/…` is protocol-relative, and a UNC path normalizes to
 * the same shape, so neither is rewritten as a filesystem path (OCTX-834 F9).
 */
const ABSOLUTE_PATH = /^(?:\/(?!\/)|[A-Za-z]:\/)/u;

/**
 * What a schema rewrite needs to place one value: the workspace root the two data directories live
 * under, and the rewriting file's own directory before and after the move.
 */
export interface SchemaRewriteLocation {
  readonly root: string;
  readonly from: string;
  readonly to: string;
}

const slashed = (value: string): string => value.replaceAll("\\", "/");

/**
 * One path value, mapped onto the new layout.
 *
 * The data directory gets one level DEEPER (`.lore/` -> `.opum/context/`), so a relative value
 * cannot be rewritten by substitution: `../.lore/x` written into `.opum/context/x/` would resolve
 * to `.opum/context/.lore/x`. What must be preserved is the FILE the value pointed at, so the old
 * value is resolved against the file's old directory, mapped into the new directory when it lived
 * under the legacy one, and expressed relative to the file's new directory. A relative value that
 * never mentioned `.lore/` still shifts by the same level. An absolute path under the legacy
 * directory maps directly and stays absolute, and a URL is left exactly as it was.
 */
export function rewriteSchemaPathValue(value: string, location: SchemaRewriteLocation): string {
  const text = value.trim();
  if (text === "") return value;
  const windows = text.includes("\\");
  const normalized = slashed(text);
  // Absolute BEFORE the URL test: `C:/…` is a drive path, not a one-letter URI scheme.
  const absolute = ABSOLUTE_PATH.test(normalized);
  if (!absolute && URL_OR_FRAGMENT.test(normalized)) return value;
  const legacyRoot = posix.join(slashed(location.root), LEGACY_DATA_DIRECTORY);
  const newRoot = posix.join(slashed(location.root), NEW_DATA_DIRECTORY);
  const target = posix.normalize(absolute ? normalized : posix.join(slashed(location.from), normalized));
  const moves = target === legacyRoot || target.startsWith(`${legacyRoot}/`);
  // A file that does NOT itself move keeps every value that resolves outside the legacy directory
  // byte-identical: normalization alone is not a reason to rewrite someone's modeline. The docs
  // bundle is this case — its files stay where they are, and only the values that resolve into the
  // moving `.lore/` directory need to change (OCTX-834 F2).
  if (!moves && slashed(location.from) === slashed(location.to)) return value;
  const mapped = moves ? posix.join(newRoot, posix.relative(legacyRoot, target)) : target;
  const next = absolute ? mapped : posix.relative(slashed(location.to), mapped) || ".";
  return windows ? next.replaceAll("/", "\\") : next;
}

/**
 * `.lore/` -> `.opum/context/` inside `$schema` values only, in every key form a repository can
 * carry one (OCTX-834 F9):
 *
 *   - JSON `"$schema": "…"` and YAML `$schema: "…"` / `$schema: …` — the mapping-key form;
 *   - TOML `"$schema" = "…"` (a TOML bare key cannot contain `$`, so the key is always quoted);
 *   - the `# yaml-language-server: $schema=…` modeline lore itself writes.
 *
 * The key is captured and re-emitted verbatim; only the value goes through
 * {@link rewriteSchemaPathValue}. Passes are ordered so a value is rewritten once: the TOML form
 * needs `=`, and the modeline form needs an unquoted `=`, so neither can re-match a value the
 * colon pass just rewrote.
 */
export function rewriteSchemaPaths(text: string, location: SchemaRewriteLocation): string {
  return (
    text
      // JSON / YAML key form. The quoted alternative comes first so a JSON key is not re-read as a
      // bare YAML key; the unquoted alternative stops at whitespace, a quote, or a YAML comment.
      .replace(
        /("\$schema"|\$schema(?![\w-]))(\s*:\s*)("(?:[^"\\\n]|\\.)*"|'[^'\n]*'|[^\s"'#]+)/gu,
        (_all, key: string, separator: string, raw: string) => `${key}${separator}${rewriteSchemaValue(raw, location)}`,
      )
      // TOML quoted-key form.
      .replace(
        /("\$schema"|'\$schema')(\s*=\s*)("(?:[^"\\\n]|\\.)*"|'[^'\n]*')/gu,
        (_all, key: string, separator: string, raw: string) => `${key}${separator}${rewriteSchemaValue(raw, location)}`,
      )
      // The yaml-language-server modeline lore writes: `$schema=<path>`, unquoted.
      .replace(
        /(\$schema=)(\S*)/gu,
        (_all, key: string, value: string) => `${key}${rewriteSchemaPathValue(value, location)}`,
      )
  );
}

/**
 * One captured `$schema` value, rewritten and re-emitted in the quoting it arrived in. A
 * double-quoted value is JSON-decoded before the path maths (`\\` is one backslash on disk) and
 * re-encoded afterwards; a single-quoted value is a literal string; an unquoted value is taken as
 * written. A double-quoted value this cannot decode is left exactly as it stands.
 */
function rewriteSchemaValue(raw: string, location: SchemaRewriteLocation): string {
  if (raw.startsWith("'")) return `'${rewriteSchemaPathValue(raw.slice(1, -1), location)}'`;
  if (!raw.startsWith('"')) return rewriteSchemaPathValue(raw, location);
  const value = unescapeJson(raw.slice(1, -1));
  if (value === null) return raw;
  const next = rewriteSchemaPathValue(value, location);
  return next === value ? raw : `"${escapeJson(next)}"`;
}

function unescapeJson(raw: string): string | null {
  try {
    return JSON.parse(`"${raw}"`) as string;
  } catch {
    return null;
  }
}

function escapeJson(value: string): string {
  return JSON.stringify(value).slice(1, -1);
}

/**
 * `.lore/` -> `.opum/context/` between the managed markers, and only there. Those paths are
 * repository-root relative, so only the directory name moves.
 */
export function rewriteManagedBlock(text: string): string {
  return text.replace(
    BLOCK,
    (_all, open: string, body: string, close: string) => `${open}${rewritePathValue(body)}${close}`,
  );
}

/** A repo-root-relative `.lore/` mention in prose, and nothing else. */
function rewritePathValue(value: string): string {
  return value
    .split(`${LEGACY_DATA_DIRECTORY}/`)
    .join(`${NEW_DATA_DIRECTORY}/`)
    .replace(/\.lore(?=\\)/gu, NEW_DATA_DIRECTORY);
}

function git(root: string, args: readonly string[], input?: string): { code: number; stdout: string; stderr: string } {
  const result = spawnSync("git", ["-C", root, ...args], {
    encoding: "utf8",
    ...(input === undefined ? {} : { input }),
  });
  return { code: result.status ?? 1, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

/** True only for a symbolic link. `stat` follows one, so the classification above cannot tell a
 * real `.lore/` from a link pointing anywhere. */
async function isSymlink(path: string): Promise<boolean> {
  try {
    return (await lstat(path)).isSymbolicLink();
  } catch {
    return false;
  }
}

/** Whether anything at all is at `path`, a link included. */
async function pathExists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * The file's text, or null when its bytes are not UTF-8. A file migrate cannot decode is moved
 * unchanged rather than decoded and re-encoded: rewriting it would replace every byte outside
 * ASCII, and no `$schema` value needs that. `ignoreBOM` keeps a BOM as U+FEFF, so a file that has
 * one keeps it.
 */
async function readUtf8(path: string): Promise<string | null> {
  const bytes = await readFile(path);
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return null;
  }
}

/**
 * Every regular file under `directory`, skipping `.git` and anything that is its own repository
 * (OCTX-834 F10). A nested checkout or a submodule inside the data directory or the docs bundle is
 * another repository's working tree: rewriting a `$schema` in it would edit that repository, and
 * `git add` on a path inside a gitlink stages the pointer, not the file. A gitlink's `.git` is a
 * file and a nested checkout's is a directory; {@link pathExists} catches either. Symbolic links
 * are skipped by construction — `Dirent.isDirectory()` is false for them, so the walk never
 * follows one out of the tree.
 */
async function walk(directory: string): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === ".git") continue;
      if (await pathExists(join(path, ".git"))) continue;
      out.push(...(await walk(path)));
    } else if (entry.isFile()) out.push(path);
  }
  return out;
}

/**
 * The skill paths to report: written no longer, present, and carrying lore's own generated
 * marker.
 *
 * The two path sets are PARAMETERS, defaulted to the module's own, so the rule can be proved in
 * both directions without editing the constants: a caller (or a test) can name a path the module
 * no longer writes and see it reported, and the same file at a path it still writes is not.
 */
export async function leftoverSkillPaths(
  root: string,
  legacyPaths: readonly string[] = LEGACY_SKILL_PATHS,
  currentPaths: readonly string[] = CURRENT_SKILL_PATHS,
): Promise<string[]> {
  const found: string[] = [];
  for (const path of legacyPaths) {
    if (currentPaths.includes(path)) continue;
    const file = join(root, path);
    if (!existsSync(file)) continue;
    const text = await readUtf8(file);
    if (text !== null && GENERATED_SKILL_MARKERS.some((marker) => text.includes(marker))) found.push(path);
  }
  return found;
}

export async function migrateDataDirectory(root: string, options: MigrateOptions): Promise<MigrationReport> {
  const legacyPath = join(root, LEGACY_DATA_DIRECTORY);
  const newPath = join(root, NEW_DATA_DIRECTORY);
  const newParent = dirname(newPath);
  const [hasLegacy, hasNew] = await Promise.all([isDirectory(legacyPath), isDirectory(newPath)]);
  const leftovers = await leftoverSkillPaths(root);
  const base = {
    dryRun: options.dryRun,
    from: `${LEGACY_DATA_DIRECTORY}/`,
    to: `${NEW_DATA_DIRECTORY}/`,
    moves: [],
    rewrites: [],
    staged: false,
    leftovers,
    dirty: [],
    ignored: [],
  } as const;

  if (await isSymlink(legacyPath))
    throw new MigrationConflict(
      `${LEGACY_DATA_DIRECTORY} in this workspace is a symbolic link, and migrate will not follow it: moving the link would either move its target or leave the records behind, and nothing on disk says which the workspace meant. Replace it with a real directory, or move the records by hand; nothing was written.`,
    );
  if (!hasLegacy)
    return {
      ...base,
      outcome: hasNew ? "already-migrated" : "nothing-to-migrate",
      message: hasNew
        ? `Already migrated: ${NEW_DATA_DIRECTORY}/ is the data directory and ${LEGACY_DATA_DIRECTORY}/ is absent. Nothing was written.`
        : `Nothing to migrate: neither ${LEGACY_DATA_DIRECTORY}/ nor ${NEW_DATA_DIRECTORY}/ exists. Nothing was written.`,
    };
  // The destination side (OCTX-834 F4). A symlinked `.opum` or `.opum/context` would aim the move
  // outside the repository: `rename` follows the link, the records land where it points, and
  // staging then fails after `.lore/` is already gone, with a remedy that fails the same way. Both
  // are refused before anything is written, naming the link.
  if (await isSymlink(newParent))
    throw new MigrationConflict(
      `${dirname(NEW_DATA_DIRECTORY)} in this workspace is a symbolic link, and migrate will not write through it: the records would be moved to whatever it points at, outside the repository, and staging would fail after ${LEGACY_DATA_DIRECTORY}/ was already gone. Replace ${dirname(NEW_DATA_DIRECTORY)} with a real directory; nothing was written.`,
    );
  if (await isSymlink(newPath))
    throw new MigrationConflict(
      `${NEW_DATA_DIRECTORY} in this workspace is a symbolic link, and migrate will not write through it: the move would follow the link and leave the records outside the repository. Remove the link and let migrate create the directory; nothing was written.`,
    );
  if (hasNew)
    throw new MigrationConflict(
      `Both ${LEGACY_DATA_DIRECTORY}/ and ${NEW_DATA_DIRECTORY}/ exist, so migrate will not merge them. Reconcile the two into ${NEW_DATA_DIRECTORY}/ by hand; nothing was written.`,
    );

  // The plan: which files change, and where each one is written BEFORE the move. `write` is the
  // file's current (legacy) path; `report` is the path it will have afterwards, which is what the
  // report names.
  const rewrites: MigrationRewrite[] = [];
  const edits: { readonly write: string; readonly before: string; readonly content: string }[] = [];
  for (const file of await walk(legacyPath)) {
    if (!REWRITABLE.test(file)) continue;
    const before = await readUtf8(file);
    if (before === null) continue;
    const migrated = join(NEW_DATA_DIRECTORY, relative(legacyPath, file));
    const after = rewriteSchemaPaths(before, {
      root,
      from: dirname(file),
      to: dirname(join(root, migrated)),
    });
    if (after === before) continue;
    const path = migrated.replaceAll("\\", "/");
    rewrites.push({ path, kind: "schema-path" });
    edits.push({ write: file, before, content: after });
  }
  // The docs bundle (OCTX-834 F2). Its files do not move, but the schemas their modelines name do:
  // `lore new` writes `$schema=…` into every concept under {@link DOCS_DIR}, pointing into the
  // legacy directory. Every rewritable file there is scanned; only values that resolve into the
  // legacy directory change, because the rewrite is fed the file's unchanged directory as both
  // `from` and `to`.
  const docsRoot = join(root, DOCS_DIR);
  if (await isDirectory(docsRoot)) {
    for (const file of await walk(docsRoot)) {
      if (!REWRITABLE.test(file)) continue;
      const before = await readUtf8(file);
      if (before === null) continue;
      const after = rewriteSchemaPaths(before, { root, from: dirname(file), to: dirname(file) });
      if (after === before) continue;
      const path = relative(root, file).replaceAll("\\", "/");
      rewrites.push({ path, kind: "schema-path" });
      edits.push({ write: file, before, content: after });
    }
  }
  for (const name of INSTRUCTION_FILES) {
    const file = join(root, name);
    if (!existsSync(file)) continue;
    const before = await readUtf8(file);
    if (before === null) continue;
    // These do not move either, so a `$schema` in one is handled exactly like a docs-bundle value;
    // the managed block is the root-relative rewrite it also needs.
    const after = rewriteManagedBlock(rewriteSchemaPaths(before, { root, from: dirname(file), to: dirname(file) }));
    if (after === before) continue;
    rewrites.push({ path: name, kind: "instruction-block" });
    edits.push({ write: file, before, content: after });
  }

  const inWorktree = git(root, ["rev-parse", "--is-inside-work-tree"]).stdout.trim() === "true";
  // `.lore` covers every rewrite inside the moving directory; the docs and instruction rewrites
  // do not live under it, so each is named on its own.
  const touched = [
    LEGACY_DATA_DIRECTORY,
    ...new Set(rewrites.map((rewrite) => rewrite.path).filter((path) => !path.startsWith(`${LEGACY_DATA_DIRECTORY}/`))),
  ];
  let dirty: string[] = [];
  let ignored: string[] = [];
  if (inWorktree) {
    const status = git(root, ["status", "--porcelain=v1", "--untracked-files=all", "--", ...touched]);
    if (status.code !== 0)
      throw new MigrationConflict(`git status failed, so a clean tree cannot be confirmed: ${status.stderr.trim()}`);
    dirty = status.stdout
      .split("\n")
      .filter((line) => line.length > 0)
      .map((line) => line.slice(3));
    // Gitignored files are invisible to `git status`, but the walk rewrites them anyway, so git
    // cannot back up their bytes and `git add` refuses to stage them (OCTX-834 F6). The check is
    // scoped to the files this run would actually rewrite — an ignored cache file with no modeline
    // does not stop a migration. The new data directory is checked too: if `.opum/` is ignored,
    // the move cannot be staged, and the remedy a staging failure would print fails the same way.
    const ignoreTargets = [
      ...new Set([...edits.map((edit) => relative(root, edit.write).replaceAll("\\", "/")), `${NEW_DATA_DIRECTORY}/`]),
    ];
    const checkIgnore = git(root, ["check-ignore", "--stdin"], `${ignoreTargets.join("\n")}\n`);
    if (checkIgnore.code === 0) {
      ignored = checkIgnore.stdout.split("\n").filter((line) => line.length > 0);
    } else if (checkIgnore.code !== 1) {
      throw new MigrationConflict(
        `git check-ignore failed, so the ignored state of the touched paths cannot be confirmed: ${checkIgnore.stderr.trim()}; nothing was written.`,
      );
    }
  }

  const moves = [{ from: `${LEGACY_DATA_DIRECTORY}/`, to: `${NEW_DATA_DIRECTORY}/` }];
  const planned = { ...base, moves, rewrites, staged: inWorktree, dirty, ignored };
  if (options.dryRun) {
    // A dry run ALWAYS prints the plan, including one a real run would refuse (OCTX-834 F7); the
    // entries that would block it are carried in `dirty`/`ignored`, and the caller exits 5.
    const refused = dirty.length > 0 || ignored.length > 0;
    return {
      ...planned,
      outcome: "planned",
      message: `Dry run: would move ${LEGACY_DATA_DIRECTORY}/ to ${NEW_DATA_DIRECTORY}/ and rewrite ${rewrites.length} file(s)${inWorktree ? ", staging with git and never committing" : ""}. Nothing was written.${refused ? " A real run would refuse under the paths listed below; nothing would be written." : ""}`,
    };
  }
  if (dirty.length > 0)
    throw new MigrationConflict(
      `The tree has uncommitted changes under the paths migrate would touch (${touched.join(", ")}): ${dirty.join(
        ", ",
      )}. Commit or stash them first; nothing was written.`,
    );
  if (ignored.length > 0)
    throw new MigrationConflict(
      `Files migrate would rewrite are gitignored, so git cannot back up the rewrite and cannot stage it: ${ignored.join(
        ", ",
      )}. Track them (git add -f) or delete them, then re-run; nothing was written.`,
    );

  // Every content write lands BEFORE the move, and a throw undoes every step this run completed:
  // each file it rewrote is restored from the bytes held in memory, the parent directory it
  // created is removed, and the move does not happen. Not a moved directory whose rewrites never
  // ran, which `already-migrated` would report as finished and never repair, and not a legacy tree
  // migrate itself made dirty, which the next run would refuse. A process killed mid-run is
  // outside this guarantee: there is no journal and no backup beyond git (OCTX-834 F11).
  const parentExisted = await pathExists(newParent);
  const write = options.writeFile ?? ((path: string, content: string) => writeFile(path, content, "utf8"));
  const written: { readonly path: string; readonly before: string }[] = [];
  let moved = false;
  try {
    for (const edit of edits) {
      // Pushed BEFORE the write (OCTX-834 F3): a failing write can leave the file truncated
      // (ENOSPC after a short write, EIO), and the bytes in hand are the only copy this run has.
      written.push({ path: edit.write, before: edit.before });
      await write(edit.write, edit.content);
    }
    await mkdir(newParent, { recursive: true });
    if (inWorktree) {
      const result = git(root, ["mv", LEGACY_DATA_DIRECTORY, NEW_DATA_DIRECTORY]);
      moved = result.code === 0;
    }
    // Outside a worktree, or when the directory is not tracked by git at all.
    if (!moved) await (options.move ?? rename)(legacyPath, newPath);
  } catch (error) {
    const unrestored: string[] = [];
    for (const undo of written.reverse()) {
      // A failed write may have truncated the file or not touched it at all (a permission denial
      // happens before the truncate). Comparing the bytes in hand first means a file this run
      // never changed is not reported as unrestorable when it also cannot be written back.
      try {
        if ((await readUtf8(undo.path)) === undo.before) continue;
      } catch {
        // Fall through to the restore attempt, whose own failure is what gets reported.
      }
      try {
        await writeFile(undo.path, undo.before, "utf8");
      } catch {
        unrestored.push(relative(root, undo.path).replaceAll("\\", "/"));
      }
    }
    // The parent directory is migrate's own (`<root>/.opum`), so when this run created it and it
    // is still empty it goes too; a non-empty one is left. `rmdir`, not `rm`: `fs.rm` refuses a
    // directory without `recursive: true` (Bun 1.3.14 raises EFAULT, Node 24 ERR_FS_EISDIR, both
    // leaving it in place), which would silently leave the empty parent behind. `rmdir` is
    // exactly the wanted semantics — remove an empty directory, throw on a non-empty one.
    if (!parentExisted)
      try {
        await rmdir(newParent);
      } catch {
        // Not empty, or not ours to remove: leaving it changes nothing.
      }
    if (unrestored.length > 0)
      throw new MigrationConflict(
        `A rewrite failed (${error instanceof Error ? error.message : String(error)}) and ${unrestored.join(", ")} could not be put back, so the workspace is partly rewritten. Nothing was moved. Restore those files from git, then re-run.`,
      );
    throw error;
  }
  if (inWorktree) {
    // `git mv` already staged the move of every tracked file; the rewrites and an untracked
    // directory moved by plain rename still need adding.
    const paths = [...rewrites.map((r) => r.path), ...(moved ? [] : [NEW_DATA_DIRECTORY])];
    const add = paths.length === 0 ? null : git(root, ["add", "-A", "--", ...paths]);
    if (add !== null && add.code !== 0)
      // Deliberately NOT rolled back: the workspace is migrated and correct on disk, and undoing
      // it to leave only the index consistent would be the worse of the two states. Exit 6 (drift)
      // because a retry reports this as already migrated and would never repair the index; the
      // remedy is the git command named here.
      throw new MigrationStagingFailure(
        `Moved ${LEGACY_DATA_DIRECTORY}/ to ${NEW_DATA_DIRECTORY}/ and rewrote ${rewrites.length} file(s), but staging them failed: ${add.stderr.trim()} Run: git add -A -- ${paths.join(" ")}`,
      );
  }
  return {
    ...planned,
    outcome: "migrated",
    message: `Moved ${LEGACY_DATA_DIRECTORY}/ to ${NEW_DATA_DIRECTORY}/ and rewrote ${rewrites.length} file(s)${inWorktree ? "; staged with git, not committed" : ""}.`,
  };
}

/**
 * The lines a consumer sees when a legacy skill file is still on disk (DEC-317 (a3)): migrate only
 * prints them, and never deletes the file.
 */
export function leftoverSkillLines(report: MigrationReport): string[] {
  return report.leftovers.map(
    (path) =>
      `Leftover: ${path} is from the pre-rename release and is not removed by migrate. Regenerate the skill, then delete ${dirname(path)}/ by hand.`,
  );
}
