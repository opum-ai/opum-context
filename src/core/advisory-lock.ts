/**
 * core/advisory-lock.ts — a **per-clone advisory lock with reusable results** (LCLI-792, DEC-282
 * items 1-4, (a7) and (a8)).
 *
 * `lore check` and `lore sync` each spawn `quest` subprocesses. On 2026-11-12 four or five
 * concurrent runs multiplied into about 45 quest processes and a load of about 128, enough to shut
 * the fleet down. The fix has two halves, and this module is both:
 *
 * 1. **One lock per clone, not per checkout.** The lock lives under `git rev-parse --git-common-dir`
 *    — the directory every worktree of a clone shares — so two worktrees contend on the SAME lock.
 *    A lock under the checkout (`.lore/…`) would let them run in parallel and reproduce the storm.
 * 2. **A waiter reuses, it does not recompute.** A run that cannot take the lock waits (with a
 *    bound) for the holder to publish a finished result, and if its *input tree hash* matches that
 *    result it returns the holder's value instead of doing the work again.
 *
 * The lock's SHAPE is quest-cli's `src/application/refs/common-dir-lock.ts` (opum-ai/quest-cli#760
 * round 3, APPROVED at `024a2b0c`), ported to this module's synchronous `node:fs` seam: an
 * exclusive-create lock file, an exclusive-create `<lock>.break` file that serialises recovery,
 * and a re-read of the lock under that break file before anything is removed. The two locks are
 * wired the same way so the two CLIs behave alike.
 *
 * ## What "matching tree hashes" means
 *
 * {@link commandInputHash} is the hash of exactly the inputs that decide a `check`/`sync` result:
 *
 * - the command name and its normalized arguments (a different flag is a different result),
 * - the resolved output mode and color (plain/json/pretty are byte-different outputs),
 * - the repository root relative to the git top level (a command run from a subdirectory reads a
 *   different bundle),
 * - `HEAD`'s commit id and committer date (`check --external` aside, `stale_after` and `log.md` are
 *   derived from them),
 * - the staged difference from `HEAD` (`git diff-index --cached --raw -z --no-renames --full-index
 *   HEAD`, or `git ls-files -s -z` on an unborn branch),
 * - the working tree's difference (`git diff-files --raw -z --no-renames --ignore-submodules=dirty
 *   --full-index`, which compares no contents: each named file's raw bytes are hashed here as the
 *   git blob of the repository's object format, and a file whose bytes already ARE the index's
 *   object id stays out, so a new time alone never changes the key — OCTX-1008),
 * - every untracked non-ignored file's path and bytes (`git ls-files -z --others
 *   --exclude-standard`, the same set and order the earlier porcelain-v2 status list named),
 * - the environment inputs that change a run but are not on disk — `OPUM_CONTEXT_QUEST_TIMEOUT_MS`,
 *   `OPUM_CONTEXT_QUEST_ACTOR`, `OPUM_CONTEXT_QUEST_ACTOR_KIND`, `OPUM_CONTEXT_QUEST_ACCOUNTABLE_HUMAN` and
 *   `OPUM_CONTEXT_BACKLOG_TIMEOUT_MS` — and lore's own version.
 *
 * That is the whole set of on-disk inputs the two commands can read: unchanged tracked files are
 * pinned by `HEAD`, changed tracked files by the diff, untracked files by content; files git ignores
 * are never read by either command (`core/type-rules.ts`'s `readSource` refuses them and
 * `commands/check.ts` skips them when walking a bundle). A changed byte anywhere in that set changes
 * the hash, so a waiter never reuses a result computed from different inputs.
 *
 * The resolved `quest` **version** is not hashed separately: the pair lock (LCLI-650) accepts
 * exactly lore's own version and refuses every other, so the only quest version under which a run
 * can produce a cacheable (successful) result is `VERSION`, and that IS hashed. A mismatched pair
 * throws, and a throw is never cached.
 *
 * ## Worktrees and the root
 *
 * The hash keys the root RELATIVE to the git top level, not the top level itself. Two worktrees of
 * one clone with identical trees therefore share a result — which is correct, because the
 * computation is a pure function of those inputs. What differs is where the result LANDED, and
 * `commands/advisory-run.ts` handles that: a `sync` result carries a write plan a reusing waiter
 * applies to its OWN checkout, and a `check` result names no absolute path at all (its findings are
 * bundle- or repo-relative), so replaying its bytes anywhere is byte-identical.
 *
 * ## A result is only reused by a WAITER
 *
 * Reuse requires the holder to have finished **after this caller started** (`finishedAt >
 * startedAt`). That is the definition of a waiter: a caller that was already contending when the
 * holder was running. A later run that merely finds a stale result file is NOT a waiter — it starts
 * after the holder finished, recomputes, and (for `sync`) still performs its writes, so a tree that
 * was reverted back to an already-cached state is never left un-synced.
 *
 * ## Bounded recovery — the numbers (DEC-282 (a8))
 *
 * A stale holder must never block a waiter forever. Recovery is bounded by these exported constants
 * (all overridable per call for tests):
 *
 * - {@link ADVISORY_POLL_MS} = 50 ms — how often a waiter retries the lock / result slot.
 * - {@link ADVISORY_HEARTBEAT_MS} = 2 s — a live holder rewrites `updatedAt` this often, so a
 *   legitimately long run is never mistaken for a dead one.
 * - {@link ADVISORY_BREAK_STALE_MS} = 10 s — a `.break` file whose readable pid is gone, and whose
 *   age is past this, is cleared by the next breaker.
 * - {@link ADVISORY_PID_GONE_FLOOR_MS} = 30 s — the dead-pid rule needs the file to be at least this
 *   old, so a create interrupted before its body lands is treated as mid-write, not abandoned.
 * - {@link ADVISORY_STALE_MS} = 10 min — a lock from ANOTHER host, or one whose owner this host
 *   cannot prove anything about (an unprovable pid), is stale past this age alone. It is
 *   quest-cli's `staleAfterMs`, kept equal on purpose. A REGULAR lock file that exists but cannot
 *   be READ has no known owner: it is never judged stale and is left in place until the wait bound
 *   below expires and the waiter runs unlocked. A folder or symbolic link at the lock path is an
 *   unusable mechanism instead, so the run proceeds unlocked at once (DEC-282 (a8) rule 2).
 * - {@link ADVISORY_MAX_WAIT_MS} = stale + 60 s (11 min) — the longest a waiter waits on ONE
 *   holder before it runs unlocked. The invariant it serves (DEC-282 (a14) Q2): **a waiter never
 *   runs unlocked against a holder that is alive and making progress.** It expires only against a
 *   holder with no sign of progress. That is NOT guaranteed by the number alone: a same-host live
 *   holder is never broken by age (see below), so a SINGLE healthy holder that runs past this bound
 *   expires its waiters too, and so does a queue of holders each under it (the deadline resets
 *   whenever the holder changes, F4, which bounds each holder rather than the queue). Expiry is the
 *   documented cost of an advisory lock: one stderr line and one duplicated computation.
 * - {@link ADVISORY_WAIT_NOTICE_MS} = 2 s — a waiter still waiting after this long writes ONE line
 *   on stderr naming the holder and the longest wait that applies to it. Before this it is silent,
 *   so a routine short wait still looks exactly like an uncontended run.
 *
 * Dead-pid detection is the common case and needs none of that: a same-host lock whose recorded
 * `pid` is not alive (and which is past the floor) is broken on the next poll.
 *
 * **Same host, live pid: never stolen by age (F2).** A heartbeat is a `setInterval` on the same
 * event loop as the work, and a synchronous stretch (a schema pass, a bundle load, a synchronous
 * child process)
 * can starve it far past any stale bound. Age is therefore consulted only for a record this host
 * cannot prove anything about — another host, a readable body that is not a record, or a pid that
 * cannot be probed. A regular lock file that cannot be read at all is never judged stale.
 * A live-but-wedged holder is left to the wait bound (a8's pathological expiry), never stolen from.
 * The recorded `processStartIdentity` is diagnostic only: it is never compared against the live
 * process, so a reused pid reads alive and is treated as a live holder.
 *
 * **One deliberate divergence from quest-cli's own staleness rule.** quest's `isSnapshotStale`
 * makes a lock older than `staleAfterMs` stale WHATEVER its pid says. Here a same-host live pid is
 * never stolen by age, because that would let a starved heartbeat cost a running holder its lock
 * (this PR's review finding F2). Everything else — the numbers, the break-file protocol and its
 * age-only escape, the re-read-before-unlink, the fail-open paths — is the same shape, so the two
 * CLIs behave alike except exactly where lore's longer, `spawn`-heavy runs require it.
 *
 * ## Recovery is serialised, and nothing is parked or restored
 *
 * Judging a lock stale and removing it are two steps, and anything between them can replace what is
 * at the lock path. This module therefore never renames the lock aside: a breaker takes
 * `<lock>.break` with `openSync(…, "wx")`, re-reads the lock UNDER that file, and unlinks it only
 * if its bytes still match the snapshot that was judged stale — which is exactly "the same owner
 * and the same `updatedAt`", plus every other byte of the record. While the stale lock is still at
 * the path nobody can create over it, and breakers are serialised by the break file, so the
 * ordinary race — two waiters both judging one dead holder stale — cannot produce two holders. The
 * heartbeat and the release re-verify under the break file too, so a holder that already lost its
 * lock never overwrites or deletes a successor's record.
 *
 * **Recovery does NOT promise it "never moves a live holder's file".** A breaker that stalls for
 * longer than {@link ADVISORY_STALE_MS} between its locked re-read and its unlink has its `.break`
 * file cleared by age alone (a wedged breaker must not disable recovery forever), and a later
 * breaker may then unlink a successor's fresh lock. That yields two concurrent holders and one
 * duplicated computation, accepted because the lock is advisory. No token is re-checked between the
 * re-read and the unlink: adding one would reintroduce the gap this protocol exists to close.
 *
 * ## Two residuals, accepted because this lock is advisory
 *
 * (1) A stalled breaker can produce two holders, as described above.
 * (2) **Release is read-then-unlink**, past the age backstop or with a reused pid, so a holder's
 * release can delete a successor's lock. Either residual's worst cost is one duplicated
 * computation. Nothing correctness-critical depends on this lock.
 *
 * Staleness rests on the wall clock (N4): a backward jump can delay recovery, a forward jump hasten
 * it. For an advisory lock whose worst cost is duplicated work, that is acceptable. The WAIT
 * deadline is read from a monotonic seam instead ({@link AdvisoryResultOptions.elapsed}), so no
 * wall-clock adjustment can turn a bounded wait into an unbounded one.
 *
 * ## Interrupted holders and long waits (OCTX-964)
 *
 * While this process holds the lock it installs handlers for SIGINT, SIGTERM and SIGHUP. Each stops
 * the heartbeat, releases the lock through the module's own owner-checked release synchronously,
 * removes the handlers, and re-raises the same signal on this process so it ends by that signal as
 * it would have without the lock. The handlers exist only while the lock is held and are not
 * installed on Windows, where these POSIX signals do not exist. After `compute` returns and BEFORE a
 * result is published for waiters, the holder turns the event loop once, so a signal already
 * delivered ends the command there and nothing is published; `sync` likewise turns once before its
 * first file write. A waiter that has waited
 * {@link ADVISORY_WAIT_NOTICE_MS} writes exactly one line to stderr (in JSON mode too, never on
 * stdout) saying it waits for another run that holds the lock path; the line names the holder's pid
 * and acquisition time when the record is readable, and the longest wait that applies to that case:
 * the rest of the 30 s dead-pid floor for a dead same-host owner, otherwise the hard wait limit.
 *
 * ## Failing open (DEC-282 (a8))
 *
 * The lock is advisory in the strict sense: a run that cannot coordinate still runs. Two paths do
 * this, and each writes exactly ONE advisory line (via {@link AdvisoryResultOptions.onNotice}),
 * nothing to stdout, with the exit code and JSON shapes untouched:
 *
 * - a wait that expires past {@link ADVISORY_MAX_WAIT_MS} on a holder nothing could recover, and
 * - a broken mechanism — an uncreatable/unwritable lock directory, or any errno other than `EEXIST`
 *   from the lock or break file (`EACCES`, `EISDIR`, `ENOSPC`, …).
 *
 * A routine wait that ends within {@link ADVISORY_WAIT_NOTICE_MS} prints nothing: a contended run
 * that is released or broken in time looks exactly like an uncontended one (DEC-282 (a14) Q3). A
 * longer wait prints one such line describing the holder and its longest wait (OCTX-964).
 *
 * ## Portability (the repo's CI has a windows-latest leg)
 *
 * Only portable primitives are used: an exclusive-create lock file (`openSync(path, "wx")`) holding
 * JSON (`pid`, `hostname`, a start identity, timestamps) — no `flock`, no advisory file locks, no
 * `O_EXLOCK`. Atomic publish of the result uses write-temp-then-rename, which is atomic enough on
 * every supported filesystem for a read to see either the old or the new file, never a torn one.
 */

