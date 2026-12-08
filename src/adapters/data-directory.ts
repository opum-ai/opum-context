import { statSync } from "node:fs";
import { stat } from "node:fs/promises";
import { join } from "node:path";
import {
  classifyDataDirectory,
  type DataDirectoryKind,
  LEGACY_DATA_DIRECTORY,
  NEW_DATA_DIRECTORY,
  rebaseDataPath,
} from "../core/data-directory";
import { LEGACY_WRITE_GUARD_ACTIVE, legacyOnlyWriteRefusal } from "../core/legacy-write-guard";
import { LoreError } from "../errors";

async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    // Only a definite "not there" reads as absent; a permission or I/O error must surface rather
    // than classify a repository as uninitialised.
    if (code === "ENOENT" || code === "ENOTDIR") return false;
    throw error;
  }
}

/** Classify `root`'s data directory from what is on disk (OCTX-832). */
export async function resolveDataDirectory(root: string): Promise<DataDirectoryKind> {
  const [hasNew, hasLegacy] = await Promise.all([
    isDirectory(join(root, NEW_DATA_DIRECTORY)),
    isDirectory(join(root, LEGACY_DATA_DIRECTORY)),
  ]);
  return classifyDataDirectory({ hasNew, hasLegacy });
}

function isDirectorySync(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return false;
    throw error;
  }
}

/** Synchronous {@link resolveDataDirectory}, for the path builders that are not async. Never cached. */
export function resolveDataDirectorySync(root: string): DataDirectoryKind {
  return classifyDataDirectory({
    hasNew: isDirectorySync(join(root, NEW_DATA_DIRECTORY)),
    hasLegacy: isDirectorySync(join(root, LEGACY_DATA_DIRECTORY)),
  });
}

/**
 * `legacyRel` (a `.lore/...` path) rebased onto `root`'s active data directory (OCTX-833). The one
 * call every path builder uses, so no module decides the directory for itself.
 */
export function dataPath(root: string, legacyRel: string): string {
  return rebaseDataPath(resolveDataDirectorySync(root), legacyRel);
}

/**
 * OCTX-833: the legacy-write guard, called by each WRITE command's handler as its first workspace
 * access — after the handler has validated its own arguments, before it reads or writes anything.
 *
 * It used to run in `cli.ts` before dispatch, which made a malformed invocation exit 6 (`drift`)
 * instead of 2 (`usage`) on a legacy-only repository: a usage error is a fact about the command
 * line, not about the repository, and the caller has to be able to fix the line first
 * (opum-tasks#19). Keeping the probe here (rather than in the pure policy module) keeps
 * `core/legacy-write-guard.ts` filesystem-free.
 *
 * `active` is the test seam the production entry never passes (`RunContext.legacyWriteGuard`);
 * the source constant alone decides in production (DEC-317 (a9)). OCTX-833 flips it on.
 */
export function assertWorkspaceWritable(
  root: string,
  command: string,
  args: readonly string[],
  active: boolean = LEGACY_WRITE_GUARD_ACTIVE,
): void {
  if (!active) return;
  const refusal = legacyOnlyWriteRefusal(command, args, resolveDataDirectorySync(root));
  if (refusal !== null) throw new LoreError("drift", refusal);
}
