set -euo pipefail
# usage: n18.sh <folder with node_modules/.bin> <empty work folder>
B="$1/node_modules/.bin"; W="$2"; mkdir -p "$W/ctx" "$W/tasks"
run() { echo "\$ $*"; "$B/$1" "${@:2}" | tail -4; }
echo "node $(node --version)"; node -e 'if (!process.version.startsWith("v18.")) process.exit(1)'
run opum-context --version; run lore --version; run opum-tasks --version; run quest --version
cd "$W/ctx"; git init -q .; git config user.name t; git config user.email t@example.invalid
run opum-context init --yes --no-tracker
run opum-context new adr "Runs on Node 18"
grep -rl "Runs on Node 18" docs | grep -q . || { echo "WRITE MISSING (context)"; exit 1; }
run opum-context check
cd "$W/tasks"; git init -q .; git config user.name t; git config user.email t@example.invalid
run opum-tasks init
run opum-tasks task create "Runs on Node 18" --actor ci --actor-kind human --json
run opum-tasks task list | tee ../list.txt
grep -q "Runs on Node 18" ../list.txt || { echo "WRITE MISSING (tasks)"; exit 1; }
run opum-tasks overview
echo "ALL COMMANDS PASSED"
