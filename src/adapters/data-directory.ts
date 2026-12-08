import { stat } from "node:fs/promises";
import { join } from "node:path";
import {
  classifyDataDirectory,
  type DataDirectoryKind,
  LEGACY_DATA_DIRECTORY,
  NEW_DATA_DIRECTORY,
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
