#!/usr/bin/env bash
# DEC-317 (a5): run the @opum-ai/lore alias on Windows through the npm .cmd shim it installs.
#
# The gap the ruling names: nothing ran the ALIAS launchers on Windows, where @opum-ai/lore runs
# the module's binary through npm's .cmd shim and the native receipts execute the module binary
# directly. release.yml's win32 legs (the package-qualification build matrix and
# release-gate-probe) each call this script once.
#
# Inputs:
#   --platform <win32-x64|win32-arm64>  the matrix entry whose legs run this
#   --packed-dir <dir>                  holds the packed module launcher tarball
#                                       (opum-ai-context-<version>.tgz) and this host's platform
#                                       tarball (opum-ai-context-<platform>-<version>.tgz)
#
# What it does:
#   1. packs ./npm/lore-alias (--ignore-scripts) with npm into a scratch directory;
#   2. installs the alias, module and platform tarballs in ONE `npm install --global
#      --ignore-scripts` into an isolated prefix. Naming both the alias tarball and the module
#      tarball in one command is the Opum-e2e finding: a global install of the alias alone links
#      only the alias bin, and one command naming both dedupes the module to one copy;
#   3. runs `lore --version` through the npm-generated .cmd shim the install linked, and fails
#      the leg on any non-zero exit or any output other than `<version> (@opum-ai/context)`
#      (DEC-317 (a10): under the alias marker --version names the module);
#   4. removes the scratch directory on exit.
set -euo pipefail

usage_error() {
  echo "::error::win32-alias-smoke: $1"
  exit 2
}

platform=""
packed_dir=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    --platform)
      [ "$#" -ge 2 ] || usage_error "--platform needs a value"
      platform="$2"
      shift 2
      ;;
    --packed-dir)
      [ "$#" -ge 2 ] || usage_error "--packed-dir needs a value"
      packed_dir="$2"
      shift 2
      ;;
    *)
      usage_error "unknown argument: $1"
      ;;
  esac
done

fail() {
  echo "::error::win32-alias-smoke: $1"
  exit 1
}

[ -n "$platform" ] || usage_error "--platform is required"
[ -n "$packed_dir" ] || usage_error "--packed-dir is required"
case "$platform" in
  win32-x64|win32-arm64) ;;
  *) usage_error "--platform must be win32-x64 or win32-arm64, got '$platform'" ;;
esac

# npm-package-arg runs its hosted-git check before the file fallback, so a one-segment relative
# --packed-dir such as `artifacts` makes `artifacts/opum-ai-context-<X>.tgz` parse as the GitHub
# shorthand `github:artifacts/opum-ai-context-<X>.tgz`: a remote fetch from an account anyone can
# claim, and the install fails (release.yml PACKED_DIR=artifacts, #114 B1). Prefix a relative path
# with `./` so npm reads it as a local file; absolute paths (POSIX, Windows drive, UNC) stay as-is.
case "$packed_dir" in
  /*|./*|../*|[A-Za-z]:*|\\\\*) ;;
  *) packed_dir="./$packed_dir" ;;
esac

version="$(node -p "require('./package.json').version")"
[ -n "$version" ] || fail "could not read the version from ./package.json"

module_tgz="$packed_dir/opum-ai-context-${version}.tgz"
platform_tgz="$packed_dir/opum-ai-context-${platform}-${version}.tgz"
[ -s "$module_tgz" ] || fail "the packed module tarball is missing or empty: $module_tgz"
[ -s "$platform_tgz" ] || fail "the packed platform tarball is missing or empty: $platform_tgz"

smoke_root="${RUNNER_TEMP:-${TMPDIR:-/tmp}}/lore-win32-alias-smoke-${platform}-$$"
rm -rf "$smoke_root"
mkdir -p "$smoke_root/packed" "$smoke_root/prefix"
cleanup() {
  rm -rf "$smoke_root" || true
}
trap cleanup EXIT

# An empty npm config pair, so a user or global npmrc cannot change what this install does (the
# same isolation benchmark/ladybug/package-qualification.ts uses). The cache lives in the scratch.
userconfig="$smoke_root/npm-user.npmrc"
globalconfig="$smoke_root/npm-global.npmrc"
: > "$userconfig"
: > "$globalconfig"

npm_config_cache="$smoke_root/npm-cache" \
npm_config_userconfig="$userconfig" \
npm_config_globalconfig="$globalconfig" \
npm_config_audit=false \
npm_config_fund=false \
npm_config_update_notifier=false \
  npm pack --ignore-scripts --pack-destination "$smoke_root/packed" ./npm/lore-alias >/dev/null

alias_tgz="$smoke_root/packed/opum-ai-lore-${version}.tgz"
[ -s "$alias_tgz" ] || fail "the alias tarball was not packed at ${version}: $alias_tgz"

echo "win32-alias-smoke: installing the alias, module and ${platform} package at ${version} in one npm global install"
npm_config_cache="$smoke_root/npm-cache" \
npm_config_userconfig="$userconfig" \
npm_config_globalconfig="$globalconfig" \
npm_config_audit=false \
npm_config_fund=false \
npm_config_update_notifier=false \
npm_config_prefix="$smoke_root/prefix" \
  npm install --global --ignore-scripts "$alias_tgz" "$module_tgz" "$platform_tgz"

if [ "${RUNNER_OS:-}" = "Windows" ]; then
  shim="$smoke_root/prefix/lore.cmd"
else
  shim="$smoke_root/prefix/bin/lore"
fi
[ -f "$shim" ] || fail "the installed npm shim is missing: $shim (the alias was not linked)"

set +e
output="$("$shim" --version 2>&1)"
status=$?
set -e
output="$(printf '%s' "$output" | tr -d '\r')"
if [ "$status" -ne 0 ]; then
  fail "lore --version through the installed shim exited ${status}: ${output}"
fi
expected="${version} (@opum-ai/context)"
if [ "$output" != "$expected" ]; then
  fail "lore --version through the installed shim printed '${output}', expected '${expected}'"
fi
echo "win32-alias-smoke: lore --version through the installed shim passed: ${output}"
