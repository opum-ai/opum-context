/**
 * commands/discover.ts — the shared file-discovery + read seam for the command layer.
 *
 * Every command that operates over a set of bundle files — `validate`, `check`, `replace` (and the
 * `rename`/`supersede` consumers next) — needs the same three primitives: read a file as UTF-8 with
 * the project's `denied`/`not_found` error classification, derive a stable **canonical identity** for
 * de-duplication, and render a file's **repo-relative** display path. They lived as near-identical
 * copies in each command (a `/code-review max` finding); centralizing them here keeps one behavior, so
 * two commands can't classify a read failure or fold a duplicate path differently. Pairs with
 * {@link fswrite} (the write seam) — discovery/read here, write there, judgement in `core/`.
 */

import { readFileSync, realpathSync } from "node:fs";
import { isAbsolute, join, posix, relative, sep } from "node:path";
import type { ChildAnswer } from "../adapters/child-answer";
import { filterOffArgs, gitQuestion, parseFilterDriverNames } from "../adapters/git";
import { GitAnswerError, judgeGitAnswer } from "../adapters/git-answer";
import { composesNames, hasNonAscii, type IgnoredEntries, ignoredEntries } from "../adapters/git-names";
import { readableRootIndexPath, walkFiles, walkMarkdown } from "../core/bundle";
import type { OkfVersion } from "../core/okf-version";
import { DOCS_DIR } from "../core/scaffold";
import { ioError, LoreError, stderrHint, throwRefusal } from "../errors";

/** Read one file as UTF-8, mapping an I/O failure to a classified {@link LoreError} via the shared {@link ioError} policy. */
export function readSource(abs: string, display: string): string {
  try {
    return readFileSync(abs, "utf8");
  } catch (cause) {
    ioError(cause, {
      denied: { message: `permission denied reading ${display}`, hint: `make ${display} readable` },
      notFound: { message: `cannot read ${display}`, hint: "check the path exists and is readable" },
      input: { path: display },
    });
  }
}

/**
 * One {@link gitIgnoredEntries} answer, asked once and passed on: `lore init` asks before its first
 * write and renders from that answer, so no git question is left to fail after a write (OCTX-970).
 */
export interface KnownIgnored {
  readonly ignored: IgnoredEntries | null;
}

/**
 * The bundle's markdown files as {@link walkMarkdown} finds them, minus every git-ignored file and
 * directory: the file set `lore check` judges (its `expandRoot`, LCLI-379), so a command that reads
 * the bundle for committed output never includes a local, ignored draft a clean clone does not have
 * (LCLI-597 review S2: an ignored `docs/a-drafts/constitution.md` was rendered into `CLAUDE.md`, and
 * CI's `lore agents --check` then failed on a clone without it). Outside a git repository, or
 * without `git`, nothing is ignored, exactly as in `expandRoot`.
 *
 * `known` is an answer the caller already has ({@link KnownIgnored}); git is then not asked again.
 */
export function walkUnignoredMarkdown(absRoot: string, known?: KnownIgnored): string[] {
  const ignored = known === undefined ? gitIgnoredEntries(absRoot) : known.ignored;
  if (ignored === null) {
    return walkMarkdown(absRoot, undefined);
  }
  return walkFiles(
    absRoot,
    undefined,
    (name) => /\.md$/.test(name),
    (relDir) => ignored.ignoresFolder(relDir),
  ).filter((rel) => !ignored.ignoresFile(rel));
}

