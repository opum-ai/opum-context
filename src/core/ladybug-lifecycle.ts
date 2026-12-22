/**
 * Repository-local, content-addressed lifecycle for ladybug-projection/1.
 *
 * A writer owns one explicit lock, builds only in an isolated staging
 * directory, closes/reopens the native database for verification, writes the
 * control manifest last, and publishes with one atomic directory rename.
 */

import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  createReadStream,
  type Dirent,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  type Stats,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { hostname } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { BacklogAdapter } from "../adapters/backlog";
import { dataPath } from "../adapters/data-directory";
import { taskReadFingerprint, taskReadFromFingerprint } from "../adapters/tracker";
import { LoreError, type WarningCollector } from "../errors";
import {
  EXPECTED_LADYBUG_STORAGE_VERSION,
  EXPECTED_LADYBUG_VERSION,
  type LadybugDatabaseVerification,
  type LadybugNativeDriver,
  type LadybugNativeLoader,
  loadLadybugNativeDriver,
} from "./ladybug-native";
import {
  canonicalJson,
  digest,
  LADYBUG_CACHE_REL_ROOT,
  LADYBUG_CONTROL_FILENAME,
  LADYBUG_DATABASE_FILENAME,
  LADYBUG_INDEX_FORMAT,
  type LadybugProjectionFreshness,
  type LadybugProjectionSource,
  loadLadybugProjectionSource,
} from "./ladybug-source";
import { PROJECTION_SCHEMA_VERSION } from "./projection";

const CURRENT_PROCESS_START_IDENTITY = `pid:${process.pid}:started:${Math.floor(
  Date.now() - process.uptime() * 1_000,
)}`;

export type LadybugProjectionClassification = "locked" | "unsupported" | "corrupt" | "rebuildable" | "reusable";

export type LadybugProjectionOutcome = "reused" | "built" | "unavailable";

export interface LadybugControlManifest {
  readonly indexFormatVersion: string;
  readonly projectionSchemaVersion: string;
  readonly normalizationVersion: string;
  readonly loreVersion: string;
  readonly exporterName: string;
  readonly exporterVersion: string;
  readonly ladybugVersion: string;
  readonly ladybugStorageVersion: string;
  readonly repositoryScopeKey: string;
  readonly snapshotKey: string;
  readonly bundleId: string;
  readonly okfVersion: string;
  readonly docsRoot: string;
  readonly gitCommit: string | null;
  readonly exportDigest: string;
  readonly taskSnapshotDigest: string;
  readonly sourceFingerprint: string;
  readonly inputFingerprint: string;
  readonly taskRead: string;
  readonly warnings: readonly string[];
  readonly warningsComplete: boolean;
  readonly sourceRecordsDigest: string;
  readonly recordKeysDigest: string;
  readonly recordCount: number;
  readonly counts: {
    readonly concepts: number;
    readonly tasks: number;
    readonly authoredEdges: number;
  };
  readonly database: {
    readonly file: typeof LADYBUG_DATABASE_FILENAME;
    readonly byteLength: number;
    readonly digest: string;
  };
  readonly completed: true;
}

export interface LadybugProjectionGeneration {
  readonly root: string;
  readonly generationPath: string;
  readonly databasePath: string;
  readonly controlPath: string;
  readonly control: LadybugControlManifest;
  readonly verification: LadybugDatabaseVerification;
}

export interface LadybugProjectionLifecycleResult {
  /** The ordered state observed before any permitted recovery/build. */
  readonly classification: LadybugProjectionClassification;
  readonly outcome: LadybugProjectionOutcome;
  readonly source: LadybugProjectionSource;
  readonly generation?: LadybugProjectionGeneration;
  readonly reason?: string;
}

export interface LadybugLifecycleHooks {
  /** Test seam for a crash after the database is closed but before index.json. */
  readonly afterDatabaseClose?: (stagingPath: string) => void | Promise<void>;
  /** Test seam for a crash after index.json but before publication. */
  readonly afterControlManifest?: (stagingPath: string) => void | Promise<void>;
  /** Test seam for a crash after atomic publication is complete and immutable. */
  readonly afterPublication?: (generationPath: string) => void | Promise<void>;
  /** Test seam for a crash after reconciliation completes but before writer ownership is released. */
  readonly beforeLockRelease?: () => void | Promise<void>;
}

export interface ReconcileLadybugProjectionOptions {
  readonly root: string;
  /** Repository-relative cache root; defaults to the frozen single-repository M6 path. */
  readonly cacheRelRoot?: string;
  /** Remove every non-current immutable generation after successful reconciliation. */
  readonly retainOnlyCurrent?: boolean;
  readonly adapter?: BacklogAdapter;
  readonly resolveGitCommit?: (root: string) => string | null;
  readonly warnings?: WarningCollector;
  readonly loadSource?: () => Promise<LadybugProjectionSource>;
  /** Cheap exact-input probe used before the full Markdown/export source loader. */
  readonly loadFreshness?: () => Promise<LadybugProjectionFreshness>;
  /** Injectable lazy native boundary; never invoked before supported control-manifest preflight. */
  readonly loadNativeDriver?: LadybugNativeLoader;
  readonly hooks?: LadybugLifecycleHooks;
}

interface WriterLockRecord {
  readonly ownerToken: string;
  readonly pid: number;
  readonly processStartIdentity: string | null;
  readonly hostname: string;
  readonly acquiredAt: string;
}

interface OwnedWriterLock {
  readonly path: string;
  readonly record: WriterLockRecord;
}

interface GenerationInspection {
  readonly classification: LadybugProjectionClassification;
  readonly generation?: LadybugProjectionGeneration;
  readonly reason?: string;
}

class NativeDriverLoadFailure {
  constructor(readonly cause: unknown) {}
}

/**
 * Reuse or safely construct the exact generation for the current repository
 * source. Unsupported and actively locked states are non-destructive and return
 * `unavailable`; callers retain the existing in-memory fallback.
 */