import { createHash, randomBytes } from "node:crypto";
import {
  closeSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  readSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { hostname as osHostname } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import type { ChildAnswer } from "../adapters/child-answer";
import { filterOffArgs, gitQuestion, parseFilterDriverNames } from "../adapters/git";
import { judgedGitOutput } from "../adapters/git-answer";
import { errnoCode, LoreError, throwRefusal } from "../errors";
import { VERSION } from "../meta";
import { readModuleEnv } from "./env";

/** How often a waiter re-checks the lock and the result slot. */
export const ADVISORY_POLL_MS = 50;
/** How often a live holder refreshes its lock's `updatedAt`. */
export const ADVISORY_HEARTBEAT_MS = 2_000;
/** A break file past this age whose pid is readable and gone may be cleared. */
export const ADVISORY_BREAK_STALE_MS = 10_000;
/** The dead-pid rule needs a lock at least this old; younger reads as mid-write. */
export const ADVISORY_PID_GONE_FLOOR_MS = 30_000;
/** A lock from another host, or an unreadable one, is stale past this age alone. */
export const ADVISORY_STALE_MS = 600_000;
/** The margin by which the wait exceeds {@link ADVISORY_STALE_MS} (DEC-282 (a8) rule 1). */
export const ADVISORY_WAIT_MARGIN_MS = 60_000;
/** Hard wait bound; past it the run proceeds unlocked. Sized past the stale backstop on purpose. */
export const ADVISORY_MAX_WAIT_MS = ADVISORY_STALE_MS + ADVISORY_WAIT_MARGIN_MS;
/** A waiter still waiting after this long writes one stderr line describing the holder and its bound. */
export const ADVISORY_WAIT_NOTICE_MS = 2_000;

/** The recovery bounds, each overridable per call (tests move the clock instead of sleeping). */
export interface AdvisoryBounds {
  readonly pollMs: number;
  readonly heartbeatMs: number;
  readonly breakStaleMs: number;
  readonly pidGoneFloorMs: number;
  readonly staleMs: number;
  readonly maxWaitMs: number;
}

/** The default bounds, exported so callers and tests read the real numbers rather than copies. */
export const ADVISORY_BOUNDS: AdvisoryBounds = Object.freeze({
  pollMs: ADVISORY_POLL_MS,
  heartbeatMs: ADVISORY_HEARTBEAT_MS,
  breakStaleMs: ADVISORY_BREAK_STALE_MS,
  pidGoneFloorMs: ADVISORY_PID_GONE_FLOOR_MS,
  staleMs: ADVISORY_STALE_MS,
  maxWaitMs: ADVISORY_MAX_WAIT_MS,
});

/**
 * The environment variables hashed into the reuse key. They change what a run does without
 * changing a byte on disk. The names are re-declared here (rather than imported from
 * `adapters/…`) so this core module does not depend on an adapter; `test/advisory-lock.test.ts`
 * asserts each one equals the adapter's own exported constant, so the two cannot drift.
 */
export const ADVISORY_QUEST_TIMEOUT_ENV = "OPUM_CONTEXT_QUEST_TIMEOUT_MS";
export const ADVISORY_QUEST_ACTOR_ENV = "OPUM_CONTEXT_QUEST_ACTOR";
export const ADVISORY_QUEST_ACTOR_KIND_ENV = "OPUM_CONTEXT_QUEST_ACTOR_KIND";
export const ADVISORY_QUEST_ACCOUNTABLE_HUMAN_ENV = "OPUM_CONTEXT_QUEST_ACCOUNTABLE_HUMAN";
export const ADVISORY_BACKLOG_TIMEOUT_ENV = "OPUM_CONTEXT_BACKLOG_TIMEOUT_MS";

/** Every environment input the reuse key hashes, in a stable order. */
export const ADVISORY_ENV_INPUTS: readonly string[] = Object.freeze([
  ADVISORY_QUEST_TIMEOUT_ENV,
  ADVISORY_QUEST_ACTOR_ENV,
  ADVISORY_QUEST_ACTOR_KIND_ENV,
  ADVISORY_QUEST_ACCOUNTABLE_HUMAN_ENV,
  ADVISORY_BACKLOG_TIMEOUT_ENV,
]);

/** An advisory line the mechanism wants the caller to write to stderr. */
export interface AdvisoryNotice {
  /**
   * `"waiting"` fires at most once when a wait passes {@link ADVISORY_WAIT_NOTICE_MS}; `"unlocked"`
   * fires at most once when coordination is abandoned (DEC-282 (a8)). A shorter routine wait prints
   * nothing ((a14) Q3).
   */
  readonly kind: "waiting" | "unlocked";
  /** A complete, single-line sentence (no trailing newline). */
  readonly message: string;
}

/** One `git` invocation's outcome. A non-zero status is carried, not thrown. */
export interface GitResult {
  readonly ok: boolean;
  readonly stdout: string;
  /**
   * What git wrote to stderr, when the transport captured it. Only {@link resolveGitCommonDirChecked}
   * reads it, to tell "not a repository" (silent) from a failure inside one (the (a8) line).
   */
  readonly stderr?: string;
  /**
   * The finished child answer, present only when the REAL transport produced one (OCTX-970);
   * callers judge it through {@link judgedGitOutput}. An injected test seam (no answer) passes
   * through unchanged, keeping the seam's contract.
   */
  readonly answer?: ChildAnswer;
}

/** The injectable `git` seam: run `args` with `cwd` set to `root`. */
export type GitRunner = (root: string, args: readonly string[]) => GitResult;

/**
 * The real transport: the ONE question seam {@link gitQuestion} — the same sync shell
 * `core/cross-ref.ts` and `adapters/git.ts` use, with the fixed settings (OCTX-1008) so no question
 * can start a program the project's own settings name. Never throws for a missing `git` or a
 * non-zero exit — that is `{ ok: false }`, which callers treat as "cannot lock this run" / "cannot
 * compute a tree hash", never as a command error. A temp-folder failure is not swallowed. The
 * finished child answer is recorded so callers can judge it through {@link judgedGitOutput}
 * (OCTX-970); `GIT_OPTIONAL_LOCKS=0` keeps a status question from refreshing the index.
 */
export const realGitRunner: GitRunner = (root, args) => {
  try {
    const proc = gitQuestion(root, args);
    return {
      ok: (proc.exitCode ?? 1) === 0,
      stdout: proc.stdout.toString(),
      stderr: proc.stderr.toString(),
      answer: proc,
    };
  } catch (cause) {
    if (cause instanceof LoreError) throw cause;
    throwRefusal(cause);
    return { ok: false, stdout: "" };
  }
};

/**
 * The git **common** directory for `root`: `.git` in a normal checkout, and the shared `.git`
 * directory in a linked worktree — the whole point of LCLI-792. Returns absolute, or `null` when
 * `root` is not inside a git repository (or `git` is unavailable), in which case callers run
 * without a lock/reuse.
 */
export function resolveGitCommonDir(root: string, git: GitRunner = realGitRunner): string | null {
  const resolved = resolveGitCommonDirChecked(root, git);
  return resolved.kind === "dir" ? resolved.dir : null;
}

/** What {@link resolveGitCommonDirChecked} found. */
export type CommonDirResolution =
  | { readonly kind: "dir"; readonly dir: string }
  /** `root` is not in a repository (or git is unavailable): nothing clone-wide to coordinate. */
  | { readonly kind: "none" }
  /** `git rev-parse` failed for a reason other than "not a repository" (permissions, safe.directory). */
  | { readonly kind: "error"; readonly detail: string };

/**
 * {@link resolveGitCommonDir}, but a failure INSIDE a repository is reported rather than collapsed
 * into "no repository": a `safe.directory` ("dubious ownership") refusal or a permission error would
 * otherwise run silently unlocked, against (a8)'s "a run that cannot coordinate says so" (round-2
 * finding 4). "Not a git repository" stays silent. A transport that captured no stderr (git missing,
 * or a test seam) cannot prove it was inside a repository, so it stays silent too.
 *
 * A real git child ended by a signal, or one that ended well but answered nothing, throws the
 * `drift` error (exit 6): the run must never go on without its lock (OCTX-970), so the command
 * stops before anything is written.
 */
export function resolveGitCommonDirChecked(root: string, git: GitRunner = realGitRunner): CommonDirResolution {
  const result = git(root, ["rev-parse", "--git-common-dir"]);
  const stdout = judgedGitOutput(result, {
    command: "git rev-parse --git-common-dir",
    consequence: "could not find the repository's common directory to take the check/sync lock",
    hint: "check that git is healthy and rerun the command",
    emptyIsLegitimate: false,
  });
  if (!result.ok) {
    const stderr = (result.stderr ?? "").trim();
    if (stderr === "" || /not a git repository/i.test(stderr)) return { kind: "none" };
    return { kind: "error", detail: stderr.split("\n")[0] ?? stderr };
  }
  const dir = stdout.trim();
  if (dir === "") return { kind: "none" };
  // Canonicalize: git reports a worktree's common dir as an absolute real path while a plain
  // checkout gets `.git` relative to the (possibly symlinked) root. Realpath makes every worktree
  // of one clone resolve to the SAME string, which is what sharing the lock depends on.
  return { kind: "dir", dir: canonicalPath(isAbsolute(dir) ? resolve(dir) : resolve(root, dir)) };
}

/**
 * `realpathSync.native`, falling back to the input when the path does not exist (or is unreadable).
 *
 * `native` is load-bearing on Windows. `git rev-parse --git-common-dir` can hand back the SAME
 * directory under two spellings — an 8.3 short name (`C:\Users\RUNNER~1\…`) from one worktree and
 * the long name (`C:\Users\runneradmin\…`) from another. The JS `realpathSync` leaves the short
 * spelling alone, so the two worktrees would compute different lock keys and take different locks,
 * which is exactly what the clone-wide lock exists to prevent (LCLI-792's CI run found it).
 * `realpathSync.native` uses the OS's own realpath (`GetFinalPathNameByHandle` on Windows) and
 * expands the short name, so both spellings canonicalize to one key. On error the unresolved path
 * is returned rather than a second, differently-canonicalized spelling.
 */
function canonicalPath(path: string): string {
  try {
    return typeof realpathSync.native === "function" ? realpathSync.native(path) : realpathSync(path);
  } catch {
    return path;
  }
}

/** The directory this module keeps its lock files and result slots in, under the git common dir. */
export function advisoryDir(commonDir: string): string {
  return join(commonDir, "lore", "advisory");
}

/** The lock file path for `lockName` under `commonDir`. Exported so tests can assert the location. */
export function advisoryLockPath(commonDir: string, lockName: string): string {
  return join(advisoryDir(commonDir), `${lockName}.lock`);
}

/** The breaker-serialising file path for `commonDir`. Exported for tests. */
export function advisoryBreakPath(commonDir: string, lockName: string): string {
  return `${advisoryLockPath(commonDir, lockName)}.break`;
}

/** The reusable-result slot path for `resultName` under `commonDir`. Exported for tests. */
export function advisoryResultPath(commonDir: string, resultName: string): string {
  return join(advisoryDir(commonDir), `${resultName}.result.json`);
}

/** The options for {@link commandInputHash}; everything that decides a check/sync result. */
export interface CommandInputOptions {
  /** The checkout root the command resolves `docs/` (and anything else) against. */
  readonly root: string;
  /** The command name, e.g. `"check"` or `"sync"`. */
  readonly command: string;
  /** The command's normalized arguments (flags and positionals, in order). */
  readonly args: readonly string[];
  /** The resolved output mode; the same tree renders differently per mode. */
  readonly mode: string;
  /** Whether stdout color is allowed; pretty output differs with it. */
  readonly stdoutColor: boolean;
  /** Whether stderr color is allowed; the captured advisories differ with it. */
  readonly stderrColor: boolean;
  /** The `bothFolders` key this run's answer carries, absent with one data folder (OCTX-992). */
  readonly bothFolders?: unknown;
  /** The git seam; defaults to {@link realGitRunner}. */
  readonly git?: GitRunner;
  /** Environment seam; defaults to `process.env`. */
  readonly env?: Record<string, string | undefined>;
}

/**
 * The tree hash of everything that decides a `check`/`sync` result (see the module header).
 * Returns `null` when git cannot describe the tree (not a repository, `git` unavailable), which
 * callers must treat as "do not reuse" rather than as "no changes".
 *
 * Every question whose answer goes INTO the key is judged (OCTX-970): a killed child throws the
 * `drift` error (exit 6), an exit-0 empty answer is legitimate only where it is a real answer,
 * and an ordinary failure keeps "do not reuse" `null`.
 *
 * No question may make git COMPARE FILE CONTENTS (OCTX-1008): no clean/smudge/process filter can
 * start, and the index is never written, so the private index copy of OCTX-970 is gone. The tree
 * is described in three questions that read no file bytes:
 *
 * - the STAGED difference from `HEAD` — `git diff-index --cached --raw -z --no-renames
 *   --full-index HEAD`, whose records carry the modes and object ids; without a `HEAD` (an unborn
 *   branch), `git ls-files -s -z` carries the same;
 * - the WORKTREE part — `git diff-files --raw -z --no-renames --ignore-submodules=dirty
 *   --full-index`, which names files whose time or size differ and does not read them. For each
 *   named file the raw bytes are hashed HERE (in pieces, as the git blob the repository's object
 *   format defines — mode, a deletion and a link's target included); where that blob equals the
 *   index's object id only the stat differed, and the file stays out of the key;
 * - the untracked files — `git ls-files -z --others --exclude-standard`, whose paths and bytes
 *   are hashed as before.
 */
export function commandInputHash(options: CommandInputOptions): string | null {
  const git = options.git ?? realGitRunner;
  const env = options.env ?? process.env;
  const root = canonicalPath(resolve(options.root));

  const hashHint = "check that git is healthy and rerun the command";
  const consequence = "could not compute the tree hash for the check/sync lock";
  const top = git(root, ["rev-parse", "--show-toplevel"]);
  const topOutput = judgedGitOutput(top, {
    command: "git rev-parse --show-toplevel",
    consequence,
    hint: hashHint,
    emptyIsLegitimate: false,
  });
  if (!top.ok) return null;
  const toplevel = canonicalPath(resolve(topOutput.trim()));
  const relRoot = relative(toplevel, root).split("\\").join("/");

  const head = git(toplevel, ["rev-parse", "HEAD"]);
  const headOutput = judgedGitOutput(head, {
    command: "git rev-parse HEAD",
    consequence,
    hint: hashHint,
    emptyIsLegitimate: false,
  });
  const headSha = head.ok ? headOutput.trim() : "";
  const date = git(toplevel, ["show", "-s", "--format=%cI", "HEAD"]);
  const dateOutput = judgedGitOutput(date, {
    command: "git show -s --format=%cI HEAD",
    consequence,
    hint: hashHint,
    emptyIsLegitimate: false,
  });
  const headDate = date.ok ? dateOutput.trim() : "";
  // The repository's object format decides how the worktree bytes are hashed as a git blob. The
  // question exists since git 2.29 — the same minimum a sha256 repository itself needs — so a git
  // without the option cannot hold a sha256 repository and the fallback is sha1.
  const format = git(toplevel, ["rev-parse", "--show-object-format"]);
  const formatOutput = judgedGitOutput(format, {
    command: "git rev-parse --show-object-format",
    consequence,
    hint: hashHint,
    emptyIsLegitimate: false,
  });
  const objectFormat = format.ok && formatOutput.trim() === "sha256" ? "sha256" : "sha1";

  // A diff-files question on a repository with a WORKING clean/process filter runs that filter to
  // compute the worktree side's object id, so every filter driver the project configured is
  // switched off by name first (OCTX-1008): no filter program may start, and the key never depends
  // on what a filter would make of the bytes. Exit 1 with an empty answer is the real answer "no
  // filters are configured". A driver name that cannot be written safely as `-c` means the
  // worktree cannot be described: no reuse, exactly as any failed key question; a lost (killed or
  // empty) answer is judged like every other key question and throws.
  const drivers = git(toplevel, ["config", "--null", "--name-only", "--get-regexp", "^filter\\."]);
  const driversOutput = judgedGitOutput(drivers, {
    command: "git config --null --name-only --get-regexp ^filter\\.",
    consequence,
    hint: hashHint,
    emptyIsLegitimate: true,
  });
  const driversExit = drivers.answer?.exitCode ?? (drivers.ok ? 0 : null);
  if (driversExit === null || (driversExit !== 0 && driversExit !== 1)) return null;
  const parsedDrivers = parseFilterDriverNames(driversOutput);
  if (parsedDrivers.kind === "unsafe") return null;
  const filterOff = filterOffArgs(parsedDrivers.names);

  // A submodule's files are read by the commands but described by no question asked here, so a tree
  // that holds one is never reused.
  const entries = git(toplevel, ["ls-files", "-s", "-z"]);
  const entriesOutput = judgedGitOutput(entries, {
    command: "git ls-files -s -z",
    consequence,
    hint: hashHint,
    emptyIsLegitimate: true, // exit 0 with no output IS the answer "nothing in the index"
  });
  if (!entries.ok) return null;
  if (entriesOutput.split("\0").some((entry) => entry.startsWith("160000 "))) return null;

  // The staged part. Without a HEAD the diff-index cannot name an endpoint, and the index IS the
  // staged tree; both answers are NUL-separated records, empty with exit 0 for "nothing staged".
  const stagedArgs =
    headSha === ""
      ? ["ls-files", "-s", "-z"]
      : ["diff-index", "--cached", "--raw", "-z", "--no-renames", "--full-index", "HEAD"];
  const stagedQuestion = `git ${stagedArgs.join(" ")}`;
  const staged = git(toplevel, stagedArgs);
  const stagedOutput = judgedGitOutput(staged, {
    command: stagedQuestion,
    consequence,
    hint: hashHint,
    emptyIsLegitimate: true, // exit 0 with no output IS the answer "nothing staged"
  });
  if (!staged.ok) return null;

  // The worktree part: only files whose time or size differs are named, none is READ by the key
  // itself — with every filter off by name, git's own content hash is of the raw bytes.
  const worktreeArgs = [
    ...filterOff,
    "diff-files",
    "--raw",
    "-z",
    "--no-renames",
    "--ignore-submodules=dirty",
    "--full-index",
  ];
  const worktreeQuestion = `git ${worktreeArgs.join(" ")}`;
  const worktree = git(toplevel, worktreeArgs);
  const worktreeOutput = judgedGitOutput(worktree, {
    command: worktreeQuestion,
    consequence,
    hint: hashHint,
    emptyIsLegitimate: true, // exit 0 with no output IS the answer "no differences"
  });
  if (!worktree.ok) return null;

  // The untracked files: the same set and order the old porcelain-v2 status list named, asked in
  // a form that compares no contents.
  const untrackedQuestion = "git ls-files --others --exclude-standard -z";
  const untracked = git(toplevel, ["ls-files", "--others", "--exclude-standard", "-z"]);
  const untrackedOutput = judgedGitOutput(untracked, {
    command: untrackedQuestion,
    consequence,
    hint: hashHint,
    emptyIsLegitimate: true, // exit 0 with no output IS the answer "no untracked files"
  });
  if (!untracked.ok) return null;

  const hash = createHash("sha256");
  const field = (name: string, value: string): void => {
    hash.update(`${name}\0${value}\0`);
  };
  // The key's version: the input set changed shape with OCTX-1008, so an old saved result must
  // never be replayed under a new key (and the other way around).
  field("domain", "lore-advisory-input/4");
  field("lore", VERSION);
  field("command", options.command);
  field("args", options.args.join("\0"));
  field("mode", options.mode);
  field("stdout-color", options.stdoutColor ? "1" : "0");
  field("stderr-color", options.stderrColor ? "1" : "0");
  field("root", relRoot);
  field("head", headSha);
  field("date", headDate);
  field("staged", stagedOutput); // whole: the unborn branch's `ls-files -s` records have no leading `:`
  for (const { meta, path } of rawRecords(worktreeOutput)) {
    const { oldMode, newMode, oldSha, status } = parseRawMeta(meta);
    if (status === "D" || newMode === "160000" || oldMode === "160000") {
      field("worktree", `${meta} ${path}`); // a deletion / gitlink: the record alone carries it
      continue;
    }
    // Hash the raw bytes as the git blob of the repository's object format; a file whose bytes
    // already ARE the index's object id and whose mode is unchanged differs only in its stat and
    // stays out of the key, so a new time alone never changes it (a mode change does).
    const digest = gitBlobDigest(join(toplevel, path), objectFormat);
    if (digest !== null && digest === oldSha && newMode === oldMode) continue;
    field("worktree", `${meta} ${path}`);
    field("worktree-bytes", digest ?? "unreadable");
  }
  for (const name of ADVISORY_ENV_INPUTS) {
    field(`env:${name}`, readModuleEnv(name, env) ?? "");
  }
  for (const path of untrackedOutput.split("\0")) {
    if (path === "") continue;
    field("untracked-path", path);
    field("untracked-bytes", fileDigest(join(toplevel, path)));
  }
  const ignored = git(toplevel, [
    "ls-files",
    "--others",
    "--ignored",
    "--exclude-standard",
    "-z",
    "--",
    `:(glob)${relRoot === "" || relRoot === "." ? "" : `${relRoot}/`}docs/**/*.md`,
  ]);
  const ignoredOutput = judgedGitOutput(ignored, {
    command: "git ls-files --others --ignored",
    consequence,
    hint: hashHint,
    emptyIsLegitimate: true,
  });
  if (!ignored.ok) return null;
  for (const path of ignoredOutput.split("\0")) {
    if (path === "") continue;
    field("ignored-path", path);
    field("ignored-bytes", fileDigest(join(toplevel, path)));
  }
  // OCTX-992: a `--json` result carries `bothFolders`, and the advisory lock replays a stored
  // result whose hash matched. Files git IGNORES never reach the tree inputs above, so the key is
  // hashed on its own — the SAME object the run puts into its answer, never a second look at the
  // disk, so a stored answer cannot sit under the key of a folder state it does not name.
  field("both-folders", JSON.stringify(options.bothFolders ?? null));
  return hash.digest("hex");
}

/**
 * The NUL-separated records of a `--raw -z` answer: each record is its meta field (which starts
 * with `:`), then the path. `--no-renames` keeps it one path per record. An answer is empty
 * exactly when git reported nothing, so no record may appear without a path after it.
 */
function rawRecords(output: string): { meta: string; path: string }[] {
  const tokens = output.split("\0");
  const records: { meta: string; path: string }[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const meta = tokens[i];
    if (meta === undefined || !meta.startsWith(":")) continue;
    const path = tokens[++i];
    if (path === undefined) continue; // defensive: a record without its path cannot be hashed
    records.push({ meta, path });
  }
  return records;
}

/** The fields of one `--raw` meta: `:oldMode newMode oldSha newSha status`. */
function parseRawMeta(meta: string): {
  oldMode: string;
  newMode: string;
  oldSha: string;
  newSha: string;
  status: string;
} {
  const [oldMode, newMode, oldSha, newSha, status] = meta.slice(1).split(" ");
  return {
    oldMode: oldMode ?? "",
    newMode: newMode ?? "",
    oldSha: oldSha ?? "",
    newSha: newSha ?? "",
    status: status ?? "",
  };
}

/**
 * A worktree file's bytes as the git BLOB its repository's object format defines — the header git
 * hashes plus the raw bytes, never through a filter — read in pieces, so a large file never sits
 * in memory whole. A link's content is its target; anything not a regular file or link reads as
 * `null` (callers hash the record, never the bytes).
 */
function gitBlobDigest(path: string, objectFormat: "sha1" | "sha256"): string | null {
  let size: number;
  let target: string | null = null;
  try {
    const stat = lstatSync(path);
    if (stat.isSymbolicLink()) {
      target = readlinkSync(path);
      size = Buffer.byteLength(target);
    } else if (stat.isFile()) {
      size = stat.size;
    } else {
      return null;
    }
  } catch {
    return null; // vanished between the question and the read: the record alone is hashed
  }
  const hash = createHash(objectFormat);
  hash.update(`blob ${size}\0`);
  if (target !== null) {
    hash.update(target);
    return hash.digest("hex");
  }
  let fd: number;
  try {
    fd = openSync(path, "r");
  } catch {
    return null;
  }
  try {
    const buffer = Buffer.alloc(256 * 1024);
    for (;;) {
      const count = readSync(fd, buffer, 0, buffer.length, null);
      if (count <= 0) break;
      hash.update(buffer.subarray(0, count));
    }
    return hash.digest("hex");
  } catch {
    return null;
  } finally {
    try {
      closeSync(fd);
    } catch {
      // Closing is cleanup; the digest or the error already decides the outcome.
    }
  }
}

/** A file's content digest, or a stable marker when it is missing / not a regular file. */
function fileDigest(path: string): string {
  try {
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.isSymbolicLink()) return stat.isSymbolicLink() ? "symlink" : "not-a-file";
    return digestFileBytes(path, "sha256");
  } catch {
    return "missing";
  }
}