/**
 * The git-ignored entries under `root` (LCLI-379), keyed exactly the way `walkFiles` keys its own
 * results: a wholly-ignored directory as `<relDir>/` (so a walk can prune it before reading its
 * contents, the `.herdr/`-shaped case a large vendored toolchain reported), an individually-ignored
 * file inside an otherwise-tracked directory as its bare relative path (this repo's own
 * `docs/.obsidian/*.json`). `null` when `root` is not inside a git repository or `git` itself is
 * unavailable: gitignore-awareness is advisory, never a hard requirement, so callers fall back to an
 * unfiltered walk rather than failing outside a git repository.
 *
 * Names are compared as git compares them (`adapters/git-names`): composed on macOS when
 * `core.precomposeunicode` is true. That setting is asked here, with the list, and only when an
 * ignored name has a character outside ASCII, so no later comparison has a question left to ask.
 *
 * The question is asked in the form that ALWAYS answers something, so a lost answer can never read
 * as "nothing is ignored" (OCTX-970): `git status --porcelain=v1 --branch --ignored=matching`
 * starts every answer with the `## <branch>` header, and the `!! ` records below it name the
 * ignored entries. The old `ls-files --others --ignored` question answered empty with exit 0 both
 * for "nothing is ignored" and — with a damaged index, the published-1.0.0 worst case, where
 * `agents` wrote an ignored draft's rule into CLAUDE.md — for a lost answer. A child ended by a
 * signal, an exit-0 answer without the header, and an ordinary failure inside a repository all
 * throw the `drift` error (exit 6) naming the command and the reason; only "not a git repository",
 * a refused-ownership checkout (the `safe.directory` answer, which keeps the "as before"
 * unfiltered scan), and a missing git binary keep the `null` unfiltered fallback.
 *
 * The question carries `--ignore-submodules=all --no-renames --no-ahead-behind`: the answer names
 * ONLY ignored files, and a broken submodule checkout must not fail it (measured:
 * `--ignore-submodules=all` keeps the `!! ` records byte-identical beside a broken submodule,
 * whose plain status exits 128), while `--no-renames`/`--no-ahead-behind` skip work the answer
 * cannot use. The branch header still comes first (measured).
 *
 * Git reports status paths relative to the REPOSITORY's top even when asked from a nested bundle
 * (measured), so a second, judged question — `git rev-parse --show-prefix`, which always answers a
 * newline — translates each record back to a bundle-relative key.
 *
 * `cache`, when given, is one caller's PER-RUN memo (keyed by the canonical root): `check` asks
 * the question several times per run and passes a fresh map each run, so the answer is computed
 * once per run and never carried across a write.
 *
 * The ONE copy (LCLI-610): `lore check`'s `expandRoot` and {@link walkUnignoredMarkdown} (`lore
 * agents` discovery, LCLI-597) both use it, so the two can never disagree about which files exist.
 */
export function gitIgnoredEntries(root: string, cache?: Map<string, IgnoredEntries | null>): IgnoredEntries | null {
  const key = canonicalIdentity(root);
  if (cache?.has(key)) {
    return cache.get(key) ?? null;
  }
  const answer = askGitIgnoredEntries(root);
  cache?.set(key, answer);
  return answer;
}

/** The one uncached question; {@link gitIgnoredEntries} is the cached, shared entry point. */
function askGitIgnoredEntries(root: string): IgnoredEntries | null {
  const command = "git status --porcelain=v1 --branch --ignored=matching";
  const consequence = "could not tell which files git ignores";
  const hint = "check that git is healthy and rerun the command";
  // The status compares contents, so every filter driver the project configured is switched off by
  // name first — the ignored-entries answer must never start a filter program (OCTX-1008). A driver
  // name that cannot be written safely as `-c` is a failed git question, reported as the drift
  // error; "not a git repository" / refused ownership keep the unfiltered fallback, as always.
  const filterArgs = ignoredStatusFilterArgs(root, hint, consequence);
  if (filterArgs === "absent") {
    return null;
  }
  let proc: ChildAnswer;
  try {
    // `--ignored=matching` with `--untracked-files=all` reports the same entries the old
    // `ls-files --others --ignored --exclude-standard --directory` question named, a wholly-ignored
    // directory collapsed to `<dir>/`; the explicit flag overrides a `status.showUntrackedFiles=no`
    // config. The `-- .` pathspec scopes the answer to `root`, so a nested bundle never sees ignored
    // paths outside itself.
    proc = gitQuestion(root, [
      ...filterArgs,
      "status",
      "--porcelain=v1",
      "-z",
      "--branch",
      "--untracked-files=all",
      "--ignored=matching",
      "--ignore-submodules=all",
      "--no-renames",
      "--no-ahead-behind",
      "--",
      ".",
    ]);
  } catch (cause) {
    if (cause instanceof LoreError) throw cause;
    throwRefusal(cause);
    return null;
  }
  const output = judgeGitAnswer(proc, {
    command,
    consequence,
    hint,
    emptyIsLegitimate: false, // the branch header is always part of the answer
  });
  if (proc.exitCode !== 0) {
    if (isAdvisoryAbsent(proc.stderr.toString("utf8"))) {
      return null;
    }
    const reason = stderrHint(proc.stderr.toString("utf8"));
    throw new LoreError(
      "drift",
      `\`${command}\` exited ${proc.exitCode}${reason === undefined ? "" : ` (${reason})`}: ${consequence}`,
      hint,
      { exitCode: proc.exitCode },
    );
  }
  const records = output.split("\0");
  if (!records.some((record) => record.startsWith("## "))) {
    // A status list always begins with the `## <branch>` header; without one the answer was lost.
    throw new GitAnswerError(command, { kind: "empty" }, consequence, hint);
  }
  // The bundle's path below the repository top, or "" when the bundle IS the repository: status
  // answers top-relative, the walkers key bundle-relative (measured, git 2.55).
  const prefix = bundleGitPrefix(root, hint, consequence);
  if (prefix === null) {
    return null; // the repository vanished between the two questions: advisory is absent, as before
  }
  const escapes = (path: string): boolean => path.split("/").some((segment) => segment === "..");
  const entries = records
    .filter((record) => record.startsWith("!! "))
    .map((record) => record.slice(3))
    .filter((path) => (prefix === "" ? path !== "" : path.startsWith(prefix)) && !escapes(path))
    .map((path) => (prefix === "" ? path : path.slice(prefix.length)))
    .filter((path) => path !== "");
  // Only a name outside ASCII can compare differently composed; other repositories are not asked.
  const composes = entries.some(hasNonAscii) && composesNames((key) => askGitSetting(root, key, hint, consequence));
  return ignoredEntries(entries, composes);
}

