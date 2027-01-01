/**
 * adapters/git.ts — the real, `git log`-shelling {@link GitAdapter} (`core/log.ts`, LORE-26).
 *
 * `core/log.ts`'s `GitAdapter.history()` is **synchronous** (LORE-47's already-shipped contract:
 * `buildLog`/`generateLog` are pure, sync functions), so this real implementation shells `git`
 * via the synchronous child seam (`adapters/child-answer.ts`) — not the async `Bun.spawn` seam `state.ts`/`adapters/backlog.ts` use for
 * their own, independently-async, concerns. This is a *different* git concern from `state.ts`
 * (which commits `backlog/`): this module only ever *reads* history to build `docs/`'s `log.md`,
 * and never writes.
 *
 * Since OCTX-1008 this module is also the ONE module that starts `git` at all (see
 * {@link gitQuestion}): every question — here and everywhere else in `src/` — goes through it with
 * fixed settings, and the writes go through {@link gitWrite}/{@link gitPlan}.
 *
 * Parsing strategy: git's `--name-only` output separates a commit's file list from the next
 * commit's header with a blank line, which is a reliable, well-documented convention — but rather
 * than lean on that alone, each commit's formatted header is prefixed with a control-character
 * sentinel line ({@link SENTINEL}) that is *practically never* a real subject or file path, so
 * splitting the whole output into per-commit blocks never depends on counting blank lines. That
 * sentinel is a fixed string, not a proof: a commit subject, body, or touched file path CAN
 * legitimately (if vanishingly rarely) contain the exact same bytes, which would otherwise silently
 * misparse block boundaries — `history()` closes that gap with a `git rev-list --count` cross-check
 * (see `countCommits`) rather than trusting the sentinel split unconditionally.
 */

import type { GitAdapter, GitCommit, GitLogRange } from "../core/log";
import { DOCS_DIR } from "../core/scaffold";
import { LoreError, stderrHint, throwRefusal } from "../errors";
import { type ChildAnswer, type ChildAnswerOptions, childAnswer } from "./child-answer";
import { judgeGitAnswer } from "./git-answer";
import { planStart, type StartEnvironment, type StartOptions, type StartPlan } from "./start-program";

/**
 * The fixed settings of a git QUESTION (OCTX-1008): Context fixes `core.fsmonitor`,
 * `core.hooksPath`, `log.showSignature`, `safe.bareRepository`, `core.attributesFile`, the
 * configured filter drivers and the transport settings on every question it asks, so asking one
 * starts no monitor, hook, signature, filter or transport program. Every question therefore runs
 * with these `-c` overrides in front of its arguments (never `GIT_CONFIG_COUNT`, which git before
 * 2.31 ignores silently):
 *
 * - `core.fsmonitor=` — no fsmonitor program is asked (empty: Git before 2.36 reads a word here as a program);
 * - `core.hooksPath=/dev/null` — no hook of the repository runs;
 * - `log.showSignature=false` — `gpg.program` is never started to check a signature;
 * - `safe.bareRepository=explicit` — a folder that only looks like a bare repository isn't taken for one (Git 2.38 and later);
 * - `core.attributesFile=/dev/null` — git consults an empty file besides `$GIT_DIR/info/attributes`;
 *
 * and these environment settings beside {@link gitQuestionEnv}'s:
 *
 * - `GIT_NO_LAZY_FETCH=1` — a missing object of a partial clone is a failed question, never a
 *   transport; a question that must reach a remote (fetch, ls-remote) keeps lazy fetching;
 * - `GIT_ATTR_NOSYSTEM=1` — the system-wide attributes file is not read.
 *
 * A question that COMPARES contents ({@link gitQuestionArgs} with filter names off) additionally
 * switches every configured filter driver off by name (`-c filter.<name>.clean=` and so on), so no
 * clean/smudge/process program of the project can start. `gitQuestionEnv`'s `GIT_OPTIONAL_LOCKS=0`
 * already keeps such a question from rewriting the index.
 *
 * Calls that WRITE on the user's order — `add`, `commit`, `update-index`, `worktree` — keep the
 * user's settings, as before: {@link gitWrite} starts them with the user's environment untouched,
 * and {@link gitPlan} is the one start plan for every other `git` start.
 */
