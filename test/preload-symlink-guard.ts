// OCTX-870 (opum-doc ruling; fleet finding 3). A global test preload with three jobs:
//
//  1. Refuse every IN-PROCESS symlink or hard link whose target sits outside realpath(os.tmpdir())
//     or the repository root. On 2026-12-10 a fixture created `bin/node -> <host node>` and a
//     later write went THROUGH the link, overwriting the host's node. This is the only link rule:
//     it has no exception, and no test may spawn a link to bypass it (a child process has its own
//     module registry); the host-runtime guard below is the backstop for a write that got through.
//  2. Refuse to start when the host node or bun is under 4 KiB (a stub left by an earlier
//     incident), and gate both after EVERY test on the FOUR-FIELD stat tuple (size, mtime, ctime,
//     inode) of BOTH the path Bun.which returned and the file it resolves to. ANY change fails,
//     naming the field: ctime cannot be set back from user space, so a write through a link always
//     trips it. The sha256 baseline is only the byte backstop, and is computed ONCE PER RUN: the
//     first preload load writes <tmpdir>/opum-host-baseline-<pid>.json atomically and later loads
//     reuse it while the tuples match (under --isolate the preload reloads for each of ~170 test
//     files; hashing node+bun is ~177 MiB, so per-file hashing would read ~30 GiB a run).
//  3. Watch ~/.npmrc and the ~/.npm tree. Per test this is STAT-GATED: mtimes and existence of
//     ~/.npm, ~/.npm/_cacache and ~/.npm/_cacache/tmp, plus the ~/.npmrc stat, so a recursive
//     listing digest is never walked after every test. ONE recursive check runs in a global
//     afterAll. Under CI it is a SPAWN-FREE `fs.readdirSync` walk (Bun's Linux epoll race is fed by
//     child processes and this hook fires once per file); locally it is `/usr/bin/find ~/.npm
//     -newer <file-start marker> -print`, because a developer's cache can hold >100k entries where
//     a JS walk per file would cost far more than the find. (Bun's `--isolate` re-evaluates this
//     preload for each test file, so that afterAll runs once per FILE, not once per process; the
//     marker and the snapshot are per file for the same reason.)
//     The real paths are only ever READ here; the red/green tests use fake fixtures through the
//     exported helpers.
//     FATE (leader ruling, 2026-12-10). A change to ~/.npmrc fails the run EVERYWHERE, because no
//     tool outside the tests writes it. A change under ~/.npm fails the run only when `CI` is set;
//     on a local run it is printed as a named WARNING (path + mtime) and does not fail, because
//     tools outside the tests legitimately write there mid-suite (measured 2026-12-10: the fleet's
//     `npm view` drift check and the TypeScript language service). See classifyNpmChanges.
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
  utimesSync,
  writeFileSync,
} = fs;
const REPO_ROOT = realpathSync(resolve(import.meta.dir, ".."));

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

const TMP_ROOT = realpathWhereExists(tmpdir());

function isInside(child: string, root: string): boolean {
  const rel = relative(root, child);
  return rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel));
}

function containmentProblem(resolved: string, what: string): string | null {
  const real = realpathWhereExists(resolved);
  if (isInside(real, TMP_ROOT) || isInside(real, REPO_ROOT)) return null;
  return `refusing to create ${what}: its target resolves to ${real}, outside ${TMP_ROOT} and ${REPO_ROOT}`;
}

/** The symlink rule: resolve the target against the LINK's directory, realpath it, and refuse an
 * outside result. Exported so a test can prove the predicate without touching the host. */
export function linkTargetProblem(target: string, linkPath: string): string | null {
  const resolved = isAbsolute(target) ? target : resolve(dirname(resolve(linkPath)), target);
  return containmentProblem(resolved, `a link at ${linkPath}`);
}

/** The hard-link rule: the existing path (the inode being linked) must sit inside an allowed root.
 * linkSync/link resolve the EXISTING path against process.cwd(), never against the new link's
 * directory; only a SYMLINK's target is link-relative. Resolve cwd explicitly so a later reader
 * cannot mistake this for the symlink rule. */
export function hardLinkProblem(existingPath: string): string | null {
  return containmentProblem(resolve(existingPath), `a hard link to ${existingPath}`);
}

