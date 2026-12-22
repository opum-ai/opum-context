#!/usr/bin/env bash
# OCTX-956: run the compiled program with, then without, Homebrew's openssl@3.
set -euo pipefail
fail() { echo "::error::openssl-missing-smoke: $1"; exit 1; }
bin="$(cd "$(dirname "$1")" && pwd)/$(basename "$1")"
opt="$(brew --prefix openssl@3)"
[ -f "$opt/lib/libssl.3.dylib" ] || fail "openssl@3 is not installed: no positive control"
keg="$(cd "$opt" && pwd -P)"
hidden="$keg.octx956"
work="$(mktemp -d)"
restore() { [ ! -d "$hidden" ] || mv "$hidden" "$keg"; rm -rf "$work"; }
trap restore EXIT
mkdir -p "$work/.lore" "$work/docs/reference"
printf '[tracker]\nbackend = "none"\n' > "$work/.lore/config.toml"
printf -- '---\ntype: Reference\ntitle: Alpha\n---\nalpha\n' > "$work/docs/reference/alpha.md"
git init -q "$work"
cd "$work"
"$bin" --json query alpha > out 2> err || fail "control run failed: $(cat err)"
grep -Eq '"backend": ?"indexed"' out || fail "control did not use the index: $(cat err)"
if grep -q 'needs OpenSSL 3' err; then fail "control printed the warning"; fi
mv "$keg" "$hidden"
[ ! -e "$opt/lib/libssl.3.dylib" ] || fail "openssl@3 is still visible"
if OPUM_CONTEXT_INTERNAL_PACKAGE_QUALIFICATION=require-indexed "$bin" --json query alpha > out 2> raw; then
  fail "the addon still loaded"
fi
cat raw
grep -Eq 'Library not loaded: .*lib(ssl|crypto)\.3\.dylib' raw || fail "unexpected load error"
"$bin" --json query alpha > out 2> err || fail "fallback run failed: $(cat err)"
cat err
grep -Eq '"backend": ?"reference"' out || fail "no fallback"
grep -Fq 'brew install openssl@3' err || fail "the warning does not name the fix"