export interface GitQuestionOptions {
  /** A question that must reach a remote keeps lazy fetching and its transports. */
  readonly reachRemote?: boolean;
  /**
   * Keep the repository's filters applying: the attributes files are read, so a filtered file's
   * answer stays true (migrate, whose answers have to match what `git add` will store).
   */
  readonly keepFilters?: boolean;
  /** Filter driver names to switch off by name; see {@link gitFilterDrivers}. */
  readonly filterOff?: readonly string[];
  /** The most this question accepts on either stream (see {@link ChildAnswerOptions.maxBuffer}). */
  readonly maxBuffer?: number;
  /** Bytes delivered to the child's stdin through a file, never a pipe. */
  readonly input?: string | Buffer;
}

/** The `-c` settings every question carries, in front of its arguments. */
export const FIXED_QUESTION_CONFIG: readonly string[] = Object.freeze([
  "-c",
  "core.fsmonitor=",
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "log.showSignature=false",
  "-c",
  "safe.bareRepository=explicit",
  "-c",
  "core.attributesFile=/dev/null",
]);

/** {@link FIXED_QUESTION_CONFIG} minus the attributes-file override: the filters stay the user's. */
const FIXED_QUESTION_CONFIG_KEEPING_FILTERS: readonly string[] = FIXED_QUESTION_CONFIG.slice(0, 8);

/** The `-c` pairs that switch one filter driver off by name: an empty command is no filter. */
export function filterOffArgs(names: readonly string[]): string[] {
  const args: string[] = [];
  for (const name of names) {
    args.push(
      "-c",
      `filter.${name}.clean=`,
      "-c",
      `filter.${name}.smudge=`,
      "-c",
      `filter.${name}.process=`,
      "-c",
      `filter.${name}.required=false`,
    );
  }
  return args;
}

/**
 * The arguments of a git question: the fixed `-c` settings, then the caller's arguments. With
 * {@link GitQuestionOptions.keepFilters} the attributes override stays out, so the repository's
 * own filters keep applying and the answer stays true for a filtered file.
 */
export function gitQuestionArgs(args: readonly string[], options: GitQuestionOptions = {}): string[] {
  const config =
    options.keepFilters === true
      ? FIXED_QUESTION_CONFIG_KEEPING_FILTERS
      : [...FIXED_QUESTION_CONFIG, ...(options.filterOff === undefined ? [] : filterOffArgs(options.filterOff))];
  return [...config, ...args];
}

/**
 * The environment of a git question: {@link gitQuestionEnv} plus the two fixed settings. With
 * `keepFilters` the system attributes file keeps applying too (see {@link gitQuestionArgs}).
 */
export function gitQuestionEnv(
  env: NodeJS.ProcessEnv = process.env,
  options: GitQuestionOptions = {},
): NodeJS.ProcessEnv {
  const question: NodeJS.ProcessEnv = { ...env };
  const all = question.LC_ALL;
  if (all !== undefined && all !== "") {
    for (const name of Object.keys(question)) {
      if (name.startsWith("LC_")) delete question[name];
    }
    question.LANG = all;
    question.LC_CTYPE = all;
  }
  delete question.LC_ALL;
  delete question.LANGUAGE;
  // Only `git config` reads GIT_CONFIG: the filter names would come from another file than the one
  // the next question uses. Windows compares names without case.
  for (const name of Object.keys(question)) {
    if (name.toUpperCase() === "GIT_CONFIG") delete question[name];
  }
  question.LC_MESSAGES = "C";
  question.GIT_OPTIONAL_LOCKS = "0";
  if (options.reachRemote !== true) question.GIT_NO_LAZY_FETCH = "1";
  if (options.keepFilters !== true) question.GIT_ATTR_NOSYSTEM = "1";
  return question;
}

/**
 * The ONE question through which every QUESTION to git goes (OCTX-1008): the synchronous child seam
 * with {@link gitQuestionArgs} in front of the arguments and {@link gitQuestionEnv} for the
 * environment. Every read of git — here and in `advisory-lock`, `discover`, `migrate`, `state`,
 * `cross-ref` and the adapters — asks through this function, so every question runs with the fixed
 * settings named above. Calls that write on the user's order use {@link gitWrite} instead.
 */
