#!/usr/bin/env bash
# After publication: a clean install from the real npm, one small project, check. Usage: published-install.sh <version> <new empty dir>
set -euo pipefail
[[ "${1:-}" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "exact version needed"; exit 2; }
V=$1; D=$2; mkdir -p "$D/project" "$D/home"; R="--registry=https://registry.npmjs.org/ --@opum-ai:registry=https://registry.npmjs.org/"
export HOME="$D/home" OPUM_NO_UPDATE_CHECK=1 OPUM_CONTEXT_QUEST_ACTOR=t OPUM_CONTEXT_QUEST_ACTOR_KIND=human
npm install -g $R --no-audit --no-fund "@opum-ai/tasks@$V" "@opum-ai/context@$V"
t=$(opum-tasks --version); c=$(opum-context --version); echo "tasks: $t"; echo "context: $c"
case "$t" in "$V"|"$V "*) ;; *) echo "WRONG VERSION of tasks, wanted $V"; exit 1;; esac
case "$c" in "$V"|"$V "*) ;; *) echo "WRONG VERSION of context, wanted $V"; exit 1;; esac
cd "$D/project"; git init -q .; git config user.email t@example.invalid; git config user.name t
opum-tasks init --name Demo --task-id-prefix DEM > /dev/null
opum-tasks task create "First task" --actor t --actor-kind human > /dev/null
opum-context init --yes > /dev/null; opum-context new Story "Demo story"
opum-context link stories/demo-story DEM-1; opum-context sync; opum-context check
opum-tasks task view DEM-1 --json | node -e 'const s=require("fs").readFileSync(0,"utf8"); if(!s.includes("First task")) process.exit(1)'
G=$(npm root -g); found=$(cd "$G" && find . -type d \( -path '*@opum-ai/tasks-*' -o -path '*@opum-ai/context-*' \) -prune -print | sed 's|.*@opum-ai/||' | sort | tr '\n' ' ')
echo "node arch: $(node -p 'process.platform+"-"+process.arch')"; echo "platform packages: $found"
P=$(node -p 'process.platform+"-"+process.arch'); [ "$found" = "context-$P tasks-$P " ] || { echo "WRONG PLATFORM PACKAGES"; exit 1; }
echo "PUBLISHED INSTALL PASS $V $(uname -sm)"