/**
 * The `-c` args that switch every configured filter driver off by name for the ignored-entries
 * status question (OCTX-1008), or `"absent"` when the repository is gone or refuses the question
 * over ownership — the same advisory-absent fallback the status question itself has, so the
 * unfiltered scan stays "as before". A driver whose name cannot be written safely as `-c` is a
 * failed git question and throws the `drift` error.
 */
function ignoredStatusFilterArgs(root: string, hint: string, consequence: string): string[] | "absent" {
  let proc: ChildAnswer;
  try {
    proc = gitQuestion(root, ["config", "--null", "--name-only", "--get-regexp", "^filter\\."]);
  } catch (cause) {
    if (cause instanceof LoreError) throw cause;
    throwRefusal(cause);
    return "absent";
  }
  const output = judgeGitAnswer(proc, {
    command: "git config --null --name-only --get-regexp ^filter\\.",
    consequence,
    hint,
    emptyIsLegitimate: true, // exit 1 with nothing is the real answer "no filters"
  });
  if (proc.exitCode !== 0 && proc.exitCode !== 1) {
    if (isAdvisoryAbsent(proc.stderr.toString("utf8"))) {
      return "absent";
    }
    const reason = stderrHint(proc.stderr.toString("utf8"));
    throw new LoreError(
      "drift",
      `\`git config --get-regexp '^filter\\.'\` exited ${proc.exitCode}${reason === undefined ? "" : ` (${reason})`}: ${consequence}`,
      hint,
      { exitCode: proc.exitCode },
    );
  }
  const drivers = parseFilterDriverNames(output);
  if (drivers.kind === "unsafe") {
    throw new LoreError(
      "drift",
      `cannot switch the repository's filter driver "${drivers.name}" off by name: ${consequence}`,
      "rename the filter driver so its name has only letters, digits, dots and dashes",
      { filter: drivers.name },
    );
  }
  return filterOffArgs(drivers.names);
}

/**
 * A boolean git setting. An unset one is exit 1 and reads false; a set one always prints `true` or
 * `false`, so a killed or empty answer is a lost one and ends the command.
 */
function askGitSetting(root: string, key: string, hint: string, consequence: string): boolean {
  let answer: ChildAnswer;
  try {
    answer = gitQuestion(root, ["config", "--bool", key]);
  } catch (cause) {
    if (cause instanceof LoreError) throw cause;
    throwRefusal(cause);
    return false;
  }
  const output = judgeGitAnswer(answer, {
    command: `git config --bool ${key}`,
    consequence,
    hint,
    emptyIsLegitimate: false,
  });
  return output.trim() === "true";
}

/**
 * `git rev-parse --show-prefix` for the bundle at `root`: the path from the repository's top down
 * to `root` ("" at the top), used to translate status's top-relative records back to
 * bundle-relative keys. A newline always comes, so an empty answer is a lost one and is judged.
 * `null` when the repository itself says it no longer has one (a vanishing-repo race) or refuses
 * the question over ownership — gitignore-awareness is advisory, exactly as before.
 */
function bundleGitPrefix(root: string, hint: string, consequence: string): string | null {
  let prefix: ChildAnswer;
  try {
    prefix = gitQuestion(root, ["rev-parse", "--show-prefix"]);
  } catch (cause) {
    if (cause instanceof LoreError) throw cause;
    throwRefusal(cause);
    return null;
  }
  const output = judgeGitAnswer(prefix, {
    command: "git rev-parse --show-prefix",
    consequence,
    hint,
    emptyIsLegitimate: false,
    // `--show-prefix` always answers a newline; a lone "\n" IS "the top level", so only zero bytes
    // are a lost answer.
    emptyIsBytes: true,
  });
  if (prefix.exitCode !== 0) {
    if (isAdvisoryAbsent(prefix.stderr.toString("utf8"))) {
      return null;
    }
    const reason = stderrHint(prefix.stderr.toString("utf8"));
    throw new LoreError(
      "drift",
      `\`git rev-parse --show-prefix\` exited ${prefix.exitCode}${reason === undefined ? "" : ` (${reason})`}: ${consequence}`,
      hint,
      { exitCode: prefix.exitCode },
    );
  }
  return output.replace(/\r?\n$/, "");
}