export function gitQuestion(cwd: string, args: readonly string[], options: GitQuestionOptions = {}): ChildAnswer {
  return childAnswer("git", gitQuestionArgs(args, options), {
    cwd,
    env: gitQuestionEnv(process.env, options),
    ...(options.maxBuffer === undefined ? {} : { maxBuffer: options.maxBuffer }),
    ...(options.input === undefined ? {} : { input: options.input }),
  });
}

/**
 * The one start for a git call that WRITES on the user's order (`add`, `commit`, `update-index`,
 * `worktree`): the user's environment untouched, no fixed settings. A write runs the user's hooks
 * and filters, and nothing reads its messages.
 */
export function gitWrite(cwd: string, args: readonly string[], options: ChildAnswerOptions = {}): ChildAnswer {
  return childAnswer("git", args, { cwd, env: process.env, ...options });
}

/**
 * The one start plan for an ASYNC `git` start ({@link planStart} with `git` bound) — `state.ts`
 * plans its `add`/`commit` writes with the user's environment and its questions with
 * {@link gitQuestionArgs}/{@link gitQuestionEnv} through this single entry, so no module outside
 * this one starts `git` itself.
 */
export function gitPlan(args: readonly string[], env: StartEnvironment | undefined, options: StartOptions): StartPlan {
  return planStart("git", args, env, options);
}

/** The filter driver names of a repository's question answer; see {@link gitFilterDrivers}. */
export type GitFilterDrivers =
  /** Every driver name, safe to switch off with `-c`; empty when none is configured. */
  | { readonly kind: "names"; readonly names: readonly string[] }
  /** A driver name that cannot be written safely as a `-c` key: the question must not be asked. */
  | { readonly kind: "unsafe"; readonly name: string };

/**
 * The filter driver names of a `git config --null --name-only --get-regexp '^filter\.'` answer.
 *
 * A name that cannot be written safely as a `-c` key is reported as `unsafe`: one containing `=`
 * (git ends the key at the first `=`), a line break, or bytes that are not UTF-8 (they arrive here
 * as U+FFFD, so the name is no longer the configured one). The caller must NOT ask the question, and
 * says so in the way it reports a failed git question. A dot is fine: git takes everything between
 * the first and the last dot of the key as the name.
 */
export function parseFilterDriverNames(output: string): GitFilterDrivers {
  const names = new Set<string>();
  for (const key of output.split("\0")) {
    if (key === "" || !key.startsWith("filter.")) continue;
    const rest = key.slice("filter.".length);
    const dot = rest.lastIndexOf(".");
    if (dot < 0) continue; // a two-part `filter.<name>` key configures no driver
    const name = rest.slice(0, dot); // may be empty: `[filter ""]` is a driver like any other
    if (/[=\n\r\uFFFD]/u.test(name)) {
      return { kind: "unsafe", name };
    }
    names.add(name);
  }
  return { kind: "names", names: [...names].sort() };
}

/**
 * The configured filter driver names (`git config --null --name-only --get-regexp '^filter\.'`), so
 * a content-comparing question can switch every driver off by name and start none of the project's
 * filter programs. Exit 1 with an empty answer is the real answer "no filters are configured".
 *
 * @throws LoreError `drift` when the config question itself fails: the answer was lost, never "no
 *   filters" — which would let the project's filter programs run.
 */
export function gitFilterDrivers(cwd: string): GitFilterDrivers {
  const proc = gitQuestion(cwd, ["config", "--null", "--name-only", "--get-regexp", "^filter\\."]);
  const output = judgeGitAnswer(proc, {
    command: "git config --null --name-only --get-regexp ^filter\\.",
    consequence: "could not tell which filter programs the repository configured",
    hint: "check that git is healthy and rerun the command",
    emptyIsLegitimate: true, // exit 1 with nothing is the real answer "no filters"
  });
  if (proc.exitCode !== 0 && proc.exitCode !== 1) {
    throw new LoreError(
      "drift",
      `\`git config --get-regexp '^filter\\.'\` exited ${proc.exitCode}: could not tell which filter programs the repository configured`,
      stderrHint(proc.stderr.toString("utf8")) ?? "check that git is healthy and rerun the command",
      { exitCode: proc.exitCode },
    );
  }
  return parseFilterDriverNames(output);
}