/** The raw bytes of a regular file, hashed in pieces so a large file never sits in memory whole. */
function digestFileBytes(path: string, algorithm: string): string {
  const hash = createHash(algorithm);
  const fd = openSync(path, "r");
  try {
    const buffer = Buffer.alloc(256 * 1024);
    for (;;) {
      const count = readSync(fd, buffer, 0, buffer.length, null);
      if (count <= 0) break;
      hash.update(buffer.subarray(0, count));
    }
    return hash.digest("hex");
  } finally {
    closeSync(fd);
  }
}

/** The on-disk lock record. */
interface LockRecord {
  readonly schema: 1;
  readonly owner: string;
  readonly pid: number;
  readonly hostname: string;
  /** Diagnostic only: never compared against the live process (see the module header). */
  readonly processStartIdentity: string | null;
  /** Wall-clock epoch ms when the lock was taken. */
  readonly acquiredAt: number;
  /** Wall-clock epoch ms of the last heartbeat; staleness is measured from here. */
  readonly updatedAt: number;
}

/** The on-disk result slot. */
interface ResultSlot<T> {
  readonly schema: 1;
  readonly inputHash: string;
  readonly finishedAt: number;
  readonly value: T;
}

/** The observable lifecycle of a lock file. */
export type LockState = "none" | "active" | "stale";