export async function reconcileLadybugProjection(
  options: ReconcileLadybugProjectionOptions,
): Promise<LadybugProjectionLifecycleResult> {
  const root = canonicalRepositoryRoot(options.root);
  const cacheRelRoot = validateCacheRelRoot(dataPath(root, options.cacheRelRoot ?? LADYBUG_CACHE_REL_ROOT));
  const loadNative = onceNativeDriver(options.loadNativeDriver ?? loadLadybugNativeDriver);
  const loadSource =
    options.loadSource ??
    (() =>
      loadLadybugProjectionSource({
        root,
        ladybugVersion: EXPECTED_LADYBUG_VERSION,
        ladybugStorageVersion: EXPECTED_LADYBUG_STORAGE_VERSION,
        adapter: options.adapter,
        resolveGitCommit: options.resolveGitCommit,
        warnings: options.warnings,
      }));
  const cacheRoot = join(root, cacheRelRoot);
  assertExistingCacheLayoutSafe(root, cacheRoot, cacheRelRoot);
  const lockState = inspectWriterLock(cacheRoot);
  if (options.loadFreshness !== undefined && hasPotentialGeneration(cacheRoot)) {
    const freshness = await options.loadFreshness();
    const fast = await inspectFreshGeneration(cacheRoot, freshness.inputFingerprint, loadNative);
    if (fast.classification === "reusable" && fast.generation !== undefined) {
      const source = sourceFromControl(fast.generation.control);
      return {
        classification: lockState === "active" ? "locked" : "reusable",
        outcome: "reused",
        source,
        generation: fast.generation,
        ...(lockState === "active"
          ? { reason: "another live writer owns writer.lock; the exact verified generation remains reusable" }
          : {}),
      };
    }
  }

  let source = await loadSource();
  assertNativeVersion(source);
  if (lockState === "active") {
    const inspection = await inspectGeneration(cacheRoot, source, loadNative);
    if (inspection.classification === "reusable" && inspection.generation !== undefined) {
      return {
        classification: "locked",
        outcome: "reused",
        source,
        generation: inspection.generation,
        reason: "another live writer owns writer.lock; the exact verified generation remains reusable",
      };
    }
    return {
      classification: "locked",
      outcome: "unavailable",
      source,
      reason: "another live writer owns writer.lock or stale ownership cannot be proved safely",
    };
  }

  let inspection = await inspectGeneration(cacheRoot, source, loadNative);
  const initialClassification = inspection.classification;
  if (lockState === "none" && inspection.classification === "reusable" && inspection.generation !== undefined) {
    if (options.retainOnlyCurrent === true) {
      ensureCacheLayout(root, cacheRoot, cacheRelRoot);
      const cleanupLock = acquireWriterLock(cacheRoot);
      if (cleanupLock === null) {
        return {
          classification: "locked",
          outcome: "unavailable",
          source,
          reason: "current-only cleanup could not acquire writer ownership",
        };
      }
      try {
        pruneOtherGenerations(cacheRoot, source.generationKey);
      } finally {
        releaseWriterLock(cleanupLock);
      }
    }
    return { classification: "reusable", outcome: "reused", source, generation: inspection.generation };
  }
  if (inspection.classification === "unsupported") {
    return {
      classification: "unsupported",
      outcome: "unavailable",
      source,
      reason: inspection.reason,
    };
  }
  if (inspection.classification === "locked") {
    return {
      classification: "locked",
      outcome: "unavailable",
      source,
      reason: inspection.reason,
    };
  }

  ensureCacheLayout(root, cacheRoot, cacheRelRoot);
  const ownedLock = acquireWriterLock(cacheRoot);
  if (ownedLock === null) {
    inspection = await inspectGeneration(cacheRoot, source, loadNative);
    if (inspection.classification === "reusable" && inspection.generation !== undefined) {
      return {
        classification: "locked",
        outcome: "reused",
        source,
        generation: inspection.generation,
        reason: "another writer published the exact generation while ownership was contested",
      };
    }
    return {
      classification: "locked",
      outcome: "unavailable",
      source,
      reason: "writer ownership could not be acquired safely",
    };
  }

  try {
    cleanupAbandonedStaging(cacheRoot);
    for (let attempt = 0; attempt < 2; attempt++) {
      assertNativeVersion(source);
      inspection = await inspectGeneration(cacheRoot, source, loadNative);
      if (inspection.classification === "reusable" && inspection.generation !== undefined) {
        if (options.retainOnlyCurrent === true) pruneOtherGenerations(cacheRoot, source.generationKey);
        return {
          classification: initialClassification,
          outcome: "reused",
          source,
          generation: inspection.generation,
        };
      }
      if (inspection.classification === "unsupported") {
        return {
          classification: "unsupported",
          outcome: "unavailable",
          source,
          reason: inspection.reason,
        };
      }
      if (inspection.classification === "locked") {
        return {
          classification: "locked",
          outcome: "unavailable",
          source,
          reason: inspection.reason,
        };
      }
      if (inspection.classification === "corrupt") {
        quarantineGeneration(cacheRoot, source, ownedLock.record.ownerToken);
      } else if (inspection.classification === "rebuildable") {
        retireRebuildableGeneration(cacheRoot, source, ownedLock.record.ownerToken);
      }

      const stagingPath = join(cacheRoot, `.building-${ownedLock.record.ownerToken}-${attempt}`);
      assertContained(cacheRoot, stagingPath);
      mkdirSync(stagingPath, { mode: 0o700 });
      const databasePath = join(stagingPath, LADYBUG_DATABASE_FILENAME);
      const native = await loadNative();
      Bun.gc(true);
      await native.buildLadybugDatabase(databasePath, source);
      await options.hooks?.afterDatabaseClose?.(stagingPath);
      const verification = await native.verifyLadybugDatabase(databasePath, source);
      const database = await hashFile(databasePath);
      const control = controlManifest(source, database.byteLength, database.digest);
      const controlPath = join(stagingPath, LADYBUG_CONTROL_FILENAME);
      writeControlManifestLast(controlPath, control);
      await options.hooks?.afterControlManifest?.(stagingPath);

      const finalFreshness = await options.loadFreshness?.();
      const finalSource =
        finalFreshness === undefined || finalFreshness.inputFingerprint !== source.inputFingerprint
          ? await loadSource()
          : source;
      assertNativeVersion(finalSource);
      if (finalSource.sourceFingerprint !== source.sourceFingerprint) {
        removeContained(cacheRoot, stagingPath);
        source = finalSource;
        continue;
      }

      const generationPath = generationPathFor(cacheRoot, source);
      assertContained(cacheRoot, generationPath);
      if (existsSync(generationPath)) {
        removeContained(cacheRoot, stagingPath);
        const existing = await inspectGeneration(cacheRoot, source, loadNative);
        if (existing.classification === "reusable" && existing.generation !== undefined) {
          if (options.retainOnlyCurrent === true) pruneOtherGenerations(cacheRoot, source.generationKey);
          return {
            classification: initialClassification,
            outcome: "reused",
            source,
            generation: existing.generation,
          };
        }
        throw lifecycleError("the content-addressed generation appeared but did not verify");
      }
      chmodSync(databasePath, 0o444);
      renameSync(stagingPath, generationPath);
      // The DIRECTORY stays writable by its owner (DEC-281 (a3)). Immutability is
      // the files' property: the database is 0444 and the manifest 0400. A 0555
      // directory makes an ordinary `rm -rf` and `git worktree remove` fail, and the
      // harness removes its own isolation worktrees without ever calling
      // `lore cache clear`, so any lore run in a worktree must leave it deletable.
      // The write bit on this directory is therefore NOT evidence of corruption; the
      // inspector checks the files instead, and the file set against the manifest.
      chmodSync(generationPath, 0o755);
      await options.hooks?.afterPublication?.(generationPath);
      fsyncDirectory(join(cacheRoot, "generations"));
      if (options.retainOnlyCurrent === true) pruneOtherGenerations(cacheRoot, source.generationKey);
      return {
        classification: initialClassification,
        outcome: "built",
        source,
        generation: {
          root: cacheRoot,
          generationPath,
          databasePath: join(generationPath, LADYBUG_DATABASE_FILENAME),
          controlPath: join(generationPath, LADYBUG_CONTROL_FILENAME),
          control,
          verification,
        },
      };
    }
    return {
      classification: "rebuildable",
      outcome: "unavailable",
      source,
      reason: "repository inputs changed during both isolated build attempts",
    };
  } finally {
    try {
      await options.hooks?.beforeLockRelease?.();
    } finally {
      releaseWriterLock(ownedLock);
    }
  }
}

