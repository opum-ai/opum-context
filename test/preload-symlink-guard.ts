// OCTX-870 (opum-doc ruling; fleet finding 3). A global test preload with three jobs:
//
//  1. Refuse every IN-PROCESS symlink or hard link whose target sits outside realpath(os.tmpdir())
//     or the repository root. On 2026-12-10 a fixture created `bin/node -> <host node>` and a
//     later write went THROUGH the link, overwriting the host's node. This is the only link rule:
//     it has no exception, and no test may spawn a link to bypass it (a child process has its own
//     module registry); the host-runtime guard below is the backstop for a write that got through.
//  2. Refuse to start when the host node or bun is under 4 KiB (a stub left by an earlier
//     incident), when either is missing from PATH, when an existing baseline entry names a binary
//     that is no longer present, when the baseline file cannot be read, or when the process-start
//     instant has stepped by more than 5 s (a stale or foreign baseline is never silently
//     replaced). Gate both after EVERY test on the FOUR-FIELD stat tuple (size, mtime, ctime,
//     inode) of BOTH the path Bun.which returned and the file it resolves to. ANY change fails,
//     naming the field: ctime cannot be set back from user space, so a write in place -- even one
//     that restores size and mtime -- always trips it. The sha256 baseline is only the byte
//     backstop, and is computed ONCE PER RUN: the first preload load writes
//     <tmpdir>/opum-host-baseline-<pid>-<startSecond>.json atomically and later loads reuse it
//     while the tuples match (under --isolate the preload reloads for each of ~170 test files;
//     hashing node+bun is ~177 MiB, so per-file hashing would read ~30 GiB a run). The run key
//     means a recycled pid cannot read a prior run's file; dead runs' leftovers are swept at the
//     next load, and an exit handler removes the file where the runtime runs one (Bun 1.3.14's
//     test runner does not -- measured 2026-12-11).
//  3. Watch ~/.npmrc and the ~/.npm tree. Per test this is STAT-GATED: the four-field tuple and
//     existence of ~/.npm, ~/.npm/_cacache and ~/.npm/_cacache/tmp, plus the ~/.npmrc stat, so a
//     recursive listing digest is never walked after every test. ONE recursive check runs in a
//     global afterAll. Under CI it is a SPAWN-FREE `fs.readdirSync` walk (Bun's Linux epoll race is
//     fed by child processes and this hook fires once per file); locally it is `/usr/bin/find
//     ~/.npm -cnewer <file-start marker> -print`, because a developer's cache can hold >100k
//     entries where a JS walk per file would cost far more than the find. Both arms compare ctime,
//     not mtime, so a same-size rewrite with the mtime restored is still named. (Bun's `--isolate`
//     re-evaluates this preload for each test file, so that afterAll runs once per FILE, not once
//     per process; the marker and the snapshot are per file for the same reason.)
//     The real paths are only ever READ here; the red/green tests use fake fixtures through the
//     exported helpers.
//     FATE (leader ruling, 2026-12-10, revised 2026-12-11). A change to ~/.npmrc fails the run EVERYWHERE, because no
//     tool outside the tests writes it. A change under ~/.npm fails the run only when CI is
//     detected; on a local run it is printed as a named WARNING (path + mtime) and does not fail,
//     because tools outside the tests legitimately write there mid-suite (measured 2026-12-10: the
//     fleet's `npm view` drift check and the TypeScript language service). A check that COULD NOT
//     RUN ("could not check ...") is fatal everywhere, never a local warning: an unanswered check
//     is not a clean one. See classifyNpmChanges and the afterAll below.
//
// Loaded by bunfig.toml's [test] preload list, before any test module, so the wrapped functions
// are in place by the time a test file destructures them from node:fs.

import { afterAll, afterEach } from "bun:test";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

const require = createRequire(import.meta.url);
// BUN SNAPSHOTS A BUILTIN'S NAMED EXPORTS at its first named import. If this preload wrote
// `import { symlinkSync } from "node:fs"`, Bun would capture the UNPATCHED functions before
// installLinkGuard below ran, and every later named import in a test file would see those frozen
// copies. So node:fs and node:fs/promises are REQUIRED here, never imported by name, and their
// module objects are patched in place. The test file's named-ESM-import red proves that a later
// `import { symlinkSync, linkSync } from "node:fs"` does see the patch.
const fs = require("node:fs") as typeof import("node:fs");
const fsPromises = require("node:fs/promises") as typeof import("node:fs/promises");
const {
  existsSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} = fs;
const REPO_ROOT = realpathSync(resolve(import.meta.dir, ".."));

/** The prefix EVERY deliberate fatal this preload throws carries (OCTX-879 review, 2026-12-11).
 *
 * scripts/ci-preload-fatal.sh matches ONLY this sentinel, anchored to the line Bun prints for a
 * thrown preload error. Measured on the pinned Bun 1.3.14 (2026-12-11) for all THREE routes this
 * module can fail a run through -- a load-time throw, an afterEach throw, and an afterAll throw,
 * including the multi-line afterAll the ~/.npm check emits:
 *
 *     error: OCTX870_PRELOAD_FATAL: <first line of the message>
 *
 * at column 0, followed by the stack and (for the two hook routes) a `(fail)` line. The list this
 * sentinel replaced matched MESSAGE TEXT anywhere in the log, including the `(pass) <describe> >
 * <test name> [Xms]` lines Bun prints for every passing test; this suite's test names quote those
 * messages, so the old gate refused every retry on any attempt that ran it (measured in a real
 * ubuntu job log, run 48810616853 job 150072871110). An anchored `error: ` line cannot be a
 * `(pass)`, `(fail)` or `(skip)` line. */
export const PRELOAD_FATAL_SENTINEL = "OCTX870_PRELOAD_FATAL:";

/** Build every deliberate fatal through this helper, never `new Error` directly: the static test
 * in test/octx879-ci-preload-fatal.test.ts asserts no bare `throw preloadFatal(` remains. */
