import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { LEGACY_DATA_DIRECTORY, NEW_DATA_DIRECTORY } from "../../src/core/data-directory";

/**
 * test/helpers/data-directory.ts — let a repository fixture state its data-directory layout on
 * purpose instead of hardcoding `.lore/` (OCTX-832/OCTX-833, DEC-317 Q3).
 *
 * The product's data directory is `.opum/context/`; `.lore/` is the legacy one. A fixture that
 * writes `config.toml`, `profile.toml`, a template, a schema, an agent profile, a cache or archival
 * evidence chooses which of the four layouts it is exercising:
 *
 *   - `new`:    only `.opum/context/` — the default a fixture should use unless it is testing
 *               legacy behaviour.
 *   - `legacy`: only `.lore/` — a repository that has not migrated (legacy reads, the pending
 *               write refusal).
 *   - `both`:   both directories — the both-present read notice / write refusal.
 *   - `none`:   neither — an uninitialised repository (nothing to write into).
 *
 * Tests that deliberately exercise legacy behaviour (migration, legacy-only reads, the both-present
 * notice/refusal, the OCTX-832 resolver) pass `"legacy"`/`"both"` so the intent is visible at the
 * call site rather than hidden in a path literal.
 */
export { LEGACY_DATA_DIRECTORY, NEW_DATA_DIRECTORY };

export type DataDirectoryLayout = "new" | "legacy" | "both" | "none";

/** The directory name a single-directory layout writes into (`"both"` writes into the new one). */
export function dataDirectoryName(layout: Exclude<DataDirectoryLayout, "none">): string {
  return layout === "legacy" ? LEGACY_DATA_DIRECTORY : NEW_DATA_DIRECTORY;
}

/**
 * Absolute path of the data directory `layout` names under `root`. For `"both"` this is the NEW
 * directory (the one reads and ordinary writes target); use {@link dataDirectoryName} when a test
 * needs the legacy one by name. The type excludes `"none"` — an uninitialised repository has no
 * data directory to name.
 */
export function dataDirectoryPath(root: string, layout: Exclude<DataDirectoryLayout, "none"> = "new"): string {
  return join(root, dataDirectoryName(layout));
}

/**
 * Absolute path of `rel` inside the data directory `layout` names, without touching the disk. For
 * `"both"` this resolves under the NEW directory. The type excludes `"none"`.
 */
export function dataFilePath(root: string, rel: string, layout: Exclude<DataDirectoryLayout, "none"> = "new"): string {
  return join(dataDirectoryPath(root, layout), rel);
}

/**
 * Create the directory (or, for `"both"`, both directories) `layout` names under `root` and return
 * the absolute path a new-layout fixture should write into — the NEW directory for `"new"`/`"both"`,
 * the legacy one for `"legacy"`, and `undefined` for `"none"` (nothing is created).
 */
export function materializeDataDirectory(root: string, layout: DataDirectoryLayout = "new"): string | undefined {
  if (layout === "none") return undefined;
  if (layout === "both") mkdirSync(join(root, LEGACY_DATA_DIRECTORY), { recursive: true });
  const dir = join(root, dataDirectoryName(layout));
  mkdirSync(dir, { recursive: true });
  return dir;
}

/**
 * Write `contents` to `rel` inside the data directory `layout` names (creating parents) and return
 * the absolute path written. The type excludes `"none"`: an uninitialised fixture has no data
 * directory to write into, and that is a fixture bug the caller should see rather than a layout.
 */
export function writeDataFile(
  root: string,
  rel: string,
  contents: string,
  layout: Exclude<DataDirectoryLayout, "none"> = "new",
): string {
  const path = dataFilePath(root, rel, layout);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, contents);
  return path;
}
