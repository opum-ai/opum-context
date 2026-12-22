/**
 * Where a Quest workspace's tracker records live (OTSK-600 / DEC-305 (11) / DEC-317 Q3,
 * (a6) Q4, (a9)), mirrored from opum-tasks' own `src/domain/data-directory.ts` so Context
 * and Tasks agree on one answer instead of each deciding for itself.
 *
 *   - `new`:    only `.opum/tasks/` -- the migrated layout Opum Tasks 1.0.0's `init` writes.
 *   - `legacy`: only `.quest/` -- not yet migrated. Reads keep working ((a6) Q4); a write
 *               refuses inside Quest itself, not here.
 *   - `both`:   both present ((a9)). A read takes `.opum/tasks/` and prints
 *               {@link QUEST_BOTH_PRESENT_READ_NOTICE} on stderr once per invocation: Context
 *               drops Quest's own stderr, and on a rollup cache hit only the task list is
 *               skipped (the probe still runs), so it must surface the state itself. A write is
 *               refused inside Quest until the two are reconciled.
 *   - `none`:   neither -- an uninitialised workspace.
 *
 * Pure on purpose: the filesystem probe lives in {@link resolveQuestDataDirectory}, so the
 * policy is testable without a directory.
 */
import { lstatSync, statSync } from "node:fs";
import { join } from "node:path";

export const QUEST_NEW_DATA_DIRECTORY = ".opum/tasks";
export const QUEST_LEGACY_DATA_DIRECTORY = ".quest";

/** Declared data directories, newest first: the preference the classifier applies. */
export const QUEST_DATA_DIRECTORIES = [QUEST_NEW_DATA_DIRECTORY, QUEST_LEGACY_DATA_DIRECTORY] as const;

export type QuestDataDirectoryKind = "new" | "legacy" | "both" | "none" | "broken";

export function classifyQuestDataDirectory(presence: {
  readonly hasNew: boolean;
  readonly hasLegacy: boolean;
  readonly broken?: boolean;
}): QuestDataDirectoryKind {
  if (presence.broken === true) return "broken";
  if (presence.hasNew) return presence.hasLegacy ? "both" : "new";
  return presence.hasLegacy ? "legacy" : "none";
}

type DataDirectoryProbe = "directory" | "absent" | "broken";

function probeDataDirectory(path: string): DataDirectoryProbe {
  try {
    return statSync(path).isDirectory() ? "directory" : "broken";
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    // Only a definite "not there" reads as absent; a permission or I/O error must surface
    // rather than classify a workspace as uninitialised.
    if (code === "ENOENT") {
      // `stat` follows symlinks, so a dangling symlink throws ENOENT even though something is
      // planted at the path. `lstat` still sees the link itself, which is a broken data folder.
      try {
        lstatSync(path);
        return "broken";
      } catch (linkError) {
        const linkCode = (linkError as NodeJS.ErrnoException).code;
        if (linkCode === "ENOENT" || linkCode === "ENOTDIR") return "absent";
        throw linkError;
      }
    }
    if (code === "ENOTDIR") return "absent";
    throw error;
  }
}

/**
 * Whether `path` exists (file or directory), with the same error policy as {@link isDirectory}:
 * only a definite "not there" (ENOENT/ENOTDIR) reads as absent; a permission or I/O error is
 * thrown, never swallowed. `existsSync` cannot make that distinction — it answers false for
 * EACCES, which would make an unreadable marker read as "not initialized" (OCTX-899 review (a)).
 */
export function hasFile(path: string): boolean {
  try {
    statSync(path);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return false;
    throw error;
  }
}

/** Classify `root`'s Quest data directory from what is on disk (mirrors opum-tasks). */
export function resolveQuestDataDirectory(root: string): QuestDataDirectoryKind {
  const newProbe = probeDataDirectory(join(root, QUEST_NEW_DATA_DIRECTORY));
  const legacyProbe = probeDataDirectory(join(root, QUEST_LEGACY_DATA_DIRECTORY));
  return classifyQuestDataDirectory({
    hasNew: newProbe === "directory",
    hasLegacy: legacyProbe === "directory",
    broken: newProbe === "broken" || legacyProbe === "broken",
  });
}

/**
 * The directory a read uses for a classification: `legacy` reads the legacy directory so a
 * not-yet-migrated workspace keeps working; every other kind (including `none`) reads the
 * new one, matching opum-tasks' `activeDataDirectory`.
 */
export function activeQuestDataDirectory(kind: QuestDataDirectoryKind): string {
  return kind === "legacy" ? QUEST_LEGACY_DATA_DIRECTORY : QUEST_NEW_DATA_DIRECTORY;
}

/** The `workspace.toml` marker for a classification; `none` names the new marker init writes.
 * Returned with forward slashes (a POSIX-style relative path) so the string is stable across
 * platforms and equals the declared data-directory names; `join(root, marker)` still normalizes
 * it for filesystem access. */
export function questWorkspaceMarker(kind: QuestDataDirectoryKind): string {
  return `${activeQuestDataDirectory(kind)}/workspace.toml`;
}

/** What a read prints on stderr, never stdout, when both directories exist (DEC-317 (a9)). */
export const QUEST_BOTH_PRESENT_READ_NOTICE =
  "Warning: both the legacy .quest/ and the new .opum/tasks/ exist; reading .opum/tasks/. Reconcile them by hand.";