function preloadFatal(message: string): Error {
  return new Error(`${PRELOAD_FATAL_SENTINEL} ${message}`);
}

/** Resolve symlinks in the deepest existing ancestor, then re-append the missing tail. Bun has no
 * portable realpath that tolerates a missing leaf, and fixtures routinely link to paths that do
 * not exist yet (a dangling link is a case under test). */
function realpathWhereExists(input: string): string {
  let current = resolve(input);
  const tail: string[] = [];
  for (;;) {
    try {
      const real = realpathSync(current);
      return tail.length ? join(real, ...tail) : real;
    } catch {
      const parent = dirname(current);
      if (parent === current) return resolve(input);
      tail.unshift(basename(current));
      current = parent;
    }
  }
}

/** The temporary folder in both spellings the system has for it. On win32 the plain realpath can
 * keep a short name (`RUNNER~1`) where the native call answers with the long one; elsewhere the two
 * are the same. */
export function temporaryRoots(
  plain: (path: string) => string = realpathWhereExists,
  native: (path: string) => string = (path) => realpathSync.native(path),
): readonly string[] {
  return [...new Set([plain(tmpdir()), native(tmpdir())])];
}

const TMP_ROOTS = temporaryRoots();

function isInside(child: string, root: string): boolean {
  const rel = relative(root, child);
  return rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel));
}

function containmentProblem(resolved: string, what: string, temporary: readonly string[]): string | null {
  const real = realpathWhereExists(resolved);
  if ([...temporary, REPO_ROOT].some((root) => isInside(real, root))) return null;
  return `refusing to create ${what}: its target resolves to ${real}, outside ${temporary.join(", ")} and ${REPO_ROOT}`;
}

/** The symlink rule: resolve the target against the LINK's directory, realpath it, and refuse an
 * outside result. Exported so a test can prove the predicate without touching the host. */
export function linkTargetProblem(target: string, linkPath: string, temporary = TMP_ROOTS): string | null {
  const resolved = isAbsolute(target) ? target : resolve(dirname(resolve(linkPath)), target);
  return containmentProblem(resolved, `a link at ${linkPath}`, temporary);
}

/** The hard-link rule: the existing path (the inode being linked) must sit inside an allowed root.
 * linkSync/link resolve the EXISTING path against process.cwd(), never against the new link's
 * directory; only a SYMLINK's target is link-relative. Resolve cwd explicitly so a later reader
 * cannot mistake this for the symlink rule. */
export function hardLinkProblem(existingPath: string, temporary = TMP_ROOTS): string | null {
  return containmentProblem(resolve(existingPath), `a hard link to ${existingPath}`, temporary);
}

