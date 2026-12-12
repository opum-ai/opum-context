import { readFileSync } from "node:fs";
import { join } from "node:path";

import { STAGE_PLAN_IF } from "./candidate-workflow-scan";

// The structural scanner over .github/workflows/release.yml's DEC-331 (a7) credential job
// (OCTX-870). It scans the PARSED document, never a substring of the raw file; the raw text is
// read only by yamlKeyProblems, for duplicate and merge keys that YAML silently collapses.
//
// THE JOB IT GUARDS. `publish` is the one job in the workflow that holds secrets.NPM_STAGE_TOKEN,
// `environment: npm-release` and `id-token: write`. Under DEC-331 (a7) option B it must run NO
// checkout and NO repository code: only SHA-pinned actions, the version-pinned npm and inline
// pinned bash. Everything that needs the tree or node runs in the secret-free `stage-plan` job,
// which feeds it through validated `needs` outputs only.
//
// Every rule here is proved red by a minimal mutation of the real file in
// test/release-credential-scan.test.ts, beside the green case (the real file scans clean).
//
// D (the forbidden names): BASH_ENV, ENV, NODE_OPTIONS, GITHUB_ENV and GITHUB_PATH are refused
// ABSOLUTELY in the credential job's text. The pinned prelude refuses the first three AT RUNTIME
// by matching variable names read from `env`, with patterns written so the literal names do not
// appear (`BA*_ENV`, `E""NV`, `NODE*_OPTIONS`); GITHUB_ENV and GITHUB_PATH are always set by the
// runner and are harmless to READ, so they are refused in TEXT only -- no step may WRITE them,
// which is the vector that would introduce a code-running variable into a later step. Because no
// literal of the five appears, the scanner needs no exemption at all.

/** Duplicate mapping keys, merge keys and anchors or aliases in the raw text. Bun.YAML keeps the
 * LAST of two equal keys silently, so a second `publish:` or `steps:` would replace the reviewed
 * one; the parsed document cannot see it, so this reads the lines. Block scalars are skipped. */
