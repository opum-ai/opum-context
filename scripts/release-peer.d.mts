// The release-path pair peer (OCTX-898). One declaration for version-parity, the breaking-bump
// gate and the release workflow's dry-run rehearsal.
export const RELEASE_PEER: Readonly<{
  repository: string;
  ref: string;
  packageName: string;
}>;