/**
 * A control-character line prefixing every commit's formatted header — practically never a
 * legitimate subject or file path, but NOT provably impossible (see this module's own doc comment
 * and {@link parseHistory}); `history()`'s `git rev-list --count` cross-check is what actually
 * guards against a collision instead of silently trusting this string is unique.
 */
const SENTINEL = "\x01lore:log-entry\x01";

/**
 * The name of the remote a partial clone fetches its missing objects from (the configured promisor
 * remote), or `origin` when none is configured. A clone whose remote has another name gets that
 * name in the hint, so the command the hint prints works. Only a name of letters, digits, dots,
 * underscores, slashes and hyphens is printed. For any other name, and when the question itself
 * fails, the hint says `origin`: it only helps with the error the caller is about to report.
 */
function partialCloneRemote(cwd: string): string {
  let output: string;
  try {
    const proc = gitQuestion(cwd, ["config", "--null", "--name-only", "--get-regexp", "^remote\\..*\\.promisor$"]);
    if (proc.exitCode !== 0) return "origin";
    output = proc.stdout.toString("utf8");
  } catch {
    return "origin";
  }
  const key = output.split("\0")[0] ?? "";
  const name =
    key.startsWith("remote.") && key.endsWith(".promisor") ? key.slice("remote.".length, -".promisor".length) : "";
  return /^[\p{L}\p{N}._/][\p{L}\p{N}._/-]*$/u.test(name) ? name : "origin";
}

/** The way out when a partial clone holds the commits but not their folders; questions never fetch them. */
function missingHistoryHint(cwd: string, stderr: Buffer): string | undefined {
  if (!/unable to read tree|from promisor remote/i.test(stderr.toString("utf8"))) return undefined;
  return `this clone was made without its older folders; run \`git fetch --refetch --filter=blob:none ${partialCloneRemote(cwd)}\`, then retry`;
}

/** `git log --pretty=format:` string: one sentinel line, then hash/committer-date/subject each on their own line. */
const PRETTY_FORMAT = `${SENTINEL}%n%H%n%cI%n%s`;

/**
 * Wrap a path in git's `:(literal)` pathspec magic so git matches it byte-for-byte, mirroring the
 * `:(literal)` convention `state.ts` adopted in LORE-49: a root containing pathspec-magic characters
 * (`*`, `?`, `[`, or a leading `:`) would otherwise be silently reinterpreted as pathspec magic
 * instead of a literal directory name. Production only ever passes the constant "docs" today, so
 * this is currently a no-op in practice — but `GenerateLogOptions.root` and this module's `history()`
 * seam are exported, and a profile-configurable docs root is a plausible future.
 */
function literalPathspec(path: string): string {
  return `:(literal)${path}`;
}

