import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { lstat, mkdir, readdir, readFile, rename, rmdir, stat, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, posix, relative, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { type ChildAnswer, type childAnswer, TempFolderError } from "../adapters/child-answer";
import { assertMinimumVersion } from "../adapters/data-directory";
import { gitQuestion, gitWrite } from "../adapters/git";
import { GitAnswerError, judgeGitAnswer } from "../adapters/git-answer";
import { composesNames, gitComposed } from "../adapters/git-names";
import { LoreError, throwRefusal } from "../errors";
import { AGENT_BLOCK_LABEL, CLAUDE_MD_REL_PATH, SKILL_REL_PATH } from "./agent-bridge";
import { GEMINI_MD_REL_PATH } from "./antigravity-bridge";
import {
  AGENTS_MD_REL_PATH,
  CODEX_LEGACY_SKILL_REL_PATH,
  CODEX_SKILL_MARKER,
  CODEX_SKILL_REL_PATH,
} from "./codex-bridge";
import { inStartedName } from "./command-name";
import { LEGACY_DATA_DIRECTORY, NEW_DATA_DIRECTORY } from "./data-directory";
import { type LeftoverRefusal, leftoverWriteText, surveyLeftoverFolders } from "./leftover-folder";
import { minimumRefusal, readProjectSettings } from "./minimum-version";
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
 * qualify. The structure, the orderings below and the failure semantics are carried over; what
 * differs is lore's own layout, its error seams and its leftover-skill rule, each called out where
 * it appears.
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
 * In git, the directory is renamed on disk and ONE `git update-index` then records the move and its
 * rewrites (OCTX-961): git replaces its index in one step, so a move is recorded or it is not. A
 * file on disk and an index entry are the same file when git on this machine takes them for one,
 * and every path given to git has the index's spelling ({@link GitNames}).
 *
 * The failure guarantee, stated exactly (OCTX-834 F11): a throw undoes every step this run
 * completed — each file it rewrote is restored from bytes held in memory, the parent directory it
 * created is removed, and the move does not happen. A run killed mid-way has no journal and no
 * backup beyond git. The next run knows a file migrate had already rewritten by comparing it with
 * git's index, and does not rewrite it again. Where nothing can be compared (outside git, or an
 * untracked data directory) a relative value in a file inside the old folder that points OUTSIDE
 * that folder can gain one more `..`; every other rewrite is safe to repeat.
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
 * (OCTX-834 F5). The older `lore` footer spellings stay beside the new `opum-context` ones so a
 * skill written by 0.15.1 or by the earlier dev tree is still recognised as ours (OCTX-958). */
const GENERATED_SKILL_MARKERS = [
  "<!-- Generated by `opum-context agents`",
  "<!-- Generated by `lore agents`",
  "Generated from src/core/agent-bridge.ts",
  CODEX_SKILL_MARKER,
  "<!-- Generated by `lore init --codex`",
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
  /** True only when git's index holds the move: false outside git, for an untracked folder, and for a dry run. */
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
export class MigrationConflict extends Error {
  constructor(
    message: string,
    /** The hint, `input` and printed lines of a refusal that have them (OCTX-991: both folders);
     * the command layer hands all three on when present. */
    readonly refusal?: Pick<LeftoverRefusal, "printed"> &
      Partial<Pick<LeftoverRefusal, "hint" | "input" | "removable">>,
  ) {
    super(message);
  }
}

/**
 * Git's state does not, or cannot be shown to, record the move: the one staging step failed, the
 * index still lists the old paths, git ignores the new folder, or git could not be read. Maps to
 * exit 6 (drift). A retry does not repair it; the message names what does.
 */
export class MigrationStagingFailure extends Error {}

/**
 * Started in a subfolder: neither data directory is here, but `workspace`, a parent inside the same
 * git repository, holds the old one. Nothing was written.
 */
export class MigrationElsewhere extends Error {
  constructor(readonly workspace: string) {
    super(`${join(workspace, LEGACY_DATA_DIRECTORY)} exists above this folder`);
  }
}

/**
 * The nearest parent of `root`, up to and including the top of the git repository, that holds the
 * old data directory, by the same is-a-directory test `root` itself gets. Null outside a
 * repository, and where a nearer parent holds only the new one.
 */
async function oldWorkspaceAbove(root: string): Promise<string | null> {
  if (!(await hasGitEntryAtOrAbove(root))) return null;
  let directory = resolve(root);
  while (!(await pathExists(join(directory, ".git")))) {
    directory = dirname(directory);
    if (await isDirectory(join(directory, LEGACY_DATA_DIRECTORY))) return directory;
    if (await isDirectory(join(directory, NEW_DATA_DIRECTORY))) return null;
  }
  return null;
}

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
 *
 * `filePath` is the file whose text this is. JSON is parsed data, so only a real `"$schema"` key
 * with a double-quoted value is rewritten there — text strings holding a modeline or a YAML-like
 * `$schema:` must survive — and the parsed result is checked against the old value with only its
 * `$schema` values mapped. Every other file adjusts a double-quoted `"$schema"` key with a
 * double-quoted value wherever it stands on a line; the unquoted and single-quoted key forms run
 * only where the key starts a line (after blanks, `- ` or `{`), and the modeline only on a comment
 * line, so prose and double-quoted strings holding `\n` are left alone (OCTX-1013).
 */
export function rewriteSchemaPaths(text: string, location: SchemaRewriteLocation, filePath = ""): string {
  if (/\.json$/iu.test(filePath)) {
    const next = text.replace(
      /("\$schema"\s*:\s*)("(?:[^"\\\n]|\\.)*")/gu,
      (_all, key: string, raw: string) => `${key}${rewriteSchemaValue(raw, location)}`,
    );
    const refuse = (): never => {
      const name = filePath === "" ? "The JSON file" : filePath;
      throw new MigrationConflict(
        `Rewriting $schema paths in ${name} would change its parsed JSON content. Nothing was written; fix its $schema value and run migrate again.`,
      );
    };
    let oldParsed: unknown;
    try {
      oldParsed = JSON.parse(text);
    } catch {
      // A .json file that doesn't parse is rewritten without the comparison, as before.
      return next;
    }
    let nextParsed: unknown;
    try {
      nextParsed = JSON.parse(next);
    } catch {
      refuse();
    }
    if (!isDeepStrictEqual(nextParsed, rewriteSchemaInParsedValue(oldParsed, location))) refuse();
    return next;
  }
  const lineKey = "[ \\t]*(?:-[ \\t]+|\\{[ \\t]*)?";
  return text
    .replace(
      new RegExp(
        `^(${lineKey})("\\$schema"|'\\$schema'|\\$schema(?![\\w-]))([ \\t]*:[ \\t]*)("(?:[^"\\\\\\n]|\\\\.)*"|'[^'\\n]*'|[^\\s"'#]+)`,
        "gmu",
      ),
      (_all, prefix: string, key: string, separator: string, raw: string) =>
        // A double-quoted key with a double-quoted value is left to the anywhere-on-a-line pass
        // below, which rewrites it once; adjusting it here too would apply the path twice.
        key === '"$schema"' && raw.startsWith('"')
          ? `${prefix}${key}${separator}${raw}`
          : `${prefix}${key}${separator}${rewriteSchemaValue(raw, location)}`,
    )
    .replace(
      new RegExp(`^(${lineKey})("\\$schema"|'\\$schema')([ \\t]*=[ \\t]*)("(?:[^"\\\\\\n]|\\\\.)*"|'[^'\\n]*')`, "gmu"),
      (_all, prefix: string, key: string, separator: string, raw: string) =>
        `${prefix}${key}${separator}${rewriteSchemaValue(raw, location)}`,
    )
    .replace(
      /("\$schema"[ \t]*:[ \t]*)("(?:[^"\\\n]|\\.)*")/gu,
      (_all, key: string, raw: string) => `${key}${rewriteSchemaValue(raw, location)}`,
    )
    .replace(/^[ \t]*#.*$/gmu, (line) =>
      line.replace(
        /(\$schema=)(\S*)/gu,
        (_all, key: string, value: string) => `${key}${rewriteSchemaPathValue(value, location)}`,
      ),
    );
}

/** The parsed JSON with only the string values of `$schema` keys mapped, for the OCTX-1013 check. */
function rewriteSchemaInParsedValue(value: unknown, location: SchemaRewriteLocation): unknown {
  if (Array.isArray(value)) return value.map((item) => rewriteSchemaInParsedValue(item, location));
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>).map(([key, entry]) => [
      key,
      key === "$schema" && typeof entry === "string"
        ? rewriteSchemaPathValue(entry, location)
        : rewriteSchemaInParsedValue(entry, location),
    ]),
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

// The three tests below take a name in any case, because git's index may spell `CLAUDE.md` as
// `claude.md`. Where git tells the two apart, it is asked for the exact names only, so no other
// spelling arrives here.

/** Whether a workspace-root-relative path is one of the root instruction files migrate rewrites. */
function isInstructionFile(relPath: string): boolean {
  return INSTRUCTION_FILES.some((name) => name.toLowerCase() === relPath.toLowerCase());
}

/** Whether a workspace-root-relative path is inside `folder`. */
function isUnder(folder: string, relPath: string): boolean {
  return relPath.slice(0, folder.length + 1).toLowerCase() === `${folder}/`.toLowerCase();
}

/** Where a path under the legacy directory is after the move; any other path does not move. */
function movedPath(relPath: string): string {
  return isUnder(LEGACY_DATA_DIRECTORY, relPath)
    ? `${NEW_DATA_DIRECTORY}${relPath.slice(LEGACY_DATA_DIRECTORY.length)}`
    : relPath;
}