export function yamlKeyProblems(source: string): string[] {
  const problems: string[] = [];
  const frames: Array<{ col: number; keys: Set<string> }> = [];
  let block = -1;
  source.split("\n").forEach((raw, n) => {
    const line = raw.replace(/\s+$/, "");
    const indent = line.length - line.trimStart().length;
    if (block >= 0) {
      if (line === "" || indent > block) return;
      block = -1;
    }
    if (/^\s*(#|$)/.test(line)) return;
    let col = indent;
    let rest = line.trimStart();
    let fresh = false;
    while (rest.startsWith("- ")) {
      col += 2;
      rest = rest.slice(2).trimStart();
      fresh = true;
    }
    if (/(^|[:\s])[&*][\w-]+/.test(rest.replace(/\$\{\{.*?\}\}/g, "").replace(/(["']).*?\1/g, "")))
      problems.push(`line ${n + 1}: a YAML anchor or alias`);
    const rawKey = /^("[^"]*"|'[^']*'|[^\s#'"][^:]*?):(\s|$)/.exec(rest)?.[1];
    if (rawKey === undefined) return;
    const key = rawKey
      .trim()
      .replace(/^(["'])(.*)\1$/, "$2")
      .trim();
    if (key === "<<") problems.push(`line ${n + 1}: a << merge key`);
    while (frames.length && frames[frames.length - 1]!.col > col) frames.pop();
    if (fresh || frames.length === 0 || frames[frames.length - 1]!.col < col) {
      while (fresh && frames.length && frames[frames.length - 1]!.col >= col) frames.pop();
      frames.push({ col, keys: new Set() });
    }
    const top = frames[frames.length - 1]!;
    if (top.keys.has(key)) problems.push(`line ${n + 1}: duplicate key ${key}`);
    top.keys.add(key);
    if (/:\s*[|>][+-]?\d*\s*$/.test(rest)) block = col;
  });
  return problems;
}

export const PRELUDE =
  'set -euo pipefail\n# DEC-331 (a7) PRELUDE, byte-identical in every run step of this job. Resolve the\n# toolchain under the runner toolcache, refuse every variable that could run code or\n# redirect a credential, and refuse a foreign npm config. It runs before this step\n# reads any token. (The refuse list is built from variable NAMES read from `env`, so\n# the literal dangerous names do not appear in this job\'s text at all.)\nnpm_bin="$(command -v npm)"\nnode_bin="$(command -v node)"\n# The pinned toolcache paths the ONE permitted node invocation uses: <node>/bin/node and\n# <node>/lib/node_modules/npm, whose bundled pacote and tar are required by absolute path.\nnode_root="$(/usr/bin/dirname "$(/usr/bin/dirname "$node_bin")")"\nnpm_root="$node_root/lib/node_modules/npm"\ntoolcache="${RUNNER_TOOL_CACHE:-/opt/hostedtoolcache}"\ncase "$npm_bin" in "$toolcache"/node/*) ;; *) echo "::error::npm does not resolve into the runner toolcache\'s node; refusing. Nothing was staged."; exit 1 ;; esac\ncase "$node_bin" in "$toolcache"/node/*) ;; *) echo "::error::node does not resolve into the runner toolcache\'s node; refusing. Nothing was staged."; exit 1 ;; esac\nwhile IFS= read -r name; do\n  case "$name" in\n    BA*_ENV|E""NV|NODE*_OPTIONS|LD_*|DYLD_*|*_PROXY|*_proxy|SSL_CERT_*|NODE_EXTRA_CA_CERTS|NODE_TLS_*|GIT_*)\n      echo "::error::$name is set in the credential job; refusing. Nothing was staged."\n      exit 1 ;;\n    npm_config_*|NPM_CONFIG_*)\n      case "$name" in\n        NPM_CONFIG_USERCONFIG) ;;\n        *) echo "::error::$name is set in the credential job; refusing. Nothing was staged."; exit 1 ;;\n      esac ;;\n  esac\ndone < <(compgen -e)\ntest ! -e .npmrc && test ! -L .npmrc || { echo "::error::a .npmrc exists in the working directory; refusing. Nothing was staged."; exit 1; }\ntest ! -e "$HOME/.npmrc" && test ! -L "$HOME/.npmrc" || { echo "::error::a .npmrc exists in the home directory; refusing. Nothing was staged."; exit 1; }\n[ "${NPM_CONFIG_USERCONFIG:-}" = "$RUNNER_TEMP/.npmrc" ] || { echo "::error::the npm userconfig is not setup-node\'s file; refusing. Nothing was staged."; exit 1; }\ntest -f "$RUNNER_TEMP/.npmrc" || { echo "::error::setup-node\'s npm userconfig is missing; refusing. Nothing was staged."; exit 1; }\nexpected="$(printf \'%s\\n%s\\n%s\' \'//registry.npmjs.org/:_authToken=${NODE_AUTH_TOKEN}\' \'registry=https://registry.npmjs.org/\' \'always-auth=false\')"\n[ "$(<"$RUNNER_TEMP/.npmrc")" = "$expected" ] || { echo "::error::the npm userconfig is not exactly setup-node\'s content; refusing. Nothing was staged."; exit 1; }\nglobalconfig="$(/usr/bin/dirname "$(/usr/bin/dirname "$npm_bin")")/etc/npmrc"\n[ ! -e "$globalconfig" ] || { echo "::error::an npm globalconfig is in effect ($globalconfig); refusing. Nothing was staged."; exit 1; }\n# The npm that will run MUST be the pinned toolcache npm\'s own CLI, not an earlier PATH\n# entry; and the node that runs it is the pinned toolcache node. Both are checked before\n# this step reads a token or runs any npm command.\nnpm_resolved="$(/usr/bin/readlink -f "$npm_bin")"\nif [ "$npm_resolved" != "$(/usr/bin/readlink -f "$npm_root/bin/npm-cli.js")" ]; then\n  echo "::error::$npm_bin does not resolve to ${npm_root}/bin/npm-cli.js; refusing. Nothing was staged."\n  exit 1\nfi\nnode_sha="$(/usr/bin/shasum -a 256 "$node_bin" | /usr/bin/awk \'{print $1}\')"\nif [ "$node_sha" != "33a44002e9325102d5c6b62ded489d780fa5de598991538bc3c83187718ce48f" ]; then\n  echo "::error::the toolcache node binary ${node_bin} hashes to ${node_sha}, not the pinned 33a44002...; refusing. Nothing was staged."\n  exit 1\nfi';
export const INSTALL_RUN =
  'set -euo pipefail\n# DEC-331 (a7) PRELUDE, byte-identical in every run step of this job. Resolve the\n# toolchain under the runner toolcache, refuse every variable that could run code or\n# redirect a credential, and refuse a foreign npm config. It runs before this step\n# reads any token. (The refuse list is built from variable NAMES read from `env`, so\n# the literal dangerous names do not appear in this job\'s text at all.)\nnpm_bin="$(command -v npm)"\nnode_bin="$(command -v node)"\n# The pinned toolcache paths the ONE permitted node invocation uses: <node>/bin/node and\n# <node>/lib/node_modules/npm, whose bundled pacote and tar are required by absolute path.\nnode_root="$(/usr/bin/dirname "$(/usr/bin/dirname "$node_bin")")"\nnpm_root="$node_root/lib/node_modules/npm"\ntoolcache="${RUNNER_TOOL_CACHE:-/opt/hostedtoolcache}"\ncase "$npm_bin" in "$toolcache"/node/*) ;; *) echo "::error::npm does not resolve into the runner toolcache\'s node; refusing. Nothing was staged."; exit 1 ;; esac\ncase "$node_bin" in "$toolcache"/node/*) ;; *) echo "::error::node does not resolve into the runner toolcache\'s node; refusing. Nothing was staged."; exit 1 ;; esac\nwhile IFS= read -r name; do\n  case "$name" in\n    BA*_ENV|E""NV|NODE*_OPTIONS|LD_*|DYLD_*|*_PROXY|*_proxy|SSL_CERT_*|NODE_EXTRA_CA_CERTS|NODE_TLS_*|GIT_*)\n      echo "::error::$name is set in the credential job; refusing. Nothing was staged."\n      exit 1 ;;\n    npm_config_*|NPM_CONFIG_*)\n      case "$name" in\n        NPM_CONFIG_USERCONFIG) ;;\n        *) echo "::error::$name is set in the credential job; refusing. Nothing was staged."; exit 1 ;;\n      esac ;;\n  esac\ndone < <(compgen -e)\ntest ! -e .npmrc && test ! -L .npmrc || { echo "::error::a .npmrc exists in the working directory; refusing. Nothing was staged."; exit 1; }\ntest ! -e "$HOME/.npmrc" && test ! -L "$HOME/.npmrc" || { echo "::error::a .npmrc exists in the home directory; refusing. Nothing was staged."; exit 1; }\n[ "${NPM_CONFIG_USERCONFIG:-}" = "$RUNNER_TEMP/.npmrc" ] || { echo "::error::the npm userconfig is not setup-node\'s file; refusing. Nothing was staged."; exit 1; }\ntest -f "$RUNNER_TEMP/.npmrc" || { echo "::error::setup-node\'s npm userconfig is missing; refusing. Nothing was staged."; exit 1; }\nexpected="$(printf \'%s\\n%s\\n%s\' \'//registry.npmjs.org/:_authToken=${NODE_AUTH_TOKEN}\' \'registry=https://registry.npmjs.org/\' \'always-auth=false\')"\n[ "$(<"$RUNNER_TEMP/.npmrc")" = "$expected" ] || { echo "::error::the npm userconfig is not exactly setup-node\'s content; refusing. Nothing was staged."; exit 1; }\nglobalconfig="$(/usr/bin/dirname "$(/usr/bin/dirname "$npm_bin")")/etc/npmrc"\n[ ! -e "$globalconfig" ] || { echo "::error::an npm globalconfig is in effect ($globalconfig); refusing. Nothing was staged."; exit 1; }\n# The npm that will run MUST be the pinned toolcache npm\'s own CLI, not an earlier PATH\n# entry; and the node that runs it is the pinned toolcache node. Both are checked before\n# this step reads a token or runs any npm command.\nnpm_resolved="$(/usr/bin/readlink -f "$npm_bin")"\nif [ "$npm_resolved" != "$(/usr/bin/readlink -f "$npm_root/bin/npm-cli.js")" ]; then\n  echo "::error::$npm_bin does not resolve to ${npm_root}/bin/npm-cli.js; refusing. Nothing was staged."\n  exit 1\nfi\nnode_sha="$(/usr/bin/shasum -a 256 "$node_bin" | /usr/bin/awk \'{print $1}\')"\nif [ "$node_sha" != "33a44002e9325102d5c6b62ded489d780fa5de598991538bc3c83187718ce48f" ]; then\n  echo "::error::the toolcache node binary ${node_bin} hashes to ${node_sha}, not the pinned 33a44002...; refusing. Nothing was staged."\n  exit 1\nfi\nnpm() { /usr/bin/env -i PATH="$PATH" HOME="$HOME" "$npm_bin" "$@" </dev/null; }\n# The pinned node is the official node-v24.24.0-linux-x64 distribution: its .tar.gz\n# archive (node-v24.24.0-linux-x64.tar.gz) has sha256\n# dde10a3a9dc4b3a942ecd0aef322dd9ed3ad869eebe7988cfba8101efd6ea937 (nodejs.org\'s\n# SHASUMS256.txt for v24.24.0). The prelude above checks bin/node\'s sha256; this comment\n# retains the archive identity the pin was derived from.\n# (1) npm 12.2.3 IS INSTALLED FROM A VERIFIED TARBALL. `npm pack` fetches it, the file\'s\n# sha512 is compared to the registry\'s pinned dist.integrity BEFORE it is installed, and\n# only that verified file is installed, with --ignore-scripts.\n[ -x /usr/bin/openssl ] || { echo "::error::/usr/bin/openssl is missing; refusing. Nothing was staged."; exit 1; }\nnpm_pin_dir="$(/usr/bin/mktemp -d)"\nnpm pack npm@12.2.3 --registry=https://registry.npmjs.org/ --@opum-ai:registry=https://registry.npmjs.org/ --pack-destination "$npm_pin_dir" >/dev/null\nnpm_pin_tgz="$npm_pin_dir/npm-12.2.3.tgz"\n[ -f "$npm_pin_tgz" ] || { echo "::error::npm pack did not produce ${npm_pin_tgz}; refusing. Nothing was staged."; exit 1; }\nnpm_pin_got="sha512-$(/usr/bin/openssl dgst -sha512 -binary "$npm_pin_tgz" | /usr/bin/openssl base64 -A)"\nif [ "$npm_pin_got" != "sha512-ovmNRRe76Jvcp1E6iOePQ6H9Zr4XMOrqgfaeGNhtRvP3XSl2Lo/a9C1N5/jRlLLrsqCem/omgGdZHpZ5a6yn1Q==" ]; then\n  echo "::error::the npm@12.2.3 tarball hashes to ${npm_pin_got}, not the pinned registry dist.integrity; refusing. Nothing was staged."\n  exit 1\nfi\nnpm install -g "$npm_pin_tgz" --ignore-scripts --registry=https://registry.npmjs.org/ --@opum-ai:registry=https://registry.npmjs.org/\n# Keep the verified tarball for the stage step\'s tree proof; the pin directory goes away.\n/bin/cp "$npm_pin_tgz" "$RUNNER_TEMP/npm-12.2.3.tgz"\n/bin/rm -rf "$npm_pin_dir"\n# (1b) THE NPM TREE THAT RUNS IS THE VERIFIED TARBALL\'S CONTENT. `npm install -g` wrote\n# $npm_root from the verified tarball; extracting that same tarball with /usr/bin/tar and\n# comparing it against the installed tree proves the two are the same content. The comparison\n# is `/usr/bin/diff -r --no-dereference` with NO exclusions, and its output must be EXACTLY one line:\n# `Only in $npm_root/node_modules: .bin`. npm\'s POSIX global install is <prefix>/lib/node_modules/npm,\n# and it creates that one directory with one relative symlink per bundled bin. Measured 2026-12-10\n# by the leader (opum-core; runner npm 10.9.8/10.9.9, isolated `--prefix`):\n# `npm install -g npm-12.2.3.tgz --ignore-scripts` adds node_modules/.bin and NOTHING else -- no\n# lockfile -- with exactly nine links: arborist, cssesc, installed-package-contents, node-gyp,\n# node-which, nopt, pacote, qrcode-terminal, semver. A plain `/usr/bin/diff -r` therefore false-refuses\n# every real run. The one accepted difference is bounded: (a) the verified tarball contains no\n# .bin entry at all; (b) the installed tree\'s only .bin is $npm_root/node_modules/.bin; (c) every\n# entry there is a symlink whose realpath sits under $npm_root/node_modules/; and (d) the entry\n# names are exactly the measured nine. Any other difference refuses fail-closed.\nnpm_pin_tgz="$RUNNER_TEMP/npm-12.2.3.tgz"\n[ -f "$npm_pin_tgz" ] || { echo "::error::the verified npm-12.2.3.tgz is missing from the runner temp directory; refusing. Nothing was staged."; exit 1; }\nnpm_pin_extract="$(/usr/bin/mktemp -d)"\ntrap \'/bin/rm -rf "$npm_pin_extract"\' EXIT\n/bin/cp "$npm_pin_tgz" "$npm_pin_extract/npm-12.2.3.tgz" || { echo "::error::could not copy the verified npm-12.2.3.tgz into a fresh directory; refusing. Nothing was staged."; exit 1; }\nnpm_pin_got="sha512-$(/usr/bin/shasum -a 512 "$npm_pin_extract/npm-12.2.3.tgz" | /usr/bin/awk \'{print $1}\' | /usr/bin/xxd -r -p | /usr/bin/base64 | /usr/bin/tr -d \'\\n\')"\nif [ "$npm_pin_got" != "sha512-ovmNRRe76Jvcp1E6iOePQ6H9Zr4XMOrqgfaeGNhtRvP3XSl2Lo/a9C1N5/jRlLLrsqCem/omgGdZHpZ5a6yn1Q==" ]; then\n  echo "::error::the copied npm-12.2.3.tgz hashes to ${npm_pin_got}, not the pinned registry dist.integrity; refusing. Nothing was staged."\n  exit 1\nfi\n/usr/bin/tar -xzf "$npm_pin_extract/npm-12.2.3.tgz" -C "$npm_pin_extract" || { echo "::error::could not extract the verified npm-12.2.3.tgz; refusing. Nothing was staged."; exit 1; }\nnpm_tgz_bin_dirs="$(/usr/bin/find "$npm_pin_extract/package" -name .bin -print)"\nif [ -n "$npm_tgz_bin_dirs" ]; then\n  echo "::error::the verified npm-12.2.3.tgz contains a .bin entry; refusing. Nothing was staged."\n  exit 1\nfi\nnpm_tree_rc=0\nnpm_tree_out="$(/usr/bin/diff -r --no-dereference "$npm_pin_extract/package" "$npm_root")" || npm_tree_rc=$?\nif [ "$npm_tree_rc" -ne 1 ] || [ "$npm_tree_out" != "Only in $npm_root/node_modules: .bin" ]; then\n  printf \'%s\\n\' "$npm_tree_out" > "$RUNNER_TEMP/npm-tree.diff"\n  /usr/bin/head -50 "$RUNNER_TEMP/npm-tree.diff"\n  echo "::error::the npm tree at ${npm_root} is not the verified npm-12.2.3.tgz\'s package/ contents; refusing. Nothing was staged."\n  exit 1\nfi\nnpm_bin_dirs="$(/usr/bin/find "$npm_root" -name .bin -print)"\nif [ "$npm_bin_dirs" != "$npm_root/node_modules/.bin" ]; then\n  echo "::error::the installed npm tree\'s .bin entries are not exactly ${npm_root}/node_modules/.bin; refusing. Nothing was staged."\n  exit 1\nfi\nif [ -n "$(/usr/bin/find "$npm_root/node_modules/.bin" -mindepth 1 ! -type l -print)" ]; then\n  echo "::error::the installed npm tree\'s node_modules/.bin contains a non-symlink; refusing. Nothing was staged."\n  exit 1\nfi\nnpm_bin_names="$(/usr/bin/find "$npm_root/node_modules/.bin" -mindepth 1 -maxdepth 1 -print | /usr/bin/sed \'s#.*/##\' | /usr/bin/sort | /usr/bin/tr \'\\n\' \' \')"\nif [ "$npm_bin_names" != "arborist cssesc installed-package-contents node-gyp node-which nopt pacote qrcode-terminal semver " ]; then\n  echo "::error::the installed npm tree\'s node_modules/.bin entries are [${npm_bin_names}], not the exact nine npm 12.2.3 symlinks; refusing. Nothing was staged."\n  exit 1\nfi\nnpm_root_real="$(/usr/bin/readlink -f "$npm_root")"\nwhile IFS= read -r npm_bin_link; do\n  npm_bin_target="$(/usr/bin/readlink -f "$npm_bin_link")" || { echo "::error::a ${npm_root}/node_modules/.bin entry does not resolve; refusing. Nothing was staged."; exit 1; }\n  case "$npm_bin_target" in\n    "$npm_root_real/node_modules"/*) ;;\n    *) echo "::error::a ${npm_root}/node_modules/.bin entry resolves outside ${npm_root}/node_modules (${npm_bin_target}); refusing. Nothing was staged."; exit 1 ;;\n  esac\ndone < <(/usr/bin/find "$npm_root/node_modules/.bin" -mindepth 1 -maxdepth 1 -print)\n/bin/rm -rf "$npm_pin_extract"\nif ! npm stage publish --help --registry=https://registry.npmjs.org/ --@opum-ai:registry=https://registry.npmjs.org/ >/dev/null 2>&1; then\n  echo "::error::this npm has no \'npm stage\' command: \'npm stage publish --help\' exited non-zero. DEC-331 stages with \'npm stage publish\', which needs npm 12.2.3 or later, and the exact pin above did not deliver it. Nothing was staged."\n  exit 1\nfi\necho "the exact npm pin at ${npm_bin} carries \'npm stage\' (presence, never a version comparison)"\n';
export const TOKEN_RUN =
  'set -euo pipefail\n# DEC-331 (a7) PRELUDE, byte-identical in every run step of this job. Resolve the\n# toolchain under the runner toolcache, refuse every variable that could run code or\n# redirect a credential, and refuse a foreign npm config. It runs before this step\n# reads any token. (The refuse list is built from variable NAMES read from `env`, so\n# the literal dangerous names do not appear in this job\'s text at all.)\nnpm_bin="$(command -v npm)"\nnode_bin="$(command -v node)"\n# The pinned toolcache paths the ONE permitted node invocation uses: <node>/bin/node and\n# <node>/lib/node_modules/npm, whose bundled pacote and tar are required by absolute path.\nnode_root="$(/usr/bin/dirname "$(/usr/bin/dirname "$node_bin")")"\nnpm_root="$node_root/lib/node_modules/npm"\ntoolcache="${RUNNER_TOOL_CACHE:-/opt/hostedtoolcache}"\ncase "$npm_bin" in "$toolcache"/node/*) ;; *) echo "::error::npm does not resolve into the runner toolcache\'s node; refusing. Nothing was staged."; exit 1 ;; esac\ncase "$node_bin" in "$toolcache"/node/*) ;; *) echo "::error::node does not resolve into the runner toolcache\'s node; refusing. Nothing was staged."; exit 1 ;; esac\nwhile IFS= read -r name; do\n  case "$name" in\n    BA*_ENV|E""NV|NODE*_OPTIONS|LD_*|DYLD_*|*_PROXY|*_proxy|SSL_CERT_*|NODE_EXTRA_CA_CERTS|NODE_TLS_*|GIT_*)\n      echo "::error::$name is set in the credential job; refusing. Nothing was staged."\n      exit 1 ;;\n    npm_config_*|NPM_CONFIG_*)\n      case "$name" in\n        NPM_CONFIG_USERCONFIG) ;;\n        *) echo "::error::$name is set in the credential job; refusing. Nothing was staged."; exit 1 ;;\n      esac ;;\n  esac\ndone < <(compgen -e)\ntest ! -e .npmrc && test ! -L .npmrc || { echo "::error::a .npmrc exists in the working directory; refusing. Nothing was staged."; exit 1; }\ntest ! -e "$HOME/.npmrc" && test ! -L "$HOME/.npmrc" || { echo "::error::a .npmrc exists in the home directory; refusing. Nothing was staged."; exit 1; }\n[ "${NPM_CONFIG_USERCONFIG:-}" = "$RUNNER_TEMP/.npmrc" ] || { echo "::error::the npm userconfig is not setup-node\'s file; refusing. Nothing was staged."; exit 1; }\ntest -f "$RUNNER_TEMP/.npmrc" || { echo "::error::setup-node\'s npm userconfig is missing; refusing. Nothing was staged."; exit 1; }\nexpected="$(printf \'%s\\n%s\\n%s\' \'//registry.npmjs.org/:_authToken=${NODE_AUTH_TOKEN}\' \'registry=https://registry.npmjs.org/\' \'always-auth=false\')"\n[ "$(<"$RUNNER_TEMP/.npmrc")" = "$expected" ] || { echo "::error::the npm userconfig is not exactly setup-node\'s content; refusing. Nothing was staged."; exit 1; }\nglobalconfig="$(/usr/bin/dirname "$(/usr/bin/dirname "$npm_bin")")/etc/npmrc"\n[ ! -e "$globalconfig" ] || { echo "::error::an npm globalconfig is in effect ($globalconfig); refusing. Nothing was staged."; exit 1; }\n# The npm that will run MUST be the pinned toolcache npm\'s own CLI, not an earlier PATH\n# entry; and the node that runs it is the pinned toolcache node. Both are checked before\n# this step reads a token or runs any npm command.\nnpm_resolved="$(/usr/bin/readlink -f "$npm_bin")"\nif [ "$npm_resolved" != "$(/usr/bin/readlink -f "$npm_root/bin/npm-cli.js")" ]; then\n  echo "::error::$npm_bin does not resolve to ${npm_root}/bin/npm-cli.js; refusing. Nothing was staged."\n  exit 1\nfi\nnode_sha="$(/usr/bin/shasum -a 256 "$node_bin" | /usr/bin/awk \'{print $1}\')"\nif [ "$node_sha" != "33a44002e9325102d5c6b62ded489d780fa5de598991538bc3c83187718ce48f" ]; then\n  echo "::error::the toolcache node binary ${node_bin} hashes to ${node_sha}, not the pinned 33a44002...; refusing. Nothing was staged."\n  exit 1\nfi\n# (1b) THE NPM TREE THAT RUNS IS THE VERIFIED TARBALL\'S CONTENT. `npm install -g` wrote\n# $npm_root from the verified tarball; extracting that same tarball with /usr/bin/tar and\n# comparing it against the installed tree proves the two are the same content. The comparison\n# is `/usr/bin/diff -r --no-dereference` with NO exclusions, and its output must be EXACTLY one line:\n# `Only in $npm_root/node_modules: .bin`. npm\'s POSIX global install is <prefix>/lib/node_modules/npm,\n# and it creates that one directory with one relative symlink per bundled bin. Measured 2026-12-10\n# by the leader (opum-core; runner npm 10.9.8/10.9.9, isolated `--prefix`):\n# `npm install -g npm-12.2.3.tgz --ignore-scripts` adds node_modules/.bin and NOTHING else -- no\n# lockfile -- with exactly nine links: arborist, cssesc, installed-package-contents, node-gyp,\n# node-which, nopt, pacote, qrcode-terminal, semver. A plain `/usr/bin/diff -r` therefore false-refuses\n# every real run. The one accepted difference is bounded: (a) the verified tarball contains no\n# .bin entry at all; (b) the installed tree\'s only .bin is $npm_root/node_modules/.bin; (c) every\n# entry there is a symlink whose realpath sits under $npm_root/node_modules/; and (d) the entry\n# names are exactly the measured nine. Any other difference refuses fail-closed.\nnpm_pin_tgz="$RUNNER_TEMP/npm-12.2.3.tgz"\n[ -f "$npm_pin_tgz" ] || { echo "::error::the verified npm-12.2.3.tgz is missing from the runner temp directory; refusing. Nothing was staged."; exit 1; }\nnpm_pin_extract="$(/usr/bin/mktemp -d)"\ntrap \'/bin/rm -rf "$npm_pin_extract"\' EXIT\n/bin/cp "$npm_pin_tgz" "$npm_pin_extract/npm-12.2.3.tgz" || { echo "::error::could not copy the verified npm-12.2.3.tgz into a fresh directory; refusing. Nothing was staged."; exit 1; }\nnpm_pin_got="sha512-$(/usr/bin/shasum -a 512 "$npm_pin_extract/npm-12.2.3.tgz" | /usr/bin/awk \'{print $1}\' | /usr/bin/xxd -r -p | /usr/bin/base64 | /usr/bin/tr -d \'\\n\')"\nif [ "$npm_pin_got" != "sha512-ovmNRRe76Jvcp1E6iOePQ6H9Zr4XMOrqgfaeGNhtRvP3XSl2Lo/a9C1N5/jRlLLrsqCem/omgGdZHpZ5a6yn1Q==" ]; then\n  echo "::error::the copied npm-12.2.3.tgz hashes to ${npm_pin_got}, not the pinned registry dist.integrity; refusing. Nothing was staged."\n  exit 1\nfi\n/usr/bin/tar -xzf "$npm_pin_extract/npm-12.2.3.tgz" -C "$npm_pin_extract" || { echo "::error::could not extract the verified npm-12.2.3.tgz; refusing. Nothing was staged."; exit 1; }\nnpm_tgz_bin_dirs="$(/usr/bin/find "$npm_pin_extract/package" -name .bin -print)"\nif [ -n "$npm_tgz_bin_dirs" ]; then\n  echo "::error::the verified npm-12.2.3.tgz contains a .bin entry; refusing. Nothing was staged."\n  exit 1\nfi\nnpm_tree_rc=0\nnpm_tree_out="$(/usr/bin/diff -r --no-dereference "$npm_pin_extract/package" "$npm_root")" || npm_tree_rc=$?\nif [ "$npm_tree_rc" -ne 1 ] || [ "$npm_tree_out" != "Only in $npm_root/node_modules: .bin" ]; then\n  printf \'%s\\n\' "$npm_tree_out" > "$RUNNER_TEMP/npm-tree.diff"\n  /usr/bin/head -50 "$RUNNER_TEMP/npm-tree.diff"\n  echo "::error::the npm tree at ${npm_root} is not the verified npm-12.2.3.tgz\'s package/ contents; refusing. Nothing was staged."\n  exit 1\nfi\nnpm_bin_dirs="$(/usr/bin/find "$npm_root" -name .bin -print)"\nif [ "$npm_bin_dirs" != "$npm_root/node_modules/.bin" ]; then\n  echo "::error::the installed npm tree\'s .bin entries are not exactly ${npm_root}/node_modules/.bin; refusing. Nothing was staged."\n  exit 1\nfi\nif [ -n "$(/usr/bin/find "$npm_root/node_modules/.bin" -mindepth 1 ! -type l -print)" ]; then\n  echo "::error::the installed npm tree\'s node_modules/.bin contains a non-symlink; refusing. Nothing was staged."\n  exit 1\nfi\nnpm_bin_names="$(/usr/bin/find "$npm_root/node_modules/.bin" -mindepth 1 -maxdepth 1 -print | /usr/bin/sed \'s#.*/##\' | /usr/bin/sort | /usr/bin/tr \'\\n\' \' \')"\nif [ "$npm_bin_names" != "arborist cssesc installed-package-contents node-gyp node-which nopt pacote qrcode-terminal semver " ]; then\n  echo "::error::the installed npm tree\'s node_modules/.bin entries are [${npm_bin_names}], not the exact nine npm 12.2.3 symlinks; refusing. Nothing was staged."\n  exit 1\nfi\nnpm_root_real="$(/usr/bin/readlink -f "$npm_root")"\nwhile IFS= read -r npm_bin_link; do\n  npm_bin_target="$(/usr/bin/readlink -f "$npm_bin_link")" || { echo "::error::a ${npm_root}/node_modules/.bin entry does not resolve; refusing. Nothing was staged."; exit 1; }\n  case "$npm_bin_target" in\n    "$npm_root_real/node_modules"/*) ;;\n    *) echo "::error::a ${npm_root}/node_modules/.bin entry resolves outside ${npm_root}/node_modules (${npm_bin_target}); refusing. Nothing was staged."; exit 1 ;;\n  esac\ndone < <(/usr/bin/find "$npm_root/node_modules/.bin" -mindepth 1 -maxdepth 1 -print)\n/bin/rm -rf "$npm_pin_extract"\ntoken="$(printf \'%s\' "${NODE_AUTH_TOKEN:-}" | /usr/bin/tr -d \'[:space:]\')"\ncase "$token" in\n  ""|undefined|null|XXXXX-XXXXX-XXXXX-XXXXX)\n    echo "::error::the npm-release environment\'s NPM_STAGE_TOKEN secret is empty, a placeholder, or literally \'undefined\'. This job authenticates with that stage-only granular token and with nothing else (DEC-331); set it on the npm-release environment (DEC-325). Nothing was staged."\n    exit 2 ;;\nesac\necho "the npm-release stage-only token is present (${#token} characters; its value is never printed)"\n';
export let STAGE_RUN =
  'set -euo pipefail\n# DEC-331 (a7) PRELUDE, byte-identical in every run step of this job. Resolve the\n# toolchain under the runner toolcache, refuse every variable that could run code or\n# redirect a credential, and refuse a foreign npm config. It runs before this step\n# reads any token. (The refuse list is built from variable NAMES read from `env`, so\n# the literal dangerous names do not appear in this job\'s text at all.)\nnpm_bin="$(command -v npm)"\nnode_bin="$(command -v node)"\n# The pinned toolcache paths the ONE permitted node invocation uses: <node>/bin/node and\n# <node>/lib/node_modules/npm, whose bundled pacote and tar are required by absolute path.\nnode_root="$(/usr/bin/dirname "$(/usr/bin/dirname "$node_bin")")"\nnpm_root="$node_root/lib/node_modules/npm"\ntoolcache="${RUNNER_TOOL_CACHE:-/opt/hostedtoolcache}"\ncase "$npm_bin" in "$toolcache"/node/*) ;; *) echo "::error::npm does not resolve into the runner toolcache\'s node; refusing. Nothing was staged."; exit 1 ;; esac\ncase "$node_bin" in "$toolcache"/node/*) ;; *) echo "::error::node does not resolve into the runner toolcache\'s node; refusing. Nothing was staged."; exit 1 ;; esac\nwhile IFS= read -r name; do\n  case "$name" in\n    BA*_ENV|E""NV|NODE*_OPTIONS|LD_*|DYLD_*|*_PROXY|*_proxy|SSL_CERT_*|NODE_EXTRA_CA_CERTS|NODE_TLS_*|GIT_*)\n      echo "::error::$name is set in the credential job; refusing. Nothing was staged."\n      exit 1 ;;\n    npm_config_*|NPM_CONFIG_*)\n      case "$name" in\n        NPM_CONFIG_USERCONFIG) ;;\n        *) echo "::error::$name is set in the credential job; refusing. Nothing was staged."; exit 1 ;;\n      esac ;;\n  esac\ndone < <(compgen -e)\ntest ! -e .npmrc && test ! -L .npmrc || { echo "::error::a .npmrc exists in the working directory; refusing. Nothing was staged."; exit 1; }\ntest ! -e "$HOME/.npmrc" && test ! -L "$HOME/.npmrc" || { echo "::error::a .npmrc exists in the home directory; refusing. Nothing was staged."; exit 1; }\n[ "${NPM_CONFIG_USERCONFIG:-}" = "$RUNNER_TEMP/.npmrc" ] || { echo "::error::the npm userconfig is not setup-node\'s file; refusing. Nothing was staged."; exit 1; }\ntest -f "$RUNNER_TEMP/.npmrc" || { echo "::error::setup-node\'s npm userconfig is missing; refusing. Nothing was staged."; exit 1; }\nexpected="$(printf \'%s\\n%s\\n%s\' \'//registry.npmjs.org/:_authToken=${NODE_AUTH_TOKEN}\' \'registry=https://registry.npmjs.org/\' \'always-auth=false\')"\n[ "$(<"$RUNNER_TEMP/.npmrc")" = "$expected" ] || { echo "::error::the npm userconfig is not exactly setup-node\'s content; refusing. Nothing was staged."; exit 1; }\nglobalconfig="$(/usr/bin/dirname "$(/usr/bin/dirname "$npm_bin")")/etc/npmrc"\n[ ! -e "$globalconfig" ] || { echo "::error::an npm globalconfig is in effect ($globalconfig); refusing. Nothing was staged."; exit 1; }\n# The npm that will run MUST be the pinned toolcache npm\'s own CLI, not an earlier PATH\n# entry; and the node that runs it is the pinned toolcache node. Both are checked before\n# this step reads a token or runs any npm command.\nnpm_resolved="$(/usr/bin/readlink -f "$npm_bin")"\nif [ "$npm_resolved" != "$(/usr/bin/readlink -f "$npm_root/bin/npm-cli.js")" ]; then\n  echo "::error::$npm_bin does not resolve to ${npm_root}/bin/npm-cli.js; refusing. Nothing was staged."\n  exit 1\nfi\nnode_sha="$(/usr/bin/shasum -a 256 "$node_bin" | /usr/bin/awk \'{print $1}\')"\nif [ "$node_sha" != "33a44002e9325102d5c6b62ded489d780fa5de598991538bc3c83187718ce48f" ]; then\n  echo "::error::the toolcache node binary ${node_bin} hashes to ${node_sha}, not the pinned 33a44002...; refusing. Nothing was staged."\n  exit 1\nfi\n# (1) THE NODE BINARY IS PINNED AND IDENTITY-CHECKED BEFORE ANYTHING USES IT (the prelude\n# above checks its sha256). The trust anchor is GitHub\'s hosted runner image plus\n# SHA-pinned actions/setup-node, which extracted the official node-v24.24.0-linux-x64\n# distribution. The prelude\'s check is the identity and drift check: it catches a mistyped\n# version, a replaced toolcache entry or bytes that drifted from what this job reasons about.\nif [ "$(command -v jq)" != "/usr/bin/jq" ] || [ ! -x /usr/bin/jq ] || [ ! -x /usr/bin/tar ] || [ ! -x /usr/bin/xxd ] || [ ! -x /usr/bin/base64 ] || [ ! -d "$npm_root/node_modules/pacote" ] || [ ! -d "$npm_root/node_modules/tar" ]; then\n  echo "::error::the pinned tools or the pinned npm root\'s bundled pacote/tar are missing; refusing. Nothing was staged."\n  exit 1\nfi\n# (1b) THE NPM TREE THAT RUNS IS THE VERIFIED TARBALL\'S CONTENT. `npm install -g` wrote\n# $npm_root from the verified tarball; extracting that same tarball with /usr/bin/tar and\n# comparing it against the installed tree proves the two are the same content. The comparison\n# is `/usr/bin/diff -r --no-dereference` with NO exclusions, and its output must be EXACTLY one line:\n# `Only in $npm_root/node_modules: .bin`. npm\'s POSIX global install is <prefix>/lib/node_modules/npm,\n# and it creates that one directory with one relative symlink per bundled bin. Measured 2026-12-10\n# by the leader (opum-core; runner npm 10.9.8/10.9.9, isolated `--prefix`):\n# `npm install -g npm-12.2.3.tgz --ignore-scripts` adds node_modules/.bin and NOTHING else -- no\n# lockfile -- with exactly nine links: arborist, cssesc, installed-package-contents, node-gyp,\n# node-which, nopt, pacote, qrcode-terminal, semver. A plain `/usr/bin/diff -r` therefore false-refuses\n# every real run. The one accepted difference is bounded: (a) the verified tarball contains no\n# .bin entry at all; (b) the installed tree\'s only .bin is $npm_root/node_modules/.bin; (c) every\n# entry there is a symlink whose realpath sits under $npm_root/node_modules/; and (d) the entry\n# names are exactly the measured nine. Any other difference refuses fail-closed.\nnpm_pin_tgz="$RUNNER_TEMP/npm-12.2.3.tgz"\n[ -f "$npm_pin_tgz" ] || { echo "::error::the verified npm-12.2.3.tgz is missing from the runner temp directory; refusing. Nothing was staged."; exit 1; }\nnpm_pin_extract="$(/usr/bin/mktemp -d)"\ntrap \'/bin/rm -rf "$npm_pin_extract"\' EXIT\n/bin/cp "$npm_pin_tgz" "$npm_pin_extract/npm-12.2.3.tgz" || { echo "::error::could not copy the verified npm-12.2.3.tgz into a fresh directory; refusing. Nothing was staged."; exit 1; }\nnpm_pin_got="sha512-$(/usr/bin/shasum -a 512 "$npm_pin_extract/npm-12.2.3.tgz" | /usr/bin/awk \'{print $1}\' | /usr/bin/xxd -r -p | /usr/bin/base64 | /usr/bin/tr -d \'\\n\')"\nif [ "$npm_pin_got" != "sha512-ovmNRRe76Jvcp1E6iOePQ6H9Zr4XMOrqgfaeGNhtRvP3XSl2Lo/a9C1N5/jRlLLrsqCem/omgGdZHpZ5a6yn1Q==" ]; then\n  echo "::error::the copied npm-12.2.3.tgz hashes to ${npm_pin_got}, not the pinned registry dist.integrity; refusing. Nothing was staged."\n  exit 1\nfi\n/usr/bin/tar -xzf "$npm_pin_extract/npm-12.2.3.tgz" -C "$npm_pin_extract" || { echo "::error::could not extract the verified npm-12.2.3.tgz; refusing. Nothing was staged."; exit 1; }\nnpm_tgz_bin_dirs="$(/usr/bin/find "$npm_pin_extract/package" -name .bin -print)"\nif [ -n "$npm_tgz_bin_dirs" ]; then\n  echo "::error::the verified npm-12.2.3.tgz contains a .bin entry; refusing. Nothing was staged."\n  exit 1\nfi\nnpm_tree_rc=0\nnpm_tree_out="$(/usr/bin/diff -r --no-dereference "$npm_pin_extract/package" "$npm_root")" || npm_tree_rc=$?\nif [ "$npm_tree_rc" -ne 1 ] || [ "$npm_tree_out" != "Only in $npm_root/node_modules: .bin" ]; then\n  printf \'%s\\n\' "$npm_tree_out" > "$RUNNER_TEMP/npm-tree.diff"\n  /usr/bin/head -50 "$RUNNER_TEMP/npm-tree.diff"\n  echo "::error::the npm tree at ${npm_root} is not the verified npm-12.2.3.tgz\'s package/ contents; refusing. Nothing was staged."\n  exit 1\nfi\nnpm_bin_dirs="$(/usr/bin/find "$npm_root" -name .bin -print)"\nif [ "$npm_bin_dirs" != "$npm_root/node_modules/.bin" ]; then\n  echo "::error::the installed npm tree\'s .bin entries are not exactly ${npm_root}/node_modules/.bin; refusing. Nothing was staged."\n  exit 1\nfi\nif [ -n "$(/usr/bin/find "$npm_root/node_modules/.bin" -mindepth 1 ! -type l -print)" ]; then\n  echo "::error::the installed npm tree\'s node_modules/.bin contains a non-symlink; refusing. Nothing was staged."\n  exit 1\nfi\nnpm_bin_names="$(/usr/bin/find "$npm_root/node_modules/.bin" -mindepth 1 -maxdepth 1 -print | /usr/bin/sed \'s#.*/##\' | /usr/bin/sort | /usr/bin/tr \'\\n\' \' \')"\nif [ "$npm_bin_names" != "arborist cssesc installed-package-contents node-gyp node-which nopt pacote qrcode-terminal semver " ]; then\n  echo "::error::the installed npm tree\'s node_modules/.bin entries are [${npm_bin_names}], not the exact nine npm 12.2.3 symlinks; refusing. Nothing was staged."\n  exit 1\nfi\nnpm_root_real="$(/usr/bin/readlink -f "$npm_root")"\nwhile IFS= read -r npm_bin_link; do\n  npm_bin_target="$(/usr/bin/readlink -f "$npm_bin_link")" || { echo "::error::a ${npm_root}/node_modules/.bin entry does not resolve; refusing. Nothing was staged."; exit 1; }\n  case "$npm_bin_target" in\n    "$npm_root_real/node_modules"/*) ;;\n    *) echo "::error::a ${npm_root}/node_modules/.bin entry resolves outside ${npm_root}/node_modules (${npm_bin_target}); refusing. Nothing was staged."; exit 1 ;;\n  esac\ndone < <(/usr/bin/find "$npm_root/node_modules/.bin" -mindepth 1 -maxdepth 1 -print)\n/bin/rm -rf "$npm_pin_extract"\n# (2) The ONE node invocation runs from an EMPTY temp directory outside the checkout, so\n# no npm userconfig or package.json can be read, under /usr/bin/env -i with no token.\nnode_cwd="$(/usr/bin/mktemp -d)"\ntrap \'/bin/rm -rf "$node_cwd"\' EXIT\n# npm 12.2.3\'s publish path reads the TARBALL through pacote (npm\'s lib/commands/publish.js:313\n# calls pacote.manifest) and flattens its publishConfig into npm options; pacote\'s\n# node-tar reads <strip:1>/package.json, the LAST package.json if a tarball carries more\n# than one, and its parser can diverge from /usr/bin/tar\'s (pax records, zero blocks,\n# signed checksums, GNU sparse names). A publishConfig carrying https-proxy, proxy,\n# strict-ssl: false, ca, cafile or registry would route the stage PUT (and its token)\n# through a proxy /usr/bin/env -i cannot stop, a second package.json is a different document from\n# the one the manifest named, and a top-level `tag` key is read by publish.js:115. So\n# every staged tarball is read by the SAME pacote the publish uses, under /usr/bin/env -i with no\n# token: its manifest must name the manifest\'s package@version with publishConfig exactly\n# {"access":"public"} and no tag key, and node-tar\'s strict member list must equal\n# /usr/bin/tar -tzf\'s list exactly, every member under package/, exactly one\n# package/package.json, no absolute, dot-slash or dot-dot member.\ncheck_staged_tarball() {\n  local tgz="$1" want_name="$2" want_version="$3"\n  local ref_file="$RUNNER_TEMP/gnu-members.txt"\n  local expected_file="$RUNNER_TEMP/expected-members.txt"\n  local actual_file="$RUNNER_TEMP/actual-members.txt"\n  local err_file="$RUNNER_TEMP/pacote-check.err"\n  local manifest_json tgz_abs\n  # The exact member set this release\'s packer emits for this tarball: the platform\n  # packages ship package/package.json plus package/bin/<binary>, and both launchers ship\n  # package/LICENSE, package/README.md, package/bin/opum-context.cjs and package/package.json.\n  case "$tgz" in\n    "./dist-npm/opum-ai-context-${LAUNCHER_RC_VERSION}.tgz")\n      printf \'%s\\n\' package/LICENSE package/README.md package/bin/opum-context.cjs package/package.json ;;\n    "./dist-npm/opum-ai-context-win32-"*"-${VERSION}.tgz")\n      printf \'%s\\n\' package/bin/opum-context.exe package/package.json ;;\n    "./dist-npm/opum-ai-context-"*"-${VERSION}.tgz")\n      printf \'%s\\n\' package/bin/opum-context package/package.json ;;\n    *)\n      echo "::error::${tgz} is not one of this release\'s staged tarballs; refusing. Nothing was staged."\n      exit 1 ;;\n  esac | /usr/bin/sort > "$expected_file"\n  /usr/bin/tar -tzf "$tgz" > "$ref_file" || { echo "::error::could not list ${tgz}; refusing. Nothing was staged."; exit 1; }\n  /usr/bin/sort "$ref_file" > "$actual_file"\n  if ! /usr/bin/diff -u "$expected_file" "$actual_file"; then\n    echo "::error::${tgz}\'s member list is not the exact set this release\'s packer emits; refusing. Nothing was staged."\n    exit 1\n  fi\n  tgz_abs="$(pwd -P)/${tgz#./}"\n  manifest_json="$(cd "$node_cwd" && /usr/bin/env -i PATH="$PATH" HOME="$HOME" "$node_bin" -e \'\n    const fs = require("node:fs");\n    const path = require("node:path");\n    const root = process.argv[3];\n    const tgz = process.argv[1];\n    const referenceFile = process.argv[2];\n    if (![root, tgz, referenceFile].every(path.isAbsolute)) {\n      console.error(`refusing a non-absolute path: root=${root} tgz=${tgz} referenceFile=${referenceFile}`);\n      process.exit(1);\n    }\n    let canonicalRoot;\n    try {\n      canonicalRoot = fs.realpathSync(root);\n    } catch (error) {\n      console.error(`refusing a missing or unreadable npm root ${root}: ${error.message}`);\n      process.exit(1);\n    }\n    if (canonicalRoot !== root) {\n      console.error(`refusing a non-canonical npm root: ${root} resolves to ${canonicalRoot}`);\n      process.exit(1);\n    }\n    const pacote = require(`${root}/node_modules/pacote`);\n    const tar = require(`${root}/node_modules/tar`);\n    (async () => {\n      const members = [];\n      const warnings = [];\n      await tar.list({\n        file: tgz,\n        strict: true,\n        onwarn: (code, message) => { warnings.push(`${code}: ${message}`); },\n        onentry: (entry) => { members.push(entry.path); },\n      });\n      if (warnings.length) {\n        console.error(warnings.join("\\n"));\n        process.exit(1);\n      }\n      const reference = fs.readFileSync(referenceFile, "utf8").split("\\n").filter((line) => line !== "");\n      if (members.length !== reference.length || members.some((member, index) => member !== reference[index])) {\n        console.error("node-tar and /usr/bin/tar list different members");\n        process.exit(1);\n      }\n      let jsonCount = 0;\n      for (const member of members) {\n        if (member === "package/package.json") { jsonCount += 1; continue; }\n        if (member.startsWith("package/")) continue;\n        if (member.startsWith("/") || member.startsWith("./") || member.includes("..")) {\n          console.error(`refusing member ${member}`);\n          process.exit(1);\n        }\n        console.error(`member outside package/: ${member}`);\n        process.exit(1);\n      }\n      if (jsonCount !== 1) {\n        console.error(`found ${jsonCount} package/package.json members`);\n        process.exit(1);\n      }\n      const manifest = await pacote.manifest(`file:${tgz}`, { fullMetadata: true, fullReadJson: true, registry: "https://registry.npmjs.org/", ignoreScripts: true, cache: `${process.cwd()}/c` });\n      process.stdout.write(JSON.stringify(manifest));\n    })().catch((error) => {\n      console.error(error && error.stack ? error.stack : String(error));\n      process.exit(1);\n    });\n  \' "$tgz_abs" "$ref_file" "$npm_root_real" </dev/null 2> "$err_file")" || {\n    /bin/cat "$err_file"\n    echo "::error::${tgz} is not a tarball npm 12.2.3 reads as exactly one package/package.json under package/; refusing. Nothing was staged."\n    exit 1\n  }\n  if ! printf \'%s\' "$manifest_json" | /usr/bin/jq -e --arg name "$want_name" --arg version "$want_version" \'.name == $name and .version == $version and .publishConfig == {"access":"public"} and (has("tag") | not)\' >/dev/null 2>&1; then\n    echo "::error::pacote reads ${tgz} as a manifest that is not ${want_name}@${want_version} with publishConfig exactly the public access key and no top-level tag key; refusing. Nothing was staged."\n    exit 1\n  fi\n}\nmanifest_file="$RUNNER_TEMP/stage-manifest.txt"\ncheck_file="$RUNNER_TEMP/stage-manifest.check"\nprintf \'%s\' "$MANIFEST" > "$manifest_file"\nmanifest_got="$(/usr/bin/shasum -a 256 "$manifest_file" | /usr/bin/awk \'{print $1}\')"\nif [ "$manifest_got" != "$MANIFEST_SHA256" ]; then\n  echo "::error::the stage manifest hashes to ${manifest_got}, not the package job\'s ${MANIFEST_SHA256}; refusing before any registry read. Nothing was staged."\n  exit 1\nfi\ncase "$VERSION" in\n  ""|0.0.0)\n    echo "::error::refusing to publish version \'${VERSION}\' — 0.0.0 is the pre-release placeholder. Complete the version-bump item in docs/runbooks/release-publishing.md\'s First-release checklist first."\n    exit 1 ;;\nesac\nif [ "$LAUNCHER_RC_VERSION" != "${VERSION}-rc.${LAUNCHER_RC}" ]; then\n  echo "::error::the staged launcher version ${LAUNCHER_RC_VERSION} is not ${VERSION}-rc.${LAUNCHER_RC}; refusing. Nothing was staged."\n  exit 1\nfi\nif [ "$(/usr/bin/wc -l < "$manifest_file" | /usr/bin/tr -d \'[:space:]\')" != "7" ]; then\n  echo "::error::the stage manifest does not hold exactly seven lines (six platforms and the X-rc.N launcher); refusing. Nothing was staged."\n  exit 1\nfi\nwhile IFS= read -r line; do\n  read -r hex tgz name version <<< "$line" || true\n  if [ -z "$hex" ] || [ -z "$tgz" ] || [ -z "$name" ] || [ -z "$version" ] || [ "${#hex}" -ne 128 ]; then\n    echo "::error::a stage manifest line is not \'<sha512hex>  <path>  <name>  <version>\'; refusing. Nothing was staged."\n    exit 1\n  fi\n  case "$hex" in\n    *[!0-9a-f]*) echo "::error::a stage manifest line\'s sha512 is not lowercase hexadecimal; refusing. Nothing was staged."; exit 1 ;;\n  esac\n  case "$tgz" in\n    "./dist-npm/opum-ai-context-${LAUNCHER_RC_VERSION}.tgz")\n      if [ "$name" != "@opum-ai/context" ] || [ "$version" != "$LAUNCHER_RC_VERSION" ]; then\n        echo "::error::${tgz} is manifested as ${name}@${version}, not @opum-ai/context@${LAUNCHER_RC_VERSION}; refusing. Nothing was staged."\n        exit 1\n      fi ;;\n    "./dist-npm/opum-ai-context-"*"-${VERSION}.tgz")\n      platform="${tgz#./dist-npm/opum-ai-context-}"\n      platform="${platform%-${VERSION}.tgz}"\n      if [ "$name" != "@opum-ai/context-${platform}" ] || [ "$version" != "$VERSION" ]; then\n        echo "::error::${tgz} is manifested as ${name}@${version}, not @opum-ai/context-${platform}@${VERSION}; refusing. Nothing was staged."\n        exit 1\n      fi ;;\n    *)\n      echo "::error::a stage manifest line names ${tgz}, which is not one of this release\'s staged tarballs; refusing. Nothing was staged."\n      exit 1 ;;\n  esac\n  case "$name" in\n    @opum-ai/*) ;;\n    *) echo "::error::a stage manifest line does not name an @opum-ai package; refusing. Nothing was staged."; exit 1 ;;\n  esac\n  check_staged_tarball "$tgz" "$name" "$version"\ndone < "$manifest_file"\n/usr/bin/awk \'{print $1"  "$2}\' "$manifest_file" > "$check_file"\nif ! /usr/bin/shasum -a 512 -c "$check_file" > "$RUNNER_TEMP/stage-manifest.check.log" 2>&1; then\n  /bin/cat "$RUNNER_TEMP/stage-manifest.check.log"\n  echo "::error::a downloaded tarball does not match the stage manifest\'s sha512 (a byte changed, a file is missing, or the manifest is malformed); refusing. Nothing was staged."\n  exit 1\nfi\n( cd dist-npm && /bin/ls -1A | /usr/bin/sort ) > "$RUNNER_TEMP/actual-tarballs.txt"\n{\n  /usr/bin/awk \'{print $2}\' "$manifest_file" | /usr/bin/sed -e \'s#^\\./dist-npm/##\'\n  printf \'%s\\n\' "opum-ai-context-${VERSION}.tgz" "opum-ai-lore-${LAUNCHER_RC_VERSION}.tgz" "opum-ai-lore-${VERSION}.tgz" "alias-sha512.txt"\n} | /usr/bin/sort > "$RUNNER_TEMP/expected-tarballs.txt"\nif ! /usr/bin/diff -u "$RUNNER_TEMP/expected-tarballs.txt" "$RUNNER_TEMP/actual-tarballs.txt"; then\n  echo "::error::dist-npm does not hold exactly the ten tarballs this release carries (the seven staged ones, the carried X launcher and the two aliases) plus alias-sha512.txt; refusing. Nothing was staged."\n  exit 1\nfi\n# npm is a function so every invocation is `/usr/bin/env -i` with THIS exact MINIMAL pass-through\n# list. The list is what npm 12.2.3\'s provenance path reads, by file and line:\n#   lib/utils/oidc.js:136-139      ACTIONS_ID_TOKEN_REQUEST_* for the OIDC exchange\n#   lib/utils/oidc.js:122          NPM_ID_TOKEN is read first but is never set on GitHub\n#                                  Actions, so it is deliberately not passed: an unset\n#                                  value is exactly the GitHub request-based path.\n#   node_modules/ci-info/index.js:18,52  GITHUB_ACTIONS (CI appears only as the\n#                                  `!== "false"` bypass at line 18; unset is equivalent\n#                                  and is not passed)\n#   libnpmpublish/lib/provenance.js:20,22,37,43-45,50,52,58,61\n#                                  GITHUB_ACTIONS selects the GitHub branch; then\n#                                  GITHUB_WORKFLOW_REF, GITHUB_REPOSITORY,\n#                                  GITHUB_SERVER_URL, GITHUB_EVENT_NAME,\n#                                  GITHUB_REPOSITORY_ID, GITHUB_REPOSITORY_OWNER_ID,\n#                                  GITHUB_REF, GITHUB_SHA, RUNNER_ENVIRONMENT,\n#                                  GITHUB_RUN_ID, GITHUB_RUN_ATTEMPT. Line 67 begins the\n#                                  GitLab branch, which this job never takes.\n#   @sigstore/sign/dist/identity/ci.js:49-50  ACTIONS_ID_TOKEN_REQUEST_* (again)\n# plus PATH/HOME for the process, with NODE_AUTH_TOKEN and NPM_CONFIG_USERCONFIG for the\n# userconfig line, and nothing else.\nnpm() {\n  /usr/bin/env -i PATH="$PATH" HOME="$HOME" \\\n    NODE_AUTH_TOKEN="$NODE_AUTH_TOKEN" \\\n    NPM_CONFIG_USERCONFIG="$NPM_CONFIG_USERCONFIG" \\\n    ACTIONS_ID_TOKEN_REQUEST_URL="$ACTIONS_ID_TOKEN_REQUEST_URL" \\\n    ACTIONS_ID_TOKEN_REQUEST_TOKEN="$ACTIONS_ID_TOKEN_REQUEST_TOKEN" \\\n    GITHUB_ACTIONS="$GITHUB_ACTIONS" \\\n    GITHUB_WORKFLOW_REF="$GITHUB_WORKFLOW_REF" \\\n    GITHUB_REPOSITORY="$GITHUB_REPOSITORY" \\\n    GITHUB_SERVER_URL="$GITHUB_SERVER_URL" \\\n    GITHUB_EVENT_NAME="$GITHUB_EVENT_NAME" \\\n    GITHUB_REPOSITORY_ID="$GITHUB_REPOSITORY_ID" \\\n    GITHUB_REPOSITORY_OWNER_ID="$GITHUB_REPOSITORY_OWNER_ID" \\\n    GITHUB_REF="$GITHUB_REF" \\\n    GITHUB_SHA="$GITHUB_SHA" \\\n    RUNNER_ENVIRONMENT="$RUNNER_ENVIRONMENT" \\\n    GITHUB_RUN_ID="$GITHUB_RUN_ID" \\\n    GITHUB_RUN_ATTEMPT="$GITHUB_RUN_ATTEMPT" \\\n    "$npm_bin" "$@" </dev/null\n}\n# PROVE npm resolves no project above the empty workspace: an ancestor package.json,\n# node_modules or userconfig would otherwise change the publish. npm reports the physical\n# path (Node\'s process.cwd), so compare it to `pwd -P`.\nnpm_prefix="$(npm prefix --registry=https://registry.npmjs.org/ --@opum-ai:registry=https://registry.npmjs.org/)"\nif [ "$npm_prefix" != "$(pwd -P)" ]; then\n  echo "::error::npm\'s prefix is \'${npm_prefix}\', not the empty workspace $(pwd -P); an ancestor package.json, node_modules or userconfig could change the publish. Refusing. Nothing was staged."\n  exit 1\nfi\npublish_or_skip() {\n  local tgz="$1" mode="${2:-publish}" name="$3" version="$4" want="$5"\n  local pkg_probe pkg_rc=0\n  pkg_probe="$(npm view "$name" version --registry=https://registry.npmjs.org/ --@opum-ai:registry=https://registry.npmjs.org/ 2>&1)" || pkg_rc=$?\n  if [ "$pkg_rc" -ne 0 ]; then\n    if /usr/bin/grep -qE \'E404|No match found\' <<< "$pkg_probe"; then\n      echo "::error::the registry has no package named ${name} (npm view exited ${pkg_rc} with npm\'s not-found; its output is above). DEC-325 ruling A has the operator publish a 0.0.0 stub for all seven @opum-ai/context names before G1, so a missing name means its stub is missing. Publish the 0.0.0 stub first; do NOT infer that this release should create the name. Nothing was staged."\n      exit 1\n    fi\n    printf \'%s\\n\' "$pkg_probe"\n    echo "::error::could not read the packument of ${name}: npm view exited ${pkg_rc} without npm\'s not-found (E404); its output is above. A missing stub and a failed read are different answers, so this step stops rather than guessing. Re-run once npm view answers."\n    exit 1\n  fi\n  local staged_json staged_rc=0\n  staged_json="$(npm stage list "$name" --json --registry=https://registry.npmjs.org/ --@opum-ai:registry=https://registry.npmjs.org/ 2>&1)" || staged_rc=$?\n  if [ "$staged_rc" -ne 0 ]; then\n    printf \'%s\\n\' "$staged_json"\n    echo "::error::could not read whether ${name}@${version} is already staged: \'npm stage list ${name} --json\' exited ${staged_rc}; its output is above. A re-stage of an unapproved version is not a resume, so this step stops rather than guessing. Re-run once \'npm stage list\' answers."\n    exit 1\n  fi\n  if ! printf \'%s\' "$staged_json" | /usr/bin/jq -e \'type == "array" and all(.[]; type == "object" and (.version | type == "string"))\' >/dev/null 2>&1; then\n    printf \'%s\\n\' "$staged_json"\n    echo "::error::\'npm stage list ${name} --json\' exited 0 but its output is not a JSON list of objects each carrying a string version (shown above). Whether this version is already staged rests on that answer, so the step stops rather than staging blind: approve or reject it on npmjs.com, or re-run once the command answers with JSON."\n    exit 1\n  fi\n  local staged_match\n  staged_match="$(printf \'%s\' "$staged_json" | /usr/bin/jq -r --arg want "$version" \'map(select(.version == $want)) | .[0] | if . == null then "none" else "match:\\(.id // .stageId // "an unpublished id")" end\')" || { printf \'%s\\n\' "$staged_json"; echo "::error::\'npm stage list ${name} --json\' exited 0 but the staged list could not be read; refusing rather than staging blind. Nothing was staged."; exit 1; }\n  case "$staged_match" in\n    match:*)\n      echo "::error::${name}@${version} is ALREADY STAGED (stage ${staged_match#match:}). Under DEC-331 a staged version is not live until the operator approves it on npmjs.com, and staging it again is not a resume: approve or reject it there, do not re-stage it. If it was rejected, the launcher takes the next X-rc.N; a platform package needs a new X; do NOT run npm unpublish."\n      exit 1 ;;\n  esac\n  local probe probe_rc=0 present=false\n  probe="$(npm view "${name}@${version}" version --registry=https://registry.npmjs.org/ --@opum-ai:registry=https://registry.npmjs.org/ 2>&1)" || probe_rc=$?\n  if [ "$probe_rc" -eq 0 ] && [ -n "${probe//[[:space:]]/}" ]; then\n    present=true\n  elif [ "$probe_rc" -eq 0 ] || ! /usr/bin/grep -qE \'E404|No match found for version\' <<< "$probe"; then\n    printf \'%s\\n\' "$probe"\n    echo "::error::could not tell whether ${name}@${version} is already on the registry: npm view exited ${probe_rc} without npm\'s not-found (E404); its output is above. Whether it is skipped rests on that answer, so the step stops. Re-run once npm view answers; publishing is resumable."\n    exit 1\n  fi\n  if [ "$present" = true ]; then\n    local got_raw got_rc=0 got\n    got_raw="$(npm view "${name}@${version}" dist.integrity --registry=https://registry.npmjs.org/ --@opum-ai:registry=https://registry.npmjs.org/ 2>&1)" || got_rc=$?\n    got="$(printf \'%s\' "$got_raw" | /usr/bin/tr -d \'[:space:]\')"\n    if [ "$got_rc" -ne 0 ] || [ -z "$got" ]; then\n      printf \'%s\\n\' "$got_raw"\n      echo "::error::could not read the registry dist.integrity of ${name}@${version}: npm view exited ${got_rc}; its output is above. Whether this package is skipped rests on that answer, so the step stops. Re-run once npm view answers; publishing is resumable."\n      exit 1\n    fi\n    if [ "$got" != "$want" ]; then\n      echo "::error::${name}@${version} is already on the registry with different bytes (registry dist.integrity \'${got}\', this run\'s ${tgz} ${want}). It was published outside this run. npm versions are immutable: for the X-rc.N launcher, re-dispatch with launcher_rc set to the next N; for an X platform package a new rc cannot help (every rc pins X), so re-run the failed publish job of the Release run whose platform tarballs are the registry\'s (\'Re-run failed jobs\', NOT \'Re-run all jobs\', which re-runs package and overwrites npm-packages; a re-dispatch rebuilds and may not match), or, if those platforms were staged by the repository\'s publish-release.sh from a publish: false run that has no failed publish job, run \'publish-release.sh ${version} <that run id>\' from that script\'s directory; otherwise cut a new version. Do NOT run npm unpublish."\n      exit 1\n    fi\n    if [ "$mode" = check ]; then\n      echo "pre-flight: ${name}@${version} is already on the registry as this run\'s bytes (will be skipped)"\n      return 0\n    fi\n    echo "${name}@${version} already published as this run\'s bytes — skipping (resuming a partially-failed publish)"\n    return 0\n  fi\n  if [ "$mode" = check ]; then return 0; fi\n  # (5) IMMEDIATELY BEFORE THE WRITE: the SAME tarball path still hashes to the manifest\'s\n  # bytes, so the file handed to the pinned npm is the file the checks read.\n  local recheck\n  recheck="sha512-$(/usr/bin/shasum -a 512 "$tgz" | /usr/bin/awk \'{print $1}\' | /usr/bin/xxd -r -p | /usr/bin/base64 | /usr/bin/tr -d \'\\n\')"\n  if [ "$recheck" != "$want" ]; then\n    echo "::error::${tgz} no longer hashes to the manifest\'s bytes immediately before npm stage publish (now ${recheck}); refusing. Nothing was staged."\n    exit 1\n  fi\n  echo "::group::npm stage publish $tgz ($name@$version)"\n  npm stage publish "$tgz" --provenance --access public --ignore-scripts --tag release-candidate --registry=https://registry.npmjs.org/ --@opum-ai:registry=https://registry.npmjs.org/\n  echo "::endgroup::"\n}\nwhile IFS= read -r line; do\n  read -r hex tgz name version <<< "$line" || true\n  want="sha512-$(printf \'%s\' "$hex" | /usr/bin/xxd -r -p | /usr/bin/base64 | /usr/bin/tr -d \'\\n\')"\n  publish_or_skip "$tgz" check "$name" "$version" "$want"\ndone < "$manifest_file"\nwhile IFS= read -r line; do\n  read -r hex tgz name version <<< "$line" || true\n  want="sha512-$(printf \'%s\' "$hex" | /usr/bin/xxd -r -p | /usr/bin/base64 | /usr/bin/tr -d \'\\n\')"\n  publish_or_skip "$tgz" publish "$name" "$version" "$want"\ndone < "$manifest_file"\n';
export let NOTICE_RUN =
  'set -euo pipefail\n# DEC-331 (a7) PRELUDE, byte-identical in every run step of this job. Resolve the\n# toolchain under the runner toolcache, refuse every variable that could run code or\n# redirect a credential, and refuse a foreign npm config. It runs before this step\n# reads any token. (The refuse list is built from variable NAMES read from `env`, so\n# the literal dangerous names do not appear in this job\'s text at all.)\nnpm_bin="$(command -v npm)"\nnode_bin="$(command -v node)"\n# The pinned toolcache paths the ONE permitted node invocation uses: <node>/bin/node and\n# <node>/lib/node_modules/npm, whose bundled pacote and tar are required by absolute path.\nnode_root="$(/usr/bin/dirname "$(/usr/bin/dirname "$node_bin")")"\nnpm_root="$node_root/lib/node_modules/npm"\ntoolcache="${RUNNER_TOOL_CACHE:-/opt/hostedtoolcache}"\ncase "$npm_bin" in "$toolcache"/node/*) ;; *) echo "::error::npm does not resolve into the runner toolcache\'s node; refusing. Nothing was staged."; exit 1 ;; esac\ncase "$node_bin" in "$toolcache"/node/*) ;; *) echo "::error::node does not resolve into the runner toolcache\'s node; refusing. Nothing was staged."; exit 1 ;; esac\nwhile IFS= read -r name; do\n  case "$name" in\n    BA*_ENV|E""NV|NODE*_OPTIONS|LD_*|DYLD_*|*_PROXY|*_proxy|SSL_CERT_*|NODE_EXTRA_CA_CERTS|NODE_TLS_*|GIT_*)\n      echo "::error::$name is set in the credential job; refusing. Nothing was staged."\n      exit 1 ;;\n    npm_config_*|NPM_CONFIG_*)\n      case "$name" in\n        NPM_CONFIG_USERCONFIG) ;;\n        *) echo "::error::$name is set in the credential job; refusing. Nothing was staged."; exit 1 ;;\n      esac ;;\n  esac\ndone < <(compgen -e)\ntest ! -e .npmrc && test ! -L .npmrc || { echo "::error::a .npmrc exists in the working directory; refusing. Nothing was staged."; exit 1; }\ntest ! -e "$HOME/.npmrc" && test ! -L "$HOME/.npmrc" || { echo "::error::a .npmrc exists in the home directory; refusing. Nothing was staged."; exit 1; }\n[ "${NPM_CONFIG_USERCONFIG:-}" = "$RUNNER_TEMP/.npmrc" ] || { echo "::error::the npm userconfig is not setup-node\'s file; refusing. Nothing was staged."; exit 1; }\ntest -f "$RUNNER_TEMP/.npmrc" || { echo "::error::setup-node\'s npm userconfig is missing; refusing. Nothing was staged."; exit 1; }\nexpected="$(printf \'%s\\n%s\\n%s\' \'//registry.npmjs.org/:_authToken=${NODE_AUTH_TOKEN}\' \'registry=https://registry.npmjs.org/\' \'always-auth=false\')"\n[ "$(<"$RUNNER_TEMP/.npmrc")" = "$expected" ] || { echo "::error::the npm userconfig is not exactly setup-node\'s content; refusing. Nothing was staged."; exit 1; }\nglobalconfig="$(/usr/bin/dirname "$(/usr/bin/dirname "$npm_bin")")/etc/npmrc"\n[ ! -e "$globalconfig" ] || { echo "::error::an npm globalconfig is in effect ($globalconfig); refusing. Nothing was staged."; exit 1; }\n# The npm that will run MUST be the pinned toolcache npm\'s own CLI, not an earlier PATH\n# entry; and the node that runs it is the pinned toolcache node. Both are checked before\n# this step reads a token or runs any npm command.\nnpm_resolved="$(/usr/bin/readlink -f "$npm_bin")"\nif [ "$npm_resolved" != "$(/usr/bin/readlink -f "$npm_root/bin/npm-cli.js")" ]; then\n  echo "::error::$npm_bin does not resolve to ${npm_root}/bin/npm-cli.js; refusing. Nothing was staged."\n  exit 1\nfi\nnode_sha="$(/usr/bin/shasum -a 256 "$node_bin" | /usr/bin/awk \'{print $1}\')"\nif [ "$node_sha" != "33a44002e9325102d5c6b62ded489d780fa5de598991538bc3c83187718ce48f" ]; then\n  echo "::error::the toolcache node binary ${node_bin} hashes to ${node_sha}, not the pinned 33a44002...; refusing. Nothing was staged."\n  exit 1\nfi\n# NOTICE HOLDS NO TOKEN AND RUNS NO NPM, so it does not re-run the (1b) npm tree proof or\n# re-check the retained tarball\'s sha512: those guard every step that can reach an npm\n# call. This step only prints the verification command for the operator.\necho "::notice::STAGED, NOT PUBLISHED. Nothing is live until the operator approves these versions on npmjs.com with 2FA (DEC-331). Do not re-dispatch this workflow to check them: a re-stage is refused, and the checks run here:"\necho "::notice::gh workflow run release-verify.yml --repo ${GITHUB_REPOSITORY} --ref ${GITHUB_REF_NAME} -f run_id=${GITHUB_RUN_ID} -f launcher_rc=${LAUNCHER_RC}"\n';
/** stage-plan's preflight run text, byte-for-byte from release.yml's `run: |` block scalar
 * (verified against the parsed YAML with a read-only parser; 53 lines). Its name and env are
 * pinned at PREFLIGHT_NAME and PREFLIGHT_ENV. */
export const PREFLIGHT_RUN =
  'set -euo pipefail\npolicy="$RUNNER_TEMP/npm-release-environment.json"\nbranches="$RUNNER_TEMP/npm-release-branch-policies.json"\nerr="$RUNNER_TEMP/npm-release-environment.err"\nif ! gh api "repos/${GITHUB_REPOSITORY}/environments/npm-release" > "$policy" 2> "$err"; then\n  status=$(/usr/bin/grep -oE \'HTTP [0-9]{3}\' "$err" | tail -1 | /usr/bin/cut -d\' \' -f2 || true)\n  case "$status" in\n    404)\n      printf \'%s\\n\' "::error::there is no npm-release environment in ${GITHUB_REPOSITORY} (HTTP 404). An absent environment is an unguarded one: create it with a custom deployment branch policy admitting only main before releasing. Refusing." ;;\n    403)\n      printf \'%s\\n\' "::error::the job token cannot read the npm-release environment (HTTP 403). Reading it needs repository read access (GitHub REST, Get an environment); an unreadable policy is not a configured one. Refusing." ;;\n    *)\n      printf \'%s\\n\' "::error::could not read the npm-release environment (HTTP ${status:-unknown}: $(tail -1 "$err")). Refusing." ;;\n  esac\n  exit 1\nfi\nif ! gh api "repos/${GITHUB_REPOSITORY}/environments/npm-release/deployment-branch-policies" > "$branches" 2> "$err"; then\n  status=$(/usr/bin/grep -oE \'HTTP [0-9]{3}\' "$err" | tail -1 | /usr/bin/cut -d\' \' -f2 || true)\n  printf \'%s\\n\' "::error::could not read the npm-release deployment branch policies (HTTP ${status:-unknown}: $(tail -1 "$err")). Whether the environment admits exactly main rests on that answer, so refusing."\n  exit 1\nfi\nPOLICY="$policy" BRANCHES="$branches" node -e \'\n  const fs = require("node:fs");\n  const read = (path) => {\n    try { return JSON.parse(fs.readFileSync(path, "utf8")); }\n    catch (error) {\n      console.error(`::error::could not read ${path} (${error.message}); an unreadable policy is not a configured policy, so refusing.`);\n      process.exit(1);\n    }\n  };\n  const policy = read(process.env.POLICY);\n  if (policy === null || typeof policy !== "object" || Array.isArray(policy)) {\n    console.error("::error::the npm-release environment response is not an object; refusing.");\n    process.exit(1);\n  }\n  const bp = policy.deployment_branch_policy;\n  const object = bp !== null && typeof bp === "object" && !Array.isArray(bp);\n  if (!object || bp.custom_branch_policies !== true || bp.protected_branches !== false) {\n    console.error("::error::the npm-release environment does not have deployment_branch_policy custom_branch_policies: true and protected_branches: false. DEC-331 (a1)(3) configures a CUSTOM branch policy admitting only main; a protected-branches-only policy or custom_branch_policies false leaves every branch and tag deployable. Refusing.");\n    process.exit(1);\n  }\n  const branches = read(process.env.BRANCHES);\n  const list = branches !== null && typeof branches === "object" && !Array.isArray(branches) && Array.isArray(branches.branch_policies) ? branches.branch_policies : null;\n  const exact = branches !== null && typeof branches === "object" && !Array.isArray(branches) && branches.total_count === 1 && list !== null && list.length === 1\n    && list[0] !== null && typeof list[0] === "object" && !Array.isArray(list[0])\n    && list[0].name === "main" && list[0].type === "branch";\n  if (!exact) {\n    console.error("::error::the npm-release deployment branch policy does not admit exactly the branch main (one entry, name main, type branch). A tag policy, an extra branch, a wildcard or custom_branch_policies false all refuse: release.yml dispatches from main, so any other entry is a ref this release never uses. Refusing.");\n    process.exit(1);\n  }\n  console.log("npm-release admits exactly the branch main; proceeding.");\n\'\n';
export let STAGE_PLAN_MANIFEST_RUN =
  'set -euo pipefail\ncase "$LAUNCHER_RC" in\n  ""|0*|*[!0-9]*)\n    echo "::error::launcher_rc must be a positive integer with no leading zero (X-rc.N, N >= 1); got \'${LAUNCHER_RC}\'"\n    exit 1 ;;\nesac\nif ! [[ "$ARTIFACT_ID" =~ ^[1-9][0-9]{0,17}$ ]]; then\n  echo "::error::the package job\'s artifact id \'${ARTIFACT_ID}\' is not a positive integer; refusing."\n  exit 1\nfi\nversion="$(node -p "require(\'./parity/package.json\').version")"\nif [ -z "$version" ] || [ "$version" = "0.0.0" ]; then\n  echo "::error::refusing to publish version \'${version}\' — 0.0.0 is the pre-release placeholder. Complete the version-bump item in docs/runbooks/release-publishing.md\'s First-release checklist first."\n  exit 1\nfi\nrc_version="${version}-rc.${LAUNCHER_RC}"\nmanifest="$RUNNER_TEMP/stage-manifest.txt"\n: > "$manifest"\nnode_bin="$(command -v node)"\nnode_root="$(/usr/bin/dirname "$(/usr/bin/dirname "$node_bin")")"\nnpm_root="$node_root/lib/node_modules/npm"\nnpm_root_real="$(/usr/bin/readlink -f "$npm_root")"\nif [ ! -x /usr/bin/tar ] || [ ! -x /usr/bin/jq ] || [ ! -d "$npm_root/node_modules/pacote" ] || [ ! -d "$npm_root/node_modules/tar" ]; then\n  echo "::error::the pinned tools or the node root\'s bundled pacote/tar are missing; refusing."\n  exit 1\nfi\nnode_cwd="$(/usr/bin/mktemp -d)"\ntrap \'/bin/rm -rf "$node_cwd"\' EXIT\n# The same pacote read the credential job applies: here it is the pacote bundled with\n# the setup-node 24.24.0 toolchain\'s npm, while the credential job installs and uses\n# npm 12.2.3\'s own bundled pacote. A tarball that pacote (strip:1, LAST package.json\n# wins) parses differently from /usr/bin/tar refuses here too.\nappend_manifest_line() {\n  local file="$1" want_name="$2" want_version="$3"\n  local path="./dist-npm/$file" line name pkg_version manifest_json tgz_abs\n  local ref_file="$RUNNER_TEMP/gnu-members.txt"\n  local expected_file="$RUNNER_TEMP/expected-members.txt"\n  local actual_file="$RUNNER_TEMP/actual-members.txt"\n  local err_file="$RUNNER_TEMP/pacote-check.err"\n  if [ ! -f "$path" ]; then\n    echo "::error::the downloaded artifact is missing ${file}; refusing."\n    exit 1\n  fi\n  case "$file" in\n    "opum-ai-context-${rc_version}.tgz")\n      printf \'%s\\n\' package/LICENSE package/README.md package/bin/opum-context.cjs package/package.json ;;\n    "opum-ai-context-win32-"*"-${version}.tgz")\n      printf \'%s\\n\' package/bin/opum-context.exe package/package.json ;;\n    "opum-ai-context-"*"-${version}.tgz")\n      printf \'%s\\n\' package/bin/opum-context package/package.json ;;\n    *)\n      echo "::error::${file} is not one of this release\'s staged tarballs; refusing."\n      exit 1 ;;\n  esac | /usr/bin/sort > "$expected_file"\n  /usr/bin/tar -tzf "$path" > "$ref_file" || { echo "::error::could not list ${path}; refusing."; exit 1; }\n  /usr/bin/sort "$ref_file" > "$actual_file"\n  if ! /usr/bin/diff -u "$expected_file" "$actual_file"; then\n    echo "::error::${file}\'s member list is not the exact set this release\'s packer emits; refusing."\n    exit 1\n  fi\n  tgz_abs="$(pwd -P)/${path#./}"\n  manifest_json="$(cd "$node_cwd" && /usr/bin/env -i PATH="$PATH" HOME="$HOME" "$node_bin" -e \'\n    const fs = require("node:fs");\n    const path = require("node:path");\n    const root = process.argv[3];\n    const tgz = process.argv[1];\n    const referenceFile = process.argv[2];\n    if (![root, tgz, referenceFile].every(path.isAbsolute)) {\n      console.error(`refusing a non-absolute path: root=${root} tgz=${tgz} referenceFile=${referenceFile}`);\n      process.exit(1);\n    }\n    let canonicalRoot;\n    try {\n      canonicalRoot = fs.realpathSync(root);\n    } catch (error) {\n      console.error(`refusing a missing or unreadable npm root ${root}: ${error.message}`);\n      process.exit(1);\n    }\n    if (canonicalRoot !== root) {\n      console.error(`refusing a non-canonical npm root: ${root} resolves to ${canonicalRoot}`);\n      process.exit(1);\n    }\n    const pacote = require(`${root}/node_modules/pacote`);\n    const tar = require(`${root}/node_modules/tar`);\n    (async () => {\n      const members = [];\n      const warnings = [];\n      await tar.list({\n        file: tgz,\n        strict: true,\n        onwarn: (code, message) => { warnings.push(`${code}: ${message}`); },\n        onentry: (entry) => { members.push(entry.path); },\n      });\n      if (warnings.length) {\n        console.error(warnings.join("\\n"));\n        process.exit(1);\n      }\n      const reference = fs.readFileSync(referenceFile, "utf8").split("\\n").filter((line) => line !== "");\n      if (members.length !== reference.length || members.some((member, index) => member !== reference[index])) {\n        console.error("node-tar and /usr/bin/tar list different members");\n        process.exit(1);\n      }\n      let jsonCount = 0;\n      for (const member of members) {\n        if (member === "package/package.json") { jsonCount += 1; continue; }\n        if (member.startsWith("package/")) continue;\n        if (member.startsWith("/") || member.startsWith("./") || member.includes("..")) {\n          console.error(`refusing member ${member}`);\n          process.exit(1);\n        }\n        console.error(`member outside package/: ${member}`);\n        process.exit(1);\n      }\n      if (jsonCount !== 1) {\n        console.error(`found ${jsonCount} package/package.json members`);\n        process.exit(1);\n      }\n      const manifest = await pacote.manifest(`file:${tgz}`, { fullMetadata: true, fullReadJson: true, registry: "https://registry.npmjs.org/", ignoreScripts: true, cache: `${process.cwd()}/c` });\n      process.stdout.write(JSON.stringify(manifest));\n    })().catch((error) => {\n      console.error(error && error.stack ? error.stack : String(error));\n      process.exit(1);\n    });\n  \' "$tgz_abs" "$ref_file" "$npm_root_real" </dev/null 2> "$err_file")" || {\n    /bin/cat "$err_file"\n    echo "::error::${file} is not a tarball pacote reads as exactly one package/package.json under package/; refusing."\n    exit 1\n  }\n  if ! printf \'%s\' "$manifest_json" | /usr/bin/jq -e \'.publishConfig == {"access":"public"} and (has("tag") | not)\' >/dev/null 2>&1; then\n    echo "::error::pacote reads ${file} with a publishConfig or tag key this release refuses; refusing."\n    exit 1\n  fi\n  name="$(printf \'%s\' "$manifest_json" | /usr/bin/jq -r \'.name\')"\n  pkg_version="$(printf \'%s\' "$manifest_json" | /usr/bin/jq -r \'.version\')"\n  if [ -z "$name" ] || [ -z "$pkg_version" ]; then\n    echo "::error::pacote read no name/version from ${file}; refusing."\n    exit 1\n  fi\n  if [ "$name" != "$want_name" ] || [ "$pkg_version" != "$want_version" ]; then\n    echo "::error::${file} names ${name}@${pkg_version}, not ${want_name}@${want_version}; refusing."\n    exit 1\n  fi\n  line="$(/usr/bin/shasum -a 512 "$path")"\n  printf \'%s  %s  %s\\n\' "$line" "$name" "$pkg_version" >> "$manifest"\n}\nfor name in $PLATFORM_NAMES_SPACE; do\n  append_manifest_line "opum-ai-context-${name}-${version}.tgz" "@opum-ai/context-${name}" "$version"\ndone\nappend_manifest_line "opum-ai-context-${rc_version}.tgz" "@opum-ai/context" "$rc_version"\ngot="$(/usr/bin/shasum -a 256 "$manifest" | /usr/bin/awk \'{print $1}\')"\nif [ "$got" != "$EXPECTED_MANIFEST_SHA256" ]; then\n  echo "::error::the manifest rebuilt from the downloaded artifact hashes to ${got}, not the package job\'s ${EXPECTED_MANIFEST_SHA256}. The artifact is not the bytes package built; refusing. Nothing was staged."\n  exit 1\nfi\ndelim="OCTX870_STAGE_MANIFEST_END"\nif /usr/bin/grep -qxF "$delim" "$manifest"; then\n  echo "::error::the stage manifest contains the output delimiter ${delim}; refusing."\n  exit 1\nfi\n{\n  printf \'manifest<<%s\\n\' "$delim"\n  /bin/cat "$manifest"\n  printf \'\\n\'\n  printf \'%s\\n\' "$delim"\n} >> "$GITHUB_OUTPUT"\n{\n  printf \'artifact_id=%s\\n\' "$ARTIFACT_ID"\n  printf \'version=%s\\n\' "$version"\n  printf \'launcher_rc_version=%s\\n\' "$rc_version"\n  printf \'launcher_rc=%s\\n\' "$LAUNCHER_RC"\n} >> "$GITHUB_OUTPUT"\necho "the stage manifest matches the package job\'s sha256; the credential job receives it through needs outputs only"\n';
export const PACOTE_CHECK =
  '\n    const fs = require("node:fs");\n    const path = require("node:path");\n    const root = process.argv[3];\n    const tgz = process.argv[1];\n    const referenceFile = process.argv[2];\n    if (![root, tgz, referenceFile].every(path.isAbsolute)) {\n      console.error(`refusing a non-absolute path: root=${root} tgz=${tgz} referenceFile=${referenceFile}`);\n      process.exit(1);\n    }\n    let canonicalRoot;\n    try {\n      canonicalRoot = fs.realpathSync(root);\n    } catch (error) {\n      console.error(`refusing a missing or unreadable npm root ${root}: ${error.message}`);\n      process.exit(1);\n    }\n    if (canonicalRoot !== root) {\n      console.error(`refusing a non-canonical npm root: ${root} resolves to ${canonicalRoot}`);\n      process.exit(1);\n    }\n    const pacote = require(`${root}/node_modules/pacote`);\n    const tar = require(`${root}/node_modules/tar`);\n    (async () => {\n      const members = [];\n      const warnings = [];\n      await tar.list({\n        file: tgz,\n        strict: true,\n        onwarn: (code, message) => { warnings.push(`${code}: ${message}`); },\n        onentry: (entry) => { members.push(entry.path); },\n      });\n      if (warnings.length) {\n        console.error(warnings.join("\\n"));\n        process.exit(1);\n      }\n      const reference = fs.readFileSync(referenceFile, "utf8").split("\\n").filter((line) => line !== "");\n      if (members.length !== reference.length || members.some((member, index) => member !== reference[index])) {\n        console.error("node-tar and /usr/bin/tar list different members");\n        process.exit(1);\n      }\n      let jsonCount = 0;\n      for (const member of members) {\n        if (member === "package/package.json") { jsonCount += 1; continue; }\n        if (member.startsWith("package/")) continue;\n        if (member.startsWith("/") || member.startsWith("./") || member.includes("..")) {\n          console.error(`refusing member ${member}`);\n          process.exit(1);\n        }\n        console.error(`member outside package/: ${member}`);\n        process.exit(1);\n      }\n      if (jsonCount !== 1) {\n        console.error(`found ${jsonCount} package/package.json members`);\n        process.exit(1);\n      }\n      const manifest = await pacote.manifest(`file:${tgz}`, { fullMetadata: true, fullReadJson: true, registry: "https://registry.npmjs.org/", ignoreScripts: true, cache: `${process.cwd()}/c` });\n      process.stdout.write(JSON.stringify(manifest));\n    })().catch((error) => {\n      console.error(error && error.stack ? error.stack : String(error));\n      process.exit(1);\n    });\n  ';
export const PACOTE_INVOCATION =
  'manifest_json="$(cd "$node_cwd" && /usr/bin/env -i PATH="$PATH" HOME="$HOME" "$node_bin" -e \'\n    const fs = require("node:fs");\n    const path = require("node:path");\n    const root = process.argv[3];\n    const tgz = process.argv[1];\n    const referenceFile = process.argv[2];\n    if (![root, tgz, referenceFile].every(path.isAbsolute)) {\n      console.error(`refusing a non-absolute path: root=${root} tgz=${tgz} referenceFile=${referenceFile}`);\n      process.exit(1);\n    }\n    let canonicalRoot;\n    try {\n      canonicalRoot = fs.realpathSync(root);\n    } catch (error) {\n      console.error(`refusing a missing or unreadable npm root ${root}: ${error.message}`);\n      process.exit(1);\n    }\n    if (canonicalRoot !== root) {\n      console.error(`refusing a non-canonical npm root: ${root} resolves to ${canonicalRoot}`);\n      process.exit(1);\n    }\n    const pacote = require(`${root}/node_modules/pacote`);\n    const tar = require(`${root}/node_modules/tar`);\n    (async () => {\n      const members = [];\n      const warnings = [];\n      await tar.list({\n        file: tgz,\n        strict: true,\n        onwarn: (code, message) => { warnings.push(`${code}: ${message}`); },\n        onentry: (entry) => { members.push(entry.path); },\n      });\n      if (warnings.length) {\n        console.error(warnings.join("\\n"));\n        process.exit(1);\n      }\n      const reference = fs.readFileSync(referenceFile, "utf8").split("\\n").filter((line) => line !== "");\n      if (members.length !== reference.length || members.some((member, index) => member !== reference[index])) {\n        console.error("node-tar and /usr/bin/tar list different members");\n        process.exit(1);\n      }\n      let jsonCount = 0;\n      for (const member of members) {\n        if (member === "package/package.json") { jsonCount += 1; continue; }\n        if (member.startsWith("package/")) continue;\n        if (member.startsWith("/") || member.startsWith("./") || member.includes("..")) {\n          console.error(`refusing member ${member}`);\n          process.exit(1);\n        }\n        console.error(`member outside package/: ${member}`);\n        process.exit(1);\n      }\n      if (jsonCount !== 1) {\n        console.error(`found ${jsonCount} package/package.json members`);\n        process.exit(1);\n      }\n      const manifest = await pacote.manifest(`file:${tgz}`, { fullMetadata: true, fullReadJson: true, registry: "https://registry.npmjs.org/", ignoreScripts: true, cache: `${process.cwd()}/c` });\n      process.stdout.write(JSON.stringify(manifest));\n    })().catch((error) => {\n      console.error(error && error.stack ? error.stack : String(error));\n      process.exit(1);\n    });\n  \' "$tgz_abs" "$ref_file" "$npm_root_real" </dev/null 2> "$err_file")"';
/** The stage-plan preflight step's exact name (OCTX-853, OCTX-870). */
export const PREFLIGHT_NAME = "Preflight -- npm-release admits exactly the branch main (OCTX-853, OCTX-870)";
/** The preflight step's exact env: the job token `gh api` authenticates with, and nothing else. */
export const PREFLIGHT_ENV = { GH_TOKEN: "${{ github.token }}" };
/** The environment reads the preflight must carry; also how a mutated preflight is still found. */
const PREFLIGHT_READ = /deployment-branch-policies|npm-release-environment/;
/** Any of these tokens in the credential job means it reads an environment itself. */
const PREFLIGHT_IN_CREDENTIAL_JOB =
  /deployment-branch-policy|deployment_branch_policy|custom_branch_policies|environments\/|npm-release-environment/;
type Step = Record<string, any>;
const runOf = (step: Step | undefined) => String(step?.run ?? "");
const canon = (value: unknown): string =>
  JSON.stringify(value, (_key, v) =>
    v && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1)))
      : v,
  );

// OCTX-870 (fleet finding 4, extended 2026-12-10): every one of these commands is invoked by
// an absolute /usr/bin (or /bin) path in the pinned bash, so a bare name never resolves
// through a PATH entry the job does not pin. `openssl` is already absolute; `realpath` is not
// invoked at all (`readlink -f` is). ubuntu's usrmerge makes /bin valid for the POSIX tools
// both it and macOS ship there.
const ABSOLUTE_COMMANDS: Array<[string, RegExp]> = [
  ["shasum", /(^|[\s;|&(\x60])shasum\s/],
  ["readlink", /(^|[\s;|&(\x60])readlink\s/],
  ["grep", /(^|[\s;|&(\x60])grep\s/],
  // `cut -` rather than `cut `: the stage error text says "otherwise cut a new version".
  ["cut", /(^|[\s;|&(\x60])cut\s+-/],
  ["tr", /(^|[\s;|&(\x60])tr\s/],
  ["openssl", /(^|[\s;|&(\x60])openssl\s/],
  ["awk", /(^|[\s;|&(\x60])awk\s/],
  ["sed", /(^|[\s;|&(\x60])sed\s/],
  ["find", /(^|[\s;|&(\x60])find\s/],
  ["sort", /(^|[\s;|&(\x60])sort\s/],
  ["head", /(^|[\s;|&(\x60])head\s/],
  ["wc", /(^|[\s;|&(\x60])wc\s/],
  ["dirname", /(^|[\s;|&(\x60])dirname\s/],
  ["env", /(^|[\s;|&(\x60])env\s/],
  ["mktemp", /(^|[\s;|&(\x60])mktemp\s/],
  ["cat", /(^|[\s;|&(\x60])cat\s/],
  ["cp", /(^|[\s;|&(\x60])cp\s/],
  ["rm", /(^|[\s;|&(\x60])rm\s/],
  ["ls", /(^|[\s;|&(\x60])ls\s/],
  // `-r`/`-u` follow, so this catches only a command word; `/usr/bin/diff` is unaffected.
  ["diff", /(^|[\s;|&(\x60])diff\s/],
];
const bareCommandProblems = (label: string, text: string): string[] =>
  ABSOLUTE_COMMANDS.filter(([, bare]) => bare.test(text)).map(
    ([command]) => `${label} invokes ${command} outside its absolute path`,
  );

export const CREDENTIAL_JOB = "publish";
export const STAGE_PLAN_JOB = "stage-plan";
export const DOWNLOAD_ARTIFACT = "actions/download-artifact@d3f86a106a0bac45b974a628896c90dbdf5c8093";
export const SETUP_NODE = "actions/setup-node@a0853c24544627f65ddf259abe73b1d18a591444";
/** The credential job's own keys, exactly: nothing else (container, services, outputs, defaults, env) may carry a secret or start before step 0. */
export const CREDENTIAL_JOB_KEYS = [
  "name",
  "if",
  "needs",
  "runs-on",
  "timeout-minutes",
  "environment",
  "concurrency",
  "permissions",
  "steps",
];
/** Each step's EXACT key set, by index: an env on a uses step, or any extra key, is a problem. */
export const CREDENTIAL_STEP_KEY_SETS: string[][] = [
  ["uses", "with"],
  ["uses", "with"],
  ["name", "run", "shell"],
  ["env", "name", "run", "shell"],
  ["env", "name", "run", "shell"],
  ["env", "name", "run", "shell"],
];
const TOKEN_EXPR = "${{ secrets.NPM_STAGE_TOKEN }}";
const STAGE_PLAN_OUT = (name: string) => `\${{ needs.stage-plan.outputs.${name} }}`;
/** The credential run steps' env, by index, exactly: (install has none) then token, stage, notice. */
export const CREDENTIAL_RUN_ENV: Array<Record<string, string> | undefined> = [
  undefined,
  { NODE_AUTH_TOKEN: TOKEN_EXPR },
  {
    NODE_AUTH_TOKEN: TOKEN_EXPR,
    MANIFEST: STAGE_PLAN_OUT("manifest"),
    MANIFEST_SHA256: "${{ needs.package.outputs.manifest_sha256 || needs.stage-candidate.outputs.manifest_sha256 }}",
    VERSION: STAGE_PLAN_OUT("version"),
    LAUNCHER_RC_VERSION: STAGE_PLAN_OUT("launcher_rc_version"),
    LAUNCHER_RC: STAGE_PLAN_OUT("launcher_rc"),
    // OCTX-901: the single credential job stages the six platforms only for a stored candidate.
    CANDIDATE_RUN_ID: "${{ inputs.candidate_run_id }}",
  },
  { LAUNCHER_RC: STAGE_PLAN_OUT("launcher_rc"), CANDIDATE_RUN_ID: "${{ inputs.candidate_run_id }}" },
];
/** The pinned registry flags every npm call in the credential job must carry. */
export const REGISTRY_FLAGS = [
  "--registry=https://registry.npmjs.org/",
  "--@opum-ai:registry=https://registry.npmjs.org/",
];
/** The npm forms the credential job may run, each with the registry flags appended. */
export const NPM_FORMS = [
  "npm stage publish ",
  "npm stage list ",
  "npm view ",
  // (1) The install fetches npm 12.2.3 with `npm pack` and installs ONLY the verified local file.
  "npm pack npm@12.2.3 ",
  'npm install -g "$npm_pin_tgz" --ignore-scripts ',
  // The prefix pin proves npm resolves no project above the empty workspace (leader, OCTX-870).
  "npm prefix ",
];
/** The stage-step npm wrapper: every npm invocation goes through this exact /usr/bin/env -i pass-through list. */
export const NPM_WRAPPER =
  'npm() {\n  /usr/bin/env -i PATH="$PATH" HOME="$HOME" \\\n    NODE_AUTH_TOKEN="$NODE_AUTH_TOKEN" \\\n    NPM_CONFIG_USERCONFIG="$NPM_CONFIG_USERCONFIG" \\\n    ACTIONS_ID_TOKEN_REQUEST_URL="$ACTIONS_ID_TOKEN_REQUEST_URL" \\\n    ACTIONS_ID_TOKEN_REQUEST_TOKEN="$ACTIONS_ID_TOKEN_REQUEST_TOKEN" \\\n    GITHUB_ACTIONS="$GITHUB_ACTIONS" \\\n    GITHUB_WORKFLOW_REF="$GITHUB_WORKFLOW_REF" \\\n    GITHUB_REPOSITORY="$GITHUB_REPOSITORY" \\\n    GITHUB_SERVER_URL="$GITHUB_SERVER_URL" \\\n    GITHUB_EVENT_NAME="$GITHUB_EVENT_NAME" \\\n    GITHUB_REPOSITORY_ID="$GITHUB_REPOSITORY_ID" \\\n    GITHUB_REPOSITORY_OWNER_ID="$GITHUB_REPOSITORY_OWNER_ID" \\\n    GITHUB_REF="$GITHUB_REF" \\\n    GITHUB_SHA="$GITHUB_SHA" \\\n    RUNNER_ENVIRONMENT="$RUNNER_ENVIRONMENT" \\\n    GITHUB_RUN_ID="$GITHUB_RUN_ID" \\\n    GITHUB_RUN_ATTEMPT="$GITHUB_RUN_ATTEMPT" \\\n    "$npm_bin" "$@" </dev/null\n}';
const STAGE_PLAN_NEEDS = [
  "gate",
  "setup",
  "version-parity",
  "release-window",
  "breaking-bump",
  "package",
  "stage-candidate",
  "release-gate-probe",
  "provenance-pre",
];
export const STAGE_PLAN_OUTPUT_KEYS = ["manifest", "artifact_id", "version", "launcher_rc_version", "launcher_rc"];

/** The only workflow-level env the credential job may inherit (the quest source pin); any other
 * key reaches the credential job without touching its pinned body, so it is refused. A
 * workflow-level `defaults:` is refused for the same reason. */
export const WORKFLOW_ENV = { QUEST_SOURCE_REF: "a5cf58b24da1b69309d8a9a0666cc70cac075d15" };
/** The exact workflow_dispatch input set: names, types and defaults. `publish` must default
 * false, and no added input may exist, so a plain dispatch can never reach the stage run. */
export const DISPATCH_INPUTS: Record<string, { type: string; default: string | number | boolean }> = {
  // OCTX-883 (DEC-317 a13): the pack-only mode. `release` is the default, so an existing
  // dispatch still takes the release path.
  mode: { type: "choice", default: "release" },
  publish: { type: "boolean", default: false },
  ladybug_scale_observation: { type: "boolean", default: false },
  acknowledge_dangling_provenance: { type: "string", default: "" },
  launcher_rc: { type: "number", default: 1 },
  // OCTX-901 (DEC-317 (a17)): release-mode only; a stored candidate's id.
  candidate_run_id: { type: "string", default: "" },
};
/** The (1b) npm tree proof, sliced from the byte-pinned install step: the token and stage steps
 * must re-run THIS text themselves rather than trust a marker file. */
export const TREE_PROOF = INSTALL_RUN.slice(
  INSTALL_RUN.indexOf("# (1b) THE NPM TREE"),
  INSTALL_RUN.indexOf('\n/bin/rm -rf "$npm_pin_extract"') + '\n/bin/rm -rf "$npm_pin_extract"'.length,
);

/**
 * Every structural problem in a release workflow text. Green on the real file; every rule is
 * mutated red in test/release-credential-scan.test.ts.
 */
export function credentialJobProblems(source: string): string[] {
  const problems: string[] = yamlKeyProblems(source);
  const doc = Bun.YAML.parse(source) as Record<string, any> | null;
  if (doc === null || typeof doc !== "object" || Array.isArray(doc))
    return [...problems, "the workflow is not a YAML mapping"];
  const jobs: Record<string, any> = doc.jobs ?? {};
  const job: Step | undefined = jobs[CREDENTIAL_JOB];
  if (job === undefined) return [...problems, "there is no publish (credential) job"];

  if (JSON.stringify(doc.permissions) !== '{"contents":"read"}')
    problems.push("workflow-level permissions are not exactly contents: read");
  for (const [name, other] of Object.entries<any>(jobs)) {
    if (name === CREDENTIAL_JOB) continue;
    if (name === "candidate-receipt") {
      // OCTX-883 / DEC-317 (a13) Q2 refinement: the candidate job takes id-token + attestations
      // for actions/attest-build-provenance and nothing else. Any other change is refused here
      // as well as by the candidate scanner.
      if (canon(other.permissions) !== canon({ contents: "read", "id-token": "write", attestations: "write" }))
        problems.push(
          "the candidate job permissions are not exactly contents: read, id-token: write and attestations: write",
        );
      continue;
    }
    if (name === "stage-candidate") {
      // OCTX-901: the stored-candidate verify path READS attestations and holds no write scope.
      if (canon(other.permissions) !== canon({ contents: "read", actions: "read", attestations: "read" }))
        problems.push(
          "the stage-candidate job permissions are not exactly contents: read, actions: read and attestations: read",
        );
      continue;
    }
    if (/id-token|attestations/i.test(JSON.stringify(other)))
      problems.push(
        `job ${name} names id-token or attestations; they belong only to the credential, candidate and stage-candidate jobs`,
      );
  }
  if (job.permissions?.["id-token"] !== "write") problems.push("the credential job lacks id-token: write");

  // The workflow floor. A scalar permission (write-all / read-all) is not a mapping, so an
  // object-only check would pass it; workflow-level defaults/env and unpinned dispatch inputs
  // reach the credential job without touching its pinned body. All are refused.
  const notMapping = (value: unknown) =>
    value !== undefined && (value === null || typeof value !== "object" || Array.isArray(value));
  if (notMapping(doc.permissions))
    problems.push("workflow-level permissions is not a mapping (a scalar such as write-all or read-all is refused)");
  for (const [name, other] of Object.entries<any>(jobs)) {
    if (notMapping(other?.permissions))
      problems.push(`job ${name} permissions is not a mapping (a scalar such as write-all or read-all is refused)`);
  }
  if (doc.defaults !== undefined)
    problems.push("the workflow sets workflow-level defaults, which reach the credential job");
  if (canon(doc.env) !== canon(WORKFLOW_ENV))
    problems.push(`the workflow-level env is not exactly ${JSON.stringify(WORKFLOW_ENV)}`);
  const on = doc.on ?? doc["true"];
  if (JSON.stringify(Object.keys(on ?? {}).sort()) !== '["workflow_dispatch"]')
    problems.push(
      `the workflow trigger keys are [${Object.keys(on ?? {}).join(", ")}], not exactly [workflow_dispatch]`,
    );
  const inputs: Record<string, any> = on?.workflow_dispatch?.inputs ?? {};
  const gotInputs = Object.fromEntries(
    Object.entries<any>(inputs).map(([name, value]) => [name, { type: value?.type, default: value?.default }]),
  );
  if (canon(gotInputs) !== canon(DISPATCH_INPUTS))
    problems.push("workflow_dispatch inputs are not exactly the pinned names, types and defaults");
  if (inputs.publish?.default !== false)
    problems.push("workflow_dispatch publish does not default to false; a plain dispatch could stage");

  // A. the job's own shape.
  const keys = Object.keys(job).sort().join();
  if (keys !== [...CREDENTIAL_JOB_KEYS].sort().join())
    problems.push(
      `the credential job keys are [${Object.keys(job).join(", ")}], not exactly [${CREDENTIAL_JOB_KEYS.join(", ")}]`,
    );
  for (const forbidden of ["container", "services", "outputs", "continue-on-error", "defaults", "env"]) {
    if (job[forbidden] !== undefined) problems.push(`the credential job carries ${forbidden}`);
  }
  if (job["runs-on"] !== "ubuntu-latest")
    problems.push(`the credential job runs-on is ${JSON.stringify(job["runs-on"])}, not exactly "ubuntu-latest"`);
  // OCTX-883: the exact release-mode guard AND the explicit publish:true dispatch. A candidate
  // dispatch must never reach this job.
  const RELEASE_ONLY_IF =
    "always() && needs.gate.result == 'success' && needs.stage-plan.result == 'success' && (needs.package.result == 'success' || needs.stage-candidate.result == 'success') && needs.gate.outputs.mode == 'release' && inputs.publish == true";
  if (job.if !== RELEASE_ONLY_IF)
    problems.push("the credential job does not carry exactly its release-mode and publish:true condition");
  if (JSON.stringify([job.needs].flat().sort()) !== '["gate","package","stage-candidate","stage-plan"]')
    problems.push(
      `the credential job needs [${[job.needs].flat().join(", ")}], not exactly [gate, package, stage-candidate, stage-plan]`,
    );
  if (job.environment !== "npm-release") problems.push("the credential job is not in the npm-release environment");
  if (canon(job.concurrency) !== canon({ group: "release-publish", "cancel-in-progress": false }))
    problems.push("the credential job concurrency is not exactly group release-publish, cancel-in-progress false");
  if (canon(job.permissions) !== canon({ contents: "read", "id-token": "write" }))
    problems.push("the credential job permissions are not exactly contents: read and id-token: write");
  if (typeof job["timeout-minutes"] !== "number" || job["timeout-minutes"] <= 0)
    problems.push("the credential job has no positive timeout-minutes");

  const jobText = JSON.stringify(job);
  // B. no checkout and no repository code anywhere in the job.
  if (/actions\/checkout/.test(jobText)) problems.push("the credential job runs a checkout");
  if (/working-directory/.test(jobText)) problems.push("the credential job sets a working-directory");
  // C. the five forbidden names, absolutely (D): the pinned prelude spells none of them.
  for (const forbidden of ["BASH_ENV", "ENV", "NODE_OPTIONS", "GITHUB_ENV", "GITHUB_PATH"]) {
    if (new RegExp(`\\b${forbidden}\\b`).test(jobText)) problems.push(`the credential job text names ${forbidden}`);
  }

  const steps: Step[] = job.steps ?? [];
  if (steps.length !== 6) problems.push(`the credential job has ${steps.length} steps, expected exactly 6`);
  steps.forEach((step, index) => {
    const want = CREDENTIAL_STEP_KEY_SETS[index];
    if (want !== undefined && Object.keys(step).sort().join() !== [...want].sort().join()) {
      problems.push(
        `credential step ${index} has keys [${Object.keys(step).join(", ")}], not exactly [${want.join(", ")}]`,
      );
    }
    if (step.uses !== undefined) {
      if (step.env !== undefined) problems.push(`credential step ${index} carries env on a uses step`);
      if (!/@[0-9a-f]{40}( |$)/.test(String(step.uses)))
        problems.push(`credential step ${index} uses an action that is not pinned to a 40-hex SHA`);
    }
  });

  // D. the two uses steps: exact actions, exact `with`, no env.
  const download = steps[0];
  if (download === undefined || String(download.uses).split(" ")[0] !== DOWNLOAD_ARTIFACT)
    problems.push("credential step 0 is not the pinned download-artifact");
  else if (
    canon(download.with) !==
    canon({
      "artifact-ids": "${{ needs.package.outputs.artifact_id || needs.stage-candidate.outputs.artifact_id }}",
      path: "dist-npm",
      "merge-multiple": true,
    })
  ) {
    problems.push(
      "download-artifact does not take exactly {artifact-ids: the producer's artifact id, path: dist-npm, merge-multiple: true}",
    );
  }
  const setup = steps[1];
  if (setup === undefined || String(setup.uses).split(" ")[0] !== SETUP_NODE)
    problems.push("credential step 1 is not the pinned setup-node");
  else if (
    canon(setup.with) !==
    canon({ "node-version": "24.24.0", "registry-url": "https://registry.npmjs.org", "package-manager-cache": false })
  ) {
    problems.push(
      "setup-node does not take exactly {node-version: 24, registry-url: https://registry.npmjs.org, package-manager-cache: false}",
    );
  }

  // E. run steps: exact texts, exact env, shell bash, the prelude first.
  const runSteps = steps.filter((step) => step.run !== undefined);
  if (runSteps.length !== 4) problems.push(`the credential job has ${runSteps.length} run steps, expected exactly 4`);
  const expectedRuns = [INSTALL_RUN, TOKEN_RUN, STAGE_RUN, NOTICE_RUN];
  runSteps.forEach((step, index) => {
    if (step.shell !== "bash") problems.push(`credential run step ${index} has no shell: bash`);
    if (!runOf(step).startsWith(PRELUDE))
      problems.push(`credential run step ${index} does not begin with the pinned prelude`);
    if (runOf(step) !== expectedRuns[index])
      problems.push(`credential run step ${index} run text is not byte for byte its pinned text`);
    const want = CREDENTIAL_RUN_ENV[index];
    if (want === undefined) {
      if (step.env !== undefined)
        problems.push(
          `credential run step ${index} carries env keys [${Object.keys(step.env).join(", ")}], expected none`,
        );
    } else if (canon(step.env) !== canon(want)) {
      problems.push(`credential run step ${index} env is not exactly its pinned keys and values`);
    }
  });
  // OCTX-870 (fleet finding 4): no named command may resolve through PATH in any pinned text.
  runSteps.forEach((step, index) => {
    problems.push(...bareCommandProblems(`credential run step ${index}`, runOf(step)));
  });
  problems.push(...bareCommandProblems("the pinned preflight", PREFLIGHT_RUN));
  problems.push(...bareCommandProblems("the pinned stage-plan manifest", STAGE_PLAN_MANIFEST_RUN));

  // The pinned measurements and the derived per-type member sets are in the text, never computed.
  const installText = runSteps[0] ? runOf(runSteps[0]) : "";
  for (const pin of [
    "33a44002e9325102d5c6b62ded489d780fa5de598991538bc3c83187718ce48f",
    "dde10a3a9dc4b3a942ecd0aef322dd9ed3ad869eebe7988cfba8101efd6ea937",
    "sha512-ovmNRRe76Jvcp1E6iOePQ6H9Zr4XMOrqgfaeGNhtRvP3XSl2Lo/a9C1N5/jRlLLrsqCem/omgGdZHpZ5a6yn1Q==",
  ])
    if (!installText.includes(pin)) problems.push(`the install step does not pin ${pin}`);
  const tokenText = runSteps[1] ? runOf(runSteps[1]) : "";
  if (!installText.includes(TREE_PROOF)) problems.push("the install step does not carry the bounded npm tree proof");
  if (!tokenText.includes(TREE_PROOF) || !(tokenText.indexOf(TREE_PROOF) < tokenText.indexOf('token="$(printf')))
    problems.push("the token step does not re-run the npm tree proof before reading the token");
  const stageText = runSteps[2] ? runOf(runSteps[2]) : "";
  if (!stageText.includes(TREE_PROOF))
    problems.push("the credential stage step does not carry the bounded npm tree proof");
  if (!(stageText.indexOf(TREE_PROOF) > -1 && stageText.indexOf(TREE_PROOF) < stageText.indexOf("npm prefix ")))
    problems.push("the credential stage step does not re-run the npm tree proof before its first npm call");
  for (const members of [
    "package/LICENSE package/README.md package/bin/opum-context.cjs package/package.json",
    "package/bin/opum-context.exe package/package.json",
    "package/bin/opum-context package/package.json",
  ])
    if (!stageText.includes(members)) problems.push(`the credential stage step does not pin the member set ${members}`);
  if (!stageText.includes("33a44002e9325102d5c6b62ded489d780fa5de598991538bc3c83187718ce48f"))
    problems.push("the credential stage step does not verify the pinned node sha256");
  if (!stageText.includes('publishConfig == {"access":"public"}'))
    problems.push("the credential stage step does not pin publishConfig exactly access public");
  if (!stageText.includes('(has("tag") | not)'))
    problems.push("the credential stage step does not refuse a top-level tag key");
  // (1) the node sha256 check and the npm-tree proof both run before the first npm call, and the
  // member set is read before pacote.manifest can parse a package.json at all.
  const nodeShaPin = "33a44002e9325102d5c6b62ded489d780fa5de598991538bc3c83187718ce48f";
  const treeProof = '/usr/bin/diff -r --no-dereference "$npm_pin_extract/package" "$npm_root"';
  const installPackAt = installText.indexOf("npm pack npm@12.2.3");
  if (!(installText.indexOf(nodeShaPin) > -1 && installPackAt > -1 && installText.indexOf(nodeShaPin) < installPackAt))
    problems.push("the credential install step does not check the node sha256 before the first npm call");
  if (!installText.includes('/bin/cp "$npm_pin_tgz" "$RUNNER_TEMP/npm-12.2.3.tgz"'))
    problems.push("the credential install step does not keep the verified npm tarball for the stage step's tree proof");
  if (!installText.includes(treeProof))
    problems.push(
      "the credential install step does not prove the installed npm tree is the verified tarball's contents",
    );
  const stageTreeAt = stageText.indexOf(treeProof);
  const stagePrefixAt = stageText.indexOf("npm prefix ");
  if (
    !(
      stageText.indexOf(nodeShaPin) > -1 &&
      stageTreeAt > -1 &&
      stagePrefixAt > -1 &&
      stageText.indexOf(nodeShaPin) < stageTreeAt &&
      stageTreeAt < stagePrefixAt
    )
  )
    problems.push(
      "the credential stage step does not check the node sha256 and the npm tree before the first npm call",
    );
  const absoluteCheck = "[root, tgz, referenceFile].every(path.isAbsolute)";
  const absoluteAt = stageText.indexOf(absoluteCheck);
  const pacoteRequireAt = stageText.indexOf("const pacote = require(");
  const canonicalRootAt = stageText.indexOf("fs.realpathSync(root)");
  if (absoluteAt < 0)
    problems.push("the credential stage step does not refuse a non-absolute root/tgz/referenceFile path");
  if (!(absoluteAt > -1 && pacoteRequireAt > -1 && absoluteAt < pacoteRequireAt))
    problems.push("the pinned pacote check requires pacote/tar before it checks the paths are absolute");
  if (canonicalRootAt < 0) problems.push("the credential stage step does not verify the pacote root is canonical");
  if (!(canonicalRootAt > -1 && pacoteRequireAt > -1 && canonicalRootAt < pacoteRequireAt))
    problems.push("the pinned pacote check requires pacote/tar before it verifies the root is canonical");
  if (!stageText.includes('"$tgz_abs" "$ref_file" "$npm_root_real"'))
    problems.push("the credential stage step does not pass the canonical npm_root_real to the pacote check");
  if (!stageText.includes('npm_root_real="$(/usr/bin/readlink -f "$npm_root")"'))
    problems.push("the credential stage step does not derive npm_root_real from npm_root with readlink -f");
  const membersAt = stageText.indexOf("const members = [];");
  const pacoteAt = stageText.indexOf("await pacote.manifest");
  if (!(membersAt > -1 && pacoteAt > -1 && membersAt < pacoteAt))
    problems.push("the pinned pacote check calls pacote.manifest before it reads the member set");

  // B again, over the text AFTER the pinned prelude: no node, bun, bare tar, scripts/ or repository path.
  const bodies = runSteps.map((step) => runOf(step).slice(PRELUDE.length));
  bodies.forEach((body, index) => {
    let rest = body;
    if (index === 2) {
      // The pacote check is the ONE permitted node invocation; pin it byte for byte and remove it
      // (and nothing else) before the no-node scan.
      if (rest.split(PACOTE_CHECK).length - 1 !== 1)
        problems.push("credential run step 2 does not carry exactly one pinned pacote check");
      if (!rest.includes(PACOTE_INVOCATION))
        problems.push("credential run step 2 does not run the pinned node -e under /usr/bin/env -i with no token");
      rest = rest.split(PACOTE_CHECK).join("").split(PACOTE_INVOCATION).join("");
    }
    // Quote removal is what the SHELL does, so `no''de`, `n"o"de` and `'node'` all run node.
    // Strip every quote from a line before deciding what its first word is.
    const unquotedRest = rest.replace(/["']/g, "");
    for (const line of rest.split("\n")) {
      const trimmed = line.trim();
      const unquoted = trimmed.replace(/["']/g, "");
      if (/^(node|\/usr\/bin\/node|\$node_bin)\s/.test(unquoted))
        problems.push(`credential run step ${index} invokes node outside the pinned pacote check: ${trimmed}`);
    }
    if (/\bbun\b/.test(unquotedRest)) problems.push(`credential run step ${index} invokes bun`);
    // The same five forbidden names with quotes removed: `BASH_"ENV"` is BASH_ENV to the shell,
    // and the raw JSON body still spells it with quotes, so the check above cannot see it.
    for (const forbidden of ["BASH_ENV", "ENV", "NODE_OPTIONS", "GITHUB_ENV", "GITHUB_PATH"]) {
      if (new RegExp(`\\b${forbidden}\\b`).test(unquotedRest))
        problems.push(`credential run step ${index} names ${forbidden} once quotes are removed`);
    }
    // A later re-check must re-run the proof itself; a marker file it wrote earlier is not proof.
    if (/\.verified\b|marker[-_ ]file/i.test(rest))
      problems.push(`credential run step ${index} trusts a marker file instead of re-running the proof`);
    // tar may be invoked ONLY at its absolute path: the tarball member check (leader, OCTX-870).
    // Module paths such as node_modules/tar and prose ("node-tar", "pacote/tar") are not calls.
    if (/(^|[\s;|&(\x60])tar\s+-/.test(unquotedRest))
      problems.push(`credential run step ${index} invokes tar outside /usr/bin/tar`);
    if (/\bscripts\//.test(rest) || /\.\/parity/.test(rest))
      problems.push(`credential run step ${index} names a repository script or ./parity`);
    for (const match of rest.matchAll(/\.\/[^\s'"`;)]*/g)) {
      // The downloaded tarballs are the ONLY repository paths the credential job may name; "./" and
      // "./}" are the member-name case pattern and a parameter-expansion suffix, not paths.
      if (match[0] !== "./" && match[0] !== "./}" && !match[0].startsWith("./dist-npm"))
        problems.push(`credential run step ${index} names the repository path ${match[0]}`);
    }
    // F. npm only in the pinned forms, always with both registry flags.
    for (const raw of rest.split("\n")) {
      const line = raw.trim();
      if (!line.startsWith("npm ")) continue;
      if (!NPM_FORMS.some((form) => line.startsWith(form)))
        problems.push(`credential run step ${index} runs an npm command outside the allowed forms: ${line}`);
      for (const flag of REGISTRY_FLAGS)
        if (!line.includes(flag)) problems.push(`credential run step ${index} npm command lacks ${flag}: ${line}`);
    }
    // The stage step's every npm call goes through the one pinned /usr/bin/env -i wrapper. (The install
    // step's smaller wrapper is fixed by its byte-pinned run text above.)
    if (index === 2 && !body.includes(NPM_WRAPPER))
      problems.push(`credential run step ${index} does not carry the pinned /usr/bin/env -i npm wrapper`);
  });
  const stageBody = bodies[2] ?? "";
  const hashAt = stageBody.indexOf("manifest_got");
  const shaAt = stageBody.indexOf("/usr/bin/shasum -a 512 -c");
  if (!stageBody.includes('if [ "$manifest_got" != "$MANIFEST_SHA256" ]; then'))
    problems.push(
      "the credential stage step does not compare the manifest text's sha256 with the package job's manifest_sha256",
    );
  if (!(hashAt > -1 && shaAt > -1 && hashAt < shaAt))
    problems.push(
      "the credential stage step does not check the manifest text's sha256 BEFORE /usr/bin/shasum -a 512 -c",
    );
  // G. inputs reach the job ONLY through validated needs outputs (the if: is the one exception).
  // OCTX-901: `candidate_run_id` is the one input the staging job may read, and only to select
  // the six-platform candidate manifest; it is a plain positive integer validated at the gate.
  const jobBody = JSON.stringify({ ...job, if: undefined });
  const inputReads = [...jobBody.matchAll(/inputs\.([A-Za-z0-9_]+)/g)].map((match) => match[1]);
  if (inputReads.some((name) => name !== "candidate_run_id"))
    problems.push("the credential job reads an input outside its if: condition");

  // H. the preflight lives in stage-plan, never in the credential job, and accepts exactly [main].
  if (PREFLIGHT_IN_CREDENTIAL_JOB.test(jobText))
    problems.push("the credential job carries the npm-release environment preflight; it belongs in stage-plan");
  const stagePlan: Step | undefined = jobs[STAGE_PLAN_JOB];
  if (stagePlan === undefined) problems.push("there is no stage-plan job");
  else {
    if (stagePlan["continue-on-error"] !== undefined)
      problems.push("stage-plan carries continue-on-error, which turns its gates into log lines");
    if (JSON.stringify([stagePlan.needs].flat().sort()) !== JSON.stringify([...STAGE_PLAN_NEEDS].sort()))
      problems.push(`stage-plan needs [${[stagePlan.needs].flat().join(", ")}], not the full pre-publish set`);
    if (JSON.stringify([job.needs].flat()).includes(STAGE_PLAN_JOB) === false)
      problems.push("the credential job does not need stage-plan");
    if ([stagePlan.needs].flat().includes(CREDENTIAL_JOB)) problems.push("stage-plan depends on the credential job");
    // OCTX-883 and OCTX-901: the exact release-mode guard, so a candidate dispatch never plans
    // a stage, and a skipped producer does not skip the plan.
    if (stagePlan.if !== STAGE_PLAN_IF)
      problems.push("stage-plan does not carry exactly its release-mode and publish:true condition");
    if (canon(stagePlan.permissions) !== canon({ contents: "read", actions: "read" }))
      problems.push("stage-plan permissions are not exactly contents: read and actions: read");
    if (
      Object.keys(stagePlan.outputs ?? {})
        .sort()
        .join() !== [...STAGE_PLAN_OUTPUT_KEYS].sort().join()
    )
      problems.push(`stage-plan outputs are not exactly ${STAGE_PLAN_OUTPUT_KEYS.join(", ")}`);
    const spSteps: Step[] = stagePlan.steps ?? [];
    for (const [index, step] of spSteps.entries())
      if (step["continue-on-error"] !== undefined) problems.push(`stage-plan step ${index} carries continue-on-error`);
    if (!spSteps.some((step) => /node parity\/scripts\/version-parity\.mjs --require\s*$/.test(runOf(step))))
      problems.push("stage-plan does not run the version-parity gate");
    // Identify the preflight by its pinned name, falling back to the environment reads it carries,
    // so a mutation of either is still found and reported instead of silently vanishing from the
    // filter and reading as "the preflight is missing".
    const preflights = spSteps.filter((step) => step.name === PREFLIGHT_NAME || PREFLIGHT_READ.test(runOf(step)));
    const preflight = preflights[0];
    if (preflights.length !== 1 || preflight === undefined)
      problems.push(`stage-plan has ${preflights.length} preflight steps, expected exactly 1`);
    else {
      // Its identity is pinned: the exact name and the exact env (the job token gh api reads the
      // policy with), then its ENTIRE run text byte for byte.
      if (preflight.name !== PREFLIGHT_NAME)
        problems.push(
          `stage-plan's preflight name is ${JSON.stringify(preflight.name)}, not exactly ${JSON.stringify(PREFLIGHT_NAME)}`,
        );
      if (canon(preflight.env) !== canon(PREFLIGHT_ENV))
        problems.push(
          `stage-plan's preflight env is [${Object.keys(preflight.env ?? {}).join(", ")}], not exactly the pinned GH_TOKEN`,
        );
      if (runOf(preflight) !== PREFLIGHT_RUN)
        problems.push("stage-plan's preflight is not byte for byte its pinned text");
      // The constant's own semantic floor: the byte pin above compares the file to this constant,
      // so the constant must itself still read the npm-release environment, require the custom
      // (not protected-branches) policy, and admit exactly [{name: main, type: branch}].
      if (!PREFLIGHT_RUN.includes("/environments/npm-release"))
        problems.push("the pinned preflight constant does not read the npm-release environment");
      if (!/custom_branch_policies !== true/.test(PREFLIGHT_RUN) || !/protected_branches !== false/.test(PREFLIGHT_RUN))
        problems.push(
          "the pinned preflight constant does not require custom_branch_policies true and protected_branches false",
        );
      if (!/name === "main"/.test(PREFLIGHT_RUN) || !/type === "branch"/.test(PREFLIGHT_RUN))
        problems.push('the pinned preflight constant does not require exactly [{name: "main", type: "branch"}]');
      const manifestIndex = spSteps.findIndex((step) => runOf(step) === STAGE_PLAN_MANIFEST_RUN);
      if (!(manifestIndex > -1 && spSteps.indexOf(preflight) < manifestIndex))
        problems.push("stage-plan's preflight does not run before the manifest outputs");
    }
    // OCTX-870 (fleet finding 7): a step's KEY SET is part of its identity. Without this, an
    // added `continue-on-error: true` or `if: false` neuters a step while its pinned run text,
    // name and env all still match. The preflight, the parity gate and the manifest step are
    // pinned exactly; stage-plan itself refuses `continue-on-error` above.
    const parityStep = spSteps.find((step) =>
      /node parity\/scripts\/version-parity\.mjs --require\s*$/.test(runOf(step)),
    );
    if (
      parityStep !== undefined &&
      JSON.stringify(Object.keys(parityStep).sort()) !== JSON.stringify(["env", "name", "run"])
    )
      problems.push(
        `stage-plan's version-parity step keys are [${Object.keys(parityStep).join(", ")}], not exactly [env, name, run]`,
      );
    if (
      preflight !== undefined &&
      JSON.stringify(Object.keys(preflight).sort()) !== JSON.stringify(["env", "name", "run"])
    )
      problems.push(
        `stage-plan's preflight keys are [${Object.keys(preflight).join(", ")}], not exactly [env, name, run]`,
      );
    const manifestStep = spSteps.find((step) => step.id === "manifest" || runOf(step) === STAGE_PLAN_MANIFEST_RUN);
    if (
      manifestStep !== undefined &&
      JSON.stringify(Object.keys(manifestStep).sort()) !== JSON.stringify(["env", "id", "name", "run"])
    )
      problems.push(
        `stage-plan's manifest step keys are [${Object.keys(manifestStep).join(", ")}], not exactly [env, id, name, run]`,
      );
    const downloadStep = spSteps.find((step) => String(step.uses ?? "").startsWith("actions/download-artifact@"));
    if (
      downloadStep?.with?.["artifact-ids"] !==
      "${{ needs.package.outputs.artifact_id || needs.stage-candidate.outputs.artifact_id }}"
    )
      problems.push("stage-plan's download-artifact does not take the producer's artifact id");
    if (runOf(spSteps.find((step) => runOf(step) === STAGE_PLAN_MANIFEST_RUN)).length === 0)
      problems.push("stage-plan's manifest step is not byte for byte its pinned text");
    const manifestRun = runOf(manifestStep);
    if (!manifestRun.includes('"$tgz_abs" "$ref_file" "$npm_root_real"'))
      problems.push("stage-plan's manifest step does not pass the canonical npm_root_real to the pacote check");
    if (!manifestRun.includes('npm_root_real="$(/usr/bin/readlink -f "$npm_root")"'))
      problems.push("stage-plan's manifest step does not derive npm_root_real from npm_root with readlink -f");
  }

  // I. the package job's producer outputs.
  const pkg: Step | undefined = jobs.package;
  if (pkg === undefined) problems.push("there is no package job");
  else {
    if (pkg.outputs?.manifest_sha256 === undefined) problems.push("the package job exports no manifest_sha256");
    if (pkg.outputs?.artifact_id === undefined) problems.push("the package job exports no artifact_id");
    const upload = (pkg.steps ?? []).find((step: Step) =>
      String(step.uses ?? "").startsWith("actions/upload-artifact@"),
    );
    if (upload === undefined || upload.id === undefined)
      problems.push("the package job's upload-artifact step has no id, so its artifact-id output cannot be referenced");
    else if (pkg.outputs?.artifact_id !== `\${{ steps.${upload.id}.outputs.artifact-id }}`)
      problems.push("the package job's artifact_id output is not its upload step's artifact-id");
    if (!(pkg.steps ?? []).some((step: Step) => /manifest_sha256=/.test(runOf(step)) && /shasum/.test(runOf(step))))
      problems.push("the package job does not compute manifest_sha256 from the staging text");
  }
  return problems;
}

// OCTX-901: the publish stage, notice and stage-plan manifest run texts are pinned as fixtures
// (test/fixtures/release-*-run.txt), extracted byte for byte from release.yml's `run: |` blocks.
// The inline literals above are kept as the last reviewed release-mode text and are replaced by
// these values at module load; a later cleanup removes them.
STAGE_RUN = readFileSync(join(import.meta.dir, "fixtures/release-publish-stage-run.txt"), "utf8");
NOTICE_RUN = readFileSync(join(import.meta.dir, "fixtures/release-notice-run.txt"), "utf8");
STAGE_PLAN_MANIFEST_RUN = readFileSync(join(import.meta.dir, "fixtures/release-stage-plan-manifest-run.txt"), "utf8");