function sha256File(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

interface FileSnapshot {
  path: string;
  present: boolean;
  /** The four-field tuple, the same one the host-binary gate uses: ctime cannot be restored from
   * user space, so a same-size rewrite with the mtime put back still changed this snapshot. */
  mtimeMs: number | null;
  size: number | null;
  ctimeMs: number | null;
  ino: number | null;
}

/** Exported with fileProblem so the same-size, mtime-restored ~/.npmrc red can exercise the exact
 * comparison the preload runs per test, without touching the real file. */
export function fileSnapshot(path: string): FileSnapshot {
  if (!existsSync(path)) return { path, present: false, mtimeMs: null, size: null, ctimeMs: null, ino: null };
  const info = statSync(path);
  return { path, present: true, mtimeMs: info.mtimeMs, size: info.size, ctimeMs: info.ctimeMs, ino: info.ino };
}

/** The FIRST field that differs, or null. Exported so the ~/.npmrc red can assert the ctime arm. */
export function fileSnapshotField(before: FileSnapshot, after: FileSnapshot): string | null {
  if (before.size !== after.size) return "size";
  if (before.mtimeMs !== after.mtimeMs) return "mtimeMs";
  if (before.ctimeMs !== after.ctimeMs) return "ctimeMs";
  if (before.ino !== after.ino) return "ino";
  return null;
}

export function fileProblem(before: FileSnapshot, after: FileSnapshot): string | null {
  // A path absent at load and still absent is UNCHANGED: a runner with no ~/.npm must not fail the
  // per-test check merely for lacking the tree.
  if (!before.present && !after.present) return null;
  if (!before.present && after.present)
    return `${after.path} appeared during the test run (mtime ${formatMtime(after.mtimeMs)})`;
  if (before.present && !after.present)
    return `${before.path} disappeared during the test run (no mtime: the path is gone)`;
  const field = fileSnapshotField(before, after);
  if (field !== null)
    return `${before.path} changed during the test run (${field} moved; mtime ${formatMtime(after.mtimeMs)})`;
  return null;
}

/** ISO 8601 for a change's mtime, as the ruling's warning requires the mtime to be named. */
function formatMtime(ms: number | null): string {
  return ms === null ? "no mtime" : new Date(ms).toISOString();
}

/** The mtime `find` printed, read back for the warning. A path can vanish between `find` and this
 * stat (another process rotating a log); that is stated rather than crashing the hook. */
function mtimeOf(path: string): string {
  try {
    return formatMtime(statSync(path).mtimeMs);
  } catch {
    return "no mtime: the path is gone";
  }
}

/** CI is detected from EITHER signal (leader ruling, 2026-12-11):
 *
 *  - `CI` set to a CONVENTIONAL true value. GitHub Actions sets CI=true; a local shell that
 *    exports CI=false or CI= (a common default) means "not CI", and reading it as CI would make
 *    the local warning arm unreachable on those hosts.
 *  - `GITHUB_ACTIONS === "true"`, which Actions always sets. This is a positive control for a
 *    workflow that overrides or clears CI at some level; ci-workflow.test.ts separately pins that
 *    no workflow sets a `CI` env key at any level, so the two signals cannot disagree by accident.
 *
 * Exported for the tests. */
export function ciMode(env: Record<string, string | undefined> = process.env): boolean {
  const raw = env.CI;
  const conventional = raw !== undefined && raw.trim() !== "" && !["0", "false"].includes(raw.trim().toLowerCase());
  return conventional || env.GITHUB_ACTIONS === "true";
}

export interface NpmWatchVerdict {
  fatal: string[];
  warnings: string[];
}

/** THE ruling, in one place: under CI any change under ~/.npm fails the run; locally the same
 * change is a warning and does not fail. ~/.npmrc is deliberately NOT routed through here — it is
 * fatal everywhere, so the caller adds it to `fatal` before calling. Exported for the tests. */
export function classifyNpmChanges(changes: string[], ci: boolean): NpmWatchVerdict {
  return ci ? { fatal: [...changes], warnings: [] } : { fatal: [], warnings: [...changes] };
}

const MAX_WARNING_CHANGES = 20;

/** The named warning a local run prints instead of failing. Each change string already carries the
 * path and its mtime; a long tail is COUNTED rather than dropped silently. Exported for tests. */
export function formatNpmWarnings(changes: string[]): string | null {
  if (changes.length === 0) return null;
  const shown = changes.slice(0, MAX_WARNING_CHANGES);
  const hidden = changes.length - shown.length;
  return [
    `octx870 preload WARNING: ${changes.length} change(s) under ~/.npm during this test file; a local run ` +
      "does not fail on these (tools outside the tests write there). With CI set they fail the run.",
    ...shown.map((change) => `  - ${change}`),
    ...(hidden > 0 ? [`  … and ${hidden} more (not listed)`] : []),
  ].join("\n");
}

// ── job 1: wrap the in-process link APIs ────────────────────────────────────────────────────────
const WATCHED = Symbol.for("octx870.link-guard.installed");

function installLinkGuard(mod: any): void {
  if (mod === null || mod === undefined || mod[WATCHED]) return;
  mod[WATCHED] = true;
  const symlinkSync = mod.symlinkSync;
  const symlink = mod.symlink;
  const linkSync = mod.linkSync;
  const link = mod.link;
  // node:fs/promises has only the async pair; patch whichever functions this module carries.
  if (typeof symlinkSync === "function")
    mod.symlinkSync = (target: string, path: string, type?: unknown) => {
      const problem = linkTargetProblem(target, path);
      if (problem !== null) throw preloadFatal(problem);
      return symlinkSync.call(mod, target, path, type);
    };
  if (typeof symlink === "function")
    mod.symlink = (target: string, path: string, type: unknown, callback?: unknown) => {
      const problem = linkTargetProblem(target, path);
      if (problem !== null) throw preloadFatal(problem);
      return symlink.call(mod, target, path, type, callback);
    };
  if (typeof linkSync === "function")
    mod.linkSync = (existingPath: string, newPath: string) => {
      const problem = hardLinkProblem(existingPath);
      if (problem !== null) throw preloadFatal(problem);
      return linkSync.call(mod, existingPath, newPath);
    };
  if (typeof link === "function")
    mod.link = (existingPath: string, newPath: string, callback?: unknown) => {
      const problem = hardLinkProblem(existingPath);
      if (problem !== null) throw preloadFatal(problem);
      return link.call(mod, existingPath, newPath, callback);
    };
  const promises = mod.promises;
  if (promises !== null && typeof promises === "object" && !promises[WATCHED]) {
    promises[WATCHED] = true;
    const promisesSymlink = promises.symlink;
    const promisesLink = promises.link;
    promises.symlink = (target: string, path: string, type?: unknown) => {
      const problem = linkTargetProblem(target, path);
      if (problem !== null) throw preloadFatal(problem);
      return promisesSymlink.call(promises, target, path, type);
    };
    promises.link = (existingPath: string, newPath: string) => {
      const problem = hardLinkProblem(existingPath);
      if (problem !== null) throw preloadFatal(problem);
      return promisesLink.call(promises, existingPath, newPath);
    };
  }
}

// The two module objects a test can destructure from. `node:fs/promises` is a separate module
// object from `fs.promises`, and both are patched before any test module loads: this is a preload.
installLinkGuard(fs);
installLinkGuard(fsPromises);

// A FAILS-LOUD marker: a test file that never imports this module asserts it is already set, so a
// preload that silently did not run is red rather than absent. See test/preload-installation.test.ts.
(globalThis as any)[Symbol.for("octx.preload-guard")] = true;

// ── job 2: the host runtime must be a real binary, before and after every test ─────────────────
/** The host-runtime and home-npm checks are scoped to the POSIX hosts whose absolute tools they
 * use. The link rule itself is portable and is installed on every platform. Exported so a test
 * can prove win32 is skipped rather than crashed on. */
export function platformSupported(platform: string): boolean {
  return platform === "darwin" || platform === "linux";
}

const CHECK_HOST_RUNTIME = platformSupported(process.platform);
if (!CHECK_HOST_RUNTIME)
  console.error(
    `octx870 preload: host-runtime and ~/.npm checks skipped on ${process.platform}; the link rule is still installed`,
  );

/** The FOUR stat fields the ruling names. ctime cannot be set back from user space, so a write or
 * a replacement always trips at least one field; an inode swap can keep size and mtime. */
export interface HostBinaryStat {
  size: number;
  mtimeMs: number;
  ctimeMs: number;
  ino: number;
}

/** The flat shape of the RESOLVED file, kept for the red/green tests that replace a file with a
 * byte-identical copy. */
export interface HostBinarySnapshot extends HostBinaryStat {
  path: string;
  sha: string;
}

/** The two tuples the gate compares for ONE binary, plus the byte backstop. */
export interface HostRuntimeSnapshot {
  whichPath: string;
  realPath: string;
  link: HostBinaryStat;
  file: HostBinaryStat;
  sha: string;
}

function statFields(path: string): HostBinaryStat {
  const info = statSync(realpathSync(path));
  return { size: info.size, mtimeMs: info.mtimeMs, ctimeMs: info.ctimeMs, ino: info.ino };
}

/** lstat, not stat: a repointed symlink must be visible even when its target keeps every field. */
function linkFields(path: string): HostBinaryStat {
  const info = lstatSync(path);
  return { size: info.size, mtimeMs: info.mtimeMs, ctimeMs: info.ctimeMs, ino: info.ino };
}

/** Exported for the red test that replaces a file with a byte-identical copy (a new inode with
 * the mtime restored), which only the four-field gate can see. */
export function hostBinarySnapshot(path: string): HostBinarySnapshot {
  const real = realpathSync(path);
  return { path: real, ...statFields(real), sha: sha256File(real) };
}

const STAT_FIELDS = ["size", "mtimeMs", "ctimeMs", "ino"] as const;

/** The FIRST field that differs, or null. Exported so a red test names the field the gate names. */
export function statFieldChanged(before: HostBinaryStat, after: HostBinaryStat): (typeof STAT_FIELDS)[number] | null {
  for (const field of STAT_FIELDS) if (before[field] !== after[field]) return field;
  return null;
}

export function statFieldProblem(
  path: string,
  before: HostBinaryStat,
  after: HostBinaryStat,
  field: (typeof STAT_FIELDS)[number],
): string {
  return `${path}'s ${field} changed during the test run (before ${before[field]}, after ${after[field]})`;
}

export function hostBinaryStatChanged(before: HostBinaryStat, after: HostBinaryStat): boolean {
  return statFieldChanged(before, after) !== null;
}

// ── the once-per-run baseline ───────────────────────────────────────────────────────────────────
/** A run key names ONE process's baseline. The pid alone is not enough: a later run with a
 * recycled pid would otherwise read a dead run's file. `--isolate` gives every test file a fresh
 * `process.env` (measured 2026-12-11), so an environment variable cannot carry a run token from
 * one file to the next; the NAME must be derivable by every file from process state, and
 * `pid + process-start-second` is. The start instant is floored to whole seconds;
 * `Date.now() - uptime()` jitters by a few ms between files, so a file whose evaluation straddles
 * a second boundary may write its own baseline once (a re-hash, never a wrong gate). A name
 * collision needs a recycled pid AND the same start second, which the drift check in
 * readHostBaseline still refuses. */
export function hostBaselinePath(pid: number, startSecond: number, dir: string = tmpdir()): string {
  return join(dir, `opum-host-baseline-${pid}-${startSecond}.json`);
}

/** This process's start instant, in whole seconds (stable across isolated test files). */
export function processStartSecond(nowMs: number, uptimeMs: number): number {
  return Math.floor((nowMs - Math.round(uptimeMs)) / 1000);
}

const BASELINE_NAME = /^opum-host-baseline-(\d+)-(\d+)\.json$/;

/** Elapsed seconds from `ps`'s etime (`[[dd-]hh:]mm:ss`), or null when it cannot be read. Used to
 * answer one question the pid alone cannot: is the process now holding this pid the SAME one the
 * baseline file was written for? Spawned only for a candidate leftover, so a clean runner (no
 * leftovers in its tmpdir) spawns nothing at all. */
function pidElapsedSeconds(pid: number): number | null {
  // Windows has no /bin/ps and the host-runtime job never runs there; answer "unknown" rather than
  // letting uv_spawn's ENOENT escape (it throws, unlike a non-zero exit).
  if (process.platform === "win32") return null;
  let text: string;
  try {
    const result = Bun.spawnSync({ cmd: ["/bin/ps", "-o", "etime=", "-p", String(pid)] });
    if (result.exitCode !== 0) return null;
    text = result.stdout.toString().trim();
  } catch {
    return null;
  }
  const match = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/.exec(text);
  if (match === null) return null;
  const days = Number(match[1] ?? 0);
  const hours = Number(match[2] ?? 0);
  const minutes = Number(match[3]);
  const seconds = Number(match[4]);
  return ((days * 24 + hours) * 60 + minutes) * 60 + seconds;
}

/** True when the run that wrote this file is gone. A live pid is NOT enough: a recycled pid can be
 * alive with a different start instant, so compare the pid's own start second (now - elapsed)
 * against the start second in the name. A 5 s tolerance absorbs ps's one-second granularity and
 * uptime jitter; the drift check in readHostBaseline is the backstop if a name ever did collide. */
function runIsDead(pid: number, nameStartSecond: number, nowMs: number): boolean {
  let alive = true;
  try {
    process.kill(pid, 0);
  } catch (error) {
    alive = (error as NodeJS.ErrnoException).code === "EPERM";
  }
  if (!alive) return true;
  const elapsed = pidElapsedSeconds(pid);
  if (elapsed !== null) return Math.abs(Math.floor(nowMs / 1000) - elapsed - nameStartSecond) > 5;
  // A live pid whose start cannot be read is kept unless the file is old (the 24 h backstop).
  return nowMs - nameStartSecond * 1000 > 24 * 60 * 60 * 1000;
}

/** This process's effective uid, or null where `process.getuid` does not exist (win32). */
function currentUid(): number | null {
  return typeof process.getuid === "function" ? process.getuid() : null;
}

/** A run-keyed baseline is this user's own file by definition: this run created it under its own
 * tmpdir. A regular file wearing the name but owned by someone else is neither used nor deleted
 * (OCTX-881). Exported so the predicate can be tested without a real foreign-owned file, which
 * needs root to create. */
export function baselineOwnerProblem(fileUid: number, thisUid: number | null = currentUid()): string | null {
  if (thisUid === null || fileUid === thisUid) return null;
  return `owned by uid ${fileUid}, not this process's uid ${thisUid}`;
}

/** Best-effort hygiene for a mechanism Bun cannot close at exit (measured 2026-12-11: `bun test`
 * runs neither `exit` nor `beforeExit` handlers and never calls JS `process.exit`, so ruling 9's
 * literal "remove at process exit" is unavailable). Each run's first preload evaluation removes
 * leftover baseline files whose run is dead.
 *
 * Only a REGULAR FILE directly in `dir` whose name exactly matches the run-keyed pattern is
 * removed; lstat is used and never followed, so a symlink (or directory, FIFO, device) wearing the
 * pattern is left untouched, and a name that does not parse is left alone. `keep` is this run's
 * own file. */
export function sweepDeadBaselines(keep: string, dir: string = tmpdir()): void {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  const now = Date.now();
  for (const name of names) {
    const match = BASELINE_NAME.exec(name);
    if (match === null) continue;
    const path = join(dir, name);
    if (path === keep) continue;
    let info: import("node:fs").Stats;
    try {
      info = lstatSync(path);
    } catch {
      continue;
    }
    if (!info.isFile()) continue;
    if (baselineOwnerProblem(info.uid) !== null) continue;
    if (runIsDead(Number(match[1]), Number(match[2]), now)) {
      try {
        rmSync(path, { force: true });
      } catch {
        // best effort: a leftover that cannot be removed only costs a sweep next run
      }
    }
  }
}

/** The state a module instance carries between its own loads. Injected so a test can drive two
 * loads of one run against a fixture path without touching the real run's state. */
export interface HostBaselineRunState {
  /** The path this module instance wrote, or null before its first write. */
  path: string | null;
  /** True once this module instance has written its baseline. */
  written: boolean;
}

/** This pid's baseline file, chosen WITHOUT recomputing the name from the clock.
 *
 * Measured 2026-12-11 on Bun 1.4.4 (`bun test`, then `bun test --isolate`, two files whose preload
 * appended a probe line): under --isolate — which is how CI runs — the preload re-evaluates once
 * per file in the SAME process with a FRESH global scope. A `process[Symbol.for(...)]` value set
 * by one file is ABSENT in the next (`prior=absent` twice, pid identical), while `process.uptime()`
 * is process-wide (7 ms then 11 ms, same startMs). So the process symbol cannot carry the path
 * across files; the file is the only state they share.
 *
 * Zero matches is a first load. One is this run's baseline. Two or more are refused UNLESS they
 * record start instants within the same 5 s the drift check allows: that spread is the start-second
 * straddle the jitter of `Date.now() - uptime()` can produce for two concurrent first loads of one
 * run, so the file closest to this load's own start is chosen deterministically and the others are
 * left for the sweep. A spread beyond 5 s means a recycled pid's leftover is present, and guessing
 * would be the silent re-baseline the drift check exists to prevent.
 *
 * A name matching the pattern but not a regular file (a symlink, say) is FATAL: the sweep leaves
 * such a name alone, and reading through it would import a foreign file as this run's baseline. */
export function findRunBaseline(pid: number, nowMs: number, uptimeMs: number, dir: string = tmpdir()): string | null {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch (error) {
    throw preloadFatal(`could not read ${dir} to find this run's host baseline: ${(error as Error).message}`);
  }
  const mine = names.filter((name) => BASELINE_NAME.exec(name)?.[1] === String(pid)).sort();
  if (mine.length === 0) return null;
  const paths = mine.map((name) => join(dir, name));
  for (const path of paths) {
    let info: import("node:fs").Stats;
    try {
      info = lstatSync(path);
    } catch (error) {
      throw preloadFatal(
        `${path} matched the run-keyed baseline pattern but could not be inspected: ${(error as Error).message}`,
      );
    }
    if (!info.isFile())
      throw preloadFatal(
        `${path} matched the run-keyed baseline pattern but is not a regular file; refusing to use it`,
      );
    const owner = baselineOwnerProblem(info.uid);
    if (owner !== null)
      throw preloadFatal(`${path} matched the run-keyed baseline pattern but is ${owner}; refusing to use it`);
  }
  if (paths.length === 1) return paths[0]!;
  const starts = paths.map((path) => {
    try {
      const parsed = JSON.parse(readFileSync(path, "utf8")) as BaselineFile;
      if (parsed === null || typeof parsed !== "object" || typeof parsed.pidStartMs !== "number")
        // NOT a preload fatal: this is caught immediately and wrapped by the fatal below.
        throw new TypeError("no numeric pidStartMs");
      return parsed.pidStartMs;
    } catch (error) {
      throw preloadFatal(
        `${path} exists but could not be read as a baseline (${(error as Error).message}); refusing to guess which file this run wrote`,
      );
    }
  });
  const spread = Math.max(...starts) - Math.min(...starts);
  if (spread > 5000)
    throw preloadFatal(
      `${dir} holds ${paths.length} host baselines for pid ${pid} whose recorded starts span ${spread} ms; ` +
        "refusing to guess which one this run wrote",
    );
  const target = nowMs - Math.round(uptimeMs);
  let best = 0;
  for (let index = 1; index < starts.length; index += 1)
    if (Math.abs(starts[index]! - target) < Math.abs(starts[best]! - target)) best = index;
  return paths[best]!;
}

/** A first load happens within seconds of the process starting, and under --isolate every later
 * file's load must find the file the first one wrote. A 0-match load after this much uptime means
 * that file vanished mid-run, and re-baselining there would hide the deletion (OCTX-881). */
const VANISHED_BASELINE_AFTER_MS = 60_000;

/** The path this load must use. A found file is returned UNCHANGED: recomputing the name from the
 * clock would let a clock step (or a second-boundary straddle) rename the baseline, so the drift
 * check would open a missing file and silently re-baseline — the blocking defect this fixes.
 *
 * Only a first load (no file for this pid) sweeps dead runs' leftovers and names a new file. A
 * 0-match load late in the run is NOT a first load: the file this run wrote has vanished, so it is
 * fatal rather than a silent re-baseline (OCTX-881). The sweep's dedupe is the file's own
 * existence, not a process symbol: under --isolate the symbol does not survive, so a
 * symbol-based guard would sweep on every one of ~170 per-file loads. A found file is protected
 * from the sweep by path equality; without that, a wall-clock step would make `runIsDead` judge
 * this live run dead and delete the very file the drift check must read. */
export function resolveHostBaselinePath(pid: number, nowMs: number, uptimeMs: number, dir: string = tmpdir()): string {
  const existing = findRunBaseline(pid, nowMs, uptimeMs, dir);
  if (existing !== null) return existing;
  if (uptimeMs > VANISHED_BASELINE_AFTER_MS)
    throw preloadFatal(
      `${dir} holds no host baseline for pid ${pid} after ${Math.round(uptimeMs)} ms of uptime; ` +
        "this run wrote its baseline there and it vanished mid-run; refusing to re-baseline",
    );
  const path = hostBaselinePath(pid, processStartSecond(nowMs, uptimeMs), dir);
  sweepDeadBaselines(path, dir);
  return path;
}

interface BaselineFile {
  pidStartMs: number;
  binaries: HostRuntimeSnapshot[];
}

export interface HostBaselineResult {
  binaries: HostRuntimeSnapshot[];
  /** True when this load computed any sha256. The green test proves a second load does not. */
  hashedNow: boolean;
}

/** A recycled pid must not inherit an older run's baseline, and a clock step must not silently
 * re-baseline over one: an unreadable file, a foreign shape, or a process-start instant more than
 * 5 s from this process's own is FATAL and names the file (leader ruling, 2026-12-11). An ABSENT
 * file is the first load in a fresh process, but a file this SAME module instance already wrote and
 * that has since vanished is fatal: re-baselining there would hide a deletion mid-run. */
function readHostBaseline(path: string, pidStartMs: number, mustExist: boolean): BaselineFile | null {
  if (!existsSync(path)) {
    if (mustExist)
      throw preloadFatal(
        `${path} vanished mid-run: this run wrote its host baseline there and a later load cannot find it; refusing to re-baseline`,
      );
    return null;
  }
  let parsed: BaselineFile;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8")) as BaselineFile;
  } catch (error) {
    throw preloadFatal(
      `${path} exists but could not be read as a baseline (${(error as Error).message}); refusing to re-baseline over it`,
    );
  }
  if (
    parsed === null ||
    typeof parsed !== "object" ||
    typeof parsed.pidStartMs !== "number" ||
    !Array.isArray(parsed.binaries)
  )
    throw preloadFatal(
      `${path} is not a host baseline (no numeric pidStartMs and a binaries array); refusing to re-baseline over it`,
    );
  const drift = Math.abs(parsed.pidStartMs - pidStartMs);
  if (drift > 5000)
    throw preloadFatal(
      `${path} records process start ${parsed.pidStartMs}, this process started ${pidStartMs} (${drift} ms apart): ` +
        `clock step over 5 s, or a dead run's leftover for a recycled pid: delete ${path} if no bun test with pid ${process.pid} is running`,
    );
  return parsed;
}