/**
 * The rewrite of ONE file, named by its path BEFORE the move. A file that does not move has one
 * directory for `from` and `to`, so only `$schema` values that resolve into the legacy directory
 * change; an instruction file also has its managed block rewritten. The plan and every comparison
 * with git's index call this one function, so what migrate would have written cannot drift.
 */
function rewriteFile(root: string, relPath: string, text: string): string {
  const from = dirname(join(root, relPath));
  const schema = rewriteSchemaPaths(text, { root, from, to: dirname(join(root, movedPath(relPath))) }, relPath);
  return isInstructionFile(relPath) ? rewriteManagedBlock(schema) : schema;
}

/** Compare texts with CRLF and LF treated as equal (core.autocrlf checkouts). */
function normalizeLineEndings(text: string): string {
  return text.replaceAll("\r\n", "\n");
}

interface GitResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
  /** Node's spawn error when `git` never started (not installed, not executable). */
  readonly spawnError?: string;
  /**
   * The finished child answer the real transport records, so the ignored-file questions can judge
   * it (OCTX-970); absent when `git` never started.
   */
  readonly answer?: ChildAnswer;
}

/** A large index or docs bundle can list many paths; 64 MB fits them, and an overflow is an error. */
const GIT_MAX_BUFFER = 64 * 1024 * 1024;

function git(root: string, args: readonly string[], input?: string): GitResult {
  try {
    // Migrate is the one exception to the fixed question settings (OCTX-1008): it changes a project
    // on its owner's order, and its answers have to match what `git add` will store, so the
    // repository's filters stay as they are (`keepFilters`) — the fixed settings still keep hooks,
    // fsmonitor, signature programs and transports from starting. `update-index` writes and runs
    // the user's clean filters, so it gets the user's environment untouched (OCTX-970).
    const result =
      args[0] === "update-index"
        ? gitWrite(root, ["-C", root, ...args], {
            maxBuffer: GIT_MAX_BUFFER,
            ...(input === undefined ? {} : { input }),
          })
        : gitQuestion(root, ["-C", root, ...args], {
            keepFilters: true,
            maxBuffer: GIT_MAX_BUFFER,
            ...(input === undefined ? {} : { input }),
          });
    return {
      code: result.exitCode ?? 1,
      stdout: result.stdout.toString("utf8"),
      stderr: result.stderr.toString("utf8"),
      answer: result,
    };
  } catch (error) {
    if (error instanceof LoreError) throw error;
    return {
      code: 1,
      stdout: "",
      stderr: "",
      spawnError: error instanceof Error ? error.message : String(error),
    };
  }
}

function gitSucceeded(result: GitResult): boolean {
  return result.spawnError === undefined && result.code === 0;
}

/** Why a git invocation failed: its spawn error, git's own stderr, or its exit status. */
function gitFailureReason(result: GitResult): string {
  if (result.spawnError !== undefined) return result.spawnError;
  const stderr = result.stderr.trim();
  if (stderr !== "") return stderr;
  const stdout = result.stdout.trim();
  if (stdout !== "") return stdout;
  return `git exited with status ${result.code}`;
}

/** The refusal for a git that cannot be read: exit 6 with git's own reason, never a guess. */
function unreadable(question: string, result: GitResult, lost?: GitAnswerError): MigrationStagingFailure {
  const reason = lost === undefined ? gitFailureReason(result) : lost.message;
  return new MigrationStagingFailure(`Could not ask git ${question}: ${withoutClosing(reason)}. Nothing was written.`);
}

/** The NUL-separated answer of a git call that must succeed, so no localized text is parsed. */
function askList(root: string, args: readonly string[], question: string): string[] {
  const result = git(root, args);
  // Empty is a real answer for a list; a killed child is named as what failed.
  judgeAnswer(result, `git ${args[0]}`, question, true);
  if (!gitSucceeded(result)) throw unreadable(question, result);
  return result.stdout.split("\0").filter((entry) => entry.length > 0);
}

/**
 * The content filter Git applies to each of `paths`, asked in one `git check-attr` call. A value of
 * `null` means no filter: `unspecified` and `unset` both read that way, so a rule that merely
 * unsets the attribute is not mistaken for one that filters.
 */
function filterAttributes(root: string, paths: readonly string[]): Map<string, string | null> {
  const question = "which content filters apply under the legacy data directory";
  const result = git(root, ["check-attr", "-z", "--stdin", "filter"], `${paths.join("\0")}\0`);
  judgeAnswer(result, "git check-attr -z --stdin filter", question);
  if (!gitSucceeded(result)) throw unreadable(question, result);
  const fields = result.stdout.split("\0");
  if (fields.at(-1) === "") fields.pop();
  if (fields.length !== paths.length * 3) throw unreadable(question, result);
  const filters = new Map<string, string | null>();
  for (let i = 0; i < fields.length; i += 3) {
    const value = fields[i + 2] as string;
    filters.set(fields[i] as string, value === "unspecified" || value === "unset" ? null : value);
  }
  return filters;
}

