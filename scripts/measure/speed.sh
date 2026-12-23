#!/usr/bin/env bash
# speed.sh <old program> <new program>: check and sync in a small and a larger clean repository
set -euo pipefail
base=$(mktemp -d)
for n in 0 300; do
  r="$base/r$n"; mkdir -p "$r"; cd "$r"; git init -q .; git config user.email t@example.invalid; git config user.name t; git config core.autocrlf false
  "$1" init --yes --tracker none > /dev/null
  mkdir -p docs/notes; for ((i = 1; i <= n; i++)); do printf -- '---\ntype: Reference\ntitle: Page %s\n---\n\n# Page %s\n\nSee [the index](/index.md).\n' "$i" "$i" > "docs/notes/p$i.md"; done
  "$1" sync > /dev/null; git add -A; git commit -qm start; "$1" sync > /dev/null; git add -A; git commit -qm sync --allow-empty; "$1" sync > /dev/null
  echo "repository with $n extra pages, changed after sync: $(git status --porcelain | wc -l)"
  node "$OLDPWD_START/scripts/measure/speed.mjs" "$1" "$2" "$r"
done