/**
 * Explicitly dispose every derived Ladybug artifact while holding the same
 * writer ownership boundary. Repository sources are never removed.
 */
export function disposeLadybugProjection(rootInput: string): boolean {
  const root = canonicalRepositoryRoot(rootInput);
  const cacheRelRoot = dataPath(root, LADYBUG_CACHE_REL_ROOT);
  const cacheRoot = join(root, cacheRelRoot);
  if (!existsSync(cacheRoot)) return false;
  ensureCacheLayout(root, cacheRoot, cacheRelRoot);
  const lock = acquireWriterLock(cacheRoot);
  if (lock === null) {
    throw new LoreError(
      "conflict",
      "cannot dispose the Ladybug projection while another writer owns writer.lock",
      "retry after the active writer exits",
    );
  }
  try {
    for (const entry of readdirSync(cacheRoot, { withFileTypes: true })) {
      if (entry.name === "writer.lock") continue;
      const target = join(cacheRoot, entry.name);
      assertContained(cacheRoot, target);
      removeContained(cacheRoot, target);
    }
    return true;
  } finally {
    releaseWriterLock(lock);
  }
}

export interface ClearCheckoutCacheResult {
  readonly action: "cleared" | "absent";
  /** The canonical `.lore/cache` path that was (or would have been) removed. */
  readonly path: string;
  /** Why there was nothing to clear, when that is not simply "the cache does not exist". */
  readonly reason?: string;
}

/**
 * The filesystem calls `clearCheckoutCache` makes, split by phase so a test can inject an errno into
 * each (DEC-208 (a2)). Production passes none and gets the real calls.
 */
export interface ClearCheckoutCacheFs {
  readonly realpath?: (path: string) => string;
  readonly stat?: (path: string) => Stats;
  /** Used for the resolution lstats and for the post-removal existence check. */
  readonly lstat?: (path: string) => Stats;
  /** The three calls inside the thaw-and-delete path, injectable one at a time. */
  readonly chmod?: (path: string, mode: number) => void;
  readonly readdir?: (path: string) => readonly Dirent[];
  readonly rm?: (path: string, options: { recursive: boolean; force: boolean }) => void;
}

/**
 * DEC-208 (a3): after the first walk, a cache that still exists is re-walked this many times before
 * the clear is reported `denied`. The caller owns any further retry.
 */
const CLEAR_REWALKS = 3;

/**
 * Owner-invoked removal of one checkout's whole `.lore/cache` (LCLI-740, DEC-208). A generation
 * published before DEC-281 (a3) is sealed 0555/0444 (ADR-0018), and a mixed-version checkout can
 * still hold one, so an outside recursive delete cannot remove it; this
 * thaws and deletes through the same {@link removeContained} path the lifecycle uses. A generation
 * published by (a3) or later has an owner-writable directory and needs no thaw, and this still
 * clears it. `pathInput`
 * names the checkout, or its `.lore/cache` directly, and need not be a git worktree: a failed
 * `git worktree remove` strands a directory with no `.git` holding only this cache. It takes no
 * writer lock and creates nothing, and it touches only `<checkout>/.lore/cache`, which is always the
 * fixed join under the realpath'd checkout. A symlinked `.lore` or `cache`, or a non-directory
 * `cache`, is refused by the lstat loop below before anything is removed; a stray non-directory
 * `.lore` is `absent` (DEC-208 (a3) Q2).
 *
 * Nothing reaches exit 1 (DEC-208 (a1), (a2)). RESOLUTION (realpath, stat, lstat): a permission or
 * busy errno is `denied` (4); any other unclassified errno is `not_found` (3) naming the errno.
 * REMOVAL (chmod, readdir, rm, and the lstats inside the walk and after it): an ENOENT ends that walk;
 * the cache is walked again, up to {@link CLEAR_REWALKS} re-walks; any other errno is `denied` (4)
 * naming the errno. A symlinked `.lore` is refused (4) in every case. A failed clear can leave
 * generations thawed (0700) and partly deleted; rerun it to finish.
 */
export function clearCheckoutCache(pathInput: string, fs: ClearCheckoutCacheFs = {}): ClearCheckoutCacheResult {
  const lstat = fs.lstat ?? lstatSync;
  const ops: RemovalOps = {
    lstat,
    chmod: fs.chmod ?? REAL_REMOVAL_OPS.chmod,
    readdir: fs.readdir ?? REAL_REMOVAL_OPS.readdir,
    rm: fs.rm ?? REAL_REMOVAL_OPS.rm,
  };
  const resolved = resolve(pathInput);
  const parts = resolved.split(sep);
  // The cache lives under whichever data directory the checkout has (OCTX-833): `.lore/cache` for a
  // legacy-only checkout, `.opum/context/cache` otherwise. A path naming either is a cache path.
  const namesLegacyCache = parts.at(-1) === "cache" && parts.at(-2) === ".lore";
  const namesNewCache = parts.at(-1) === "cache" && parts.at(-2) === "context" && parts.at(-3) === ".opum";
  const checkout = namesLegacyCache
    ? resolve(resolved, "..", "..")
    : namesNewCache
      ? resolve(resolved, "..", "..", "..")
      : resolved;
  const root = canonicalCheckoutRoot(checkout, fs);
  let loreDir: string;
  try {
    loreDir = join(root, dataPath(root, ".lore"));
  } catch (cause) {
    // OCTX-833: resolving the data directory probes the checkout first, so an unsearchable
    // checkout fails here rather than at the lstat below. DEC-208 owns the classification: this
    // is the command's `denied` (exit 4), never an uncaught errno.
    throw resolutionError(cause, root);
  }
  const cacheDir = join(loreDir, "cache");
  const parentDirs = dirname(loreDir) === root ? [] : [dirname(loreDir)];
  for (const dir of [...parentDirs, loreDir, cacheDir]) {
    let stat: Stats;
    try {
      stat = lstat(dir);
    } catch (cause) {
      if (isErrno(cause, "ENOENT")) return { action: "absent", path: cacheDir };
      throw resolutionError(cause, dir);
    }
    if ((dir === loreDir || parentDirs.includes(dir)) && !stat.isSymbolicLink() && !stat.isDirectory()) {
      // DEC-208 (a3) Q2: a stray non-directory `.lore` under a usable checkout directory means there
      // is no cache, so the postcondition holds and nothing was refused: exit 0, absent, with the reason.
      return {
        action: "absent",
        path: cacheDir,
        reason: `${loreDir} is not a directory, so there is no cache to clear`,
      };
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new LoreError(
        "denied",
        `refusing to clear ${dir}: it is ${stat.isSymbolicLink() ? "a symlink" : "not a directory"}`,
        `only a real <checkout>/${dataPath(root, ".lore/cache")} directory is cleared`,
        { path: dir },
      );
    }
  }
  for (let walk = 0; ; walk++) {
    try {
      removeContained(loreDir, cacheDir, ops);
    } catch (cause) {
      // An entry that vanished mid-walk is already gone: the existence check below decides whether
      // the walk finished the job. Any other errno ends the clear now.
      if (!isErrno(cause, "ENOENT")) throw removalError(cause, cacheDir);
    }
    // removeContained also returns quietly when an entry vanished mid-thaw, so "returned" is not
    // "removed": success is the postcondition, reported only once the cache directory itself is gone.
    let gone: boolean;
    try {
      gone = cacheIsGone(cacheDir, lstat);
    } catch (cause) {
      throw removalError(cause, cacheDir);
    }
    if (gone) return { action: "cleared", path: cacheDir };
    if (walk >= CLEAR_REWALKS) throw stillBeingWritten(cacheDir);
  }
}