/** Atomic: a temp file in the same directory, then rename. Two files may race to write it; the
 * rename is atomic and the content is identical, so the last writer wins harmlessly. */
function writeHostBaseline(path: string, value: BaselineFile): void {
  const tmp = `${path}.${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(value), { flag: "wx" });
    renameSync(tmp, path);
  } catch (error) {
    try {
      rmSync(tmp, { force: true });
    } catch {
      // the temp cleanup is best effort; the write failure below is what must be reported
    }
    throw preloadFatal(
      `${path} could not be written (${(error as Error).message}); the host-runtime gate cannot run without its baseline`,
    );
  }
}

/** Stat the binaries at load, hash ONLY when this process has no reusable baseline, and fail when
 * an input is missing or a tuple has already changed since an earlier file of this same run. */
export function loadHostBaseline(
  whichPaths: string[],
  baselinePath: string,
  state: HostBaselineRunState = { path: null, written: false },
  clock: { nowMs: number; uptimeMs: number } = { nowMs: Date.now(), uptimeMs: process.uptime() * 1000 },
): HostBaselineResult {
  const pidStartMs = clock.nowMs - Math.round(clock.uptimeMs);
  const current = whichPaths.map((whichPath) => {
    // Fail closed and name the input: Bun.which returning null is the caller's own error, but a
    // path handed here that does not exist must not become a silently shorter watch list.
    if (!existsSync(whichPath))
      throw preloadFatal(`${whichPath} is missing at the first load; the host-runtime gate cannot run without it`);
    const realPath = realpathSync(whichPath);
    const link = linkFields(whichPath);
    const file = statFields(realPath);
    if (file.size < 4096)
      throw preloadFatal(`${realPath} is under 4 KiB: a stub, not a real binary; restore it before running`);
    return { whichPath, realPath, link, file };
  });

  // Only a path THIS instance wrote is required to exist; a fixture path a test passes shares no
  // history with the run, so its absence is still a first load.
  const existing = readHostBaseline(baselinePath, pidStartMs, state.path === baselinePath && state.written);
  if (existing !== null) {
    for (const entry of existing.binaries) {
      const now = current.find((candidate) => candidate.whichPath === entry.whichPath);
      // An `existing` entry with no current match is fatal: a watch list that quietly shortened
      // between files of one run would stop comparing the very binary the baseline recorded.
      if (now === undefined)
        throw preloadFatal(
          `${baselinePath}'s baseline names ${entry.whichPath}, which is not present in this load; ` +
            "refusing to drop a recorded host binary from the gate",
        );
      const linkField = statFieldChanged(entry.link, now.link);
      if (linkField !== null) throw preloadFatal(statFieldProblem(now.whichPath, entry.link, now.link, linkField));
      const fileField = statFieldChanged(entry.file, now.file);
      if (fileField !== null) throw preloadFatal(statFieldProblem(now.realPath, entry.file, now.file, fileField));
    }
  }

  let hashedNow = false;
  const binaries: HostRuntimeSnapshot[] = current.map((candidate) => {
    const entry = existing?.binaries.find((known) => known.whichPath === candidate.whichPath);
    if (entry !== undefined) return { ...candidate, sha: entry.sha };
    hashedNow = true;
    return { ...candidate, sha: sha256File(candidate.realPath) };
  });
  if (existing === null || hashedNow) {
    writeHostBaseline(baselinePath, { pidStartMs, binaries });
    state.path = baselinePath;
    state.written = true;
  }
  return { binaries, hashedNow };
}

