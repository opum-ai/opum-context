// OCTX-898: the ONE declaration of the release-path pair peer — the module repository that
// carries the pair's version since the 1.0.0 rename (the Quest CLI's source; DEC-316/DEC-319).
//
// version-parity.mjs and check-breaking-bump.mjs both import this, and release.yml does NOT
// override the checker's ref, so a repoint moves every reader together. opum-tasks has no `main`
// branch: its default is `dev`, whose package.json is @opum-ai/tasks. The repository also ships
// the @opum-ai/quest alias package, so `packageName` names the MODULE package that actually
// carries the version.
export const RELEASE_PEER = Object.freeze({
  repository: "opum-ai/opum-tasks",
  ref: "dev",
  packageName: "@opum-ai/tasks",
});
