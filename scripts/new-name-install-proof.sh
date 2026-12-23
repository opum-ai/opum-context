#!/usr/bin/env bash
# OCTX-958: clean-install proof of the command names.
#
# Runs scripts/new-name-install-proof.mjs under Node. The proof installs the already packed
# tarballs (launcher, platform package, alias package) into empty prefixes under its own HOME
# and a PATH that holds only node, git, system tools and the prefix, then checks every command
# named by the plugin skill, the generated bridges and the printed guides.
set -euo pipefail

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
exec node "$script_dir/new-name-install-proof.mjs" "$@"