/**
 * A git stderr that means "there is nothing advisory to learn" rather than "the answer was lost":
 * no repository at all, or a valid checkout git refuses over `safe.directory` ownership — both keep
 * the unfiltered fallback exactly as the pre-OCTX-970 commands behaved (the ruling "refused
 * ownership is as before"). {@link gitQuestionEnv}'s English messages pin the wording.
 */
function isAdvisoryAbsent(stderr: string): boolean {
  return /not a git repository|detected dubious ownership/i.test(stderr);
}

/** The reserved index file name (mirrors `core/indexes.ts`'s own private constant of the same name). */
const INDEX_FILE = "index.md";

/** Read one file's raw bytes, keeping {@link readSource}'s error classification. */
function readSourceBytes(abs: string, display: string): Buffer {
  try {
    return readFileSync(abs);
  } catch (cause) {
    readSource(abs, display);
    throw cause;
  }
}

/**
 * Read every existing `index.md` under the bundle as `bundle-relative-path → raw bytes` — the same
 * walk as {@link readIndexBytes}, with each page read ONCE so a caller that needs both the text and
 * the bytes they came from never reads the file twice. When `version` is given, an in-bundle
 * symlinked root index that version may read is included too.
 */
export function readIndexRawBytes(docsRoot: string, includeDotPaths = true, version?: OkfVersion): Map<string, Buffer> {
  const bytes = new Map<string, Buffer>();
  for (const rel of walkMarkdown(docsRoot, undefined, includeDotPaths)) {
    if (posix.basename(rel) === INDEX_FILE) {
      bytes.set(rel, readSourceBytes(join(docsRoot, rel), `${DOCS_DIR}/${rel}`));
    }
  }
  if (version !== undefined) {
    const rootIndex = readableRootIndexPath(docsRoot, version);
    if (rootIndex !== null && !bytes.has(INDEX_FILE)) {
      bytes.set(INDEX_FILE, readSourceBytes(rootIndex, `${DOCS_DIR}/${INDEX_FILE}`));
    }
  }
  return bytes;
}

/**
 * Read every existing `index.md` under the bundle as `bundle-relative-path → text` — the
 * determinism seam `core/indexes.ts`'s `generateIndexes` splices into. Shared by `rename.ts` and
 * `sync.ts`, both of which regenerate index hubs against whatever is currently on disk. When
 * `version` is given, an in-bundle symlinked root index that version may read is included too.
 */
export function readIndexBytes(docsRoot: string, includeDotPaths = true, version?: OkfVersion): Map<string, string> {
  const bytes = new Map<string, string>();
  for (const [rel, raw] of readIndexRawBytes(docsRoot, includeDotPaths, version)) {
    bytes.set(rel, raw.toString("utf8"));
  }
  return bytes;
}

/**
 * A stable de-duplication key for an absolute file path: its `realpath` when resolvable (which folds
 * case on a case-insensitive filesystem and collapses symlinks, so two spellings of one physical file
 * — or a symlink and its target — share a key), else the path verbatim (a file that vanished mid-walk
 * still gets a key, and {@link readSource} raises the real I/O error).
 */
export function canonicalIdentity(abs: string): string {
  try {
    return realpathSync.native(abs);
  } catch {
    return abs;
  }
}

/**
 * The repo-relative POSIX path for a discovered file, for stable display and de-duplication. A path
 * inside the repo renders relative (`docs/adr/x.md`); a path **outside** the repo keeps its absolute
 * form (the relative path would escape with `../`). The `..` escape is matched by path **segment**, so
 * a real in-repo file whose first segment merely starts with `..` (e.g. `..notes/x.md`) is not pushed
 * out to its absolute form.
 */
export function toRepoRelative(root: string, abs: string): string {
  const rel = relative(root, abs);
  if (rel === "" || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    return abs;
  }
  return rel.split(sep).join("/");
}

/**
 * Whether `abs` resolves **inside** the repo `root` — the single repo-containment predicate the
 * commands share, so the bundle-escape decision is made one way everywhere (a `/code-review max`
 * finding: `validate` and `replace` had drifted on the `..`-segment edge). Matches
 * {@link toRepoRelative}'s segment rule: a path equal to `..`, beginning `../`, or absolute after
 * relativizing is outside; anything else is inside.
 */
export function withinRepo(root: string, abs: string): boolean {
  const rel = relative(root, abs);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}
