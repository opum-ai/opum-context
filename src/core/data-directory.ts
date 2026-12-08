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
 *               with {@link LEGACY_ONLY_WRITE_MESSAGE}.
 *   - `both`:   the legacy directory reappeared beside the new one ((a9)). Reads take the new
 *               directory and print {@link BOTH_PRESENT_READ_NOTICE} on stderr; an ordinary write
 *               refuses with {@link BOTH_PRESENT_WRITE_MESSAGE}; `migrate` refuses with exit 5.
 *   - `none`:   neither -- an uninitialised repository.
 *
 * Pure on purpose: the filesystem probe is in adapters/data-directory.ts, so the policy is
 * testable without a directory.
 */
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
 * resolve to the legacy directory until the writers convert (OCTX-833): `none` keeps today's
 * behaviour for a repository nothing has initialised.
 */
export function activeDataDirectory(kind: DataDirectoryKind): string {
  return kind === "new" || kind === "both" ? NEW_DATA_DIRECTORY : LEGACY_DATA_DIRECTORY;
}

/** What a write prints on a legacy-only directory, naming the one command to run. Exit 6, `drift`. */
export const LEGACY_ONLY_WRITE_MESSAGE =
  "This repository still uses the legacy .lore/ directory, and this command writes. Run `opum context migrate` to move it to .opum/context/.";

/** DEC-317 (a9): an ordinary write when both directories exist. Exit 6 `drift`: no retry resolves it. */
export const BOTH_PRESENT_WRITE_MESSAGE =
  "Both the legacy .lore/ directory and the new .opum/context/ directory exist, so this command writes nothing. Reconcile the two into .opum/context/ by hand; migrate and any write will not run until only .opum/context/ remains.";

/** DEC-317 (a9): what a read prints on stderr, never stdout, when both directories exist. */
export const BOTH_PRESENT_READ_NOTICE =
  "Warning: both the legacy .lore/ directory and the new .opum/context/ directory exist; reading .opum/context/. Reconcile the two by hand.";
