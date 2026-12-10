// OCTX-870 (opum-doc ruling; fleet finding 3). A global test preload with three jobs:
//
//  1. Refuse every IN-PROCESS symlink or hard link whose target sits outside realpath(os.tmpdir())
//     or the repository root. On 2026-12-10 a fixture created `bin/node -> <host node>` and a
//     later write went THROUGH the link, overwriting the host's node. A spawned `ln -s` still
//     bypasses this (a child has its own module registry), which is why the host-runtime guard
//     below exists as the backstop.
//  2. Refuse to start when the host node or bun is under 4 KiB (a stub left by an earlier
//     incident), and re-check both after EVERY test (stat first, re-hash on any change), naming the
//     path on a mismatch.
//  3. Watch ~/.npmrc and ~/.npm across every test. ~/.npm is compared by a RECURSIVE listing
//     digest, so a write under ~/.npm/_cacache is caught, not just a top-level mtime. The real
//     paths are only ever READ here; the red/green tests use fake fixtures through the exported
//     helpers.
//
// Loaded by bunfig.toml's [test] preload list, before any test module, so the wrapped functions
// are in place by the time a test file destructures them from node:fs.

import { afterEach } from "bun:test";
import { createHash } from "node:crypto";
import {
  existsSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  statSync,
} from "node:fs";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

const require = createRequire(import.meta.url);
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

/** The hard-link rule: the existing path (the inode being linked) must sit inside an allowed root. */
export function hardLinkProblem(existingPath: string): string | null {
  return containmentProblem(existingPath, `a hard link to ${existingPath}`);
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

export interface TreeSnapshot {
  path: string;
  present: boolean;
  digest: string | null;
}

/** A recursive LISTING digest: every entry's relative path and type, plus link targets. The
 * instruction allows a stat/mtime walk OR a listing digest; a listing digest avoids an lstat per
 * file, which matters because a real ~/.npm can hold tens of thousands of entries. */
export function treeSnapshot(root: string): TreeSnapshot {
  if (!existsSync(root)) return { path: root, present: false, digest: null };
  const hash = createHash("sha256");
  const walk = (dir: string) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch (error) {
      hash.update(`!${dir}:${(error as { code?: string }).code ?? "error"}\0`);
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const full = join(dir, entry.name);
      const kind = entry.isDirectory() ? "d" : entry.isSymbolicLink() ? "l" : entry.isFile() ? "f" : "o";
      hash.update(`${relative(root, full)}\0${kind}\0`);
      if (entry.isDirectory()) walk(full);
      else if (entry.isSymbolicLink()) {
        try {
          hash.update(`->${readlinkSync(full)}\0`);
        } catch {
          hash.update("->?\0");
        }
      }
    }
  };
  walk(root);
  return { path: root, present: true, digest: hash.digest("hex") };
}

export function treeProblem(before: TreeSnapshot, after: TreeSnapshot): string | null {
  if (!before.present && after.present) return `${after.path} appeared during the test run`;
  if (before.present && !after.present) return `${before.path} disappeared during the test run`;
  if (before.present && after.present && before.digest !== after.digest)
    return `${before.path} changed during the test run`;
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
  if (!before.present && after.present) return `${after.path} appeared during the test run`;
  if (before.present && !after.present) return `${before.path} disappeared during the test run`;
  if (before.present && after.present && (before.mtimeMs !== after.mtimeMs || before.size !== after.size))
    return `${before.path} changed during the test run`;
  return null;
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
  mod.symlinkSync = function (target: string, path: string, type?: unknown) {
    const problem = linkTargetProblem(target, path);
    if (problem !== null) throw new Error(problem);
    return symlinkSync.call(mod, target, path, type);
  };
  mod.symlink = function (target: string, path: string, type: unknown, callback?: unknown) {
    const problem = linkTargetProblem(target, path);
    if (problem !== null) throw new Error(problem);
    return symlink.call(mod, target, path, type, callback);
  };
  mod.linkSync = function (existingPath: string, newPath: string) {
    const problem = hardLinkProblem(existingPath);
    if (problem !== null) throw new Error(problem);
    return linkSync.call(mod, existingPath, newPath);
  };
  mod.link = function (existingPath: string, newPath: string, callback?: unknown) {
    const problem = hardLinkProblem(existingPath);
    if (problem !== null) throw new Error(problem);
    return link.call(mod, existingPath, newPath, callback);
  };
  const promises = mod.promises;
  if (promises !== null && typeof promises === "object" && !promises[WATCHED]) {
    promises[WATCHED] = true;
    const promisesSymlink = promises.symlink;
    const promisesLink = promises.link;
    promises.symlink = function (target: string, path: string, type?: unknown) {
      const problem = linkTargetProblem(target, path);
      if (problem !== null) throw new Error(problem);
      return promisesSymlink.call(promises, target, path, type);
    };
    promises.link = function (existingPath: string, newPath: string) {
      const problem = hardLinkProblem(existingPath);
      if (problem !== null) throw new Error(problem);
      return promisesLink.call(promises, existingPath, newPath);
    };
  }
}

// Both Node's module views, so a test's `import { symlinkSync } from "node:fs"` and
// `from "fs"` destructure the wrapper. This must run before any test module is loaded; a
// preload does.
installLinkGuard(require("node:fs"));
installLinkGuard(require("fs"));

// ── job 2: the host runtime must be a real binary, before and after every test ─────────────────
const hostBinaries = ["node", "bun"]
  .map((name) => Bun.which(name))
  .filter((path): path is string => path !== null)
  .map((path) => {
    const real = realpathSync(path);
    const info = statSync(real);
    if (info.size < 4096)
      throw new Error(`${real} is under 4 KiB: a stub, not a real binary; restore it before running`);
    return { path: real, size: info.size, mtimeMs: info.mtimeMs, sha: sha256File(real) };
  });

// ── job 3: the home npm state, read-only, plus the whole ~/.npm tree ───────────────────────────
const home = homedir();
const npmrcPath = join(home, ".npmrc");
const npmRoot = join(home, ".npm");
const npmrcAtLoad = fileSnapshot(npmrcPath);
const npmRootAtLoad = treeSnapshot(npmRoot);

afterEach(() => {
  const problems: string[] = [];
  for (const binary of hostBinaries) {
    // Stat-gated re-hash: hashing a ~100 MB binary after every test would dominate the suite, but
    // a write through a fixture link changes size or mtime, so only then do we read the bytes.
    const info = statSync(binary.path);
    if (info.size !== binary.size || info.mtimeMs !== binary.mtimeMs) {
      const problem = hostRuntimeProblem(binary.path, binary.sha);
      if (problem !== null) problems.push(problem);
    }
  }
  const npmrc = fileProblem(npmrcAtLoad, fileSnapshot(npmrcPath));
  if (npmrc !== null) problems.push(npmrc);
  const npm = treeProblem(npmRootAtLoad, treeSnapshot(npmRoot));
  if (npm !== null) problems.push(npm);
  if (problems.length > 0) throw new Error(problems.join("\n"));
});
