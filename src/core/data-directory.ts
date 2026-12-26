/**
 * core/data-directory.ts — where a repository's context data lives (OCTX-832; DEC-305 (11),
 * DEC-317 Q3 and (a6) Q4 and (a9)).
 *
 * The module's data directory is `.opum/context/`; the directory the product had before the
 * rename is `.lore/`. A repository can hold either, both or neither, and the rest of the module
 * needs one answer to "which one is it":
 *
 *   - `new`:    only `.opum/context/` -- the migrated layout.
 *   - `legacy`: only `.lore/` -- not yet migrated. Reads keep working ((a6) Q4); a write refuses
 *               with {@link legacyOnlyWriteMessage}.
 *   - `both`:   the legacy directory reappeared beside the new one ((a9)). Reads take the new
 *               directory and print one stderr line naming the files only in the legacy folder
 *               (OCTX-992); an ordinary write refuses naming them too, and `migrate` refuses with
 *               exit 5 (OCTX-991) — the texts live in leftover-folder.ts.
 *   - `none`:   neither -- an uninitialised repository.
 *
 * Pure on purpose: the filesystem probe is in adapters/data-directory.ts, so the policy is
 * testable without a directory.
 */
import { startedName } from "./command-name";
export const NEW_DATA_DIRECTORY = ".opum/context";
export const LEGACY_DATA_DIRECTORY = ".lore";

export type DataDirectoryKind = "new" | "legacy" | "both" | "none";

export function classifyDataDirectory(presence: {
  readonly hasNew: boolean;
  readonly hasLegacy: boolean;
}): DataDirectoryKind {
  if (presence.hasNew) return presence.hasLegacy ? "both" : "new";
  return presence.hasLegacy ? "legacy" : "none";
}

/**
 * The directory to read for a classification (a write on `both` refuses). `legacy` and `none`
 * resolves to the legacy directory, so a legacy-only repository keeps reading what it has. `none`
 * resolves to the NEW directory (OCTX-833): with the write guard live, a first write that created
 * `.lore/` would make the next command refuse.
 */
export function activeDataDirectory(kind: DataDirectoryKind): string {
  return kind === "legacy" ? LEGACY_DATA_DIRECTORY : NEW_DATA_DIRECTORY;
}

/** What a write prints on a legacy-only directory, naming the one command to run. Exit 6, `drift`. */
export function legacyOnlyWriteMessage(): string {
  return `This repository still uses the legacy .lore/ directory, and this command writes. Run \`${startedName()} migrate\` to move it to .opum/context/.`;
}

/**
 * DEC-317 (a9): an ordinary write when both directories exist refuses with exit 6 `drift`. The
 * refusal now names the files that are only in the legacy folder and those that differ between the
 * two, and says how to bring them over (OCTX-991) — see {@link surveyLeftoverFolders} in
 * leftover-folder.ts, which builds the message from what is on disk, so it lives there, not as a
 * constant here.
 */

/**
 * DEC-317 (a9), OCTX-992: a read when both directories exist prints one stderr line, never on
 * stdout, that names the files the answer is not showing — the count and the names of the files
 * only in `.lore/`. The text is built from the folder survey in leftover-folder.ts
 * ({@link leftoverReadWarning}), so it lives there, not as a constant here.
 */

/**
 * Rebase a legacy-relative path (`.lore/<rest>`) onto the directory `kind` names (OCTX-833,
 * DEC-317 Q3: the layout inside the directory is unchanged by construction, so every entry is a
 * 1:1 prefix swap). A path that does not start with the legacy directory is returned as it is, so
 * a caller can pass any repository-relative path without checking.
 */
export function rebaseDataPath(kind: DataDirectoryKind, legacyRel: string): string {
  const active = activeDataDirectory(kind);
  if (active === LEGACY_DATA_DIRECTORY) return legacyRel;
  if (legacyRel === LEGACY_DATA_DIRECTORY) return active;
  if (!legacyRel.startsWith(`${LEGACY_DATA_DIRECTORY}/`)) return legacyRel;
  return `${active}${legacyRel.slice(LEGACY_DATA_DIRECTORY.length)}`;
}