/** One read of a lock or break file: the exact bytes, the parsed record (if any), and its mtime. */
interface LockSnapshot {
  /** The exact bytes read; recovery verifies which file it judged by comparing them. */
  readonly raw: string;
  /** Parsed owner, or `null` when the file is empty / partial / corrupt. */
  readonly record: LockRecord | null;
  /** Modification time, the age fallback for an unparseable (partial) file. */
  readonly mtimeMs: number;
  /** True when a regular file exists at the path but cannot be read. */
  readonly unreadable: boolean;
}

export interface AdvisoryResultOptions<T> {
  /** The git common directory (see {@link resolveGitCommonDir}). */
  readonly commonDir: string;
  /** The lock namespace. `check` and `sync` share one (`check-sync`) so they serialize together. */
  readonly lockName: string;
  /** The result-slot namespace; distinct per command so `check` never reuses a `sync` report. */
  readonly resultName: string;
  /** The tree hash at entry (see {@link commandInputHash}); `null` disables reuse but still takes the lock. */
  readonly inputHash: string | null;
  /**
   * Recompute the tree hash once the lock is held. Whoever acquires may be looking at a tree a prior
   * holder changed (including one that wrote and released before this caller's first create attempt),
   * so the result must be keyed by the tree it is actually computed against, not by the one it
   * entered on. Without it the result is keyed by {@link inputHash}, the ENTRY hash, which can already
   * be stale for the reason given below even on a first-try acquire, so any caller whose command can
   * change the tree should supply `rehash`. Used for the result key and the post-acquire reuse check; the
   * while-waiting reuse check always uses the entry hash. Called ONCE whenever the lock is held
   * and `rehash` is supplied, even by a caller that acquired on its first try: the entry hash is
   * taken BEFORE this call (git spawns), so a holder can write and release between it and the first
   * create attempt, and a result keyed by the stale entry hash could be replayed to a waiter still
   * on the pre-write tree (round-3 verdict on #758, SF1; supersedes the round-2 nit 6 narrowing).
   */
  readonly rehash?: () => string | null;
  /**
   * Take a reusable result's side effects UNDER THE LOCK, before it is returned (DEC-282 (a14) Q1).
   * When set, a waiter that finds a matching result does not return it straight away: it keeps
   * waiting until it holds the lock, then calls `adopt(value)`. `true` means the result is now
   * reflected in this caller's checkout (applied, or already equal) and is returned as reused;
   * `false` abandons reuse and this caller computes, still under the lock. A throw counts as `false`, and
   * an abandoned caller stores NO result for reuse (its tree may have changed during the adopt). Unset (a read-only
   * command) keeps the original behaviour: the matching result is returned without taking the lock.
   */
  readonly adopt?: (value: T) => boolean | Promise<boolean>;
  /** When false the lock still serializes, but no result is read or written. */
  readonly reusable: boolean;
  /** The work to do while holding the lock. */
  readonly compute: () => Promise<T> | T;
  /**
   * Advisory lines the mechanism wants written to stderr. `"waiting"` fires at most once after
   * {@link ADVISORY_WAIT_NOTICE_MS}; `"unlocked"` fires at most once when the caller abandons
   * coordination (DEC-282 (a8)). A shorter routine wait writes nothing. Never written to stdout.
   */
  readonly onNotice?: (notice: AdvisoryNotice) => void;
  /** Overrides for the bounds. */
  readonly bounds?: Partial<AdvisoryBounds>;
  /** Clock seam; defaults to `Date.now`. */
  readonly now?: () => number;
  /** Pid seam for this process; defaults to `process.pid`. */
  readonly pid?: number;
  /** Hostname seam; defaults to `os.hostname()`. */
  readonly hostname?: string;
  /** This process's start identity; defaults to the same shape the lock writer uses. */
  readonly processStartIdentity?: string | null;
  /** Liveness seam for a recorded pid on this host; defaults to a `kill(pid, 0)` probe. */
  readonly isProcessAlive?: (pid: number) => boolean;
  /** Sleep seam; defaults to a real `setTimeout`. */
  readonly sleep?: (ms: number) => Promise<void>;
  /**
   * MONOTONIC seam for the WAIT DEADLINE, defaults to `performance.now()`. Deliberately separate
   * from {@link now}: the wall clock ages a lock (N4) while the wait bound must never be frozen or
   * stepped by a wall-clock adjustment, so a bounded wait stays bounded.
   */
  readonly elapsed?: () => number;
  /**
   * TEST SEAM: runs after a lock is judged stale and before anything is removed — the window a
   * competing breaker can act in.
   */
  readonly afterStaleJudgement?: () => Promise<void> | void;
  /**
   * TEST SEAM: runs under the break file, after the lock was re-read and still matched, and before
   * it is removed. The lock path must still be occupied here; a second breaker is refused by the
   * break file and by nothing else.
   */
  readonly afterLockedReread?: () => Promise<void> | void;
}