/** The cache survived the first walk and every re-walk: something is still writing it. Exit 4, caller retries. */
function stillBeingWritten(cacheDir: string): LoreError {
  return new LoreError(
    "denied",
    `cannot clear ${cacheDir}: ENOENT: entries kept vanishing across ${1 + CLEAR_REWALKS} walks and the cache still exists; it is still being written (a concurrent lore build?)`,
    "wait for the writer to finish, then rerun; the caller owns the retry",
    { path: cacheDir },
  );
}

function cacheIsGone(cacheDir: string, lstat: (path: string) => Stats): boolean {
  try {
    lstat(cacheDir);
    return false;
  } catch (cause) {
    if (isErrno(cause, "ENOENT")) return true;
    throw cause;
  }
}

/**
 * Resolve the named checkout for `cache clear` (DEC-208 (a1), (a2)). A missing path or one that is
 * not a directory is `not_found` (3); a permission failure, such as EACCES on an ancestor, is
 * `denied` (4). A directory with no `.lore/cache` is not an error here: the caller reports `absent`
 * so the command stays idempotent.
 */
function canonicalCheckoutRoot(checkout: string, fs: ClearCheckoutCacheFs): string {
  let real: string;
  try {
    real = (fs.realpath ?? realpathSync)(checkout);
  } catch (cause) {
    if (isErrno(cause, "ENOTDIR")) throw notADirectory(checkout);
    throw resolutionError(cause, checkout);
  }
  let stat: Stats;
  try {
    stat = (fs.stat ?? statSync)(real);
  } catch (cause) {
    throw resolutionError(cause, real);
  }
  if (!stat.isDirectory()) throw notADirectory(real);
  return real;
}

function notADirectory(path: string): LoreError {
  const cacheRel = dataPath(path, ".lore/cache");
  return new LoreError(
    "not_found",
    `${path} is not a directory, so it has no ${cacheRel} to clear`,
    `name a checkout directory (or its ${cacheRel})`,
    { path },
  );
}

const PERMISSION_ERRNOS = ["EACCES", "EPERM", "EBUSY"] as const;

function errnoName(cause: unknown): string {
  return isObject(cause) && typeof cause.code === "string" ? cause.code : "an unknown error";
}

/** RESOLUTION phase (realpath, stat, lstat): permission/busy is `denied`, anything else `not_found`, errno named. */
function resolutionError(cause: unknown, path: string): LoreError {
  if (PERMISSION_ERRNOS.some((code) => isErrno(cause, code))) {
    return new LoreError(
      "denied",
      `cannot clear ${path}: ${errnoName(cause)}: ${errorMessage(cause)}`,
      "check the checkout's permissions and that no process holds the cache open, then retry",
      { path },
    );
  }
  return new LoreError(
    "not_found",
    `cannot resolve ${path}: ${errnoName(cause)}: ${errorMessage(cause)}`,
    "name an existing checkout directory",
    { path },
  );
}

/** REMOVAL phase (chmod, readdir, rm): every errno is `denied`, errno named; generations may be left thawed. */
function removalError(cause: unknown, path: string): LoreError {
  return new LoreError(
    "denied",
    `cannot clear ${path}: ${errnoName(cause)}: ${errorMessage(cause)}`,
    "generations may be left thawed and partly deleted; fix the cause (permissions, or a lore build still writing the cache) and rerun",
    { path },
  );
}

function hasPotentialGeneration(cacheRoot: string): boolean {
  const generationsRoot = join(cacheRoot, "generations");
  if (!existsSync(generationsRoot)) return false;
  return readdirSync(generationsRoot, { withFileTypes: true }).some(
    (entry) => entry.isDirectory() && !entry.isSymbolicLink() && /^[0-9a-f]{64}$/.test(entry.name),
  );
}

async function inspectFreshGeneration(
  cacheRoot: string,
  inputFingerprint: string,
  loadNative: LadybugNativeLoader,
): Promise<GenerationInspection> {
  const generationsRoot = join(cacheRoot, "generations");
  if (!existsSync(generationsRoot)) return { classification: "rebuildable", reason: "no generation exists" };
  for (const entry of readdirSync(generationsRoot, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name),
  )) {
    if (!entry.isDirectory() || entry.isSymbolicLink() || !/^[0-9a-f]{64}$/.test(entry.name)) continue;
    const generationPath = join(generationsRoot, entry.name);
    const controlPath = join(generationPath, LADYBUG_CONTROL_FILENAME);
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(controlPath, "utf8"));
    } catch {
      continue;
    }
    if (!isObject(parsed) || parsed.inputFingerprint !== inputFingerprint || parsed.warningsComplete !== true) continue;
    if (!isControlManifest(parsed)) return { classification: "corrupt", reason: "control manifest is incomplete" };
    const control = parsed;
    if (
      control.indexFormatVersion !== LADYBUG_INDEX_FORMAT ||
      // The CONSTANT, never a literal (LCLI-476). This read `"1.0"` while the emitter read a
      // constant, so the first schema bump made every cached generation permanently incompatible:
      // the fast path missed on every reconcile, silently reloading the whole source and losing the
      // cache with no error anywhere. Requiring the CURRENT version is right -- a generation is a
      // cache, and serving an older-shaped one would hand back records missing fields the caller
      // now expects. Rebuilding is correct and cheap; what was wrong was never noticing.
      control.projectionSchemaVersion !== PROJECTION_SCHEMA_VERSION ||
      control.ladybugVersion !== EXPECTED_LADYBUG_VERSION ||
      control.ladybugStorageVersion !== EXPECTED_LADYBUG_STORAGE_VERSION
    ) {
      return { classification: "rebuildable", reason: "generation compatibility changed" };
    }
    if (entry.name !== control.sourceFingerprint.replace(/^sha256:/, "")) {
      return { classification: "corrupt", reason: "generation path differs from source identity" };
    }
    const databasePath = join(generationPath, LADYBUG_DATABASE_FILENAME);
    try {
      const generationStat = lstatSync(generationPath);
      const controlStat = lstatSync(controlPath);
      const databaseStat = lstatSync(databasePath);
      if (
        !generationStat.isDirectory() ||
        generationStat.isSymbolicLink() ||
        !controlStat.isFile() ||
        controlStat.isSymbolicLink() ||
        !databaseStat.isFile() ||
        databaseStat.isSymbolicLink() ||
        // DEC-281 (a3): the generation DIRECTORY is owner-writable by design; only the
        // files carry immutability. Testing the directory's write bit here classified
        // every fresh 0755 generation corrupt and silently lost the fast path.
        (controlStat.mode & 0o222) !== 0 ||
        (databaseStat.mode & 0o222) !== 0 ||
        databaseStat.size !== control.database.byteLength
      ) {
        return { classification: "corrupt", reason: "generation files or permissions differ" };
      }
      const expectedEntries = [LADYBUG_CONTROL_FILENAME, control.database.file].sort();
      const actualEntries = readdirSync(generationPath).sort();
      if (
        actualEntries.length !== expectedEntries.length ||
        actualEntries.some((name, index) => name !== expectedEntries[index])
      ) {
        return { classification: "corrupt", reason: "generation directory file set differs from the manifest" };
      }
      if ((await hashFile(databasePath)).digest !== control.database.digest) {
        return { classification: "corrupt", reason: "projection database digest differs" };
      }
      const expected = verificationFromControl(control);
      const native = await loadNative();
      const verification = await native.verifyLadybugDatabaseMetadata(databasePath, expected);
      return {
        classification: "reusable",
        generation: { root: cacheRoot, generationPath, databasePath, controlPath, control, verification },
      };
    } catch (cause) {
      if (isNativeLockError(cause))
        return { classification: "locked", reason: "Ladybug database is unexpectedly locked" };
      return { classification: "corrupt", reason: errorMessage(cause) };
    }
  }
  return { classification: "rebuildable", reason: "no generation matches the current input fingerprint" };
}