/** Build the real {@link GitAdapter}, shelling `git` in `cwd` (the repo root). */
export function realGitAdapter(cwd: string): GitAdapter {
  return {
    history(range: GitLogRange, root: string = DOCS_DIR): readonly GitCommit[] {
      // `--relative` (a no-op when `cwd` is the git repository's own top level) makes `--name-only`
      // report paths relative to `cwd` instead of git's default of always relative to the repo's
      // top level: without it, a bundle nested below the repo root (docs/backlog not at the git
      // top level) would get every file path prefixed with that nesting, which core/log.ts's
      // `isUnderRoot` (matched against the bundle-relative `docs` root) would never recognize as
      // under the bundle -- silently producing an empty log.md forever.
      //
      // The trailing `-- <root>` pathspec (LORE-143) is what actually scopes the walk: git prunes
      // any commit whose diff touches nothing under `root` *before* it ever reaches this process,
      // rather than this adapter buffering the entire repository's history for `core/log.ts` to
      // discard commit-by-commit. Interpreted relative to `cwd`, exactly like `--relative` above, so
      // the same nested-bundle case still scopes to `<cwd>/<root>`, not the repo top level's.
      // `-c core.quotePath=false` is a global option (must precede the `log` subcommand): without
      // it, git's default C-style quoting renders any non-ASCII byte in a `--name-only` path as
      // an escaped octal sequence inside a quoted string (e.g. `"caf\303\251.md"` for `café.md`)
      // instead of the raw UTF-8 bytes, which `parseHistory` has no unquoting logic for — every
      // non-ASCII path would round-trip mangled into the generated log.md.
      const args = [
        "-c",
        "core.quotePath=false",
        "log",
        "--name-only",
        "--relative",
        `--pretty=format:${PRETTY_FORMAT}`,
        ...rangeArgs(range),
        "--",
        literalPathspec(root),
      ];
      const proc = gitQuestion(cwd, args);
      const hint =
        missingHistoryHint(cwd, proc.stderr) ??
        stderrHint(proc.stderr.toString("utf8")) ??
        "check that this is a git repository and the given range is valid";
      // An empty `git log` with exit 0 is legitimate only for a range with no commits at all; the
      // `git rev-list --count` cross-check below catches every other lost answer (OCTX-970).
      const output = judgeGitAnswer(proc, {
        command: "git log",
        consequence: "could not build log.md",
        hint,
        emptyIsLegitimate: true,
        input: { range },
      });
      if (proc.exitCode !== 0) {
        throw new LoreError("drift", `\`git log\` exited ${proc.exitCode}: could not build log.md`, hint, {
          exitCode: proc.exitCode,
          range,
        });
      }
      const commits = parseHistory(output);

      // Guard against SENTINEL-collision corruption (see parseHistory's own doc comment): a commit
      // subject, body, or touched file path that happens to literally contain the SENTINEL byte
      // sequence introduces a spurious split point, silently turning one real commit into multiple
      // malformed ones (or misattributing a file path as a hash/timestamp). That corruption always
      // changes how many blocks `parseHistory` ends up with, so cross-checking the parsed count
      // against `git rev-list --count` for the *identical* range and pathspec — independent ground
      // truth that never goes through SENTINEL-delimited parsing at all — reliably catches it and
      // fails loud instead of silently emitting a corrupted log.md.
      const expected = countCommits(cwd, range, root);
      if (commits.length !== expected) {
        throw new LoreError(
          "drift",
          `\`git log\` parsing produced ${commits.length} commit(s) but \`git rev-list --count\` reports ${expected} for the same range: a commit subject, body, or touched file path likely contains the literal control-character sequence lore uses to delimit each commit's block, corrupting the split`,
          "rename the offending file or amend the commit message so it no longer contains the byte sequence \\x01lore:log-entry\\x01, then retry",
          { range, root, parsedCount: commits.length, expectedCount: expected },
        );
      }
      return commits;
    },
  };
}

/**
 * Resolve `HEAD` to a concrete sha in `cwd`, or `null` when there is no `HEAD` yet (a freshly
 * `lore init`ed repository with no commits at all). Callers treat `null` as "no history" and skip
 * `history()` entirely, rather than pinning to a sha that does not exist.
 *
 * `git rev-parse HEAD` exits non-zero both for this legitimate "empty repo" case AND for a
 * genuinely broken one (not a git repository at all, a corrupted `.git`, a malformed `HEAD` file,
 * …) — the two are NOT the same condition and must not collapse to the same `null` result: only the
 * first should silently skip history (there is none to skip to), while the second must fail loud,
 * matching {@link realGitAdapter}'s own `history()` behavior for the identical condition.
 *
 * Disambiguated with a second, cheap check: `git symbolic-ref -q HEAD`. A genuinely unborn branch's
 * `HEAD` is a well-formed symbolic ref (e.g. `ref: refs/heads/main`) whose TARGET simply doesn't
 * exist yet — `symbolic-ref` only validates and dereferences the ref's own on-disk FORMAT, it never
 * checks whether the target exists, so it still succeeds in that case. A corrupted-but-present
 * `.git` (e.g. `HEAD` containing an invalid ref name, or bytes that are not a well-formed symbolic
 * ref at all) fails this check instead, correctly falling through to the throw below — unlike
 * `git rev-parse --git-dir` (the previous disambiguator), which only proves ".git exists and is
 * minimally readable" and succeeds even when `HEAD` itself is malformed, silently misclassifying
 * that corruption as the benign unborn-branch case.
 *
 * @throws LoreError `drift` (exit 6) when `HEAD` fails to resolve for any reason OTHER than the
 *   repository being real but commit-less, when either git child is ended by a signal (OCTX-964),
 *   or when `git rev-parse HEAD` ends well but answers nothing (OCTX-970: an empty answer is NOT
 *   the unborn-branch `null` and must never be published as an empty sha).
 */