function sha256File(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

/** Size and byte identity of a host binary. Exported for the red/green tests. */
export function hostRuntimeProblem(path: string, expectedSha: string): string | null {
  const real = realpathSync(path);
  const size = statSync(real).size;
  if (size < 4096) return `${real} is under 4 KiB: a stub, not a real binary; restore it before running`;
  const sha = sha256File(real);
  if (sha !== expectedSha) return `${real} changed during the test run (sha256 ${sha}, expected ${expectedSha})`;
  return null;
}

interface FileSnapshot {
  path: string;
  present: boolean;
  mtimeMs: number | null;
  size: number | null;
}

function fileSnapshot(path: string): FileSnapshot {
  if (!existsSync(path)) return { path, present: false, mtimeMs: null, size: null };
  const info = statSync(path);
  return { path, present: true, mtimeMs: info.mtimeMs, size: info.size };
}

function fileProblem(before: FileSnapshot, after: FileSnapshot): string | null {
  // A path absent at load and still absent is UNCHANGED: a runner with no ~/.npm must not fail the
  // per-test check merely for lacking the tree.
  if (!before.present && !after.present) return null;
  if (!before.present && after.present)
    return `${after.path} appeared during the test run (mtime ${formatMtime(after.mtimeMs)})`;
  if (before.present && !after.present)
    return `${before.path} disappeared during the test run (no mtime: the path is gone)`;
  if (before.present && after.present && (before.mtimeMs !== after.mtimeMs || before.size !== after.size))
    return `${before.path} changed during the test run (mtime ${formatMtime(after.mtimeMs)})`;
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

/** `CI` set to a CONVENTIONAL true value. GitHub Actions sets CI=true; a local shell that exports
 * CI=false or CI= (a common default) means "not CI", and reading it as CI would make the local
 * warning arm unreachable on those hosts. Exported for the tests. */
export function ciMode(env: Record<string, string | undefined> = process.env): boolean {
  const raw = env.CI;
  if (raw === undefined) return false;
  const value = raw.trim().toLowerCase();
  return value !== "" && value !== "0" && value !== "false";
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
      if (problem !== null) throw new Error(problem);
      return symlinkSync.call(mod, target, path, type);
    };
  if (typeof symlink === "function")
    mod.symlink = (target: string, path: string, type: unknown, callback?: unknown) => {
      const problem = linkTargetProblem(target, path);
      if (problem !== null) throw new Error(problem);
      return symlink.call(mod, target, path, type, callback);
    };
  if (typeof linkSync === "function")
    mod.linkSync = (existingPath: string, newPath: string) => {
      const problem = hardLinkProblem(existingPath);
      if (problem !== null) throw new Error(problem);
      return linkSync.call(mod, existingPath, newPath);
    };
  if (typeof link === "function")
    mod.link = (existingPath: string, newPath: string, callback?: unknown) => {
      const problem = hardLinkProblem(existingPath);
      if (problem !== null) throw new Error(problem);
      return link.call(mod, existingPath, newPath, callback);
    };
  const promises = mod.promises;
  if (promises !== null && typeof promises === "object" && !promises[WATCHED]) {
    promises[WATCHED] = true;
    const promisesSymlink = promises.symlink;
    const promisesLink = promises.link;
    promises.symlink = (target: string, path: string, type?: unknown) => {
      const problem = linkTargetProblem(target, path);
      if (problem !== null) throw new Error(problem);
      return promisesSymlink.call(promises, target, path, type);
    };
    promises.link = (existingPath: string, newPath: string) => {
      const problem = hardLinkProblem(existingPath);
      if (problem !== null) throw new Error(problem);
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
/** `process.pid` is the SAME for every test file under --isolate (a fresh global object does not
 * change the process), so the first preload load writes this file and the rest read it. */
export function hostBaselinePath(pid: number): string {
  return join(tmpdir(), `opum-host-baseline-${pid}.json`);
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

/** A recycled pid must not inherit an older run's baseline: compare the process start instant the
 * file recorded with this process's own, with slack for uptime() granularity. */
function readHostBaseline(path: string, pidStartMs: number): BaselineFile | null {
  if (!existsSync(path)) return null;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as BaselineFile;
    if (typeof parsed.pidStartMs !== "number" || !Array.isArray(parsed.binaries)) return null;
    if (Math.abs(parsed.pidStartMs - pidStartMs) > 5000) return null;
    return parsed;
  } catch {
    return null;
  }
}

/** Atomic: a temp file in the same directory, then rename. Two files may race to write it; the
 * rename is atomic and the content is identical, so the last writer wins harmlessly. */
function writeHostBaseline(path: string, value: BaselineFile): void {
  const tmp = `${path}.${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(value), { flag: "wx" });
    renameSync(tmp, path);
  } catch {
    try {
      rmSync(tmp, { force: true });
    } catch {
      // best effort: a baseline that cannot be written only costs a re-hash in the next file
    }
  }
}

/** Stat the binaries at load, hash ONLY when this process has no reusable baseline, and fail when
 * a tuple has already changed since an earlier file of this same run. */
export function loadHostBaseline(whichPaths: string[], baselinePath: string): HostBaselineResult {
  const pidStartMs = Date.now() - Math.round(process.uptime() * 1000);
  const current = whichPaths.map((whichPath) => {
    const realPath = realpathSync(whichPath);
    const link = linkFields(whichPath);
    const file = statFields(realPath);
    if (file.size < 4096)
      throw new Error(`${realPath} is under 4 KiB: a stub, not a real binary; restore it before running`);
    return { whichPath, realPath, link, file };
  });

  const existing = readHostBaseline(baselinePath, pidStartMs);
  if (existing !== null) {
    for (const entry of existing.binaries) {
      const now = current.find((candidate) => candidate.whichPath === entry.whichPath);
      if (now === undefined) continue;
      const linkField = statFieldChanged(entry.link, now.link);
      if (linkField !== null) throw new Error(statFieldProblem(now.whichPath, entry.link, now.link, linkField));
      const fileField = statFieldChanged(entry.file, now.file);
      if (fileField !== null) throw new Error(statFieldProblem(now.realPath, entry.file, now.file, fileField));
    }
  }

  let hashedNow = false;
  const binaries: HostRuntimeSnapshot[] = current.map((candidate) => {
    const entry = existing?.binaries.find((known) => known.whichPath === candidate.whichPath);
    if (entry !== undefined) return { ...candidate, sha: entry.sha };
    hashedNow = true;
    return { ...candidate, sha: sha256File(candidate.realPath) };
  });
  if (existing === null || hashedNow) writeHostBaseline(baselinePath, { pidStartMs, binaries });
  return { binaries, hashedNow };
}

const hostBinaries: HostRuntimeSnapshot[] = CHECK_HOST_RUNTIME
  ? loadHostBaseline(
      ["node", "bun"].map((name) => Bun.which(name)).filter((path): path is string => path !== null),
      hostBaselinePath(process.pid),
    ).binaries
  : [];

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
  const result = Bun.spawnSync({ cmd: ["/usr/bin/find", root, "-newer", marker, "-print"] });
  if (result.exitCode !== 0)
    return [`could not check ${root} for entries newer than ${marker}: ${result.stderr.toString().trim()}`];
  return result.stdout
    .toString()
    .split("\n")
    .filter((path) => path !== "")
    .map((path) => `${path} is newer than the suite-start marker ${marker} (mtime ${mtimeOf(path)})`);
}

/** The spawn-free arm. lstat semantics like `find` (a symlink is not followed and not descended),
 * and the root is tested too, as `find` tests its starting point. An unreadable directory is a
 * problem, never silence. */
function npmTreeNewerProblemsReadDir(root: string, marker: string): string[] {
  if (!existsSync(root)) return [];
  const markerMs = statSync(marker).mtimeMs;
  const problems: string[] = [];
  try {
    const rootInfo = lstatSync(root);
    if (rootInfo.mtimeMs > markerMs)
      problems.push(`${root} is newer than the suite-start marker ${marker} (mtime ${formatMtime(rootInfo.mtimeMs)})`);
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
        continue; // vanished between readdir and lstat: the parent's mtime already moved
      }
      if (info.mtimeMs > markerMs)
        problems.push(`${path} is newer than the suite-start marker ${marker} (mtime ${formatMtime(info.mtimeMs)})`);
      if (entry.isDirectory() && !entry.isSymbolicLink()) pending.push(path);
    }
  }
  return problems;
}

// The suite-start marker lives in its own temp dir, removed by the same afterAll that reads it.
// Setting its mtime explicitly makes "newer than the suite started" mean the marker's own instant.
const markerDir = mkdtempSync(join(tmpdir(), "octx870-suite-marker-"));
const markerFile = join(markerDir, "start");
writeFileSync(markerFile, "", { flag: "wx" });
utimesSync(markerFile, new Date(), new Date());

/** Incremented by the global afterEach below. A test asserts it advanced for a PREVIOUS test, so
 * a preload whose hook silently failed to register goes red instead of passing unnoticed. */
export const preloadState = { afterEachRuns: 0 };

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
  if (fatal.length > 0) throw new Error(fatal.join("\n"));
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
  if (!npmRootPresentAtLoad) {
    if (existsSync(npmRoot)) npmChanges.push(`${npmRoot} appeared during the test run (mtime ${mtimeOf(npmRoot)})`);
  } else if (!existsSync(npmRoot)) {
    npmChanges.push(`${npmRoot} disappeared during the test run (no mtime: the path is gone)`);
  } else {
    npmChanges.push(...npmTreeNewerProblems(npmRoot, markerFile, npmWalker(CI_MODE)));
  }
  const verdict = classifyNpmChanges(npmChanges, CI_MODE);
  if (verdict.warnings.length > 0) console.warn(formatNpmWarnings(verdict.warnings)!);
  rmSync(markerDir, { recursive: true, force: true });
  if (verdict.fatal.length > 0) throw new Error(verdict.fatal.join("\n"));
}, 60_000);