function verificationFromControl(control: LadybugControlManifest): LadybugDatabaseVerification {
  return {
    repositoryScopeKey: control.repositoryScopeKey,
    snapshotKey: control.snapshotKey,
    sourceFingerprint: control.sourceFingerprint,
    exportDigest: control.exportDigest,
    taskSnapshotDigest: control.taskSnapshotDigest,
    sourceRecordsDigest: control.sourceRecordsDigest,
    recordKeysDigest: control.recordKeysDigest,
    recordCount: control.recordCount,
    conceptCount: control.counts.concepts,
    taskCount: control.counts.tasks,
    authoredEdgeCount: control.counts.authoredEdges,
  };
}

function sourceFromControl(control: LadybugControlManifest): LadybugProjectionSource {
  const manifest: LadybugProjectionSource["manifest"] = {
    record: "manifest",
    schemaVersion: control.projectionSchemaVersion,
    bundle: {
      id: control.bundleId,
      okfVersion: control.okfVersion,
      docsRoot: control.docsRoot,
      gitCommit: control.gitCommit,
    },
    exporter: { name: control.exporterName, version: control.exporterVersion },
    generatedAt: null,
    normalizationVersion: control.normalizationVersion,
  };
  const trailer: LadybugProjectionSource["trailer"] = {
    record: "trailer",
    recordCount: control.recordCount,
    streamHash: control.exportDigest,
  };
  return {
    records: [],
    manifest,
    trailer,
    concepts: [],
    tasks: [],
    authoredEdges: [],
    inventory: [],
    profileInventory: [],
    repositoryScopeKey: control.repositoryScopeKey,
    snapshotKey: control.snapshotKey,
    commitKey:
      control.gitCommit === null
        ? null
        : digest(`lore-source-commit/1\0${control.repositoryScopeKey}\0${control.gitCommit}`),
    exportDigest: control.exportDigest,
    taskSnapshotDigest: control.taskSnapshotDigest,
    sourceRecordsDigest: control.sourceRecordsDigest,
    recordKeysDigest: control.recordKeysDigest,
    sourceFingerprint: control.sourceFingerprint,
    inputFingerprint: control.inputFingerprint,
    taskRead: taskReadFromFingerprint(control.taskRead),
    warnings: control.warnings,
    warningsComplete: control.warningsComplete,
    generationKey: control.sourceFingerprint.replace(/^sha256:/, ""),
    ladybugVersion: control.ladybugVersion,
    ladybugStorageVersion: control.ladybugStorageVersion,
    counts: control.counts,
  };
}

async function inspectGeneration(
  cacheRoot: string,
  source: LadybugProjectionSource,
  loadNative: LadybugNativeLoader,
): Promise<GenerationInspection> {
  const generationPath = generationPathFor(cacheRoot, source);
  if (!existsSync(generationPath)) {
    return { classification: "rebuildable", reason: "the exact content-addressed generation does not exist" };
  }
  try {
    const generationStat = lstatSync(generationPath);
    if (!generationStat.isDirectory() || generationStat.isSymbolicLink()) {
      return { classification: "corrupt", reason: "generation path is not a real directory" };
    }
    const controlPath = join(generationPath, LADYBUG_CONTROL_FILENAME);
    const databasePath = join(generationPath, LADYBUG_DATABASE_FILENAME);
    const controlStat = lstatSync(controlPath);
    if (!controlStat.isFile() || controlStat.isSymbolicLink()) {
      return { classification: "corrupt", reason: "control manifest is missing or symlinked" };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(controlPath, "utf8"));
    } catch {
      return { classification: "corrupt", reason: "control manifest is not parseable JSON" };
    }
    const compatibility = classifyControlCompatibility(parsed, source);
    // Unsupported is ordered before corruption. A newer format may use
    // different publication permissions, so preserve it before applying this
    // version's immutable-generation checks.
    if (compatibility.classification === "unsupported") return compatibility;
    // DEC-281 (a3): the directory is intentionally owner-writable, so its write bit
    // is not a corruption signal. Immutability is checked on the files below, and the
    // directory's file SET is checked against the manifest.
    if ((controlStat.mode & 0o222) !== 0) {
      return { classification: "corrupt", reason: "control manifest is not immutable" };
    }
    if (compatibility.classification !== "reusable") return compatibility;
    const control = parsed as LadybugControlManifest;
    const expectedEntries = [LADYBUG_CONTROL_FILENAME, control.database.file].sort();
    const actualEntries = readdirSync(generationPath).sort();
    if (
      actualEntries.length !== expectedEntries.length ||
      actualEntries.some((name, index) => name !== expectedEntries[index])
    ) {
      return { classification: "corrupt", reason: "generation directory file set differs from the manifest" };
    }
    const databaseStat = lstatSync(databasePath);
    if (!databaseStat.isFile() || databaseStat.isSymbolicLink()) {
      return { classification: "corrupt", reason: "projection database is missing or symlinked" };
    }
    if ((databaseStat.mode & 0o222) !== 0) {
      return { classification: "corrupt", reason: "projection database is not immutable" };
    }
    if (databaseStat.size !== control.database.byteLength) {
      return { classification: "corrupt", reason: "projection database byte length differs" };
    }
    const actualDigest = (await hashFile(databasePath)).digest;
    if (actualDigest !== control.database.digest) {
      return { classification: "corrupt", reason: "projection database digest differs" };
    }
    let native: LadybugNativeDriver;
    try {
      native = await loadNative();
    } catch (cause) {
      // Failure to load the addon describes the host/runtime, not the verified
      // generation bytes. Let the retrieval resolver fall back without
      // quarantining a generation that may remain valid once the runtime is
      // repaired.
      throw new NativeDriverLoadFailure(cause);
    }
    try {
      const verification = await native.verifyLadybugDatabase(databasePath, source);
      return {
        classification: "reusable",
        generation: { root: cacheRoot, generationPath, databasePath, controlPath, control, verification },
      };
    } catch (cause) {
      if (isNativeLockError(cause)) {
        return { classification: "locked", reason: "Ladybug database is unexpectedly locked" };
      }
      return { classification: "corrupt", reason: errorMessage(cause) };
    }
  } catch (cause) {
    if (cause instanceof NativeDriverLoadFailure) throw cause.cause;
    if (isErrno(cause, "ENOENT")) return { classification: "corrupt", reason: "generation is incomplete" };
    return { classification: "corrupt", reason: errorMessage(cause) };
  }
}