export function resolveHeadSha(cwd: string): string | null {
  const head = gitQuestion(cwd, ["rev-parse", "HEAD"]);
  const headOutput = judgeGitAnswer(head, {
    command: "git rev-parse HEAD",
    consequence: "could not resolve the repository's history",
    hint: stderrHint(head.stderr.toString("utf8")) ?? "check that this is a git repository",
    emptyIsLegitimate: false,
  });
  if (head.exitCode === 0) {
    return headOutput.trim();
  }
  const symbolicRef = gitQuestion(cwd, ["symbolic-ref", "-q", "HEAD"]);
  // The exit code decides, the output is never read: an empty answer with exit 0 still answers
  // "a real repository whose HEAD is a well-formed symbolic ref with no commits yet" (OCTX-970).
  judgeGitAnswer(symbolicRef, {
    command: "git symbolic-ref -q HEAD",
    consequence: "could not tell an unborn branch from a broken repository",
    hint: stderrHint(symbolicRef.stderr.toString("utf8")) ?? "check that this is a git repository",
    emptyIsLegitimate: true,
  });
  if (symbolicRef.exitCode === 0) {
    return null; // a real repository whose HEAD is a well-formed symbolic ref with no commits yet
  }
  throw new LoreError(
    "drift",
    `\`git rev-parse HEAD\` exited ${head.exitCode}: could not resolve the repository's history`,
    stderrHint(head.stderr.toString("utf8")) ?? "check that this is a git repository",
    { exitCode: head.exitCode },
  );
}

/**
 * Resolve HEAD's committer calendar date in the timezone recorded by Git.
 *
 * `%cI` is strict ISO-8601 with an explicit offset. Taking its leading calendar
 * component preserves the date the commit itself records instead of translating
 * through the machine's timezone. An unborn repository has no commit date and
 * therefore returns `null`; malformed or unreadable repository state fails loud
 * through the same `drift` contract as {@link resolveHeadSha}.
 */
export function resolveHeadCommitDate(cwd: string): string | null {
  const headSha = resolveHeadSha(cwd);
  if (headSha === null) {
    return null;
  }
  const proc = gitQuestion(cwd, ["show", "-s", "--format=%cI", headSha]);
  const output = judgeGitAnswer(proc, {
    command: "git show -s --format=%cI <HEAD>",
    consequence: "could not resolve HEAD's commit date",
    hint: stderrHint(proc.stderr.toString("utf8")) ?? "check that HEAD names a readable commit",
    emptyIsLegitimate: false,
  });
  if (proc.exitCode !== 0) {
    throw new LoreError(
      "drift",
      `\`git show -s --format=%cI <HEAD>\` exited ${proc.exitCode}: could not resolve HEAD's commit date`,
      stderrHint(proc.stderr.toString("utf8")) ?? "check that HEAD names a readable commit",
      { exitCode: proc.exitCode },
    );
  }
  const timestamp = output.trim();
  const date = /^(\d{4}-\d{2}-\d{2})T/.exec(timestamp)?.[1];
  if (date === undefined) {
    throw new LoreError(
      "drift",
      "git returned a malformed HEAD committer date",
      "check the repository's HEAD commit metadata",
      { timestamp },
    );
  }
  return date;
}

/** `git log`'s range arguments: `from..to` when `from` is given, else just `to` (from repo start). */
function rangeArgs(range: GitLogRange): string[] {
  return [range.from !== undefined ? `${range.from}..${range.to}` : range.to];
}

/**
 * The ground-truth number of commits touching `root` within `range`, via `git rev-list --count`
 * scoped with the identical range and `-- <root>` pathspec `history()` used for `git log` — used
 * only to cross-check {@link parseHistory}'s output against a code path that never depends on
 * SENTINEL-delimited parsing, so a corrupted split (see {@link parseHistory}) is never silently
 * trusted. Failing here reuses `history()`'s own "could not build log.md" `drift` error, since it
 * is the identical class of failure (git itself rejecting the range/repository).
 */