/** What {@link withAdvisoryResult} did. */
export interface AdvisoryResultOutcome<T> {
  /** The computed or reused value. */
  readonly value: T;
  /** `true` when a waiter returned another run's finished result instead of computing. */
  readonly reused: boolean;
  /** `true` when this caller had to wait for the lock at least one poll. */
  readonly waited: boolean;
  /** `true` when the wait bound expired or the mechanism failed, and it computed unlocked. */
  readonly forced: boolean;
}

/** Everything a call needs that is fixed once its options are resolved. */
interface CallContext {
  readonly bounds: AdvisoryBounds;
  readonly now: () => number;
  readonly pid: number;
  readonly host: string;
  readonly identity: string | null;
  readonly isAlive: (pid: number) => boolean;
  readonly sleep: (ms: number) => Promise<void>;
  readonly elapsed: () => number;
  readonly lockPath: string;
  readonly breakPath: string;
  readonly notice: (notice: AdvisoryNotice) => void;
  readonly afterStaleJudgement?: () => Promise<void> | void;
  readonly afterLockedReread?: () => Promise<void> | void;
}

/**
 * Run `compute()` under the clone-wide advisory lock, and — when `reusable` — let a concurrent
 * waiter reuse the holder's finished result instead of recomputing it.
 *
 * The call returns `{ value, reused, waited, forced }`; it never throws for lock contention (only
 * what `compute` or a supplied `rehash` throws; a throwing `rehash` still releases the lock). A crashed holder is recovered by dead-pid detection; a holder on
 * another host (or a readable body that is not a record) by the age backstop; a regular lock file
 * that cannot be read is held by an unknown owner and left in place to the wait bound; a
 * same-host live holder is
 * never stolen from and is left to the wait bound, after which this caller computes unlocked
 * (DEC-282 (a8)). A broken lock mechanism likewise proceeds unlocked.
 */
