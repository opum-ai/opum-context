node scripts/shipped-readme-version.mjs --tarball "$ROOT_TARBALL"
if [ "$MODE" = "release" ]; then
  node scripts/shipped-readme-version.mjs --tarball "$RC_TARBALL"
fi