const HOST_BASELINE_RUN_STATE: HostBaselineRunState = { path: null, written: false };
const HOST_BASELINE_PATH = CHECK_HOST_RUNTIME
  ? resolveHostBaselinePath(process.pid, Date.now(), process.uptime() * 1000)
  : "";
const hostBinaries: HostRuntimeSnapshot[] = CHECK_HOST_RUNTIME
  ? loadHostBaseline(
      ["node", "bun"].map((name) => {
        const found = Bun.which(name);
        // Fail closed and name the missing tool: filtering nulls here would silently watch nothing.
        if (found === null)
          throw preloadFatal(`${name} is not on PATH at the first load; the host-runtime gate cannot run without it`);
        return found;
      }),
      HOST_BASELINE_PATH,
      HOST_BASELINE_RUN_STATE,
    ).binaries
  : [];

// Ruling 9 (2026-12-11), as built: the run-keyed baseline must not survive to a same-pid later run,
// and Bun's test runner offers no exit hook to remove it (measured; see sweepDeadBaselines). The
// SWEEP lives in resolveHostBaselinePath and runs on a first load only: the file's existence, not a
// process symbol, is the dedupe, because the symbol does not survive a per-file preload evaluation
// under --isolate (measured 2026-12-11). NO exit handler is registered (round-3 ruling): bun test
// never fires one, and ~170 per-file evaluations would add ~170 listeners. A non-test entry point
// that preloads this module leaves its baseline for the next run's sweep.