function classifyControlCompatibility(value: unknown, source: LadybugProjectionSource): GenerationInspection {
  if (!isObject(value)) return { classification: "corrupt", reason: "control manifest is not an object" };
  const indexFormatVersion = value.indexFormatVersion;
  const projectionSchemaVersion = value.projectionSchemaVersion;
  const indexMajor = formatMajor(indexFormatVersion, /^ladybug-projection\/(\d+)$/);
  const projectionMajor = formatMajor(projectionSchemaVersion, /^(\d+)(?:\.\d+)?$/);
  if (
    (indexMajor !== null && indexMajor > 1) ||
    (projectionMajor !== null && projectionMajor > 1) ||
    (typeof indexFormatVersion === "string" && indexMajor === null) ||
    (typeof projectionSchemaVersion === "string" && projectionMajor === null)
  ) {
    return { classification: "unsupported", reason: "control manifest uses a newer or unknown format major" };
  }
  if (!isControlManifest(value)) {
    return { classification: "corrupt", reason: "control manifest is missing required completion metadata" };
  }
  if (indexMajor !== 1 || projectionMajor !== 1) {
    return { classification: "rebuildable", reason: "known older projection formats are rebuild-only" };
  }
  const compatibilityFacts: Array<[unknown, unknown, string]> = [
    [value.indexFormatVersion, LADYBUG_INDEX_FORMAT, "index format"],
    [value.projectionSchemaVersion, source.manifest.schemaVersion, "projection schema"],
    [value.normalizationVersion, source.manifest.normalizationVersion, "normalization version"],
    [value.loreVersion, source.manifest.exporter.version, "Lore version"],
    [value.exporterName, source.manifest.exporter.name, "exporter name"],
    [value.exporterVersion, source.manifest.exporter.version, "exporter version"],
    [value.ladybugVersion, source.ladybugVersion, "Ladybug version"],
    [value.ladybugStorageVersion, source.ladybugStorageVersion, "Ladybug storage version"],
  ];
  const compatibilityMismatch = compatibilityFacts.find(([actual, expected]) => actual !== expected);
  if (compatibilityMismatch !== undefined) {
    return { classification: "rebuildable", reason: `${compatibilityMismatch[2]} changed` };
  }
  if (value.sourceFingerprint !== source.sourceFingerprint) {
    return { classification: "rebuildable", reason: "source fingerprint changed" };
  }
  const duplicatedFacts: Array<[unknown, unknown, string]> = [
    [value.repositoryScopeKey, source.repositoryScopeKey, "repository scope"],
    [value.snapshotKey, source.snapshotKey, "snapshot"],
    [value.bundleId, source.manifest.bundle.id, "bundle"],
    [value.okfVersion, source.manifest.bundle.okfVersion, "OKF version"],
    [value.docsRoot, source.manifest.bundle.docsRoot, "docs root"],
    [value.gitCommit, source.manifest.bundle.gitCommit, "Git commit"],
    [value.exportDigest, source.exportDigest, "export digest"],
    [value.taskSnapshotDigest, source.taskSnapshotDigest, "task snapshot"],
    [value.sourceRecordsDigest, source.sourceRecordsDigest, "source records"],
    [value.recordKeysDigest, source.recordKeysDigest, "record keys"],
    [value.inputFingerprint, source.inputFingerprint, "input fingerprint"],
    [value.taskRead, taskReadFingerprint(source.taskRead), "task read"],
    [value.recordCount, source.trailer.recordCount, "record count"],
    [value.counts.concepts, source.counts.concepts, "concept count"],
    [value.counts.tasks, source.counts.tasks, "task count"],
    [value.counts.authoredEdges, source.counts.authoredEdges, "authored-edge count"],
  ];
  const mismatch = duplicatedFacts.find(([actual, expected]) => actual !== expected);
  return mismatch === undefined
    ? { classification: "reusable" }
    : { classification: "corrupt", reason: `duplicated ${mismatch[2]} metadata disagrees` };
}

function controlManifest(
  source: LadybugProjectionSource,
  databaseByteLength: number,
  databaseDigest: string,
): LadybugControlManifest {
  return {
    indexFormatVersion: LADYBUG_INDEX_FORMAT,
    projectionSchemaVersion: source.manifest.schemaVersion,
    normalizationVersion: source.manifest.normalizationVersion,
    loreVersion: source.manifest.exporter.version,
    exporterName: source.manifest.exporter.name,
    exporterVersion: source.manifest.exporter.version,
    ladybugVersion: source.ladybugVersion,
    ladybugStorageVersion: source.ladybugStorageVersion,
    repositoryScopeKey: source.repositoryScopeKey,
    snapshotKey: source.snapshotKey,
    bundleId: source.manifest.bundle.id,
    okfVersion: source.manifest.bundle.okfVersion,
    docsRoot: source.manifest.bundle.docsRoot,
    gitCommit: source.manifest.bundle.gitCommit,
    exportDigest: source.exportDigest,
    taskSnapshotDigest: source.taskSnapshotDigest,
    sourceFingerprint: source.sourceFingerprint,
    inputFingerprint: source.inputFingerprint,
    taskRead: taskReadFingerprint(source.taskRead),
    warnings: source.warnings,
    warningsComplete: source.warningsComplete,
    sourceRecordsDigest: source.sourceRecordsDigest,
    recordKeysDigest: source.recordKeysDigest,
    recordCount: source.trailer.recordCount,
    counts: source.counts,
    database: {
      file: LADYBUG_DATABASE_FILENAME,
      byteLength: databaseByteLength,
      digest: databaseDigest,
    },
    completed: true,
  };
}

function writeControlManifestLast(path: string, control: LadybugControlManifest): void {
  const descriptor = openSync(path, "wx", 0o400);
  try {
    writeFileSync(descriptor, `${canonicalJson(control)}\n`, "utf8");
    fsyncSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
  fsyncDirectory(resolve(path, ".."));
}

function ensureCacheLayout(root: string, cacheRoot: string, cacheRelRoot: string): void {
  const realRoot = canonicalRepositoryRoot(root);
  assertExistingCacheLayoutSafe(realRoot, cacheRoot, cacheRelRoot);
  const segments = cacheRelRoot.split("/");
  let current = realRoot;
  for (const segment of segments) {
    current = join(current, segment);
    assertContained(realRoot, current);
    if (!existsSync(current)) {
      try {
        mkdirSync(current, { mode: 0o700 });
      } catch (cause) {
        if (!isErrno(cause, "EEXIST")) throw cause;
      }
    }
    const stat = lstatSync(current);
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      throw new LoreError(
        "denied",
        `refusing Ladybug cache path through non-directory or symlink ${relative(realRoot, current)}`,
        "replace it with a repository-local real directory",
      );
    }
  }
  if (current !== cacheRoot) throw lifecycleError("resolved cache root does not match the frozen storage path");
  const generations = join(cacheRoot, "generations");
  if (!existsSync(generations)) {
    try {
      mkdirSync(generations, { mode: 0o700 });
    } catch (cause) {
      if (!isErrno(cause, "EEXIST")) throw cause;
    }
  }
  const stat = lstatSync(generations);
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new LoreError("denied", "refusing symlinked or non-directory Ladybug generations path");
  }
}

