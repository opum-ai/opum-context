#!/usr/bin/env bash
# After publication, from the real npm: published-more.sh <add|upgrade> <exact version> <new empty dir>
set -euo pipefail
K=$1; V=$2; D=$3; [[ "$V" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "exact version needed"; exit 2; }
mkdir -p "$D/project" "$D/home"; export HOME="$D/home" OPUM_NO_UPDATE_CHECK=1 OPUM_CONTEXT_QUEST_ACTOR=t OPUM_CONTEXT_QUEST_ACTOR_KIND=human LORE_QUEST_ACTOR=t LORE_QUEST_ACTOR_KIND=human
run(){ echo "\$ $*"; local rc=0; "$@" > "$D/out" 2>&1 || rc=$?; tail -n 25 "$D/out" | cut -c1-300; if [ $rc != 0 ]; then echo "RED: exit $rc: $*"; exit 1; fi; }
wantv(){ local g; g=$("$1" --version); echo "$1: $g"; case "$g" in "$2"|"$2 "*) ;; *) echo "RED: WRONG VERSION of $1, wanted $2"; exit 1;; esac; }
has(){ [ -e "$1" ] || { echo "RED: missing $1"; exit 1; }; }
P=$(node -p 'process.platform+"-"+process.arch'); echo "node arch: $P"
cd "$D/project"; git init -q .; git config user.email t@example.invalid; git config user.name t; git config core.autocrlf false
if [ "$K" = add ]; then
  run npm i -g "@opum-ai/core@$V"; wantv opum "$V"; run opum add tasks; run opum add context
  wantv opum-tasks "$V"; wantv opum-context "$V"; run opum list
  run opum tasks init --name Demo --task-id-prefix DEM; run opum tasks task create "First task" --actor t --actor-kind human
  run opum context init --yes; run opum context new Story "Demo story"; run opum context link stories/demo-story DEM-1; run opum context sync; run opum context check
else
  OLD=0.15.1; run npm install -g "@opum-ai/lore@$OLD" "@opum-ai/quest@$OLD"; wantv quest $OLD; wantv lore $OLD
  run quest init --name Demo --task-id-prefix DEM; run quest task create "First task" --actor t --actor-kind human
  run lore init --yes; run lore new Story "Demo story"; run lore link stories/demo-story DEM-1; run lore sync; run lore check
  has .quest; has .lore; git add -A; git commit -qm old
  run npm install -g "@opum-ai/lore@$V" "@opum-ai/quest@$V"; wantv quest "$V"; wantv lore "$V"
  run quest migrate; run lore migrate; has .opum/tasks; has .opum/context
  [ ! -e .quest ] && [ ! -e .lore ] || { echo "RED: an old folder is still there"; exit 1; }
  rc=0; lore check > "$D/out" 2>&1 || rc=$?; echo "check before sync: exit $rc"; tail -n 6 "$D/out" | cut -c1-300
  run lore sync; run lore check
fi
if [ "$K" = add ]; then T=opum-tasks; else T=quest; fi
"$T" task view DEM-1 --json > "$D/view.json"; node -e 'if(!require("fs").readFileSync(process.argv[1],"utf8").includes("First task")) process.exit(1)' "$D/view.json" || { echo "RED: task lost"; exit 1; }
echo "PUBLISHED $K PASS $V $P"