export async function withAdvisoryResult<T>(options: AdvisoryResultOptions<T>): Promise<AdvisoryResultOutcome<T>> {
  const bounds: AdvisoryBounds = { ...ADVISORY_BOUNDS, ...options.bounds };
  const ctx: CallContext = {
    bounds,
    now: options.now ?? (() => Date.now()),
    pid: options.pid ?? process.pid,
    host: options.hostname ?? osHostname(),
    identity:
      options.processStartIdentity === undefined
        ? processStartIdentity(options.pid ?? process.pid)
        : options.processStartIdentity,
    isAlive: options.isProcessAlive ?? defaultIsProcessAlive,
    sleep: options.sleep ?? realSleep,
    elapsed: options.elapsed ?? (() => performance.now()),
    lockPath: advisoryLockPath(options.commonDir, options.lockName),
    breakPath: advisoryBreakPath(options.commonDir, options.lockName),
    notice: onceNotices(options.onNotice),
    afterStaleJudgement: options.afterStaleJudgement,
    afterLockedReread: options.afterLockedReread,
  };
  const reusable = options.reusable && options.inputHash !== null;
  const startedAt = ctx.now();
  let waited = false;
  let lastOwner: string | null | undefined;
  // The deadline is measured on the MONOTONIC seam: a wall-clock step must not turn a bounded wait
  // into an unbounded one. `holderSince` resets whenever the holder's owner changes (F4), so the
  // bound applies per wedged holder rather than to a queue position.
  const startedWaitingAt = ctx.elapsed();
  let holderSince = startedWaitingAt;
  let waitStartedAt: number | null = null;
  let waitingNotified = false;

  const dir = advisoryDir(options.commonDir);
  const resultPath = advisoryResultPath(options.commonDir, options.resultName);
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  } catch (cause) {
    return unlock(ctx, cause, `cannot create ${dir}`, () => options.compute(), waited);
  }
  sweepResidue(dir, ctx.now(), bounds.staleMs);

  const owner = randomBytes(16).toString("hex");
  /** A finished result this caller was waiting for: it must key exactly `hash` and be newer than our start. */
  const readReusable = (hash: string | null): T | undefined => {
    if (!reusable || hash === null) return undefined;
    const slot = readResult<T>(resultPath);
    if (slot === undefined) return undefined;
    return slot.inputHash === hash && slot.finishedAt > startedAt ? slot.value : undefined;
  };

  const adopt = options.adopt;
  // A matching result seen while waiting that still has to be adopted under the lock.
  let candidate: T | undefined;

  for (;;) {
    if (candidate === undefined) {
      const reuse = readReusable(options.inputHash);
      if (reuse !== undefined) {
        // Nothing to take: a read-only result is returned without the lock, as it always was.
        if (adopt === undefined) return { value: reuse, reused: true, waited, forced: false };
        candidate = reuse;
      }
    }

    const created = tryCreateLock(ctx, {
      schema: 1,
      owner,
      pid: ctx.pid,
      hostname: ctx.host,
      processStartIdentity: ctx.identity,
      acquiredAt: ctx.now(),
      updatedAt: ctx.now(),
    });
    if (created.kind === "error") {
      // The git common dir is not writable here (or the lock path is a directory, etc.): there is
      // nothing to coordinate with, so do the work now rather than waiting out a bound for a lock
      // that can never be taken (DEC-282 (a8) rule 2).
      return unlock(ctx, created.cause, `cannot create ${ctx.lockPath}`, () => options.compute(), waited);
    }
    if (created.kind === "created") {
      // Keyed by the tree the work is actually done against. If this caller had to wait, a prior
      // holder may have changed the tree since it entered, so rehash while the lock is held. ALWAYS,
      // even on a first-try acquire: the entry hash is computed before this call, so a holder can have
      // written and released in between (the cost, a few git spawns per locked run, is accepted for
      // correctness; the round-3 ruling amends the earlier "only after a wait").
      const heartbeat = startHeartbeat(ctx, owner);
      const signals = installLockSignalHandlers(ctx, owner, heartbeat);
      try {
        // Inside the try so a throwing rehasher releases the lock instead of leaving it behind.
        const keyHash = reusable ? (options.rehash === undefined ? options.inputHash : options.rehash()) : null;
        const found = candidate ?? readReusable(keyHash);
        // Adopted UNDER the lock (the heartbeat is running and nobody else is computing), so an
        // apply can neither interleave with another holder's writes nor be seen half-done by a
        // `check` holder in this checkout. A refusal falls through to computing below.
        let abandoned = false;
        if (found !== undefined) {
          if (adopt === undefined || (await adoptOrAbandon(adopt, found))) {
            return { value: found, reused: true, waited, forced: false };
          }
          abandoned = true;
        }
        const value = await options.compute();
        // NO slot after an abandon: an adopt that was attempted and did not accept (it refused, or
        // threw after writing) may have changed this tree, so `keyHash` — taken before the adopt —
        // no longer names the tree `compute` ran against. Storing under it could hand a waiter in
        // another worktree a result computed from different inputs (round-2 verdict on #758, B2).
        // The caller still gets its own result; it just is not offered for reuse.
        if (reusable && keyHash !== null && !abandoned) {
          // A signal already delivered while `compute` blocked the main thread (Ctrl-C killing both
          // this process and a running git child) is queued until the event loop turns. Turn once
          // BEFORE publishing the result: the lock's signal handler then releases the lock and ends
          // the process by that signal, so a waiter never sees a result published from a false
          // answer (OCTX-964).
          await nextTurn();
          writeResult(resultPath, { schema: 1, inputHash: keyHash, finishedAt: ctx.now(), value });
        }
        return { value, reused: false, waited, forced: false };
      } finally {
        clearInterval(heartbeat);
        // A signal that arrived while `compute` blocked the main thread is queued until the event
        // loop turns. The lock is still held here, and the handlers are still installed: one turn
        // lets that handler release the lock and end the process by the signal instead of the
        // signal being dropped when the listeners are removed on the way out.
        try {
          await nextTurn();
        } finally {
          try {
            releaseLock(ctx, owner);
          } finally {
            signals.stop();
          }
        }
      }
    }

    // The lock exists, so this caller contends from here on, whatever the read below finds: if the
    // holder released between our create attempt and our read, whatever it did may have changed the
    // tree, and the next pass (which will own the lock) must rehash rather than key by the entry hash.
    waited = true;

    const snapshot = readLockSnapshot(ctx.lockPath);
    if (snapshot === null) {
      // The lock vanished between our create attempt and our read; whoever removed it may be about
      // to create. Retry after a poll rather than spin.
      await ctx.sleep(bounds.pollMs);
      continue;
    }

    // F4: reset the deadline when the holder's owner changes, so the bound applies per wedged
    // holder rather than to a queue position.
    const elapsedNow = ctx.elapsed();
    if (waitStartedAt === null) waitStartedAt = elapsedNow;
    const holderOwner = snapshot.record?.owner ?? null;
    if (holderOwner !== lastOwner) {
      lastOwner = holderOwner;
      holderSince = elapsedNow;
    }

    if (isLockSnapshotStale(snapshot, ctx)) {
      const broken = await breakStaleLock(ctx, snapshot);
      if (broken === "broke") continue;
      if (broken !== "wait") {
        return unlock(
          ctx,
          broken.cause,
          `cannot break the stale lock at ${ctx.lockPath}`,
          () => options.compute(),
          waited,
        );
      }
    }

    const afterWait = ctx.elapsed();
    if (afterWait - holderSince >= bounds.maxWaitMs) {
      // A holder nothing could recover must not block forever (DEC-282 (a8) rule 1).
      return unlock(ctx, undefined, expiryCause(ctx, snapshot), () => options.compute(), waited);
    }

    // A short routine wait is silent ((a14) Q3); after ADVISORY_WAIT_NOTICE_MS it says once what it
    // waits for and how long that can last (OCTX-964).
    if (!waitingNotified && afterWait - waitStartedAt >= ADVISORY_WAIT_NOTICE_MS) {
      waitingNotified = true;
      ctx.notice({ kind: "waiting", message: waitingMessage(ctx, snapshot) });
    }
    await ctx.sleep(bounds.pollMs);
  }
}

/**
 * Run `adopt`, treating a throw as a refusal: the caller then computes for itself, so a failure to
 * apply a reused result surfaces from a fresh run in its own error shape instead of escaping from
 * the reuse path (round-3 N3).
 */
async function adoptOrAbandon<T>(adopt: (value: T) => boolean | Promise<boolean>, value: T): Promise<boolean> {
  try {
    return await adopt(value);
  } catch {
    return false;
  }
}

/** Dedupe the notices: at most one per kind, whatever the loop does. */
function onceNotices(sink: ((notice: AdvisoryNotice) => void) | undefined): (notice: AdvisoryNotice) => void {
  const seen = new Set<AdvisoryNotice["kind"]>();
  return (notice) => {
    if (seen.has(notice.kind)) return;
    seen.add(notice.kind);
    sink?.(notice);
  };
}

/** Run the work without coordination, after exactly one advisory line naming the cause (a8 rule 3). */
async function unlock<T>(
  ctx: CallContext,
  cause: unknown,
  what: string,
  compute: () => Promise<T> | T,
  waited: boolean,
): Promise<AdvisoryResultOutcome<T>> {
  ctx.notice({ kind: "unlocked", message: unlockedMessage(what, cause) });
  return { value: await compute(), reused: false, waited, forced: true };
}

/** The one advisory line every unlocked path writes (DEC-282 (a8) rule 3). */
export function unlockedMessage(what: string, cause?: unknown): string {
  const code = cause === undefined ? "" : ` (${describeCause(cause)})`;
  return `${what}${code}: continuing without the check/sync lock and running unlocked; concurrent runs may duplicate work`;
}

/** A short, single-line description of an errno-shaped failure. */
function describeCause(cause: unknown): string {
  const code = errnoCode(cause);
  const message = cause instanceof Error ? cause.message : String(cause);
  return code === undefined ? message : `${code}: ${message}`;
}

/** The cause named by the expiry line, including the break file's state and the remedy. */
function expiryCause(ctx: CallContext, snapshot: LockSnapshot): string {
  if (snapshot.unreadable) {
    return `waited ${seconds(ctx.bounds.maxWaitMs)} and the lock at ${ctx.lockPath} cannot be read, so it is treated as held by another run; ${describeBreakState(ctx)}; delete ${ctx.lockPath} when no other run is active`;
  }
  return `waited ${seconds(ctx.bounds.maxWaitMs)} and ${describeHolder(snapshot, ctx)} still holds the lock; ${describeBreakState(ctx)}`;
}

/**
 * The one long-wait line (OCTX-964): the lock path, the holder's pid and acquisition time when its
 * record is readable, and the longest wait that applies to this case by this module's own rules.
 */
function waitingMessage(ctx: CallContext, snapshot: LockSnapshot): string {
  if (snapshot.unreadable) {
    return `waiting for the lock at ${ctx.lockPath}, which cannot be read and is treated as held by another run; waiting at most ${seconds(waitLimitMs(ctx, snapshot))}; delete ${ctx.lockPath} when no other run is active`;
  }
  const holder = describeWaitingHolder(snapshot);
  return `waiting for another run that holds ${ctx.lockPath}${holder}; waiting at most ${seconds(waitLimitMs(ctx, snapshot))}`;
}

/** ` (pid 123, since 2026-…Z)` when the record is readable, otherwise nothing. */
function describeWaitingHolder(snapshot: LockSnapshot): string {
  const record = snapshot.record;
  if (record === null) return "";
  const parts: string[] = [];
  if (Number.isFinite(record.pid)) parts.push(`pid ${record.pid}`);
  if (Number.isFinite(record.acquiredAt)) parts.push(`since ${isoTime(record.acquiredAt)}`);
  return parts.length === 0 ? "" : ` (${parts.join(", ")})`;
}

/** ISO-8601 for a wall-clock ms value, falling back to the raw value when out of Date's range. */
function isoTime(milliseconds: number): string {
  if (!Number.isFinite(milliseconds) || Math.abs(milliseconds) > 8.64e15) return `${milliseconds}ms`;
  return new Date(milliseconds).toISOString();
}

/**
 * The longest wait that applies to this holder (OCTX-964). A dead same-host owner is recovered once
 * the lock passes the dead-pid floor, so what remains of that floor (clamped to `[0, floor]`) is the
 * bound; every other holder is bounded by the module's hard wait limit.
 */
function waitLimitMs(ctx: CallContext, snapshot: LockSnapshot): number {
  const record = snapshot.record;
  const deadOwner =
    record !== null &&
    record.hostname === ctx.host &&
    record.owner !== "" &&
    Number.isSafeInteger(record.pid) &&
    record.pid > 0 &&
    !ctx.isAlive(record.pid);
  if (!deadOwner) return ctx.bounds.maxWaitMs;
  const age = snapshotAge(snapshot, ctx.now());
  const rest = ctx.bounds.pidGoneFloorMs - age;
  return Math.max(0, Math.min(ctx.bounds.pidGoneFloorMs, rest));
}