function assertExistingCacheLayoutSafe(root: string, cacheRoot: string, cacheRelRoot: string): void {
  const segments = [...cacheRelRoot.split("/"), "generations"];
  let current = root;
  for (const segment of segments) {
    current = join(current, segment);
    let stat: Stats;
    try {
      stat = lstatSync(current);
    } catch (cause) {
      if (isErrno(cause, "ENOENT") || isErrno(cause, "ENOTDIR")) return;
      throw cause;
    }
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      throw new LoreError(
        "denied",
        `refusing Ladybug cache path through non-directory or symlink ${relative(root, current)}`,
        "replace it with a repository-local real directory",
      );
    }
  }
  if (join(root, cacheRelRoot) !== cacheRoot) {
    throw lifecycleError("resolved cache root does not match the frozen storage path");
  }
}

function validateCacheRelRoot(value: string): string {
  const segments = value.split("/");
  if (
    value === "" ||
    isAbsolute(value) ||
    !(value.startsWith(".lore/cache/") || value.startsWith(".opum/context/cache/")) ||
    segments.some((segment) => segment === "" || segment === "." || segment === ".." || segment.includes("\\"))
  ) {
    throw new LoreError(
      "denied",
      "Ladybug cache root must be a contained repository-relative .lore/cache or .opum/context/cache path",
    );
  }
  return value;
}

function pruneOtherGenerations(cacheRoot: string, keepGenerationKey: string): void {
  const generationsRoot = join(cacheRoot, "generations");
  for (const entry of readdirSync(generationsRoot, { withFileTypes: true })) {
    if (entry.name === keepGenerationKey) continue;
    if (!entry.isDirectory() || entry.isSymbolicLink() || !/^[0-9a-f]{64}$/.test(entry.name)) {
      throw new LoreError("denied", "refusing current-only cleanup through an unexpected workspace generation entry");
    }
    removeContained(cacheRoot, join(generationsRoot, entry.name));
  }
  fsyncDirectory(generationsRoot);
}

function inspectWriterLock(cacheRoot: string): "none" | "stale" | "active" {
  const path = join(cacheRoot, "writer.lock");
  if (!existsSync(path)) return "none";
  const record = readLock(path);
  return record !== null && canProveProcessGone(record) ? "stale" : "active";
}

function acquireWriterLock(cacheRoot: string): OwnedWriterLock | null {
  const path = join(cacheRoot, "writer.lock");
  const record: WriterLockRecord = {
    ownerToken: randomBytes(16).toString("hex"),
    pid: process.pid,
    processStartIdentity: processStartIdentity(process.pid),
    hostname: hostname(),
    acquiredAt: new Date().toISOString(),
  };
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const descriptor = openSync(path, "wx", 0o600);
      try {
        writeFileSync(descriptor, `${canonicalJson(record)}\n`, "utf8");
        fsyncSync(descriptor);
      } finally {
        closeSync(descriptor);
      }
      fsyncDirectory(cacheRoot);
      return { path, record };
    } catch (cause) {
      if (!isErrno(cause, "EEXIST")) throw cause;
      const existing = readLock(path);
      if (attempt > 0 || existing === null || !canProveProcessGone(existing)) return null;
      const stalePath = join(cacheRoot, `.stale-lock-${record.ownerToken}`);
      try {
        renameSync(path, stalePath);
      } catch (renameCause) {
        if (isErrno(renameCause, "ENOENT")) continue;
        return null;
      }
    }
  }
  return null;
}

function releaseWriterLock(lock: OwnedWriterLock): void {
  const current = readLock(lock.path);
  if (current?.ownerToken !== lock.record.ownerToken) return;
  try {
    unlinkSync(lock.path);
    fsyncDirectory(resolve(lock.path, ".."));
  } catch (cause) {
    if (!isErrno(cause, "ENOENT")) throw cause;
  }
}

function readLock(path: string): WriterLockRecord | null {
  try {
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.isSymbolicLink()) return null;
    const value = JSON.parse(readFileSync(path, "utf8")) as unknown;
    return isWriterLockRecord(value) ? value : null;
  } catch {
    return null;
  }
}

function canProveProcessGone(record: WriterLockRecord): boolean {
  if (
    record.hostname !== hostname() ||
    record.processStartIdentity === null ||
    !new RegExp(`^pid:${record.pid}:started:\\d+$`).test(record.processStartIdentity)
  ) {
    return false;
  }
  try {
    process.kill(record.pid, 0);
    // A live PID is not enough to prove it is the recorded process instance,
    // and this portable layer cannot inspect another process's start identity
    // without an external command. Conservatively retain ownership.
    return false;
  } catch (cause) {
    return isErrno(cause, "ESRCH");
  }
}

function processStartIdentity(pid: number): string | null {
  if (!Number.isSafeInteger(pid) || pid <= 0) return null;
  return pid === process.pid ? CURRENT_PROCESS_START_IDENTITY : null;
}

function quarantineGeneration(cacheRoot: string, source: LadybugProjectionSource, ownerToken: string): void {
  const generationPath = generationPathFor(cacheRoot, source);
  if (!existsSync(generationPath)) return;
  const quarantinePath = join(cacheRoot, `.corrupt-${source.generationKey}-${ownerToken}`);
  assertContained(cacheRoot, quarantinePath);
  const stat = lstatSync(generationPath);
  if (stat.isDirectory() && !stat.isSymbolicLink()) chmodSync(generationPath, 0o700);
  renameSync(generationPath, quarantinePath);
  fsyncDirectory(join(cacheRoot, "generations"));
  fsyncDirectory(cacheRoot);
}

function retireRebuildableGeneration(cacheRoot: string, source: LadybugProjectionSource, ownerToken: string): void {
  const generationPath = generationPathFor(cacheRoot, source);
  if (!existsSync(generationPath)) return;
  const retiredPath = join(cacheRoot, `.rebuildable-${source.generationKey}-${ownerToken}`);
  assertContained(cacheRoot, retiredPath);
  const stat = lstatSync(generationPath);
  if (stat.isDirectory() && !stat.isSymbolicLink()) chmodSync(generationPath, 0o700);
  renameSync(generationPath, retiredPath);
  fsyncDirectory(join(cacheRoot, "generations"));
  fsyncDirectory(cacheRoot);
}

function cleanupAbandonedStaging(cacheRoot: string): void {
  for (const entry of readdirSync(cacheRoot, { withFileTypes: true })) {
    if (!entry.name.startsWith(".building-")) continue;
    try {
      removeContained(cacheRoot, join(cacheRoot, entry.name));
    } catch {
      // Cleanup is advisory. A unique owner token keeps the new staging path
      // independent, so an undeletable abandoned build must not block it.
    }
  }
}

/**
 * The filesystem calls the thaw-and-delete path makes. Every caller outside `clearCheckoutCache`
 * passes none and gets the real calls, so the lifecycle's own removal is byte-for-byte what it was;
 * the optional argument exists so `cache clear` can be proved at chmod, readdir and rm individually.
 */
interface RemovalOps {
  readonly lstat: (path: string) => Stats;
  readonly chmod: (path: string, mode: number) => void;
  readonly readdir: (path: string) => readonly Dirent[];
  readonly rm: (path: string, options: { recursive: boolean; force: boolean }) => void;
}

