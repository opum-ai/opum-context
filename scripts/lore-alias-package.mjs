// OCTX-835 / DEC-317 (a1) clause 1: what a well-formed @opum-ai/lore alias
// manifest is, at the version it claims. One function serves the source tree
// (version X), the staged tarball (X-rc.N) and the final tarball (X), so the
// version-mismatch refusal is the same rule everywhere.
//
// The pin must be EXACT and EQUAL to the alias's own version: the alias is
// published at the module's version, and an alias that depends on any other
// module version, a range, or a second package would install something other
// than the pair that was qualified. The substitution check in
// launcher-equivalence.mjs cannot see this alone: an rc alias pinning the FINAL
// version substitutes to the same bytes as the final alias, yet installs a
// module version that does not exist until promotion.
export const ALIAS_NAME = "@opum-ai/lore";
export const MODULE_NAME = "@opum-ai/context";

export function validateAliasManifest(manifest, ownVersion) {
  const problems = [];
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest))
    return ["the alias package.json is not an object"];
  if (manifest.name !== ALIAS_NAME)
    problems.push(`the alias is named ${JSON.stringify(manifest.name)}, expected ${ALIAS_NAME}`);
  if (manifest.version !== ownVersion)
    problems.push(`the alias declares version ${JSON.stringify(manifest.version)}, expected ${ownVersion}`);
  const bin = manifest.bin;
  const binKeys = bin && typeof bin === "object" && !Array.isArray(bin) ? Object.keys(bin) : [];
  if (binKeys.length !== 1 || binKeys[0] !== "lore") {
    problems.push('the alias bin must be exactly {"lore": ...}');
  } else {
    // The key alone is not enough: a `bin` pointing outside `files` installs a command that
    // resolves to nothing, and nothing downstream would notice until a user ran it.
    const target = bin.lore;
    const files = Array.isArray(manifest.files) ? manifest.files.filter((entry) => typeof entry === "string") : null;
    if (typeof target !== "string" || target.trim() === "") {
      problems.push(`the alias bin.lore is ${JSON.stringify(target)}, expected a path`);
    } else if (files === null) {
      problems.push('the alias must carry an explicit "files" list');
    } else {
      const normalized = target.replace(/^\.\//u, "");
      const shipped = files.map((entry) => entry.replace(/^\.\//u, ""));
      if (!shipped.includes(normalized))
        problems.push(
          `the alias bin.lore points at ${target}, which its "files" list does not ship (${JSON.stringify(files)})`,
        );
    }
  }
  const dependencies = manifest.dependencies;
  const names =
    dependencies && typeof dependencies === "object" && !Array.isArray(dependencies) ? Object.keys(dependencies) : [];
  if (names.length !== 1 || names[0] !== MODULE_NAME)
    problems.push(`the alias must depend on ${MODULE_NAME} and nothing else, found ${JSON.stringify(names)}`);
  else if (dependencies[MODULE_NAME] !== ownVersion)
    problems.push(
      `the alias pins ${MODULE_NAME} at ${JSON.stringify(dependencies[MODULE_NAME])}, expected exactly ${ownVersion}`,
    );
  for (const field of ["optionalDependencies", "peerDependencies", "devDependencies"])
    if (manifest[field] !== undefined) problems.push(`the alias must not declare ${field}`);
  // DEC-331: every manifest this repository ships DECLARES public access, so a publish line cannot
  // be the only place that remembers it. The release line passes `--access public` as a belt; this
  // is the check the source tree can make before a release exists. A missing object, a missing
  // `access`, or a scope-restricted value are all refused -- a scoped package published restricted
  // is invisible to the users the alias exists for.
  const publishAccess =
    manifest.publishConfig && typeof manifest.publishConfig === "object" && !Array.isArray(manifest.publishConfig)
      ? manifest.publishConfig.access
      : undefined;
  if (publishAccess !== "public")
    problems.push(`the alias publishConfig.access must be "public" (DEC-331), found ${JSON.stringify(publishAccess)}`);
  // A scripts key is a lifecycle hook, and every one of them can run code at install or pack
  // time: a `prepack` would execute inside the release job, and an `install` would ship under
  // @opum-ai/lore and run on a user's machine. The alias has no legitimate script to declare, so
  // presence alone is the finding -- `Object.hasOwn`, not a truthiness test, so `"scripts": {}`
  // and `"scripts": null` are refused too. The release step also passes `--ignore-scripts` to
  // both alias packs; this refusal is what the source-tree gate can see before a release exists.
  if (Object.hasOwn(manifest, "scripts")) problems.push('the alias must not declare a "scripts" key');
  return problems;
}