// ── job 3: the home npm state, read-only ──────────────────────────────────────────────────────
const home = homedir();
const npmrcPath = join(home, ".npmrc");
const npmRoot = join(home, ".npm");
const npmrcAtLoad = CHECK_HOST_RUNTIME ? fileSnapshot(npmrcPath) : null;
// Per test, these three paths only: a recursive listing digest after every test would dominate
// the suite once ~/.npm/_cacache fills up. The mtime/existence snapshot is one stat per path.
const npmStatPaths = [npmRoot, join(npmRoot, "_cacache"), join(npmRoot, "_cacache", "tmp")];
// A `let`: a local warning re-baselines it so ONE external write is named once for this file, not
// once for every later test in the file. Under CI the hook throws before any re-baseline matters.
let npmStatBaseline = CHECK_HOST_RUNTIME ? npmStatPaths.map(fileSnapshot) : [];
const npmRootPresentAtLoad = CHECK_HOST_RUNTIME ? existsSync(npmRoot) : false;
const CI_MODE = ciMode();

/** THE one recursive check: paths under `root` whose mtime is newer than `marker`. Exported so
 * the red/green tests run it against a fixture directory, never the real ~/.npm. An absent root is
 * clean; a check that cannot run is a failure, not silence.
 *
 * TWO ARMS, chosen by `npmWalker`: under CI the spawn-free readdir walk, because Bun's Linux epoll
 * race is fed by child processes that build pipes and this hook runs once per test file (~170
 * times a run); locally `/usr/bin/find`, because a developer's ~/.npm can hold >100k entries and a
 * JS walk per file would cost far more than the find. */
