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