/** A one-clause description of a lock snapshot's holder. */
function describeHolder(snapshot: LockSnapshot, ctx: CallContext): string {
  if (snapshot.record === null) return "an unreadable holder record";
  const age = snapshotAge(snapshot, ctx.now());
  const alive =
    snapshot.record.hostname === ctx.host
      ? `, pid ${snapshot.record.pid} ${ctx.isAlive(snapshot.record.pid) ? "alive" : "gone"}`
      : `, host ${snapshot.record.hostname}`;
  return `holder ${snapshot.record.owner.slice(0, 12)}${alive}, last heard from ${seconds(age)} ago`;
}

/**
 * The `.break` state, for the expiry line: absent is transient contention, a live breaker is mid-
 * recovery, and an unreadable breaker is cleared by age alone (N1). Names the manual remedy too.
 */
function describeBreakState(ctx: CallContext): string {
  const snapshot = readLockSnapshot(ctx.breakPath);
  if (snapshot === null) {
    return `no break file exists at ${ctx.breakPath}`;
  }
  const age = seconds(snapshotAge(snapshot, ctx.now()));
  if (snapshot.record !== null && ctx.isAlive(snapshot.record.pid)) {
    return `a break file at ${ctx.breakPath} is held by live pid ${snapshot.record.pid} (written ${age} ago), so a breaker is mid-recovery — it is cleared automatically once past the ${seconds(ctx.bounds.staleMs)} age backstop`;
  }
  if (snapshot.record !== null) {
    return `a break file at ${ctx.breakPath} is held by pid ${snapshot.record.pid}, which is not running (written ${age} ago) — it is cleared once older than ${seconds(ctx.bounds.breakStaleMs)}, or at ${seconds(ctx.bounds.staleMs)} whatever its pid`;
  }
  return `a break file at ${ctx.breakPath} exists and its holder cannot be read (written ${age} ago) — it is cleared automatically once older than ${seconds(ctx.bounds.staleMs)}; to clear it by hand, remove it only when no breaker is running`;
}

/** `120000` → `"120s"`. */
function seconds(milliseconds: number): string {
  return `${Math.round(milliseconds / 1000)}s`;
}

/** What {@link tryCreateLock} did. */
type CreateOutcome =
  | { readonly kind: "created" }
  | { readonly kind: "exists" }
  | { readonly kind: "error"; readonly cause: unknown };

/** Create the lock exclusively, cleaning up after a failed body write rather than stranding an empty lock. */
function tryCreateLock(ctx: CallContext, record: LockRecord): CreateOutcome {
  let descriptor: number;
  try {
    descriptor = openSync(ctx.lockPath, "wx", 0o600);
  } catch (cause) {
    if (errnoCode(cause) !== "EEXIST") return { kind: "error", cause };
    // `wx` against an existing DIRECTORY reports EEXIST on this platform and EISDIR on another.
    // Either way there is no lock file here to contend with: the mechanism is broken, so the run
    // proceeds unlocked (DEC-282 (a8) rule 2) rather than polling an unreadable path forever.
    return isUnusableLockPath(ctx.lockPath) ? { kind: "error", cause } : { kind: "exists" };
  }
  try {
    writeFileSync(descriptor, `${JSON.stringify(record)}\n`, "utf8");
  } catch (cause) {
    closeQuietly(descriptor);
    unlinkQuietly(ctx.lockPath);
    return { kind: "error", cause };
  }
  try {
    closeSync(descriptor);
  } catch (cause) {
    unlinkQuietly(ctx.lockPath);
    return { kind: "error", cause };
  }
  return { kind: "created" };
}

/** A held break file. `release` is idempotent and token-checked. */
interface BreakHandle {
  readonly token: string;
}

/**
 * Whether a lock file is absent, live, or stale. Exported and used by the tests.
 *
 * Same host with a probeable pid: alive is ALWAYS active, whatever the age (F2); dead is stale once
 * the record is past {@link ADVISORY_PID_GONE_FLOOR_MS}. Anything this host cannot prove — another
 * host's record, a readable body that is not a record — is judged by age alone against `staleMs`.
 * A regular lock file that cannot be read is active: its owner is unknown, so it is never stale.
 */
export function inspectLock(
  path: string,
  options: {
    readonly now: number;
    readonly hostname: string;
    readonly isAlive: (pid: number) => boolean;
    readonly staleMs: number;
    readonly pidGoneFloorMs?: number;
  },
): LockState {
  const snapshot = readLockSnapshot(path);
  if (snapshot === null) return "none";
  return isLockSnapshotStale(snapshot, {
    now: () => options.now,
    host: options.hostname,
    isAlive: options.isAlive,
    bounds: { staleMs: options.staleMs, pidGoneFloorMs: options.pidGoneFloorMs ?? ADVISORY_PID_GONE_FLOOR_MS },
  })
    ? "stale"
    : "active";
}

/** The staleness rule; see {@link inspectLock} and the module header. */
function isLockSnapshotStale(
  snapshot: LockSnapshot,
  ctx: {
    readonly now: () => number;
    readonly host: string;
    readonly isAlive: (pid: number) => boolean;
    readonly bounds: Pick<AdvisoryBounds, "staleMs" | "pidGoneFloorMs">;
  },
): boolean {
  if (snapshot.unreadable) return false;
  const age = snapshotAge(snapshot, ctx.now());
  const record = snapshot.record;
  if (
    record !== null &&
    record.hostname === ctx.host &&
    record.owner !== "" &&
    Number.isSafeInteger(record.pid) &&
    record.pid > 0
  ) {
    if (ctx.isAlive(record.pid)) return false;
    return age > ctx.bounds.pidGoneFloorMs;
  }
  // Another host, an unprovable identity, or a body that is not a record (including a folder or
  // symlink at the path): the only signal is age.
  return age > (record === null ? ctx.bounds.pidGoneFloorMs : ctx.bounds.staleMs);
}

/**
 * The `.break` staleness rule (N1, ported from quest-cli):
 *
 * 1. older than `staleMs` → clear whatever its body or pid says (age-only backstop);
 * 2. otherwise an unreadable body is KEPT (it may be a breaker mid-write);
 * 3. otherwise older than `breakStaleMs` AND its pid is gone → clear.
 *
 * An advisory lock's worst case is duplicated work, so a wedged breaker costs at most `staleMs`
 * rather than disabling recovery forever.
 */
function isBreakSnapshotStale(
  snapshot: LockSnapshot,
  ctx: {
    readonly now: () => number;
    readonly isAlive: (pid: number) => boolean;
    readonly bounds: Pick<AdvisoryBounds, "staleMs" | "breakStaleMs">;
  },
): boolean {
  const age = snapshotAge(snapshot, ctx.now());
  if (age > ctx.bounds.staleMs) return true;
  if (snapshot.record === null) return false;
  if (age <= ctx.bounds.breakStaleMs) return false;
  return !ctx.isAlive(snapshot.record.pid);
}

/** `true` when something that is not a regular file (a directory, a symlink) occupies `path`. */
function isUnusableLockPath(path: string): boolean {
  try {
    const stat = lstatSync(path);
    return !stat.isFile() || stat.isSymbolicLink();
  } catch {
    // Vanished between the failed create and this check: the caller's next attempt decides.
    return false;
  }
}

/** Read a lock or break file and then its stat; `null` when it is absent. */
function readLockSnapshot(path: string): LockSnapshot | null {
  let stat: ReturnType<typeof lstatSync>;
  try {
    stat = lstatSync(path);
  } catch (cause) {
    if (errnoCode(cause) === "ENOENT") return null;
    return { raw: "", record: null, mtimeMs: 0, unreadable: true };
  }
  if (!stat.isFile() || stat.isSymbolicLink()) {
    // Not a regular file (a directory or a symlink): treat its age as its mtime and its body as unreadable.
    return { raw: "", record: null, mtimeMs: stat.mtimeMs, unreadable: false };
  }
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (cause) {
    if (errnoCode(cause) === "ENOENT") return null;
    return { raw: "", record: null, mtimeMs: stat.mtimeMs, unreadable: true };
  }
  return { raw, record: parseLockRecord(raw), mtimeMs: stat.mtimeMs, unreadable: false };
}

/** The age of a snapshot: its last heartbeat, or the file's mtime when the body is unreadable. */
function snapshotAge(snapshot: LockSnapshot, nowMs: number): number {
  return nowMs - (snapshot.record?.updatedAt ?? snapshot.mtimeMs);
}

/**
 * Take `<lock>.break` exclusively. Returns a handle on success, or `null` when a live or
 * not-yet-aged breaker holds it. Throws on any other filesystem failure, which the caller turns
 * into "proceed unlocked" (a8 rule 2).
 */
function takeBreakFile(ctx: CallContext): BreakHandle | null {
  const record: LockRecord = {
    schema: 1,
    owner: randomBytes(16).toString("hex"),
    pid: ctx.pid,
    hostname: ctx.host,
    processStartIdentity: ctx.identity,
    acquiredAt: ctx.now(),
    updatedAt: ctx.now(),
  };
  let descriptor: number;
  try {
    descriptor = openSync(ctx.breakPath, "wx", 0o600);
  } catch (cause) {
    if (errnoCode(cause) !== "EEXIST") throw cause;
    // Same EEXIST/EISDIR split as the lock itself: a directory (or symlink) where the break file
    // belongs is a broken mechanism, not a breaker to wait for.
    if (isUnusableLockPath(ctx.breakPath)) throw cause;
    const existing = readLockSnapshot(ctx.breakPath);
    if (existing !== null && isBreakSnapshotStale(existing, ctx)) {
      // Check-then-unlink residual, recorded not closed (as in quest-cli's own lock): two clearers
      // can race for an aged breaker's file and a loser's unlink can hit the winner's fresh file.
      try {
        unlinkSync(ctx.breakPath);
      } catch (cause) {
        // Two waiters cross the age bound together and both unlink: the loser's ENOENT is a lost
        // race, not a broken mechanism, so it waits (quest-cli's `unlinkIfPresent` shape).
        if (errnoCode(cause) !== "ENOENT") throw cause;
      }
    }
    return null;
  }
  try {
    writeFileSync(descriptor, `${JSON.stringify(record)}\n`, "utf8");
  } catch (cause) {
    closeQuietly(descriptor);
    unlinkQuietly(ctx.breakPath);
    throw cause;
  }
  try {
    closeSync(descriptor);
  } catch (cause) {
    unlinkQuietly(ctx.breakPath);
    throw cause;
  }
  return { token: record.owner };
}