export function npmTreeNewerProblems(root: string, marker: string, walker: NpmWalker = "find"): string[] {
  return walker === "readdir" ? npmTreeNewerProblemsReadDir(root, marker) : npmTreeNewerProblemsFind(root, marker);
}

export type NpmWalker = "find" | "readdir";

/** The ruling's split, in one place: CI walks spawn-free; a local run keeps the find. */
export function npmWalker(ci: boolean): NpmWalker {
  return ci ? "readdir" : "find";
}

function npmTreeNewerProblemsFind(root: string, marker: string): string[] {
  if (!existsSync(root)) return [];
  // -cnewer, not -newer: ctime is the change time and cannot be restored from user space, so a
  // same-size rewrite with the mtime put back is still named (leader ruling, 2026-12-11).
  const result = Bun.spawnSync({ cmd: ["/usr/bin/find", root, "-cnewer", marker, "-print"] });
  if (result.exitCode !== 0)
    return [`could not check ${root} for entries changed after ${marker}: ${result.stderr.toString().trim()}`];
  return result.stdout
    .toString()
    .split("\n")
    .filter((path) => path !== "")
    .map((path) => `${path} changed after the suite-start marker ${marker} (mtime ${mtimeOf(path)})`);
}

/** The spawn-free arm. lstat semantics like `find` (a symlink is not followed and not descended),
 * and the root is tested too, as `find` tests its starting point. Compares ctime against the
 * marker's ctime (its creation instant), the same field `-cnewer` uses, so a same-size rewrite with
 * the mtime restored is still named. An unreadable directory is a problem, never silence. */
function npmTreeNewerProblemsReadDir(root: string, marker: string): string[] {
  if (!existsSync(root)) return [];
  const markerMs = statSync(marker).ctimeMs;
  const problems: string[] = [];
  try {
    const rootInfo = lstatSync(root);
    if (rootInfo.ctimeMs > markerMs)
      problems.push(`${root} changed after the suite-start marker ${marker} (mtime ${formatMtime(rootInfo.mtimeMs)})`);
  } catch {
    return [`could not check ${root}: it vanished before it could be read`];
  }
  const pending = [root];
  while (pending.length > 0) {
    const dir = pending.pop()!;
    let entries: import("node:fs").Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch (error) {
      problems.push(`could not check ${dir}: ${(error as Error).message}`);
      continue;
    }
    for (const entry of entries) {
      const path = join(dir, entry.name);
      let info: import("node:fs").Stats;
      try {
        info = lstatSync(path);
      } catch {
        continue; // vanished between readdir and lstat: the parent's ctime already moved
      }
      if (info.ctimeMs > markerMs)
        problems.push(`${path} changed after the suite-start marker ${marker} (mtime ${formatMtime(info.mtimeMs)})`);
      if (entry.isDirectory() && !entry.isSymbolicLink()) pending.push(path);
    }
  }
  return problems;
}