/** A literal path as a .gitattributes pattern: glob characters escaped and quoted where needed. */
function gitattributesPattern(path: string): string {
  const escaped = path.replace(/[\\*?[]/gu, (ch) => `\\${ch}`);
  if (!/[\s"\\]/u.test(path) && !path.startsWith("#")) return escaped;
  return `"${escaped.replace(/\\/gu, "\\\\").replace(/"/gu, '\\"')}"`;
}

/**
 * The refusal when tracked files would be filtered differently at their new paths, else null. A
 * single filter covers them with one wildcard line; several filters get one exact line per file,
 * because wildcard lines for different filters would override one another. The file to edit is
 * named from the top of the repository.
 */
function filterRefusal(root: string, prefix: string, tracked: readonly string[]): MigrationConflict | null {
  if (tracked.length === 0) return null;
  const filters = filterAttributes(
    root,
    tracked.flatMap((path) => [path, movedPath(path)]),
  );
  const affected: { readonly path: string; readonly before: string; readonly after: string | null }[] = [];
  for (const path of tracked) {
    const before = filters.get(path) ?? null;
    const after = filters.get(movedPath(path)) ?? null;
    if (before === null || before === after) continue;
    affected.push({ path, before, after });
  }
  if (affected.length === 0) return null;
  const attrFile = `${prefix}.gitattributes`;
  const distinct = new Set(affected.map(({ before }) => before));
  const first = affected[0] as (typeof affected)[number];
  if (distinct.size === 1 && tracked.every((path) => filters.get(path) === first.before)) {
    const line = `.opum/context/** filter=${first.before} diff=${first.before}`;
    const message = `${first.path} uses content filter \`${first.before}\` under ${LEGACY_DATA_DIRECTORY}/ but would use ${first.after === null ? "no filter" : `\`${first.after}\``} at ${movedPath(first.path)}, so staging the move would store different content. Add this line to ${attrFile} and commit it, then run migrate again; nothing was written:\n${line}`;
    return new MigrationConflict(message, { printed: message });
  }
  const lines = affected
    .map(({ path, before }) => `${gitattributesPattern(movedPath(path))} filter=${before} diff=${before}`)
    .join("\n");
  if (distinct.size === 1) {
    if (affected.length === 1) {
      const exact = `${gitattributesPattern(movedPath(first.path))} filter=${first.before} diff=${first.before}`;
      const message = `${first.path} uses content filter \`${first.before}\` under ${LEGACY_DATA_DIRECTORY}/ but would use ${first.after === null ? "no filter" : `\`${first.after}\``} at ${movedPath(first.path)}, so staging the move would store different content. Add this line to ${attrFile} and commit it, then run migrate again; nothing was written:\n${exact}`;
      return new MigrationConflict(message, { printed: message });
    }
    const message = `${affected.length} files under ${LEGACY_DATA_DIRECTORY}/ use content filter \`${first.before}\`, so one \`.opum/context/**\` line would also cover files that have none. Add these lines to ${attrFile} and commit them, then run migrate again; nothing was written:\n${lines}`;
    return new MigrationConflict(message, { printed: message });
  }
  const message = `${affected.length} files under ${LEGACY_DATA_DIRECTORY}/ use different content filters, so one \`.opum/context/**\` line cannot cover them all. Add these lines to ${attrFile} and commit them, then run migrate again; nothing was written:\n${lines}`;
  return new MigrationConflict(message, { printed: message });
}

/**
 * Whether a `.git` entry (a directory, or the file a linked worktree carries) exists at `root` or
 * any ancestor. This is how "no repository here" is told apart from "a repository is here but git
 * could not be asked": only with no `.git` entry is git skipped entirely, so a folder outside any
 * repository stays a clean success even when git is not installed.
 */
async function hasGitEntryAtOrAbove(root: string): Promise<boolean> {
  let directory = resolve(root);
  for (;;) {
    if (await pathExists(join(directory, ".git"))) return true;
    const parent = dirname(directory);
    if (parent === directory) return false;
    directory = parent;
  }
}

/** How git on this machine compares the name of a file on disk with an entry of its index. */
interface GitNames {
  /** Two names with one key are one file to git. */
  readonly key: (path: string) => string;
  /** The composed form in which git reads a name from disk, where it composes names. */
  readonly composed: (path: string) => string;
  /** Pathspecs for these plain ASCII names, in whatever case the index spells them. */
  readonly pathspecs: (names: readonly string[]) => string[];
}

/**
 * A boolean git setting. An unset one is exit 1 and reads false; a set one always prints `true` or
 * `false`, so a killed or empty answer is a lost one and refused, never read as false (OCTX-970).
 */
function gitSetting(root: string, key: string): boolean {
  const question = `for its ${key} setting`;
  const result = git(root, ["config", "--bool", key]);
  judgeAnswer(result, `git config --bool ${key}`, question);
  return result.stdout.trim() === "true";
}

/** Refuse a killed answer, or an empty one with exit 0, as the staging failure `question` names. */
function judgeAnswer(result: GitResult, command: string, question: string, emptyIsLegitimate = false): void {
  if (result.answer === undefined) return;
  try {
    judgeGitAnswer(result.answer, {
      command,
      consequence: `could not ask git ${question}`,
      hint: "check that git is healthy and rerun the command",
      emptyIsLegitimate,
    });
  } catch (error) {
    if (error instanceof GitAnswerError) throw unreadable(question, result, error);
    throw error;
  }
}

/** The rule for the repository at `root`; outside one (null) git is not asked and names stay as they are. */
function gitNames(root: string | null): GitNames {
  const compose = root !== null && composesNames((key) => gitSetting(root, key));
  const ignoreCase = root !== null && gitSetting(root, "core.ignorecase");
  const composed = (path: string) => gitComposed(path, compose);
  return {
    composed,
    // git folds ASCII letters only.
    key: (path) =>
      ignoreCase ? composed(path).replace(/[A-Z]+/gu, (letters) => letters.toLowerCase()) : composed(path),
    pathspecs: (names) => (ignoreCase ? names.map((name) => `:(icase)${name}`) : [...names]),
  };
}

/**
 * Finds the entry among `entries` that git takes a path for: the exact name first, then the one
 * entry with the same key. Where two entries share a key, only the exact name counts.
 */
function entryFinder(names: GitNames, entries: Iterable<string>): (path: string) => string | undefined {
  const exact = new Set(entries);
  const byKey = new Map<string, string | null>();
  for (const entry of exact) {
    const key = names.key(entry);
    byKey.set(key, byKey.has(key) ? null : entry);
  }
  return (path) => (exact.has(path) ? path : (byKey.get(names.key(path)) ?? undefined));
}

/** What git's index lists under the legacy directory: root-relative path -> file mode. */
function legacyIndex(root: string, names: GitNames): Map<string, string> {
  const lines = askList(
    root,
    ["ls-files", "-s", "-z", "--", ...names.pathspecs([LEGACY_DATA_DIRECTORY])],
    `whether ${LEGACY_DATA_DIRECTORY}/ is still in its index`,
  );
  return new Map(lines.map((line) => [line.slice(line.indexOf("\t") + 1), line.slice(0, 6)]));
}

/**
 * Refuses when git's empty list of tracked files under the legacy folder is not borne out, before
 * anything is moved (OCTX-970). `ls-files -s` answers empty both for a folder git does not track and
 * when its answer is lost, so two other questions must agree: a second listing of the index, and
 * HEAD. A path HEAD holds that the index does not is real only as a staged deletion, which is what a
 * finished, uncommitted migration leaves.
 */
function confirmUntracked(root: string, names: GitNames): void {
  const question = `whether ${LEGACY_DATA_DIRECTORY}/ is tracked`;
  const lost = () =>
    new MigrationStagingFailure(
      `Could not ask git ${question}: \`git ls-files -s\` gave no answer, although git holds files there. Nothing was written.`,
    );
  const listing = ["ls-files", "-z", "--", ...names.pathspecs([LEGACY_DATA_DIRECTORY])];
  if (askList(root, listing, question).length > 0) throw lost();

  const head = git(root, ["rev-parse", "--verify", "--quiet", "HEAD"]);
  judgeAnswer(head, "git rev-parse --verify --quiet HEAD", question);
  if (head.code === 1) return; // no commit yet
  if (!gitSucceeded(head)) throw unreadable(question, head);

  const folder = names.key(`${LEGACY_DATA_DIRECTORY}/`);
  const under = (path: string) => names.key(path).startsWith(folder);
  const committed = askList(root, ["ls-tree", "-r", "-z", "--name-only", "HEAD"], question).filter(under);
  if (committed.length === 0) return;
  const deletions = ["diff-index", "--cached", "--name-only", "-z", "--no-renames", "--diff-filter=D", "--relative"];
  const removed = new Set(askList(root, [...deletions, "HEAD"], question));
  if (committed.some((path) => !removed.has(path))) throw lost();
}

/**
 * The workspace root's own path inside the repository: "" at the top, else ending in `/`.
 *
 * The question ALWAYS answers a newline — a lone `"\n"` IS the real answer "the top level" — so a
 * zero-byte answer is a lost one, refused before the move exactly like a killed child (OCTX-970):
 * a lost prefix would make the uncommitted-changes check look under the wrong paths, or skip it.
 */
function repositoryPrefix(root: string): string {
  const probe = git(root, ["rev-parse", "--show-prefix"]);
  if (probe.answer !== undefined) {
    try {
      judgeGitAnswer(probe.answer, {
        command: "git rev-parse --show-prefix",
        consequence: "could not tell where this workspace is in the repository",
        hint: "check that git is healthy and rerun the command",
        emptyIsLegitimate: false,
        emptyIsBytes: true, // only zero bytes are a lost answer; "\n" is "the top level"
      });
    } catch (error) {
      if (error instanceof GitAnswerError) throw unreadable("where this workspace is in the repository", probe, error);
      throw error;
    }
  }
  if (!gitSucceeded(probe)) throw unreadable("where this workspace is in the repository", probe);
  return probe.stdout.replace(/\r?\n$/u, "");
}

/** The indexed bytes asked for in one `cat-file` call, unless one file alone is larger. */
const BLOB_PORTION = 16 * 1024 * 1024;

/**
 * The index's bytes of each path. `cat-file --batch-check` gives the sizes, and the contents are
 * then read in portions, so no total size is too large. A path git cannot give — unmerged, unknown,
 * or the call failing — is absent, which every caller reads as "cannot be certain".
 */
function indexBlobs(root: string, prefix: string, paths: readonly string[]): Map<string, Buffer> {
  const blobs = new Map<string, Buffer>();
  const asked = paths.filter((path) => !path.includes("\n"));
  const input = (some: readonly string[]) => some.map((path) => `:${prefix}${path}\n`).join("");
  if (asked.length === 0) return blobs;
  const sizes = git(root, ["cat-file", "--batch-check"], input(asked));
  // One line per asked path: a lost answer must not read as "these files changed" (OCTX-970).
  judgeAnswer(sizes, "git cat-file --batch-check", "for the indexed files");
  if (!gitSucceeded(sizes)) return blobs;
  const lines = sizes.stdout.split("\n");
  let portion: string[] = [];
  let total = 0;
  const read = () => {
    if (portion.length > 0) readPortion(root, input(portion), portion, total, blobs);
    portion = [];
    total = 0;
  };
  asked.forEach((path, i) => {
    const header = /^[0-9a-f]+ blob (\d+)$/u.exec(lines[i] ?? "");
    if (header === null) return;
    const size = Number(header[1]);
    if (total + size > BLOB_PORTION) read();
    portion.push(path);
    total += size;
  });
  read();
  return blobs;
}

/** One `cat-file --batch` of blobs whose sizes add up to `total`. */
function readPortion(
  root: string,
  input: string,
  asked: readonly string[],
  total: number,
  blobs: Map<string, Buffer>,
): void {
  // The headers need room too: well under 128 bytes each.
  let result: ReturnType<typeof childAnswer>;
  try {
    // The ONE question, with the filters kept: migrate's answers have to match what `git add`
    // will store (OCTX-1008).
    result = gitQuestion(root, ["-C", root, "cat-file", "--batch"], {
      keepFilters: true,
      input,
      maxBuffer: total + asked.length * 128 + 1024,
    });
  } catch (error) {
    if (error instanceof LoreError) throw error;
    throwRefusal(error);
    return;
  }
  const answered = { code: result.exitCode ?? 1, stdout: "", stderr: "", answer: result };
  judgeAnswer(answered, "git cat-file --batch", "for the indexed files");
  if (result.exitCode !== 0) return;
  const bytes = result.stdout;
  let at = 0;
  for (const path of asked) {
    const end = bytes.indexOf("\n", at);
    if (end < 0) break;
    const header = /^[0-9a-f]+ (\w+) (\d+)$/u.exec(bytes.toString("utf8", at, end));
    at = end + 1;
    if (header === null) continue;
    const size = Number(header[2]);
    if (header[1] === "blob") blobs.set(path, bytes.subarray(at, at + size));
    at += size + 1;
  }
}

interface DiskChange {
  /** `same` as the index, exactly `migrate`'s rewrite of it, or `other` (anything more, or unknown). */
  readonly kind: "same" | "migrate" | "other";
  /** Whether migrate would rewrite the indexed text (true when that cannot be read). */
  readonly rewrites: boolean;
}

/**
 * How the file on disk differs from the index, CRLF and LF made equal. `indexPath` is the path the
 * index knows (before the move), `diskPath` where the file is now.
 */
async function diskChange(
  root: string,
  indexPath: string,
  diskPath: string,
  indexed: Buffer | undefined,
): Promise<DiskChange> {
  if (indexed === undefined) return { kind: "other", rewrites: true };
  const text = REWRITABLE.test(indexPath) ? decodeUtf8(indexed) : null;
  const rewritten = text === null ? null : rewriteFile(root, indexPath, text);
  const rewrites = rewritten !== text;
  let disk: Buffer;
  try {
    disk = await readFile(join(root, diskPath));
  } catch {
    return { kind: "other", rewrites };
  }
  const bytes = (value: Buffer) => normalizeLineEndings(value.toString("latin1"));
  if (bytes(disk) === bytes(indexed)) return { kind: "same", rewrites };
  const now = decodeUtf8(disk);
  const migrated = now !== null && rewritten !== null && normalizeLineEndings(now) === normalizeLineEndings(rewritten);
  return { kind: migrated ? "migrate" : "other", rewrites };
}

/**
 * Quote one argument only when it needs it, in double quotes: cmd.exe and PowerShell do not strip
 * single ones. What a POSIX shell still reads inside them is escaped.
 */
function quoteArgument(value: string): string {
  if (/^[A-Za-z0-9_+=:./-]+$/u.test(value)) return value;
  return `"${value.replace(/[$`\\"]/gu, "\\$&")}"`;
}

/** A folder for `git -C`; git takes forward slashes on Windows, where a backslash would be escaped. */
const quoteFolder = (path: string): string => quoteArgument(process.platform === "win32" ? slashed(path) : path);

/** `git`, naming the workspace when it is below the top of the repository. */
const gitAt = (root: string, prefix: string): string =>
  prefix === "" ? "git" : `git -C ${quoteFolder(resolve(root))}`;

/** Whether git would read a path as a pattern rather than as itself. */
const PATHSPEC_MAGIC = /[*?[]|^:/u;
const literalPathspec = (path: string): string => (PATHSPEC_MAGIC.test(path) ? `:(literal)${path}` : path);
const excludePathspec = (path: string): string => `:(exclude${PATHSPEC_MAGIC.test(path) ? ",literal" : ""})${path}`;

/** At most five names, then a number. */
function nameSome(paths: readonly string[]): string {
  const rest = paths.length - 5;
  return `${paths.slice(0, 5).join(", ")}${rest > 0 ? ` and ${rest} more` : ""}`;
}

/**
 * New files under the new folder that had no twin in the index, a whole folder as one entry where
 * no twin lies under it. A file is its twin when git takes the two names for one file.
 */
function withoutTwin(names: GitNames, extra: readonly string[], twins: readonly string[]): string[] {
  const twinOf = entryFinder(names, twins);
  const folders = new Set<string>();
  for (const twin of twins) {
    for (let folder = posix.dirname(twin); folder !== "."; folder = posix.dirname(folder)) {
      folders.add(names.key(folder));
    }
  }
  const out = new Set<string>();
  for (const path of extra) {
    if (twinOf(path) !== undefined) continue;
    const parts = path.split("/");
    let length = 1;
    while (length < parts.length && folders.has(names.key(parts.slice(0, length).join("/")))) length += 1;
    out.add(parts.slice(0, length).join("/"));
  }
  return [...out];
}

/** Which of `paths` git's ignore rules match. A tracked path is never reported. */
function ignoredAmong(root: string, paths: readonly string[]): Set<string> {
  return new Set(ignoredWithRules(root, paths, "which files it ignores", false).keys());
}

/**
 * Which of `paths` git ignores, each with the rule that matches it where git names one (OCTX-970).
 * GIT decides: the set is the answer of the plain `git check-ignore -z --stdin`, asked for EVERY
 * `paths` at once — exit 0 with paths, or exit 1 with nothing for "none ignored"; an exit-0 empty
 * answer, a signal or any other exit is a lost one and is refused. `-v -n` is asked only to name the
 * rule and to prove by its record count that the answer is complete: one record per asked path,
 * `source <NUL> line <NUL> pattern <NUL> path`, the first three EMPTY where no rule matches
 * (measured; pinned in test/octx970-git-shapes.test.ts). It decides nothing: a path the plain answer
 * names with no rule there, or with a `!` rule, maps to `undefined`. `nothingWasWritten` picks the
 * claim a refusal carries: true before the move, false once the folder is moved.
 */
function ignoredWithRules(
  root: string,
  paths: readonly string[],
  question: string,
  nothingWasWritten: boolean,
): Map<string, string | undefined> {
  if (paths.length === 0) return new Map();
  const input = `${paths.join("\0")}\0`;
  const ask = (flags: readonly string[], command: string): GitResult => {
    const result = git(root, ["check-ignore", ...flags, "-z", "--stdin"], input);
    if (result.answer !== undefined) {
      try {
        judgeGitAnswer(result.answer, {
          command,
          consequence: `could not ask ${question}`,
          hint: "check that git is healthy and rerun the command",
          emptyIsLegitimate: false, // an exit 0 names at least one path
        });
      } catch (error) {
        if (error instanceof GitAnswerError) throw refusedIgnored(question, result, nothingWasWritten, error);
        throw error;
      }
    }
    if (result.spawnError !== undefined || result.code > 1) {
      throw refusedIgnored(question, result, nothingWasWritten);
    }
    return result;
  };

  const plain = ask([], "git check-ignore");
  const named = plain.stdout.split("\0").filter((path) => path !== "");
  // Exit 1 means "none ignored", so paths beside it are no answer git gives.
  if (plain.code === 1 && named.length > 0) throw refusedIgnored(question, plain, nothingWasWritten);

  const result = ask(["-v", "-n"], "git check-ignore -v -n");
  const fields = result.stdout.split("\0");
  if (fields.at(-1) === "") fields.pop();
  if (fields.length !== paths.length * 4) {
    // Fewer records than asked paths: a lost answer. The count is the proof, so the message says
    // exactly how much of the answer is missing.
    const answered = Math.floor(fields.length / 4);
    throw new MigrationStagingFailure(
      `Could not ask git ${question}: it answered for ${answered} of ${paths.length} path(s).${nothingWasWritten ? " Nothing was written." : ""}`,
    );
  }
  const rules = new Map<string, string>();
  for (let i = 0; i < fields.length; i += 4) {
    const source = fields[i] as string;
    const pattern = fields[i + 2] as string;
    if (source !== "" && !pattern.startsWith("!")) {
      rules.set(fields[i + 3] as string, `${source}:${fields[i + 1]}:${pattern}`);
    }
  }
  return new Map(named.map((path) => [path, rules.get(path)]));
}

/**
 * The refusal for a lost or failing ignored-file question. It NEVER carries a false "nothing was
 * written" claim after the move: {@link ignoredAmong} asks again once the folder is moved, and
 * then only the "could not ask" half is true (OCTX-970).
 */
function refusedIgnored(
  question: string,
  result: GitResult,
  nothingWasWritten: boolean,
  lost?: GitAnswerError,
): MigrationStagingFailure {
  const reason = lost === undefined ? gitFailureReason(result) : lost.message;
  return new MigrationStagingFailure(
    `Could not ask git ${question}: ${withoutClosing(reason)}.${nothingWasWritten ? " Nothing was written." : ""}`,
  );
}

/**
 * A reason as the middle of a longer sentence: without its full stop, and without "Nothing was
 * written.", which is never true once the folder has moved (OCTX-970).
 */
function withoutClosing(reason: string): string {
  return reason.replace(/(\. Nothing was written)?\.$/u, "");
}

/** The sentence for what git ignored under the old name and does not ignore under the new one. */
function unignoredSentence(paths: readonly string[], then: string): string {
  if (paths.length === 0) return "";
  const names = nameSome(paths.map((path) => path.replace(/\/$/u, "")));
  return ` git ignored these under ${LEGACY_DATA_DIRECTORY}/ and no longer does under ${NEW_DATA_DIRECTORY}/${then}; add them to .gitignore: ${names}.`;
}

/**
 * The refusal when one of `paths` (index spellings under `asked`) carries a flag that hides its
 * changes from git, else null: git would not show what migrate changed, and staging the file would
 * stage the private edits the flag hides. `what` names the entries, `effect` what git would not do.
 */
function flagRefusal(
  root: string,
  prefix: string,
  asked: readonly string[],
  paths: ReadonlySet<string>,
  what: string,
  effect: string,
  /** Those of the asked entries that git's index is already known to hold. */
  indexed: readonly string[],
): string | null {
  if (paths.size === 0) return null;
  const question = `which ${what} are flagged`;
  const listed = askList(root, ["ls-files", "-v", "-z", "--", ...asked], question).map((line) => ({
    tag: line.slice(0, 1),
    path: line.slice(2),
  }));
  // Every path the index holds is in this listing: one that is missing means the answer was lost,
  // and a flag hidden with it must not read as "not flagged" (OCTX-970).
  const answered = new Set(listed.map((entry) => entry.path));
  if ([...indexed].some((path) => !answered.has(path))) {
    throw new MigrationStagingFailure(
      `Could not ask git ${question}: \`git ls-files -v\` gave no answer for files its index holds. Nothing was written.`,
    );
  }
  const tagged = listed.filter((entry) => paths.has(entry.path));
  const flags = [
    { name: "assume-unchanged", has: (tag: string) => tag !== tag.toUpperCase() },
    { name: "skip-worktree", has: (tag: string) => tag.toUpperCase() === "S" },
  ];
  for (const flag of flags) {
    const flagged = tagged.filter((entry) => flag.has(entry.tag)).map((entry) => entry.path);
    if (flagged.length === 0) continue;
    return `git's index has ${what} flagged ${flag.name}, so git would not ${effect}: ${nameSome(flagged)}. Nothing was written. Remove the flag, then run migrate again. Run: ${gitAt(root, prefix)} update-index --no-${flag.name} -- ${flagged.map(quoteArgument).join(" ")}`;
  }
  return null;
}

