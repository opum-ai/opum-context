// OCTX-835 / DEC-317 (a2) Q8 layout: what `npm/` may hold. The six
// `context-<platform>` packages and the one alias package, `lore-alias`.
// Anything else is refused BY NAME rather than ignored, so a stray directory
// cannot ride a release unexamined.
//
// The platform directories are named by PLATFORM (`npm/darwin-arm64`), not by
// package name (`@opum-ai/context-darwin-arm64`), so this module cannot filter
// them by prefix the way opum-tasks does for its own `tasks-*` tree — it takes
// the declared platform list as its allow-list instead, which is the same rule
// stated from the declaration rather than from a naming convention.

/** The one alias package directory under `npm/`. */
export const ALIAS_DIRECTORY = "lore-alias";

/**
 * Split `npm/`'s entries into the declared platform packages, the alias package,
 * and anything else. Pure: the caller decides what a stray means and what the
 * message says.
 */
export function partitionNpmDirectories(entries, declaredPlatforms) {
  const declared = new Set(declaredPlatforms);
  const platforms = [];
  const strays = [];
  let aliasPresent = false;
  for (const entry of entries) {
    if (entry === ALIAS_DIRECTORY) aliasPresent = true;
    else if (declared.has(entry)) platforms.push(entry);
    else strays.push(entry);
  }
  return { platforms, strays, aliasPresent };
}