// The suite-start marker lives in its own temp dir, removed by the same afterAll that reads it.
// Its CREATION instant is the comparison point: both arms compare ctime, so the marker's ctime is
// exactly "the moment this file's preload loaded", and a file changed after it is named.
const markerDir = mkdtempSync(join(tmpdir(), "octx870-suite-marker-"));
const markerFile = join(markerDir, "start");
writeFileSync(markerFile, "", { flag: "wx" });

/** Incremented by the global afterEach below. A test asserts it advanced for a PREVIOUS test, so
 * a preload whose hook silently failed to register goes red instead of passing unnoticed.
 *
 * The INSTANCES list makes same-instance-ness measurable. A test that imports this module can
 * assert the list holds exactly one entry and that the entry is this exported object. If the test
 * file's import were a SECOND module instance, its own afterEach would advance its own copy and
 * the counter probe above would pass while proving only itself; the list would then hold two
 * entries and the probe goes red. */
const INSTANCE_STATE = { afterEachRuns: 0 };
export const preloadState = INSTANCE_STATE;
const INSTANCE_KEY = Symbol.for("octx.preload-instances");
if ((globalThis as any)[INSTANCE_KEY] === undefined) (globalThis as any)[INSTANCE_KEY] = [];
const INSTANCES = (globalThis as any)[INSTANCE_KEY] as unknown[];
INSTANCES.push(INSTANCE_STATE);

afterEach(() => {
  preloadState.afterEachRuns += 1;
  if (!CHECK_HOST_RUNTIME) return;
  const fatal: string[] = [];
  for (const binary of hostBinaries) {
    // The stat tuple is the GATE, on the link Bun.which returned (lstat) and on the file it
    // resolves to (stat). Any change fails: ctime cannot be set back from user space.
    let linkNow: HostBinaryStat;
    try {
      linkNow = linkFields(binary.whichPath);
    } catch {
      fatal.push(`${binary.whichPath} disappeared during the test run`);
      continue;
    }
    const linkField = statFieldChanged(binary.link, linkNow);
    if (linkField !== null) fatal.push(statFieldProblem(binary.whichPath, binary.link, linkNow, linkField));

    let fileNow: HostBinaryStat;
    try {
      fileNow = statFields(binary.realPath);
    } catch {
      fatal.push(`${binary.realPath} disappeared during the test run`);
      continue;
    }
    const fileField = statFieldChanged(binary.file, fileNow);
    if (fileField !== null) {
      // The hash is the byte backstop and runs ONLY on a change: it says whether bytes moved.
      const sha = sha256File(binary.realPath);
      const bytes =
        sha === binary.sha ? "bytes identical; the file was replaced or relinked" : `bytes differ (sha256 ${sha})`;
      fatal.push(`${statFieldProblem(binary.realPath, binary.file, fileNow, fileField)}; ${bytes}`);
    }
  }
  // RULING (c): ~/.npmrc is fatal EVERYWHERE — no tool outside the tests writes it.
  const npmrc = npmrcAtLoad === null ? null : fileProblem(npmrcAtLoad, fileSnapshot(npmrcPath));
  if (npmrc !== null) fatal.push(npmrc);
  // RULING (a)/(b): ~/.npm is fatal under CI, a named warning locally.
  const npmChanges: string[] = [];
  npmStatBaseline.forEach((snapshot, index) => {
    const problem = fileProblem(snapshot, fileSnapshot(npmStatPaths[index]!));
    if (problem !== null) npmChanges.push(problem);
  });
  const verdict = classifyNpmChanges(npmChanges, CI_MODE);
  fatal.push(...verdict.fatal);
  if (verdict.warnings.length > 0) {
    console.warn(formatNpmWarnings(verdict.warnings)!);
    npmStatBaseline = npmStatPaths.map(fileSnapshot);
  }
  if (fatal.length > 0) throw preloadFatal(fatal.join("\n"));
});

// The ONE recursive check for this test FILE (Bun's --isolate reloads this preload per file): it
// runs once, so the check over a cache costs nothing per test; any path newer than the file-start
// marker is named in the failure (CI) or the warning (local). The explicit budget matters: a local
// ~/.npm with >100k entries takes ~3.4 s to walk here, which is close to Bun's default hook budget.
afterAll(() => {
  if (!CHECK_HOST_RUNTIME) {
    rmSync(markerDir, { recursive: true, force: true });
    return;
  }
  const npmChanges: string[] = [];
  // Ruling 8 (2026-12-11): a check that COULD NOT RUN is fatal everywhere, never a local warning.
  // An unanswered check is not a clean one, so these are never routed through classifyNpmChanges.
  const unreadable: string[] = [];
  if (!npmRootPresentAtLoad) {
    if (existsSync(npmRoot)) npmChanges.push(`${npmRoot} appeared during the test run (mtime ${mtimeOf(npmRoot)})`);
  } else if (!existsSync(npmRoot)) {
    npmChanges.push(`${npmRoot} disappeared during the test run (no mtime: the path is gone)`);
  } else {
    for (const problem of npmTreeNewerProblems(npmRoot, markerFile, npmWalker(CI_MODE))) {
      if (problem.startsWith("could not check ")) unreadable.push(problem);
      else npmChanges.push(problem);
    }
  }
  const verdict = classifyNpmChanges(npmChanges, CI_MODE);
  if (verdict.warnings.length > 0) console.warn(formatNpmWarnings(verdict.warnings)!);
  rmSync(markerDir, { recursive: true, force: true });
  const fatal = [...unreadable, ...verdict.fatal];
  if (fatal.length > 0) throw preloadFatal(fatal.join("\n"));
}, 60_000);