/**
 * The refusal for a setup in which git cannot record the move, with the command that ends the
 * first such cause, else null. Asked before anything is written.
 */
async function unrecordableSetup(
  root: string,
  prefix: string,
  names: GitNames,
  old: ReadonlyMap<string, string>,
): Promise<string | null> {
  if (old.size === 0) return null;
  const at = gitAt(root, prefix);
  const flagged = flagRefusal(
    root,
    prefix,
    names.pathspecs([LEGACY_DATA_DIRECTORY]),
    new Set(old.keys()),
    `entries under ${LEGACY_DATA_DIRECTORY}/`,
    "record the move",
    [...old.keys()],
  );
  if (flagged !== null) return flagged;
  const submodules = [...old].filter(([, mode]) => mode === "160000").map(([path]) => path);
  const submodule = submodules[0];
  if (submodule !== undefined) {
    const name = posix.basename(submodule);
    const target = (await pathExists(join(root, name))) ? `${name}-submodule` : name;
    return `${LEGACY_DATA_DIRECTORY}/ holds a submodule, which a plain rename would break: ${nameSome(submodules)}. Nothing was written. Move it out with git, commit, then run migrate again. Run: ${at} mv ${quoteArgument(submodule)} ${quoteArgument(target)}`;
  }
  return sparseExclusion(root, prefix, old);
}