/** Clear a break file only while this call still owns it. */
function releaseBreakFile(ctx: CallContext, handle: BreakHandle): void {
  const current = readLockSnapshot(ctx.breakPath);
  if (current?.record?.owner !== handle.token) return;
  unlinkQuietly(ctx.breakPath);
}

/** What {@link breakStaleLock} did. */
type BreakOutcome = "broke" | "wait" | { readonly kind: "error"; readonly cause: unknown };

/**
 * Break a stale lock, serialised through the break file. `observed` is the snapshot the caller
 * already read and judged stale; it is re-read under the break file and removed only if its bytes
 * still match, so a holder that replaced it in the meantime is never touched.
 *
 * Returns `"broke"` only when this call removed the judged lock.
 */
function breakStaleLock(ctx: CallContext, observed: LockSnapshot): Promise<BreakOutcome> {
  if (!isLockSnapshotStale(observed, ctx)) return Promise.resolve("wait");
  return breakStaleLockUnderBreak(ctx, observed);
}

/** The body of {@link breakStaleLock}, split out only so the staleness check stays synchronous. */
async function breakStaleLockUnderBreak(ctx: CallContext, observed: LockSnapshot): Promise<BreakOutcome> {
  await ctx.afterStaleJudgement?.();
  let mine: BreakHandle | null;
  try {
    mine = takeBreakFile(ctx);
  } catch (cause) {
    return { kind: "error", cause };
  }
  if (mine === null) return "wait";
  try {
    const current = readLockSnapshot(ctx.lockPath);
    if (current === null || current.unreadable || current.raw !== observed.raw) return "wait";
    await ctx.afterLockedReread?.();
    try {
      unlinkSync(ctx.lockPath);
    } catch (cause) {
      if (errnoCode(cause) !== "ENOENT") return { kind: "error", cause };
    }
    return "broke";
  } finally {
    // Best-effort, like quest-cli's own release: an unremovable break file must not mask the
    // outcome of the recovery, and the age backstop clears it later anyway.
    try {
      releaseBreakFile(ctx, mine);
    } catch {
      // Leave it to the age backstop.
    }
  }
}

/**
 * Refresh the lock's `updatedAt` while the holder is alive, so a long-but-healthy run is never
 * stolen — and so a holder that lost its lock to a breaker never overwrites the successor's record.
 * The beat re-verifies under the break file: a beat that cannot take it is a missed beat, and the
 * staleness bound is the backstop.
 */
function startHeartbeat(ctx: CallContext, owner: string): ReturnType<typeof setInterval> {
  return setInterval(() => {
    let mine: BreakHandle | null = null;
    try {
      mine = takeBreakFile(ctx);
      if (mine === null) return;
      const current = readLockSnapshot(ctx.lockPath)?.record;
      if (current === null || current === undefined || current.owner !== owner) return;
      const refreshed: LockRecord = { ...current, updatedAt: ctx.now() };
      const temporary = `${ctx.lockPath}.${owner}.tmp`;
      try {
        writeFileSync(temporary, `${JSON.stringify(refreshed)}\n`, "utf8");
        renameSync(temporary, ctx.lockPath);
      } catch {
        unlinkQuietly(temporary);
      }
    } catch {
      // A failed heartbeat is a missed beat, not an error; the staleness bound is the backstop.
    } finally {
      if (mine !== null) {
        try {
          releaseBreakFile(ctx, mine);
        } catch {
          // Leave it to the age backstop.
        }
      }
    }
  }, ctx.bounds.heartbeatMs);
}

/** POSIX signals that release the held lock and end the process by that signal (OCTX-964). */
const LOCK_SIGNALS: readonly NodeJS.Signals[] = process.platform === "win32" ? [] : ["SIGINT", "SIGTERM", "SIGHUP"];

/** The installed signal listeners; `stop` removes them and is idempotent. */
interface LockSignalHandlers {
  stop(): void;
}

/**
 * Install the three lock-release signal handlers for this holding (OCTX-964). A handler stops the
 * heartbeat, releases the lock with the module's own owner-checked release synchronously, removes
 * the handlers, and re-raises the same signal on this process so it ends by that signal exactly as
 * an uninterruptible run would have. Windows has none of these POSIX signals, so none is installed.
 */
function installLockSignalHandlers(
  ctx: CallContext,
  owner: string,
  heartbeat: ReturnType<typeof setInterval>,
): LockSignalHandlers {
  const installed: { readonly signal: NodeJS.Signals; readonly handler: () => void }[] = [];
  let stopped = false;
  const stop = (): void => {
    if (stopped) return;
    stopped = true;
    for (const { signal, handler } of installed) process.removeListener(signal, handler);
  };
  for (const signal of LOCK_SIGNALS) {
    const handler = (): void => {
      try {
        // The module's own release re-reads the lock under the break file and unlinks it only when
        // its record still names this owner, so a lock taken over by another process is untouched.
        releaseLock(ctx, owner);
      } finally {
        clearInterval(heartbeat);
        stop();
        process.kill(process.pid, signal);
      }
    };
    process.on(signal, handler);
    installed.push({ signal, handler });
  }
  return { stop };
}

/** Remove the lock, but only if this process still owns it — re-verified under the break file. */
function releaseLock(ctx: CallContext, owner: string): void {
  let mine: BreakHandle | null;
  try {
    mine = takeBreakFile(ctx);
  } catch {
    // Cannot serialise the release: leave the lock to the dead-pid/age backstop rather than risk
    // deleting a successor's file.
    return;
  }
  if (mine === null) return;
  try {
    const current = readLockSnapshot(ctx.lockPath);
    if (current?.record?.owner !== owner) return;
    unlinkQuietly(ctx.lockPath);
  } finally {
    try {
      releaseBreakFile(ctx, mine);
    } catch {
      // Leave it to the age backstop.
    }
  }
}

/** Read a result slot, or `undefined` when absent / unreadable / malformed. */
function readResult<T>(path: string): ResultSlot<T> | undefined {
  try {
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.isSymbolicLink()) return undefined;
    const value: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (typeof value !== "object" || value === null) return undefined;
    const slot = value as Record<string, unknown>;
    if (slot.schema !== 1 || typeof slot.inputHash !== "string" || typeof slot.finishedAt !== "number")
      return undefined;
    return value as ResultSlot<T>;
  } catch {
    return undefined;
  }
}

/** Publish a result atomically (write temp, rename), private to the user like the lock. */
function writeResult<T>(path: string, slot: ResultSlot<T>): void {
  const temporary = `${path}.${slot.inputHash.slice(0, 12)}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    writeFileSync(temporary, `${JSON.stringify(slot)}\n`, { encoding: "utf8", mode: 0o600 });
    renameSync(temporary, path);
  } catch {
    unlinkQuietly(temporary);
  }
}

/**
 * Best-effort removal of abandonment residue: temp files left by a killed writer, and `.stale.*`
 * asides left by a pre-(a7) version of this module. Anything younger than the stale bound may be a
 * live writer's, so it is left alone. Mutates nothing else and never throws.
 */
function sweepResidue(dir: string, nowMs: number, staleMs: number): void {
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of entries) {
    if (!name.endsWith(".tmp") && !name.includes(".stale.")) continue;
    const path = join(dir, name);
    try {
      const stat = lstatSync(path);
      if (stat.isFile() && nowMs - stat.mtimeMs > staleMs) unlinkSync(path);
    } catch {
      // Best effort.
    }
  }
}

/** Parse a body, returning `null` for anything that is not a complete lock record. */
function parseLockRecord(raw: string): LockRecord | null {
  try {
    const value: unknown = JSON.parse(raw);
    return isLockRecord(value) ? value : null;
  } catch {
    return null;
  }
}

function isLockRecord(value: unknown): value is LockRecord {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  return (
    record.schema === 1 &&
    typeof record.owner === "string" &&
    typeof record.pid === "number" &&
    typeof record.hostname === "string" &&
    (record.processStartIdentity === null || typeof record.processStartIdentity === "string") &&
    typeof record.acquiredAt === "number" &&
    typeof record.updatedAt === "number"
  );
}

/** `closeSync`, swallowing a double-close style failure. */
function closeQuietly(descriptor: number): void {
  try {
    closeSync(descriptor);
  } catch {
    // Already closed.
  }
}

/** `unlinkSync`, swallowing everything (the caller's next step decides). */
function unlinkQuietly(path: string): void {
  try {
    unlinkSync(path);
  } catch {
    // Best effort.
  }
}

/** The start identity shape a lock record carries for the current process (diagnostic only). */
function processStartIdentity(pid: number): string | null {
  if (!Number.isSafeInteger(pid) || pid <= 0) return null;
  if (pid !== process.pid) return null;
  return `pid:${pid}:started:${Math.floor(Date.now() - process.uptime() * 1_000)}`;
}

/** `kill(pid, 0)` liveness: ESRCH means gone; any other failure is treated conservatively as alive. */
function defaultIsProcessAlive(pid: number): boolean {
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (cause) {
    return errnoCode(cause) !== "ESRCH";
  }
}

function realSleep(ms: number): Promise<void> {
  return new Promise((done) => setTimeout(done, ms));
}

/** One turn of the event loop, so queued signal callbacks can run before listeners are removed. */
function nextTurn(): Promise<void> {
  return new Promise((done) => setTimeout(done, 0));
}