const REAL_REMOVAL_OPS: RemovalOps = {
  lstat: lstatSync,
  chmod: chmodSync,
  readdir: (path) => readdirSync(path, { withFileTypes: true }),
  rm: rmSync,
};

function removeContained(cacheRoot: string, target: string, ops: RemovalOps = REAL_REMOVAL_OPS): void {
  assertContained(cacheRoot, target);
  try {
    const stat = ops.lstat(target);
    if (stat.isDirectory() && !stat.isSymbolicLink()) makeDirectoryTreeWritable(target, ops);
  } catch (cause) {
    if (isErrno(cause, "ENOENT")) return;
    throw cause;
  }
  ops.rm(target, { recursive: true, force: false });
}

function makeDirectoryTreeWritable(path: string, ops: RemovalOps = REAL_REMOVAL_OPS): void {
  ops.chmod(path, 0o700);
  for (const entry of ops.readdir(path)) {
    if (entry.isDirectory() && !entry.isSymbolicLink()) {
      makeDirectoryTreeWritable(join(path, entry.name), ops);
    }
  }
}

function generationPathFor(cacheRoot: string, source: LadybugProjectionSource): string {
  return join(cacheRoot, "generations", source.generationKey);
}

async function hashFile(path: string): Promise<{ byteLength: number; digest: string }> {
  const hash = createHash("sha256");
  let byteLength = 0;
  await new Promise<void>((resolvePromise, rejectPromise) => {
    const stream = createReadStream(path);
    stream.on("data", (chunk: Buffer) => {
      byteLength += chunk.byteLength;
      hash.update(chunk);
    });
    stream.on("error", rejectPromise);
    stream.on("end", resolvePromise);
  });
  const stat = statSync(path);
  if (stat.size !== byteLength) throw lifecycleError("projection database changed while hashing");
  return { byteLength, digest: `sha256:${hash.digest("hex")}` };
}

function canonicalRepositoryRoot(root: string): string {
  const resolved = resolve(root);
  try {
    return realpathSync(resolved);
  } catch (cause) {
    throw new LoreError(
      "not_found",
      `cannot resolve repository root ${resolved}: ${errorMessage(cause)}`,
      "use an existing repository directory",
      { root: resolved },
    );
  }
}

function assertContained(root: string, target: string): void {
  const rel = relative(root, target);
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) {
    if (rel === "") return;
    throw new LoreError(
      "denied",
      `Ladybug lifecycle path escapes its repository-local cache root: ${target}`,
      `use only the resolved ${dataPath(root, LADYBUG_CACHE_REL_ROOT)} path`,
    );
  }
}

function fsyncDirectory(path: string): void {
  let descriptor: number | undefined;
  try {
    descriptor = openSync(path, "r");
    fsyncSync(descriptor);
  } catch (cause) {
    if (!isUnsupportedDirectoryFsyncError(cause)) throw cause;
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
  }
}

export function isUnsupportedDirectoryFsyncError(
  cause: unknown,
  platform: NodeJS.Platform = process.platform,
): boolean {
  return isErrno(cause, "EINVAL") || isErrno(cause, "ENOTSUP") || (platform === "win32" && isErrno(cause, "EPERM"));
}

function assertNativeVersion(source: LadybugProjectionSource): void {
  if (
    source.ladybugVersion !== EXPECTED_LADYBUG_VERSION ||
    source.ladybugStorageVersion !== EXPECTED_LADYBUG_STORAGE_VERSION
  ) {
    throw lifecycleError("source fingerprint Ladybug runtime facts differ from the frozen compatibility contract");
  }
}

function onceNativeDriver(loader: LadybugNativeLoader): LadybugNativeLoader {
  let pending: Promise<LadybugNativeDriver> | undefined;
  return async () => {
    pending ??= loader().then((driver) => {
      if (
        driver.LADYBUG_VERSION !== EXPECTED_LADYBUG_VERSION ||
        driver.LADYBUG_STORAGE_VERSION !== EXPECTED_LADYBUG_STORAGE_VERSION
      ) {
        throw lifecycleError("loaded Ladybug runtime differs from the frozen compatibility contract");
      }
      return driver;
    });
    return pending;
  };
}

function isControlManifest(value: unknown): value is LadybugControlManifest {
  if (!isObject(value)) return false;
  return (
    typeof value.indexFormatVersion === "string" &&
    typeof value.projectionSchemaVersion === "string" &&
    typeof value.normalizationVersion === "string" &&
    typeof value.loreVersion === "string" &&
    typeof value.exporterName === "string" &&
    typeof value.exporterVersion === "string" &&
    typeof value.ladybugVersion === "string" &&
    typeof value.ladybugStorageVersion === "string" &&
    typeof value.repositoryScopeKey === "string" &&
    typeof value.snapshotKey === "string" &&
    typeof value.bundleId === "string" &&
    typeof value.okfVersion === "string" &&
    typeof value.docsRoot === "string" &&
    (value.gitCommit === null || typeof value.gitCommit === "string") &&
    typeof value.exportDigest === "string" &&
    typeof value.taskSnapshotDigest === "string" &&
    typeof value.sourceFingerprint === "string" &&
    typeof value.inputFingerprint === "string" &&
    typeof value.taskRead === "string" &&
    Array.isArray(value.warnings) &&
    value.warnings.every((warning) => typeof warning === "string") &&
    typeof value.warningsComplete === "boolean" &&
    typeof value.sourceRecordsDigest === "string" &&
    typeof value.recordKeysDigest === "string" &&
    Number.isSafeInteger(value.recordCount) &&
    Number(value.recordCount) >= 1 &&
    isObject(value.counts) &&
    Number.isSafeInteger(value.counts.concepts) &&
    Number(value.counts.concepts) >= 0 &&
    Number.isSafeInteger(value.counts.tasks) &&
    Number(value.counts.tasks) >= 0 &&
    Number.isSafeInteger(value.counts.authoredEdges) &&
    Number(value.counts.authoredEdges) >= 0 &&
    isObject(value.database) &&
    value.database.file === LADYBUG_DATABASE_FILENAME &&
    Number.isSafeInteger(value.database.byteLength) &&
    Number(value.database.byteLength) >= 0 &&
    typeof value.database.digest === "string" &&
    value.completed === true
  );
}

function isWriterLockRecord(value: unknown): value is WriterLockRecord {
  return (
    isObject(value) &&
    typeof value.ownerToken === "string" &&
    Number.isSafeInteger(value.pid) &&
    (value.processStartIdentity === null || typeof value.processStartIdentity === "string") &&
    typeof value.hostname === "string" &&
    typeof value.acquiredAt === "string"
  );
}

function formatMajor(value: unknown, pattern: RegExp): number | null {
  if (typeof value !== "string") return null;
  const match = pattern.exec(value);
  return match === null ? null : Number(match[1]);
}

function isNativeLockError(cause: unknown): boolean {
  return /could not set lock|database.*lock|locked/i.test(errorMessage(cause));
}

function lifecycleError(message: string): LoreError {
  return new LoreError(
    "validation",
    `Ladybug projection lifecycle failed: ${message}`,
    "the in-memory projection remains authoritative; inspect or rebuild the disposable local cache",
  );
}

function errorMessage(value: unknown): string {
  return value instanceof Error ? value.message : String(value);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isErrno(value: unknown, code: string): boolean {
  return isObject(value) && value.code === code;
}