/** The refusal for a sparse checkout that does not take in every file's new place, else null. */
function sparseExclusion(root: string, prefix: string, old: ReadonlyMap<string, string>): string | null {
  if (!gitSetting(root, "core.sparseCheckout")) return null;
  const twins = [...old.keys()].map((path) => `${prefix}${movedPath(path)}`);
  // git 2.41 or newer; an older one cannot be asked, and is refused.
  const check = git(root, ["sparse-checkout", "check-rules", "-z"], `${twins.join("\0")}\0`);
  // No paths is a real answer here, so only a killed git can be told apart.
  judgeAnswer(check, "git sparse-checkout check-rules", "what the sparse checkout includes", true);
  if (gitSucceeded(check) && check.stdout.split("\0").filter((path) => path !== "").length === twins.length)
    return null;
  const top = git(root, ["rev-parse", "--show-toplevel"]);
  judgeAnswer(top, "git rev-parse --show-toplevel", "where the repository's top is");
  if (!gitSucceeded(top)) throw unreadable("where the repository's top is", top);
  const folder = `${prefix}${NEW_DATA_DIRECTORY}`;
  const why = gitSucceeded(check)
    ? `This sparse checkout does not include ${folder}/`
    : `This is a sparse checkout, and git cannot say whether it includes ${folder}/ (${gitFailureReason(check)})`;
  const at = prefix === "" ? "git" : `git -C ${quoteFolder(top.stdout.replace(/\r?\n$/u, ""))}`;
  const command = !gitSucceeded(check)
    ? `${at} sparse-checkout disable`
    : `${at} sparse-checkout add ${quoteArgument(gitSetting(root, "core.sparseCheckoutCone") ? folder : `/${folder}/`)}`;
  return `${why}, so git would not record the move. Nothing was written. Change the sparse checkout, then run migrate again. Run: ${command}`;
}

/** Whether the index holds the move: nothing under the old folder, and every file's new place. */
function moveRecorded(root: string, names: GitNames, old: ReadonlyMap<string, string>): boolean {
  if (old.size === 0) return true;
  if (legacyIndex(root, names).size > 0) return false;
  const listed = new Set(
    askList(root, ["ls-files", "-z", "--", NEW_DATA_DIRECTORY], `what its index holds under ${NEW_DATA_DIRECTORY}/`),
  );
  return [...old.keys()].every((path) => listed.has(movedPath(path)));
}

/** One line of `git hash-object --stdin-paths`, which reads a name in C quotes when it starts with one. */
function stdinPath(path: string): string {
  if (!path.startsWith('"') && !path.includes("\n")) return path;
  return `"${path.replace(/[\\"]/gu, "\\$&").replaceAll("\n", "\\n")}"`;
}

/**
 * The files outside the data directory whose index entry is not what migrate wrote. `written` maps
 * each one's index spelling to those bytes. An entry is right when it holds the bytes themselves,
 * or what git's filters make of them; the bytes come first because git keeps the CRLF of an entry
 * that already had it, and `hash-object` does not look at the index.
 */
