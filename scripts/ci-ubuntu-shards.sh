#!/usr/bin/env bash
# OCTX-952: print every test file once, sorted; fail closed. Used by the ubuntu and macOS Test arms.
set -euo pipefail
cd "${1:-.}"
pattern='[._](test|spec)\.(js|jsx|ts|tsx|mjs|cjs|mts|cts)$'
pick() { sed 's|^\./||' | { grep -E "$pattern" || true; } | { grep -v '^tests/' || true; } | LC_ALL=C sort; }
parts=$(git ls-files | pick)
disk=$(find . -name node_modules -prune -o -name '.?*' -prune -o -type f -print | pick)
if [[ -z "$parts" ]]; then echo "::error::no test files found" >&2; exit 1; fi
if [[ "$parts" != "$disk" ]]; then
  echo "::error::the partition is not the test files on disk (missing, extra or duplicated):" >&2
  diff <(printf '%s\n' "$parts") <(printf '%s\n' "$disk") >&2 || true
  exit 1
fi
printf '%s\n' "$parts"
