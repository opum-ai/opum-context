import { statSync } from "node:fs";
import { stat } from "node:fs/promises";
import { join } from "node:path";
import {
  classifyDataDirectory,
  type DataDirectoryKind,
  LEGACY_DATA_DIRECTORY,
  legacyOnlyWriteMessage,
  NEW_DATA_DIRECTORY,
  rebaseDataPath,
} from "../core/data-directory";
import { leftoverWriteText, surveyLeftoverFolders } from "../core/leftover-folder";
import { isWriteCommand, LEGACY_WRITE_GUARD_ACTIVE } from "../core/legacy-write-guard";
import { checkMinimumForWrite } from "../core/minimum-version";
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

/** OCTX-994: the minimum-version check of a write that does not pass {@link assertWorkspaceWritable}. */
export function assertMinimumVersion(root: string): void {
  checkMinimumForWrite(root, resolveDataDirectorySync(root));
}

/**
 * `legacyRel` (a `.lore/...` path) rebased onto `root`'s active data directory (OCTX-833). The one
 * call every path builder uses, so no module decides the directory for itself.
 */
export function dataPath(root: string, legacyRel: string): string {
  return rebaseDataPath(resolveDataDirectorySync(root), legacyRel);
}

/**
 * Resolve every data path named in printed guide or help text through {@link dataPath} (OCTX-958):
 * a repository that still uses `.lore/` keeps it, a new one (and a directory outside any repository,
 * whose classification is `none`) names `.opum/context/...`. Pass only guide/help text whose path
 * tokens are all data paths; sentences about the legacy folder itself live in their own printers.
 *
 * Printing never fails over a data folder: the probe runs at most once per call, and when it fails
 * (an unreadable `.opum`) the text names `.opum/context/...`. Every other caller keeps the error.
 */
export function rebaseDataPathsInText(root: string, text: string): string {
  let kind: DataDirectoryKind | undefined;
  return text.replace(/\.lore(?:\/[^\s`'"()]*)?(?![\w-])/gu, (path) => {
    kind ??= dataDirectoryForPrinting(root);
    return rebaseDataPath(kind, path);
  });
}

/** {@link resolveDataDirectorySync} for printed text only: a failed probe reads as `none`. */
function dataDirectoryForPrinting(root: string): DataDirectoryKind {
  try {
    return resolveDataDirectorySync(root);
  } catch {
    return "none";
  }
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
 * The source constant alone decides (DEC-317 (a9)); OCTX-833 leaves it on, and the test-only
 * override seam is gone so no caller can reach this function's decision.
 */
export function assertWorkspaceWritable(root: string, command: string, args: readonly string[]): void {
  if (!LEGACY_WRITE_GUARD_ACTIVE) return;
  if (!isWriteCommand(command, args)) return;
  const kind = resolveDataDirectorySync(root);
  // OCTX-994: before the folder refusals, which would send an old version on to `migrate`.
  checkMinimumForWrite(root, kind);
  if (kind === "legacy") throw new LoreError("drift", legacyOnlyWriteMessage());
  if (kind === "both") {
    // OCTX-991: name what is only in .lore/ and what differs, and say how to bring it over. A
    // null survey is a folder that vanished since the classification; it still refuses.
    const refusal = leftoverWriteText(surveyLeftoverFolders(root, true));
    throw new LoreError("drift", refusal.message, refusal.hint, refusal.input, undefined, refusal.printed);
  }
}