async function wrongInIndex(
  root: string,
  prefix: string,
  names: GitNames,
  written: ReadonlyMap<string, Buffer>,
): Promise<string[]> {
  if (written.size === 0) return [];
  const listed = new Map<string, string>();
  for (const line of askList(
    root,
    ["ls-files", "-s", "-z", "--", ...names.pathspecs([DOCS_DIR, ...INSTRUCTION_FILES])],
    "what its index holds of the rewritten files",
  )) {
    const tab = line.indexOf("\t");
    const [, id, stage] = line.slice(0, tab).split(" ");
    if (id !== undefined && stage === "0") listed.set(line.slice(tab + 1), id);
  }
  const wrong: string[] = [];
  const filtered: { readonly path: string; readonly id: string }[] = [];
  for (const [path, bytes] of written) {
    const id = listed.get(path);
    // The file is what git's filters read below, so it must still be what migrate wrote.
    const onDisk = await readFile(join(root, path)).catch(() => null);
    if (id === undefined || onDisk === null || !onDisk.equals(bytes)) {
      wrong.push(path);
      continue;
    }
    const hash = createHash(id.length === 64 ? "sha256" : "sha1");
    if (hash.update(`blob ${bytes.length}\0`).update(bytes).digest("hex") !== id) filtered.push({ path, id });
  }
  if (filtered.length > 0) {
    // `--stdin-paths` names are relative to the top of the repository, wherever git is started.
    const result = git(
      root,
      ["-C", prefix.replace(/[^/]+\//gu, "../") || ".", "hash-object", "--stdin-paths"],
      filtered.map(({ path }) => `${stdinPath(`${prefix}${path}`)}\n`).join(""),
    );
    judgeAnswer(result, "git hash-object --stdin-paths", "to hash the rewritten files");
    if (!gitSucceeded(result)) throw new Error(`git could not hash the rewritten files: ${gitFailureReason(result)}`);
    const ids = result.stdout.split("\n");
    wrong.push(...filtered.filter(({ id }, i) => ids[i] !== id).map(({ path }) => path));
  }
  return wrong;
}

/**
 * The `git add` command that records a move made on disk, with the sentences that go before it. It
 * is computed from git's index and the disk alone, so it is the same after a kill and after a
 * failed staging step, and it names only what is certainly migrate's (OCTX-961).
 */
async function completion(
  root: string,
  prefix: string,
  names: GitNames,
  old: ReadonlyMap<string, string>,
): Promise<{ readonly command: string; readonly notes: string }> {
  // One status answer says which files differ from the index and which are new. It always starts
  // with the branch header, so a lost answer is refused and no command is built on it (OCTX-970).
  const status = statusEntries(
    root,
    prefix,
    [...names.pathspecs([LEGACY_DATA_DIRECTORY, DOCS_DIR, ...INSTRUCTION_FILES]), NEW_DATA_DIRECTORY],
    "which files are new or changed",
    "could not tell what the command that records the move must name",
  );
  const changed = [...new Set(status.filter(({ xy }) => xy !== "??" && xy[1] !== " ").map(({ path }) => path))].filter(
    (path) => isInstructionFile(path) || (isUnder(DOCS_DIR, path) && REWRITABLE.test(path)),
  );
  const blobs = indexBlobs(root, prefix, [...changed, ...old.keys()]);
  const certain: string[] = [];
  const uncertain: string[] = [];
  for (const path of changed) {
    const change = await diskChange(root, path, path, blobs.get(path));
    if (change.kind === "migrate") certain.push(path);
    else if (change.kind === "other" && change.rewrites) uncertain.push(path);
  }

  const twins = [...old.keys()].map(movedPath);
  // After a staging step that recorded only part, the old folder may be out of the index already.
  const listed = legacyIndex(root, names);
  // Status shows a deletion only for a path the index holds, so one missing here was lost.
  if (status.some(({ xy, path }) => xy[1] === "D" && isUnder(LEGACY_DATA_DIRECTORY, path) && !listed.has(path))) {
    throw new MigrationStagingFailure(
      `Could not ask git whether ${LEGACY_DATA_DIRECTORY}/ is still in its index: \`git ls-files -s\` gave no answer for files it holds. Nothing was written.`,
    );
  }
  // The command records the move by new path, where a filter rule naming only the old folder would
  // stage the plain bytes. Ask the same filter question before printing any command, and refuse
  // with the same line to add when the answer still differs.
  const refusal = filterRefusal(root, prefix, [...new Set([...old.keys(), ...listed.keys()])]);
  if (refusal !== null) throw refusal;
  const edited: string[] = [];
  for (const [path, mode] of listed) {
    if (!mode.startsWith("100")) continue;
    if ((await diskChange(root, path, movedPath(path), blobs.get(path))).kind === "other") {
      edited.push(movedPath(path));
    }
  }
  let excluded: string[] = [];
  let unignored: string[] = [];
  let ignored: string[] = [];
  if (old.size > 0) {
    const others = status
      .filter(({ xy, path }) => xy === "??" && isUnder(NEW_DATA_DIRECTORY, path))
      .map(({ path }) => path);
    excluded = withoutTwin(names, others, twins);
    const oldName = (path: string) => `${LEGACY_DATA_DIRECTORY}${path.slice(NEW_DATA_DIRECTORY.length)}`;
    const wasIgnored = ignoredAmong(root, others.map(oldName));
    unignored = excluded.filter((entry) =>
      others.some((path) => (path === entry || path.startsWith(`${entry}/`)) && wasIgnored.has(oldName(path))),
    );
    ignored = [...ignoredAmong(root, twins)];
  }

  const paths = [
    // As the index spells the old folder.
    ...new Set([...listed.keys()].map((path) => path.slice(0, LEGACY_DATA_DIRECTORY.length))),
    ...(old.size > 0 ? [NEW_DATA_DIRECTORY] : []),
    ...certain.map(literalPathspec),
    ...excluded.map(excludePathspec),
  ];
  const at = gitAt(root, prefix);
  const sentences = [
    [
      excluded.filter((entry) => !unignored.includes(entry)),
      "New files git did not have before are left out of the command",
    ],
    [edited, "These moved files differ from what git had; the command adds them as they are now"],
    [ignored, "git ignores these tracked files at their new place; add each with git add -f"],
    [uncertain, "These files hold other changes too, so look at git status and add them yourself"],
  ] as const;
  return {
    // Never a bare `git add -A`: with no path it would stage the whole repository.
    command: paths.length > 0 ? `${at} add -A -- ${paths.map(quoteArgument).join(" ")}` : `${at} status`,
    notes:
      sentences.map(([paths, what]) => (paths.length > 0 ? ` ${what}: ${nameSome(paths)}.` : "")).join("") +
      unignoredSentence(unignored, " (the command leaves them out)"),
  };
}

/**
 * The refusal when git ignores the new folder, naming the rule and its file, else null. No `git
 * add` command can record the move then, so none is printed.
 */
function ignoredNewFolder(root: string): string | null {
  const folder = `${NEW_DATA_DIRECTORY}/`;
  // A lost answer is refused (OCTX-970), never read as "not ignored" — which would let migrate
  // move into a folder no `git add` can ever record.
  const ignored = ignoredWithRules(root, [folder], `whether it ignores ${folder}`, true);
  if (!ignored.has(folder)) return null;
  const rule = ignored.get(folder);
  return `git ignores ${folder}${rule === undefined ? "" : ` (rule ${rule})`}, so it could not record the move. Change that rule first, then run migrate again. Nothing was written.`;
}

/**
 * The index lock file's path for a message when one exists, or null. `git rev-parse --git-path
 * index.lock` resolves a linked worktree's own git dir; `.git/index.lock` under the root is the
 * fallback for a normal checkout when git itself cannot be asked.
 */
async function indexLockPath(root: string): Promise<string | null> {
  const rootAbs = resolve(root);
  const candidates: string[] = [];
  const probe = git(root, ["rev-parse", "--git-path", "index.lock"]);
  if (gitSucceeded(probe)) {
    const path = probe.stdout.trim();
    if (path !== "") candidates.push(resolve(root, path));
  }
  candidates.push(join(rootAbs, ".git", "index.lock"));
  for (const candidate of candidates) {
    if (!(await pathExists(candidate))) continue;
    const rel = relative(rootAbs, candidate).replaceAll("\\", "/");
    if (rel !== "" && rel !== ".." && !rel.startsWith("../") && !isAbsolute(rel)) return rel;
    return candidate.replaceAll("\\", "/");
  }
  return null;
}

/** The stale-lock warning placed before the remedy command when an index.lock is present. */
async function lockRemedy(root: string): Promise<string> {
  const lock = await indexLockPath(root);
  return lock === null
    ? ""
    : ` A git lock file is present at ${lock}: remove it only when no git process is running, and then run the command named below.`;
}

/**
 * Whether the root is inside a git worktree, asking git only when a `.git` entry exists at or above
 * it. A repository-less directory is "not a worktree" without spawning git. When `.git` IS present
 * and git cannot answer (not installed, damaged index, dubious ownership), that is a failure (exit 6
 * via MigrationStagingFailure), never "outside a repository", and carries git's own reason.
 */
async function inGitWorktree(root: string): Promise<boolean> {
  if (!(await hasGitEntryAtOrAbove(root))) return false;
  const probe = git(root, ["rev-parse", "--is-inside-work-tree"]);
  // A killed git is named with its signal; an empty answer is reported below (OCTX-970).
  judgeAnswer(probe, "git rev-parse --is-inside-work-tree", "whether this workspace is a git worktree", true);
  if (!gitSucceeded(probe) || probe.stdout.trim() !== "true") {
    const why = gitSucceeded(probe) ? `git answered ${JSON.stringify(probe.stdout.trim())}` : gitFailureReason(probe);
    throw new MigrationStagingFailure(
      `Could not ask git whether this workspace is a git worktree: ${withoutClosing(why)}. Nothing was written.`,
    );
  }
  return true;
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

/** A free name in the workspace root for the copy of a linked docs directory, starting at `docs.new`. */
async function freeCopyName(root: string): Promise<string> {
  const base = `${DOCS_DIR}.new`;
  if (!(await pathExists(join(root, base)))) return base;
  for (let n = 1; ; n++) {
    const candidate = `${base}.${n}`;
    if (!(await pathExists(join(root, candidate)))) return candidate;
  }
}

/** The text, or null when the bytes are not UTF-8. `ignoreBOM` keeps a BOM as U+FEFF. */
function decodeUtf8(bytes: Buffer): string | null {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return null;
  }
}

/**
 * The file's text, or null when its bytes are not UTF-8. A file migrate cannot decode is moved
 * unchanged rather than decoded and re-encoded: rewriting it would replace every byte outside
 * ASCII, and no `$schema` value needs that.
 */
async function readUtf8(path: string): Promise<string | null> {
  return decodeUtf8(await readFile(path));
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

/**
 * `git status` of the paths migrate may touch, as `XY` plus root-relative path.
 *
 * Asked with `--branch --no-ahead-behind`, whose `## <branch>` header is ALWAYS part of the answer
 * (measured): an exit-0 EMPTY answer is a lost one, never "a clean tree" — which would let
 * migrate stage a user's uncommitted edit under the touched paths (OCTX-970). The header record
 * is skipped, never parsed as a path.
 */
function statusEntries(
  root: string,
  prefix: string,
  specs: readonly string[],
  question = "for status, so a clean tree cannot be confirmed",
  consequence = "a clean tree could not be confirmed before migrating",
): { readonly xy: string; readonly path: string }[] {
  // By a few names, never a list of files on the command line.
  const result = git(root, [
    "status",
    "--porcelain=v1",
    "-z",
    "--branch",
    "--no-ahead-behind",
    "--untracked-files=all",
    "--",
    ...specs,
  ]);
  if (result.answer !== undefined) {
    try {
      judgeGitAnswer(result.answer, {
        command: "git status --porcelain=v1 --branch",
        consequence,
        hint: "check that git is healthy and rerun the command",
        emptyIsLegitimate: false, // the branch header is always part of the answer
      });
    } catch (error) {
      if (error instanceof GitAnswerError) throw unreadable(question, result, error);
      throw error;
    }
  }
  if (result.spawnError !== undefined || result.code !== 0) throw unreadable(question, result);
  const fields = result.stdout.split("\0").filter((field) => field !== "");
  if (!fields.some((field) => field.startsWith("## "))) {
    // A status list always begins with the `## <branch>` header; without one the answer was lost.
    throw unreadable(
      question,
      result,
      new GitAnswerError(
        "git status --porcelain=v1 --branch",
        { kind: "empty" },
        consequence,
        "check that git is healthy and rerun the command",
      ),
    );
  }
  const entries: { xy: string; path: string }[] = [];
  for (let i = 0; i < fields.length; i++) {
    const field = fields[i] as string;
    if (field.startsWith("## ")) continue; // the branch header, never a path
    const xy = field.slice(0, 2);
    const path = field.slice(3);
    entries.push({ xy, path: path.startsWith(prefix) ? path.slice(prefix.length) : path });
    // A rename or copy carries its source path as one more field.
    if (/[RC]/u.test(xy)) i += 1;
  }
  return entries;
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
  if (!hasLegacy) {
    // A kill between the move on disk and the index update leaves the new folder in place with the
    // old paths still listed by git's index: refuse, for --dry-run too. Git is asked only when a
    // `.git` entry exists at or above the root.
    if (hasNew && (await hasGitEntryAtOrAbove(root))) {
      const names = gitNames(root);
      const old = legacyIndex(root, names);
      if (old.size === 0) confirmUntracked(root, names);
      if (old.size > 0) {
        const prefix = repositoryPrefix(root);
        const refusal = ignoredNewFolder(root) ?? (await unrecordableSetup(root, prefix, names, old));
        if (refusal !== null) throw new MigrationStagingFailure(refusal);
        const lock = await lockRemedy(root);
        const { command, notes } = await completion(root, prefix, names, old);
        throw new MigrationStagingFailure(
          `${LEGACY_DATA_DIRECTORY}/ is gone and ${NEW_DATA_DIRECTORY}/ is in place, but git's index still lists ${old.size} path${old.size === 1 ? "" : "s"} under ${LEGACY_DATA_DIRECTORY}/, so the move is not recorded in git. Nothing was written.${lock}${notes} Run: ${command}`,
        );
      }
    }
    if (!hasNew) {
      const workspace = await oldWorkspaceAbove(root);
      if (workspace !== null) throw new MigrationElsewhere(workspace);
    }
    return {
      ...base,
      outcome: hasNew ? "already-migrated" : "nothing-to-migrate",
      message: hasNew
        ? `Already migrated: ${NEW_DATA_DIRECTORY}/ is the data directory and ${LEGACY_DATA_DIRECTORY}/ is absent. Nothing was written.`
        : `Nothing to migrate: neither ${LEGACY_DATA_DIRECTORY}/ nor ${NEW_DATA_DIRECTORY}/ exists. Nothing was written.`,
    };
  }
  if (await isSymlink(join(root, DOCS_DIR))) {
    let targetExists = true;
    try {
      await stat(join(root, DOCS_DIR));
    } catch {
      targetExists = false;
    }
    if (!targetExists)
      throw new MigrationConflict(
        `${DOCS_DIR} in this workspace is a symbolic link that points to nothing, and migrate will not rewrite files through it. Remove the link (\`rm ${DOCS_DIR}\`), create the directory, then run migrate again; nothing was written.`,
      );
    const copyName = await freeCopyName(root);
    const copyLine = `cp -R ${DOCS_DIR}/. ${copyName} && rm ${DOCS_DIR} && mv ${copyName} ${DOCS_DIR}`;
    // `docs/.` and not `docs`: Git refuses the plain name while the last commit still holds it as a link.
    const commitStep = (await inGitWorktree(root))
      ? ` and commit it (\`git add ${DOCS_DIR} && git commit -- ${DOCS_DIR}/.\`)`
      : "";
    throw new MigrationConflict(
      `${DOCS_DIR} in this workspace is a symbolic link, and migrate will not rewrite files through it: the files it points at would be changed where they lie. Replace the link with a copy of the directory it points at (\`${copyLine}\`), look at the copy${commitStep}, then run migrate again; nothing was written.`,
    );
  }
  // OCTX-994: before the first write and before the both-folders refusal. A dry run goes on and
  // says what the real run would answer.
  let tooOld = "";
  if (options.dryRun) {
    const refusal = minimumRefusal(readProjectSettings(root, hasNew ? "both" : "legacy"));
    if (refusal !== null) tooOld = ` ${inStartedName("`opum-context migrate`")} would refuse: ${refusal.message}.`;
  } else {
    assertMinimumVersion(root);
  }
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
  if (hasNew) {
    // OCTX-991: the same refusal text as an ordinary write — the head plus the per-file lists —
    // so `migrate` names what is only in the legacy folder and what differs, and says how to
    // bring it over. A null survey is a folder that vanished since `hasNew`; it still refuses.
    const refusal = leftoverWriteText(surveyLeftoverFolders(root, true));
    throw new MigrationConflict(`${refusal.message}. Nothing was written.`, {
      ...refusal,
      printed: `${refusal.printed}\nNothing was written.`,
    });
  }

  const inWorktree = await inGitWorktree(root);
  const prefix = inWorktree ? repositoryPrefix(root) : "";
  const names = gitNames(inWorktree ? root : null);
  const old = inWorktree ? legacyIndex(root, names) : new Map<string, string>();
  if (inWorktree && old.size === 0) confirmUntracked(root, names);
  const setup = await unrecordableSetup(root, prefix, names, old);
  if (setup !== null) throw new MigrationStagingFailure(setup);
  // The move changes every path under the old folder, and Git chooses a content filter by path:
  // a file filtered at `.lore/...` that would be staged unfiltered at `.opum/context/...` would
  // put its plain content in the index. Ask Git before anything is written or moved.
  if (inWorktree) {
    const refusal = filterRefusal(root, prefix, [...old.keys()]);
    if (refusal !== null) throw refusal;
  }
  // Every file outside the data directory that migrate may rewrite and git tracks. From here on a
  // file goes by the spelling git accepts for it: its index entry's, else its name as git reads it.
  const outsideSpecs = names.pathspecs([DOCS_DIR, ...INSTRUCTION_FILES]);
  const trackedOutside = new Set(
    inWorktree ? askList(root, ["ls-files", "-z", "--", ...outsideSpecs], "which files it tracks") : [],
  );
  const entryOf = entryFinder(names, [...old.keys(), ...trackedOutside]);
  const gitName = (path: string) => entryOf(path) ?? names.composed(path);
  // Asked while the old folder is still there, in the form that ALWAYS answers something
  // (OCTX-970): the status list starts with the `## <branch>` header, so a lost answer — a killed
  // child, an empty one, or an ordinary failure — is refused BEFORE the move, never read as
  // "nothing is ignored" (the damaged-index case). The records are repository-top-relative, so the
  // already-read prefix translates them back.
  const wasIgnored = inWorktree
    ? (() => {
        const question = `which files under ${LEGACY_DATA_DIRECTORY}/ it ignores`;
        const command = "git status --porcelain=v1 --branch --ignored=matching";
        const consequence = `could not ask ${question}`;
        const hint = "check that git is healthy and rerun the command";
        const result = git(root, [
          "status",
          "--porcelain=v1",
          "-z",
          "--branch",
          "--untracked-files=all",
          "--ignored=matching",
          // The answer names ONLY ignored files (OCTX-970 part 2): a broken submodule checkout
          // must not fail it, and the renames/ahead-behind work cannot appear in it (measured).
          "--ignore-submodules=all",
          "--no-renames",
          "--no-ahead-behind",
          "--",
          ...names.pathspecs([LEGACY_DATA_DIRECTORY]),
        ]);
        if (result.answer !== undefined) {
          try {
            judgeGitAnswer(result.answer, { command, consequence, hint, emptyIsLegitimate: false });
          } catch (error) {
            if (error instanceof GitAnswerError) throw unreadable(question, result, error);
            throw error;
          }
        }
        if (result.spawnError !== undefined || result.code !== 0) throw unreadable(question, result);
        const records = result.stdout.split("\0");
        if (!records.some((record) => record.startsWith("## "))) {
          // A status list always begins with the `## <branch>` header; without one the answer was lost.
          throw unreadable(question, result, new GitAnswerError(command, { kind: "empty" }, consequence, hint));
        }
        return records
          .filter((record) => record.startsWith("!! "))
          .map((record) => record.slice(3))
          .map((path) => (prefix !== "" && path.startsWith(prefix) ? path.slice(prefix.length) : path))
          .filter((path) => path !== "" && !path.split("/").includes(".."));
      })()
    : [];
  const status = inWorktree
    ? statusEntries(root, prefix, names.pathspecs([LEGACY_DATA_DIRECTORY, DOCS_DIR, ...INSTRUCTION_FILES]))
    : [];
  // Files a killed run had already rewritten: unstaged, and exactly migrate's rewrite of the index.
  // They are staged with the rest, and never rewritten a second time. `mixed` are files outside the
  // data directory that need the rewrite in git but hold other changes.
  const done = new Set<string>();
  const mixed = new Set<string>();
  const unstaged = status.filter((entry) => entry.xy === " M" && REWRITABLE.test(entry.path));
  const blobs = indexBlobs(
    root,
    prefix,
    unstaged.map((entry) => entry.path),
  );
  for (const { path } of unstaged) {
    const change = await diskChange(root, path, path, blobs.get(path));
    if (change.kind === "migrate") done.add(path);
    else if (change.kind === "other" && change.rewrites) mixed.add(path);
  }

  // The plan: which files change, and where each one is written BEFORE the move. The report names
  // the path each will have afterwards. The docs bundle's files do not move, but the schemas their
  // modelines name do (OCTX-834 F2), and so it is with the root instruction files.
  const candidates = await walk(legacyPath);
  const docsRoot = join(root, DOCS_DIR);
  if (!(await isSymlink(docsRoot)) && (await isDirectory(docsRoot))) candidates.push(...(await walk(docsRoot)));
  for (const file of INSTRUCTION_FILES.map((name) => join(root, name)))
    if (existsSync(file) && !(await isSymlink(file))) candidates.push(file);
  const rewrites: MigrationRewrite[] = [];
  const edits: {
    readonly write: string;
    readonly source: string;
    readonly before: string;
    readonly content: string;
  }[] = [];
  for (const file of candidates) {
    if (!REWRITABLE.test(file)) continue;
    const source = gitName(slashed(relative(root, file)));
    const rewrite: MigrationRewrite = {
      path: movedPath(source),
      kind: isInstructionFile(source) ? "instruction-block" : "schema-path",
    };
    if (done.has(source)) {
      rewrites.push(rewrite);
      continue;
    }
    const before = await readUtf8(file);
    if (before === null) continue;
    const after = rewriteFile(root, source, before);
    if (after === before) continue;
    rewrites.push(rewrite);
    edits.push({ write: file, source, before, content: after });
  }

  const outside = rewrites.map((rewrite) => rewrite.path).filter((path) => !path.startsWith(`${NEW_DATA_DIRECTORY}/`));
  const touched = [LEGACY_DATA_DIRECTORY, ...outside];
  const toRewrite = new Set(outside);
  const hidden = inWorktree
    ? flagRefusal(
        root,
        prefix,
        outsideSpecs,
        toRewrite,
        "files migrate would rewrite",
        "show or record the rewrite",
        outside.filter((path) => trackedOutside.has(path)),
      )
    : null;
  if (hidden !== null) throw new MigrationStagingFailure(hidden);
  const dirty = status
    .map((entry) => entry.path)
    .filter(
      (path) => !done.has(path) && (isUnder(LEGACY_DATA_DIRECTORY, path) || toRewrite.has(path) || mixed.has(path)),
    );
  const ignored: string[] = [];
  const rule = old.size > 0 ? ignoredNewFolder(root) : null;
  if (rule !== null) {
    if (!options.dryRun) throw new MigrationStagingFailure(rule);
    ignored.push(`${NEW_DATA_DIRECTORY}/`);
  }
  // Gitignored files are invisible to `git status`, but the walk rewrites them anyway, so git
  // cannot back up their bytes and `git add` refuses to stage them (OCTX-834 F6). The check is
  // scoped to the files this run would actually rewrite — an ignored cache file with no modeline
  // does not stop a migration.
  if (inWorktree && edits.length > 0) {
    // A lost answer is refused BEFORE the move (OCTX-970), never read as "not ignored" — which would rewrite files git can neither back up nor stage.
    const byRule = ignoredWithRules(
      root,
      edits.map((edit) => edit.source),
      "which of the files to rewrite it ignores",
      true,
    );
    ignored.push(...byRule.keys());
  }
  // A file git neither tracks nor ignores is uncommitted, even where `git status` spells it in a
  // way this run did not match: it would be staged with whatever else it holds.
  if (inWorktree) {
    const known = new Set([...dirty, ...ignored]);
    dirty.push(...outside.filter((path) => !trackedOutside.has(path) && !known.has(path)));
  }

  const moves = [{ from: `${LEGACY_DATA_DIRECTORY}/`, to: `${NEW_DATA_DIRECTORY}/` }];
  const planned = { ...base, moves, rewrites, dirty, ignored };
  if (options.dryRun) {
    // A dry run ALWAYS prints the plan, including one a real run would refuse (OCTX-834 F7); the
    // entries that would block it are carried in `dirty`/`ignored`, and the caller exits 5.
    const refused = dirty.length > 0 || ignored.length > 0;
    return {
      ...planned,
      outcome: "planned",
      message: `Dry run: would move ${LEGACY_DATA_DIRECTORY}/ to ${NEW_DATA_DIRECTORY}/ and rewrite ${rewrites.length} file(s)${old.size > 0 ? ", staging with git and never committing" : ""}. Nothing was written.${refused ? " A real run would refuse under the paths listed below; nothing would be written." : ""}${tooOld}`,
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
  // ran, and not a legacy tree migrate itself made dirty, which the next run would refuse.
  const parentExisted = await pathExists(newParent);
  const shown = (path: string): string => relative(root, path).replaceAll("\\", "/");
  const write = options.writeFile ?? ((path: string, content: string) => writeFile(path, content, "utf8"));
  const written: { readonly path: string; readonly before: string; readonly after: string }[] = [];
  let failedWrite: (typeof written)[number] | undefined;
  try {
    for (const edit of edits) {
      // A save made after planning must not be overwritten: read the file again immediately before
      // writing it, and stop with the conflict exit code when it no longer holds the planned text.
      let current: string | null = null;
      try {
        current = await readUtf8(edit.write);
      } catch {
        current = null;
      }
      if (current !== edit.before)
        throw new MigrationConflict(
          `${shown(edit.write)} changed while migrate was running. Nothing was moved; run migrate again.`,
        );
      // Pushed BEFORE the write (OCTX-834 F3): a failing write can leave the file truncated
      // (ENOSPC after a short write, EIO), and the bytes in hand are the only copy this run has.
      const entry = { path: edit.write, before: edit.before, after: edit.content };
      written.push(entry);
      try {
        await write(edit.write, edit.content);
      } catch (writeError) {
        failedWrite = entry;
        throw writeError;
      }
    }
    await mkdir(newParent, { recursive: true });
    await (options.move ?? rename)(legacyPath, newPath);
  } catch (error) {
    const unrestored: string[] = [];
    const changed: string[] = [];
    for (const undo of written.reverse()) {
      // A failed write may have truncated the file or not touched it at all (a permission denial
      // happens before the truncate); before that, a file left exactly as it was is already put
      // back. Only the write that threw may hold a beginning of what migrate wrote; a completed
      // write must hold exactly what was written. An edit saved by somebody else meanwhile is left
      // alone and named (OCTX-1013).
      let current: Buffer;
      try {
        current = await readFile(undo.path);
      } catch {
        changed.push(shown(undo.path));
        continue;
      }
      if (current.equals(Buffer.from(undo.before, "utf8"))) continue;
      const after = Buffer.from(undo.after, "utf8");
      const restorable =
        undo === failedWrite
          ? current.length <= after.length && after.subarray(0, current.length).equals(current)
          : current.equals(after);
      if (!restorable) {
        changed.push(shown(undo.path));
        continue;
      }
      try {
        await writeFile(undo.path, undo.before, "utf8");
      } catch {
        unrestored.push(shown(undo.path));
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
    const reason = error instanceof Error ? error.message : String(error);
    if (changed.length > 0) {
      const left = changed.length === 1 ? "it" : "them";
      const also = unrestored.length > 0 ? ` ${unrestored.join(", ")} could not be put back.` : "";
      throw new MigrationConflict(
        `A rewrite failed (${reason}). ${changed.join(", ")} changed by somebody else while migrate was running, so migrate left ${left} alone.${also} Nothing was moved. Compare ${left} with git diff, then run migrate again.`,
      );
    }
    if (unrestored.length > 0)
      throw new MigrationConflict(
        `A rewrite failed (${reason}) and ${unrestored.join(", ")} could not be put back, so the workspace is partly rewritten. Nothing was moved. Restore those files from git, then re-run.`,
      );
    throw error;
  }
  if (inWorktree) {
    // ONE step records the move and the rewrites, and git replaces its index once. Its paths: every
    // file the index listed under the old folder (now gone, so removed), its twin under the new
    // one, and the rewritten files outside. Anything else under the new folder was ignored or
    // untracked before, and stays unstaged. `update-index` and not `git add`, because it opens each
    // path by the index's own spelling, while `git add` compares it with the names on disk and
    // passes over one that differs in case or in the form of an accent. The paths go by stdin, so
    // no command-line limit matters, and they are names, never patterns.
    const paths = [...old.keys(), ...[...old.keys()].map(movedPath), ...outside];
    let failure: string | null = null;
    if (paths.length > 0) {
      try {
        const update = git(root, ["update-index", "-z", "--add", "--remove", "--stdin"], `${paths.join("\0")}\0`);
        if (!gitSucceeded(update)) failure = gitFailureReason(update);
      } catch (error) {
        // The folder is ALREADY moved: a temp-folder error must still say the workspace was moved.
        if (!(error instanceof TempFolderError)) throw error;
        failure = error.message;
      }
    }
    // The exit code alone proves nothing: look at the index.
    if (failure === null) {
      try {
        const contents = new Map(edits.map((edit) => [edit.source, Buffer.from(edit.content, "utf8")]));
        const wrote = new Map<string, Buffer>();
        // A file a killed run rewrote was compared with the index above; it is taken as it is.
        for (const path of outside) wrote.set(path, contents.get(path) ?? (await readFile(join(root, path))));
        if (!moveRecorded(root, names, old)) {
          failure = "git update-index ended well, but its index does not hold the move";
        } else {
          const wrong = await wrongInIndex(root, prefix, names, wrote);
          if (wrong.length > 0) {
            failure = `git update-index ended well, but its index does not hold what migrate wrote to ${nameSome(wrong)}`;
          }
        }
      } catch (error) {
        failure = error instanceof Error ? error.message : String(error);
      }
    }
    if (failure !== null) {
      let lock = "";
      try {
        lock = await lockRemedy(root);
      } catch (error) {
        // Preparing the report must not replace the staging failure that says the move is done.
        if (!(error instanceof TempFolderError)) throw error;
        if (!failure.includes(error.message)) lock = ` A git lock file could not be looked for: ${error.message}.`;
      }
      let remedy: string;
      try {
        const { command, notes } = await completion(root, prefix, names, old);
        remedy = `${notes} Run: ${command}`;
      } catch (error) {
        const why =
          error instanceof TempFolderError && !failure.includes(error.message)
            ? ` The command that records the move could not be prepared: ${error.message}.`
            : error instanceof MigrationStagingFailure && !failure.includes(error.message)
              ? // The move is done: a "Nothing was written." claim can never be true here (OCTX-970).
                ` The command that records the move could not be prepared: ${withoutClosing(error.message)}.`
              : error instanceof MigrationConflict && !failure.includes(error.message)
                ? ` The command that records the move could not be prepared: ${error.message.replace(/; nothing was written/iu, "")}.`
                : "";
        remedy = `${why} Look at git status.`;
      }
      // Deliberately NOT rolled back: the workspace is migrated and correct on disk.
      throw new MigrationStagingFailure(
        `Moved ${LEGACY_DATA_DIRECTORY}/ to ${NEW_DATA_DIRECTORY}/ and rewrote ${rewrites.length} file(s), but staging them failed: ${withoutClosing(failure)}.${lock}${remedy}`,
      );
    }
  }
  const moved = wasIgnored.map(movedPath);
  const inGit = old.size > 0;
  let stillIgnored: Set<string>;
  let unchecked = "";
  try {
    stillIgnored = ignoredAmong(root, moved);
  } catch (error) {
    // The move and its staging are done; a report helper's temp-folder error must not replace it,
    // and neither may a lost ignored-file answer be reported as a completed migration (OCTX-970
    // part 2, the ruling on the note): a killed or empty answer to "what is no longer ignored"
    // ends with exit 6, and the failure says the folder WAS moved, that migrate could not tell
    // which files git no longer ignores, and names the command that shows them — to run before
    // anything is added to git. A second run ends well: the index already holds the move, so it
    // reports "already migrated". The conservative report stays for a temp-folder error alone.
    if (error instanceof TempFolderError) {
      stillIgnored = new Set(moved);
      unchecked = ` Could not check whether git still ignores what it ignored under ${LEGACY_DATA_DIRECTORY}/: ${error.message}.`;
    } else if (error instanceof MigrationStagingFailure) {
      const reason = withoutClosing(error.message);
      throw new MigrationStagingFailure(
        `Moved ${LEGACY_DATA_DIRECTORY}/ to ${NEW_DATA_DIRECTORY}/ and rewrote ${rewrites.length} file(s)${inGit ? "; staged with git, not committed" : ""}, but migrate could not tell which files git no longer ignores: ${reason}. Run before you add anything to git: git status --porcelain --untracked-files=all -- ${NEW_DATA_DIRECTORY}`,
      );
    } else {
      throw error;
    }
  }
  let outcome = ".";
  if (inGit) outcome = "; staged with git, not committed.";
  else if (inWorktree) {
    outcome = `. git does not track ${LEGACY_DATA_DIRECTORY}/, so the folder was moved but is not in git.${outside.length > 0 ? " The rewrites outside it are staged, not committed." : ""}`;
  }
  return {
    ...planned,
    staged: inGit,
    outcome: "migrated",
    message: `Moved ${LEGACY_DATA_DIRECTORY}/ to ${NEW_DATA_DIRECTORY}/ and rewrote ${rewrites.length} file(s)${outcome}${unignoredSentence(
      moved.filter((path) => !stillIgnored.has(path)),
      "",
    )}${unchecked}`,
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