function countCommits(cwd: string, range: GitLogRange, root: string): number {
  const proc = gitQuestion(cwd, ["rev-list", "--count", ...rangeArgs(range), "--", literalPathspec(root)]);
  const output = judgeGitAnswer(proc, {
    command: "git rev-list --count",
    consequence: "could not build log.md",
    hint:
      stderrHint(proc.stderr.toString("utf8")) ?? "check that this is a git repository and the given range is valid",
    emptyIsLegitimate: false,
    input: { range },
  });
  if (proc.exitCode !== 0) {
    throw new LoreError(
      "drift",
      `\`git rev-list --count\` exited ${proc.exitCode}: could not build log.md`,
      stderrHint(proc.stderr.toString("utf8")) ?? "check that this is a git repository and the given range is valid",
      { exitCode: proc.exitCode, range },
    );
  }
  return Number.parseInt(output.trim(), 10);
}

/**
 * Split `git log`'s stdout into one {@link GitCommit} per {@link SENTINEL}-prefixed block: the
 * block's first three lines are the hash, ISO committer date, and subject (in that order — the
 * exact {@link PRETTY_FORMAT} layout); every remaining non-empty line is a touched file path (the
 * blank separator line `--name-only` puts before the file list is dropped by the empty-line filter).
 *
 * This split is NOT provably collision-proof on its own: if a commit's subject, body, or a touched
 * file path literally contains the {@link SENTINEL} byte sequence, `String.prototype.split` treats
 * that occurrence as a block boundary too, silently splitting one real commit into multiple
 * malformed ones (e.g. a file path ending up parsed as a `hash`). This function does not — and
 * cannot, from the split output alone — detect that; `history()` is the one that guards against it,
 * by cross-checking `commits.length` against an independent `git rev-list --count` of the same
 * range, which never depends on SENTINEL-delimited parsing at all.
 */
function parseHistory(output: string): GitCommit[] {
  const commits: GitCommit[] = [];
  for (const block of output.split(`${SENTINEL}\n`)) {
    if (block.trim() === "") {
      continue; // the split's leading part, before the first sentinel, is always empty
    }
    const lines = block.split("\n");
    const hash = lines[0];
    const timestamp = lines[1];
    const subject = lines[2];
    if (hash === undefined || timestamp === undefined || subject === undefined) {
      continue; // defensive: a well-formed block always has all three header lines
    }
    const files = lines.slice(3).filter((line) => line !== "");
    commits.push({ hash, timestamp, subject, files });
  }
  return commits;
}

/** Whether a path is tracked by git, as {@link gitTrackedState} reports it. */
export type GitTrackedState = "tracked" | "untracked" | "no-repository";

/**
 * Whether `path` (relative to `cwd`) is a TRACKED file: `git ls-files --error-unmatch` exits 0 only
 * when the index holds it, so an untracked or ignored file is `untracked`, and a `cwd` outside any
 * repository (or no `git` at all) is `no-repository`. Used by `lore check`'s Constants rules
 * (LCLI-596) so a `source_of_truth` is read only when a fresh clone would have it too, keeping a
 * local run and a CI run in agreement (ADR-0007). Never throws for a failing git, but a git child
 * ended by a signal throws the `drift` LoreError a failing git gives (OCTX-964): a killed child is
 * not an answer, and its empty output must never read as `untracked`. An empty answer with exit 0
 * still answers "tracked", because the exit code decides and the output is never read (OCTX-970).
 */
export function gitTrackedState(cwd: string, path: string): GitTrackedState {
  let proc: ChildAnswer;
  try {
    proc = gitQuestion(cwd, ["ls-files", "--error-unmatch", "--", literalPathspec(path)]);
  } catch (cause) {
    if (cause instanceof LoreError) throw cause;
    throwRefusal(cause);
    return "no-repository";
  }
  // The exit code decides, the output is never read: an empty answer with exit 0 still answers
  // "tracked" (OCTX-970).
  judgeGitAnswer(proc, {
    command: "git ls-files --error-unmatch",
    consequence: `could not tell whether ${path} is tracked`,
    hint: "check that git is healthy and rerun the command",
    emptyIsLegitimate: true,
    input: { path },
  });
  if (proc.exitCode === 0) {
    return "tracked";
  }
  return /not a git repository/i.test(proc.stderr?.toString("utf8") ?? "") ? "no-repository" : "untracked";
}
