import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  copyFileSync,
  cpSync,
  existsSync,
  link,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlink,
  symlinkSync,
  utimesSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { symlink as symlinkPromise } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, relative } from "node:path";
import { gzipSync } from "node:zlib";
import { hostProgramWrapperSha256, writeHostProgramWrapper } from "./host-program";
import {
  baselineOwnerProblem,
  ciMode,
  classifyNpmChanges,
  fileProblem,
  fileSnapshot,
  fileSnapshotField,
  formatNpmWarnings,
  type HostBaselineRunState,
  hardLinkProblem,
  hostBaselinePath,
  hostBinarySnapshot,
  hostBinaryStatChanged,
  linkTargetProblem,
  loadHostBaseline,
  npmTreeNewerProblems,
  npmWalker,
  platformSupported,
  preloadState,
  processStartSecond,
  resolveHostBaselinePath,
  statFieldChanged,
  sweepDeadBaselines,
} from "./preload-symlink-guard";
import {
  credentialJobProblems,
  NPM_ALWAYS_AUTH_WARNING,
  PRELUDE,
  STAGE_PLAN_MANIFEST_RUN,
  STAGE_RUN,
  TOKEN_RUN,
  yamlKeyProblems,
} from "./release-credential-scan";

const WORKFLOW_PATH = join(import.meta.dir, "..", ".github", "workflows", "release.yml");
const workflowText = () => readFileSync(WORKFLOW_PATH, "utf8");
const workflow = () => Bun.YAML.parse(workflowText()) as any;

const made: string[] = [];
function tmp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  made.push(dir);
  return dir;
}

/** The message a call threw, so a red can assert it names a path (toThrow matches a substring but
 * cannot also prove which path). */
function thrownBy(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    return (error as Error).message;
  }
  throw new Error("expected the call to throw, but it returned");
}

/** Block until the wall clock is safely past `ms` (ctime cannot be set back, so a ctime red needs
 * the rewrite to land in a later tick). The 1100 ms margin covers filesystems with one-second
 * timestamp granularity, which the ubuntu runner has shown (a 1 ms wait put the marker and the new
 * file in the same ctime tick and the walk saw nothing). Bounded so a frozen clock cannot hang. */
function waitPast(ms: number | null): void {
  const started = Date.now();
  const target = (ms ?? Date.now()) + 1100;
  while (Date.now() < target && Date.now() - started < 5000) Bun.sleepSync(5);
}
// The host runtime and the home npm state are watched by test/preload-symlink-guard.ts, which is
// installed before this file loads: a stat-tuple check after every test and one recursive ~/.npm
// check at the end. This file does not repeat those checks; it proves the guard's own installation
// and the recursive check explicitly below.
// OCTX-870: the cleanup removes every temp tree this file made, including the real npm 12.2.3
// install trees. On the ubuntu runner that took 22.7 s (run 48671472289 attempt 2) and blew Bun's
// 10 s hook budget, turning a clean 5956/1 run red on a hook timeout. Cleanup is not an assertion,
// so it gets an explicit budget rather than the per-test one.
afterAll(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
}, 120_000);

const describeOnPosix = process.platform === "win32" ? describe.skip : describe;
// The executed stage step runs npm 12.2.3's bundled pacote once per staged tarball; a suite that
// exercises it many times needs more than bun's 5s default.
setDefaultTimeout(120_000);
// The exact symlinks a real `npm install -g npm-12.2.3.tgz --ignore-scripts` creates in the
// installed tree's node_modules/.bin (leader measurement, 2026-12-10; see the workflow's (1b)
// comment). The fixture must mirror them, and the install test must match them on a real install.
const NPM_BIN_NAMES = [
  "arborist",
  "cssesc",
  "installed-package-contents",
  "node-gyp",
  "node-which",
  "nopt",
  "pacote",
  "qrcode-terminal",
  "semver",
];

// The stage step runs npm 12.2.3's OWN bundled pacote and tar, so the fixture must be that tree:
// the host's npm is a different major. Fetch the exact tarball the workflow pins, verify the same
// sha512, and extract it with the same /usr/bin/tar the step uses. `npm pack` is deliberately not
// used: it would run the host's npm to fetch what the test is trying to pin.
const NPM_PIN_SRI = "sha512-ovmNRRe76Jvcp1E6iOePQ6H9Zr4XMOrqgfaeGNhtRvP3XSl2Lo/a9C1N5/jRlLLrsqCem/omgGdZHpZ5a6yn1Q==";
const NPM_TGZ_URL = "https://registry.npmjs.org/npm/-/npm-12.2.3.tgz";
let npmTarball = "";
let npmTree = "";
beforeAll(async () => {
  // The suite that consumes this tree is POSIX-only (`describeOnPosix`); Windows has no
  // /usr/bin/tar, and the structural scan needs none of it.
  if (process.platform === "win32") return;
  const cache = tmp("octx870-npm-12.2.3-");
  const tgz = join(cache, "npm-12.2.3.tgz");
  const response = await fetch(NPM_TGZ_URL);
  if (!response.ok) throw new Error(`fetching ${NPM_TGZ_URL} failed: HTTP ${response.status}`);
  writeFileSync(tgz, Buffer.from(await response.arrayBuffer()), { flag: "wx" });
  const got = `sha512-${createHash("sha512").update(readFileSync(tgz)).digest("base64")}`;
  if (got !== NPM_PIN_SRI) throw new Error(`npm-12.2.3.tgz hashes to ${got}, not the pinned ${NPM_PIN_SRI}`);
  const extract = join(cache, "extract");
  mkdirSync(extract);
  const result = Bun.spawnSync({ cmd: ["/usr/bin/tar", "-xzf", tgz, "-C", extract] });
  if (result.exitCode !== 0) throw new Error(result.stderr.toString());
  npmTarball = tgz;
  npmTree = join(extract, "package");
});

// ── The structural scan ────────────────────────────────────────────────────────────────────────
describe("release.yml's credential job scans clean and every guard goes red", () => {
  const publishAt = workflowText().indexOf("\n  publish:\n");
  const stagePlanAt = workflowText().indexOf("\n  stage-plan:\n");
  if (publishAt < 0 || stagePlanAt < 0) throw new Error("the publish or stage-plan job is missing from release.yml");
  const inPublish = (change: (job: string) => string) =>
    workflowText().slice(0, publishAt + 1) + change(workflowText().slice(publishAt + 1));
  const inStagePlan = (change: (job: string) => string) =>
    workflowText().slice(0, stagePlanAt + 1) + change(workflowText().slice(stagePlanAt + 1));

  test("positive control: the real file yields zero problems, and it is the job the scanner read", () => {
    expect(credentialJobProblems(workflowText())).toEqual([]);
    const publish = workflow().jobs.publish;
    // OCTX-883: `gate` carries the mode output the exact release guard reads.
    expect(publish.needs).toEqual(["gate", "package", "stage-candidate", "stage-plan"]);
    expect(publish.steps).toHaveLength(6);
    expect(publish.permissions).toEqual({ contents: "read", "id-token": "write" });
  });

  test("each guard refuses a minimal mutation of the real file", () => {
    const cases: Array<[string, string, RegExp]> = [
      [
        "runs-on",
        inPublish((job) =>
          job.replace(
            "    runs-on: ubuntu-latest\n    timeout-minutes: 30",
            "    runs-on: macos-latest\n    timeout-minutes: 30",
          ),
        ),
        /runs-on is "macos-latest", not exactly "ubuntu-latest"/,
      ],
      [
        "job key set (container)",
        inPublish((job) =>
          job.replace(
            "    steps:\n      # The artifact by ID",
            "    container: node:24\n    steps:\n      # The artifact by ID",
          ),
        ),
        /carries container/,
      ],
      [
        "step key set (if:)",
        inPublish((job) =>
          job.replace(
            "      - name: Require the npm-release environment's stage-only token (DEC-331)\n",
            "      - name: Require the npm-release environment's stage-only token (DEC-331)\n        if: true\n",
          ),
        ),
        /credential step 3 has keys/,
      ],
      [
        "no checkout",
        inPublish((job) =>
          job.replace(
            "      - uses: actions/download-artifact@",
            "      - uses: actions/checkout@d23441a48e516b6c34aea4fa41551a30e30af803\n        with:\n          persist-credentials: false\n      - uses: actions/download-artifact@",
          ),
        ),
        /runs a checkout/,
      ],
      [
        "uses pinned to a 40-hex SHA",
        inPublish((job) =>
          job.replace(
            "actions/download-artifact@d3f86a106a0bac45b974a628896c90dbdf5c8093",
            "actions/download-artifact@v4",
          ),
        ),
        /not pinned to a 40-hex SHA|step 0 is not the pinned download-artifact/,
      ],
      [
        "download-artifact takes the artifact by id",
        inPublish((job) => job.replace("          merge-multiple: true", "          merge-multiple: false")),
        /download-artifact does not take exactly/,
      ],
      [
        "setup-node takes exactly its pinned inputs",
        inPublish((job) =>
          job.replace("          package-manager-cache: false", "          package-manager-cache: true"),
        ),
        /setup-node does not take exactly/,
      ],
      [
        "setup-node pins the exact node version",
        inPublish((job) => job.replace("node-version: 24.24.0", "node-version: 24")),
        /setup-node does not take exactly/,
      ],
      [
        "the install pins the node binary's sha256",
        inPublish((job) =>
          job.replaceAll(
            "33a44002e9325102d5c6b62ded489d780fa5de598991538bc3c83187718ce48f",
            "0000000000000000000000000000000000000000000000000000000000000000",
          ),
        ),
        /does not pin 33a44002/,
      ],
      [
        "the install pins npm 12.2.3's dist.integrity",
        inPublish((job) =>
          job.replaceAll(
            "sha512-ovmNRRe76Jvcp1E6iOePQ6H9Zr4XMOrqgfaeGNhtRvP3XSl2Lo/a9C1N5/jRlLLrsqCem/omgGdZHpZ5a6yn1Q==",
            "sha512-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==",
          ),
        ),
        /does not pin sha512-ovmN/,
      ],
      [
        "no env on a uses step",
        inPublish((job) =>
          job.replace(
            "          merge-multiple: true\n",
            "          merge-multiple: true\n        env:\n          X: y\n",
          ),
        ),
        /carries env on a uses step/,
      ],
      [
        "no working-directory",
        inPublish((job) =>
          job.replace(
            "      - name: Stage platform binaries first, launcher LAST (resumable) with `npm stage` (DEC-331)\n        shell: bash\n",
            "      - name: Stage platform binaries first, launcher LAST (resumable) with `npm stage` (DEC-331)\n        shell: bash\n        working-directory: .\n",
          ),
        ),
        /sets a working-directory/,
      ],
      [
        "the five forbidden names",
        inPublish((job) =>
          job.replace("          done < <(compgen -e)\n", "          done < <(compgen -e) # BASH_ENV\n"),
        ),
        /text names BASH_ENV/,
      ],
      [
        "id-token only on the credential job",
        inStagePlan((job) => job.replace("      actions: read\n", "      actions: read\n      id-token: write\n")),
        /job stage-plan names id-token/,
      ],
      [
        "needs exactly gate, package, stage-candidate and stage-plan",
        inPublish((job) =>
          job.replace(
            "    needs: [gate, package, stage-candidate, stage-plan]\n",
            "    needs: [gate, package, stage-candidate, stage-plan, version-parity]\n",
          ),
        ),
        /needs \[.*\], not exactly \[gate, package, stage-candidate, stage-plan\]/,
      ],
      [
        "inputs only via needs outputs",
        inPublish((job) =>
          job.replace(
            "          LAUNCHER_RC: ${{ needs.stage-plan.outputs.launcher_rc }}\n          CANDIDATE_RUN_ID:",
            "          LAUNCHER_RC: ${{ inputs.launcher_rc }}\n          CANDIDATE_RUN_ID:",
          ),
        ),
        /reads an input outside its if: condition/,
      ],
      [
        "npm only in the pinned forms",
        inPublish((job) => job.replace("npm pack npm@12.2.3 ", "npm pack npm@12.2.2 ")),
        /outside the allowed forms/,
      ],
      [
        "every npm call carries the pinned registry flags",
        inPublish((job) =>
          job.replace(
            "--tag release-candidate --registry=https://registry.npmjs.org/",
            "--tag release-candidate --registry=https://registry.evil.example/",
          ),
        ),
        /lacks --registry=https:\/\/registry\.npmjs\.org\//,
      ],
      [
        "no node in the credential job",
        inPublish((job) =>
          job.replace(
            '          manifest_file="$RUNNER_TEMP/stage-manifest.txt"\n',
            '          node -e "1"\n          manifest_file="$RUNNER_TEMP/stage-manifest.txt"\n',
          ),
        ),
        /invokes node/,
      ],
      [
        "no repository script",
        inPublish((job) =>
          job.replace(
            '          manifest_file="$RUNNER_TEMP/stage-manifest.txt"\n',
            '          bash scripts/x.sh\n          manifest_file="$RUNNER_TEMP/stage-manifest.txt"\n',
          ),
        ),
        /names a repository script or \.\/parity/,
      ],
      [
        "no repository path outside dist-npm",
        inPublish((job) =>
          job.replace(
            '          manifest_file="$RUNNER_TEMP/stage-manifest.txt"\n',
            '          cat ./package.json\n          manifest_file="$RUNNER_TEMP/stage-manifest.txt"\n',
          ),
        ),
        /names the repository path \.\/package\.json/,
      ],
      [
        "the manifest sha256 check is before /usr/bin/shasum -a 512 -c",
        inPublish((job) =>
          job.replace('          if [ "$manifest_got" != "$MANIFEST_SHA256" ]; then', "          if false; then"),
        ),
        /does not compare the manifest text's sha256/,
      ],
      [
        "the run text is byte-pinned",
        inPublish((job) => job.replace("::notice::STAGED, NOT PUBLISHED.", "::notice::STAGED, NOT PUBLISHEDX.")),
        /run text is not byte for byte/,
      ],
      [
        "the preflight is not in the credential job",
        inPublish((job) =>
          job.replace(
            '          manifest_file="$RUNNER_TEMP/stage-manifest.txt"\n',
            '          curl environments/npm-release/deployment-branch-policies\n          manifest_file="$RUNNER_TEMP/stage-manifest.txt"\n',
          ),
        ),
        /carries the npm-release environment preflight/,
      ],
      [
        "the preflight pins exactly main",
        inStagePlan((job) => job.replace('list[0].name === "main"', 'list[0].name !== "main"')),
        /preflight is not byte for byte its pinned text/,
      ],
      [
        "stage-plan's outputs are exact",
        inStagePlan((job) => job.replace("      artifact_id: ${{ steps.manifest.outputs.artifact_id }}\n", "")),
        /stage-plan outputs are not exactly/,
      ],
      [
        "the package job exports manifest_sha256",
        workflowText().replace("      manifest_sha256: ${{ steps.stage-manifest.outputs.manifest_sha256 }}\n", ""),
        /exports no manifest_sha256/,
      ],
      [
        "a quoted node invocation is still node",
        inPublish((job) =>
          job.replace(
            '          manifest_file="$RUNNER_TEMP/stage-manifest.txt"\n',
            '          no\'\'de -e "1"\n          manifest_file="$RUNNER_TEMP/stage-manifest.txt"\n',
          ),
        ),
        /invokes node/,
      ],
      [
        "the install keeps the verified npm tarball for the tree proof",
        inPublish((job) => job.replace('          /bin/cp "$npm_pin_tgz" "$RUNNER_TEMP/npm-12.2.3.tgz"\n', "")),
        /does not keep the verified npm tarball/,
      ],
      [
        "the install proves the installed npm tree",
        inPublish((job) =>
          job.replace(
            '/usr/bin/diff -r --no-dereference "$npm_pin_extract/package" "$npm_root"',
            '/usr/bin/diff -r --no-dereference "$npm_pin_extract/packageX" "$npm_root"',
          ),
        ),
        /install step does not prove the installed npm tree/,
      ],
      [
        "the stage re-proves the npm tree before the first npm call",
        inPublish((job) => {
          const at = job.indexOf("      - name: Stage platform binaries first");
          return (
            job.slice(0, at) +
            job
              .slice(at)
              .replace(
                '/usr/bin/diff -r --no-dereference "$npm_pin_extract/package" "$npm_root"',
                '/usr/bin/diff -r --no-dereference "$npm_pin_extract/packageX" "$npm_root"',
              )
          );
        }),
        /stage step does not check the node sha256 and the npm tree/,
      ],
      [
        "the member set is read before pacote.manifest",
        inPublish((job) => job.replace("                const members = [];", "                const membersX = [];")),
        /before it reads the member set/,
      ],
      [
        "every pacote path must be absolute before the requires",
        inPublish((job) =>
          job.replace(
            "              if (![root, tgz, referenceFile].every(path.isAbsolute)) {",
            "              if (false) {",
          ),
        ),
        /does not refuse a non-absolute/,
      ],
      [
        "the absolute-path check precedes the pacote/tar requires",
        inPublish((job) => {
          const absolute =
            "              if (![root, tgz, referenceFile].every(path.isAbsolute)) {\n" +
            "                console.error(`refusing a non-absolute path: root=${root} tgz=${tgz} referenceFile=${referenceFile}`);\n" +
            "                process.exit(1);\n" +
            "              }\n";
          const requires =
            "              const pacote = require(`${root}/node_modules/pacote`);\n" +
            "              const tar = require(`${root}/node_modules/tar`);\n";
          // The canonical-root check now sits between the two blocks, so they are not adjacent.
          // Move the requires AHEAD of the absolute-path check to exercise the order guard.
          return job.replace(requires, "").replace(absolute, requires + absolute);
        }),
        /requires pacote\/tar before it checks the paths are absolute/,
      ],
      [
        "workflow-level permissions is a scalar",
        workflowText().replace("permissions:\n  contents: read\n", "permissions: write-all\n"),
        /workflow-level permissions is not a mapping/,
      ],
      [
        "another job's permissions is a scalar",
        workflowText().replace(
          "  setup:\n    name: resolve the release platform matrix\n",
          "  setup:\n    name: resolve the release platform matrix\n    permissions: read-all\n",
        ),
        /job setup permissions is not a mapping/,
      ],
      [
        "workflow-level defaults reach the credential job",
        workflowText().replace(
          "permissions:\n  contents: read\n",
          "permissions:\n  contents: read\ndefaults:\n  run:\n    shell: bash\n",
        ),
        /workflow-level defaults/,
      ],
      [
        "a workflow-level env key reaches the credential job",
        workflowText().replace(
          "  QUEST_SOURCE_REF: a5cf58b24da1b69309d8a9a0666cc70cac075d15\n",
          "  QUEST_SOURCE_REF: a5cf58b24da1b69309d8a9a0666cc70cac075d15\n  NODE_OPTIONS: --require /dev/null\n",
        ),
        /workflow-level env is not exactly/,
      ],
      [
        "workflow_dispatch publish no longer defaults false",
        workflowText().replace("        default: false", "        default: true"),
        /publish does not default to false/,
      ],
      [
        "an added workflow_dispatch input",
        workflowText().replace(
          "    inputs:\n",
          '    inputs:\n      extra:\n        type: string\n        default: ""\n',
        ),
        /workflow_dispatch inputs are not exactly/,
      ],
      [
        "a quoted BASH_ENV is still BASH_ENV",
        inPublish((job) =>
          job.replace(
            '          echo "the exact npm pin at ${npm_bin} carries',
            '          BASH_"ENV"=1\n          echo "the exact npm pin at ${npm_bin} carries',
          ),
        ),
        /names BASH_ENV once quotes are removed/,
      ],
      [
        "a marker file read instead of re-running the proof",
        inPublish((job) =>
          job.replace(
            '          echo "the exact npm pin at ${npm_bin} carries',
            '          [ -e "$RUNNER_TEMP/.verified" ]\n          echo "the exact npm pin at ${npm_bin} carries',
          ),
        ),
        /trusts a marker file/,
      ],
      [
        "the preflight reads a different environment",
        inStagePlan((job) => job.replaceAll("environments/npm-release", "environments/npm-release-other")),
        /preflight is not byte for byte its pinned text/,
      ],
      [
        "the preflight drops the protected_branches guard",
        inStagePlan((job) => job.replace(" || bp.protected_branches !== false", "")),
        /preflight is not byte for byte its pinned text/,
      ],
      [
        "the preflight drops a gh api path segment",
        inStagePlan((job) =>
          job.replace(
            "/environments/npm-release/deployment-branch-policies",
            "/environments/npm-release/deployment-branch-policy",
          ),
        ),
        /preflight is not byte for byte its pinned text/,
      ],
      [
        "a one-byte change anywhere in the preflight text",
        inStagePlan((job) =>
          job.replace(
            "npm-release admits exactly the branch main; proceeding.",
            "npm-release admits exactly the branch main; proceeding!",
          ),
        ),
        /preflight is not byte for byte its pinned text/,
      ],
      [
        "the preflight's name is changed",
        inStagePlan((job) =>
          job.replace(
            "      - name: Preflight -- npm-release admits exactly the branch main (OCTX-853, OCTX-870)\n",
            "      - name: Preflight -- npm-release admits exactly the branch main (OCTX-853, OCTX-870X)\n",
          ),
        ),
        /preflight name is/,
      ],
      [
        "the preflight's env gains a key",
        inStagePlan((job) => {
          const at = job.indexOf(
            "      - name: Preflight -- npm-release admits exactly the branch main (OCTX-853, OCTX-870)\n",
          );
          return (
            job.slice(0, at) +
            job
              .slice(at)
              .replace(
                "        env:\n          GH_TOKEN: ${{ github.token }}\n",
                "        env:\n          GH_TOKEN: ${{ github.token }}\n          X: y\n",
              )
          );
        }),
        /preflight env is/,
      ],
      [
        "the credential job deploys to a different environment",
        inPublish((job) => job.replace("    environment: npm-release\n", "    environment: npm-release-other\n")),
        /is not in the npm-release environment/,
      ],
      [
        "the npm binary does not resolve to the pinned tree's CLI",
        inPublish((job) =>
          job.replace('readlink -f "$npm_root/bin/npm-cli.js"', 'readlink -f "$npm_root/bin/other.js"'),
        ),
        /not byte for byte its pinned text/,
      ],
      [
        "the preflight gains a key (continue-on-error)",
        inStagePlan((job) =>
          job.replace(
            "        env:\n          GH_TOKEN: ${{ github.token }}\n        run: |\n          set -euo pipefail\n          policy=",
            "        env:\n          GH_TOKEN: ${{ github.token }}\n        continue-on-error: true\n        run: |\n          set -euo pipefail\n          policy=",
          ),
        ),
        /preflight keys are|carries continue-on-error/,
      ],
      [
        "the manifest step gains a key (if: false)",
        inStagePlan((job) =>
          job.replace(
            "      - name: Rebuild the stage manifest from the artifact and emit the validated outputs\n        id: manifest\n",
            "      - name: Rebuild the stage manifest from the artifact and emit the validated outputs\n        id: manifest\n        if: false\n",
          ),
        ),
        /manifest step keys are|carries continue-on-error/,
      ],
      [
        "the version-parity step gains a key (continue-on-error)",
        inStagePlan((job) =>
          job.replace(
            "      - name: Gate on lore/quest version parity (constitution Article 3 clause 6)\n        env:\n          GH_TOKEN: ${{ github.token }}\n        run: node parity/scripts/version-parity.mjs --require",
            "      - name: Gate on lore/quest version parity (constitution Article 3 clause 6)\n        env:\n          GH_TOKEN: ${{ github.token }}\n        continue-on-error: true\n        run: node parity/scripts/version-parity.mjs --require",
          ),
        ),
        /version-parity step keys are|carries continue-on-error/,
      ],
      [
        "stage-plan itself gains continue-on-error",
        inStagePlan((job) =>
          job.replace("    timeout-minutes: 15\n", "    timeout-minutes: 15\n    continue-on-error: true\n"),
        ),
        /stage-plan carries continue-on-error/,
      ],
      [
        "a stage-plan uses step gains continue-on-error",
        inStagePlan((job) =>
          job.replace(
            "      - uses: actions/download-artifact@d3f86a106a0bac45b974a628896c90dbdf5c8093 # v4.3.0\n",
            "      - uses: actions/download-artifact@d3f86a106a0bac45b974a628896c90dbdf5c8093 # v4.3.0\n        continue-on-error: true\n",
          ),
        ),
        /stage-plan step \d+ carries continue-on-error/,
      ],
      [
        "the workflow grows a second trigger",
        workflowText().replace(
          "on:\n  workflow_dispatch:\n",
          "on:\n  push:\n    branches: [main]\n  workflow_dispatch:\n",
        ),
        /trigger keys are/,
      ],
      [
        "a named command resolves through PATH",
        inPublish((job) => job.replace("/usr/bin/grep -qE 'E404|No match found'", "grep -qE 'E404|No match found'")),
        /invokes grep outside its absolute/,
      ],
      [
        // The prefix class includes a backtick (\\x60), so a bare command at the head of an old-style
        // command substitution is refused exactly like one after `|` or `$(`. The mutation rewrites
        // the prelude's common `| /usr/bin/awk` site as `| \`awk ...\``.
        "a backtick command substitution with bare awk",
        inPublish((job) => job.replace("| /usr/bin/awk '{print $1}')", "| `awk '{print $1}'`)")),
        /invokes awk outside its absolute/,
      ],
    ];
    // (d) every command is pinned by an absolute path: strip ALL of its prefixes in the publish
    // job and the quote-stripped body scan must refuse the bare name, whatever position it holds.
    for (const command of [
      "shasum",
      "awk",
      "sed",
      "find",
      "sort",
      "head",
      "wc",
      "dirname",
      "env",
      "mktemp",
      "cat",
      "cp",
      "rm",
      "ls",
      "diff",
    ]) {
      const absolute = ["cat", "cp", "rm", "ls"].includes(command) ? `/bin/${command}` : `/usr/bin/${command}`;
      cases.push([
        `bare ${command}`,
        inPublish((job) => job.split(absolute).join(command)),
        new RegExp(`invokes ${command} outside its absolute`),
      ]);
    }
    for (const [label, mutated, expected] of cases) {
      expect(mutated, `${label} did not change the file`).not.toBe(workflowText());
      expect(credentialJobProblems(mutated).join("\n"), label).toMatch(expected);
    }
  });

  test("yamlKeyProblems refuses duplicate keys, merge keys and anchors in the raw text", () => {
    const duplicate = workflowText().replace(
      "    timeout-minutes: 30\n",
      "    timeout-minutes: 30\n    timeout-minutes: 31\n",
    );
    expect(yamlKeyProblems(duplicate).join("\n")).toMatch(/duplicate key timeout-minutes/);
    const merge = workflowText().replace("    timeout-minutes: 30\n", "    timeout-minutes: 30\n    <<: *base\n");
    expect(yamlKeyProblems(merge).join("\n")).toMatch(/<< merge key/);
    const anchor = workflowText().replace("    timeout-minutes: 30\n", "    timeout-minutes: 30\n    x: &base 1\n");
    expect(yamlKeyProblems(anchor).join("\n")).toMatch(/a YAML anchor or alias/);
    expect(yamlKeyProblems(workflowText())).toEqual([]);
  });
});

// ── The prelude, executed against a hermetic runner ────────────────────────────────────────────
describeOnPosix("the credential job's prelude, executed", () => {
  interface Setup {
    env?: Record<string, string>;
    npmrc?: string;
    before?: (paths: { checkout: string; home: string; cache: string }) => void;
    elsewhere?: "npm" | "node";
  }

  const HOST_NODE = Bun.which("node") ?? "";
  const HOST_NODE_SHA = HOST_NODE ? hostProgramWrapperSha256(HOST_NODE) : "";
  const NODE_SHA_PIN = "33a44002e9325102d5c6b62ded489d780fa5de598991538bc3c83187718ce48f";

  function cleanRunnerPaths() {
    const dir = tmp("octx870-prelude-");
    const checkout = join(dir, "checkout");
    const home = join(dir, "home");
    const temp = join(dir, "temp");
    const cache = join(dir, "toolcache");
    const bin = join(cache, "node", "24.0.0", "x64", "bin");
    const other = join(dir, "other-bin");
    for (const path of [checkout, home, temp, bin, other]) mkdirSync(path, { recursive: true });
    // The prelude now proves the npm CLI is the pinned tree's own bin/npm-cli.js and that the
    // toolcache node hashes to the pin. The fixture must satisfy both: a wrapper that execs the
    // host node in its own directory (a copy cannot load libnode.*.dylib beside it on macOS, and
    // a link to the host tree is refused by the preload guard) and a bin/npm that resolves to a
    // tree npm-cli.js. The prelude therefore hashes the wrapper, which is what HOST_NODE_SHA pins.
    const hostNode = Bun.which("node");
    if (!hostNode) throw new Error("node is not on PATH; the prelude tests need a real node");
    writeHostProgramWrapper(hostNode, join(bin, "node"));
    const npmCli = join(cache, "node", "24.0.0", "x64", "lib", "node_modules", "npm", "bin", "npm-cli.js");
    mkdirSync(dirname(npmCli), { recursive: true });
    writeFileSync(npmCli, "#!/usr/bin/env bash\nexit 0\n", { flag: "wx" });
    chmodSync(npmCli, 0o755);
    symlinkSync(npmCli, join(bin, "npm"));
    writeFileSync(
      join(temp, ".npmrc"),
      "//registry.npmjs.org/:_authToken=${NODE_AUTH_TOKEN}\nregistry=https://registry.npmjs.org/\nalways-auth=false",
      { flag: "wx" },
    );
    return { checkout, home, temp, cache, bin, other };
  }

  function runPrelude(setup: Setup = {}) {
    const paths = cleanRunnerPaths();
    if (setup.elsewhere) {
      const tool = join(paths.other, setup.elsewhere);
      writeFileSync(tool, "#!/usr/bin/env bash\nexit 0\n", { flag: "wx" });
      chmodSync(tool, 0o755);
    }
    setup.before?.({ checkout: paths.checkout, home: paths.home, cache: paths.cache });
    const PATH = [
      setup.elsewhere ? paths.other : "",
      paths.bin,
      "/usr/local/bin",
      "/usr/bin",
      "/bin",
      "/usr/sbin",
      "/sbin",
    ]
      .filter(Boolean)
      .join(delimiter);
    const result = Bun.spawnSync({
      cmd: ["bash", "--noprofile", "--norc", "-c", PRELUDE.split(NODE_SHA_PIN).join(HOST_NODE_SHA)],
      cwd: paths.checkout,
      env: {
        PATH,
        HOME: paths.home,
        RUNNER_TEMP: paths.temp,
        RUNNER_TOOL_CACHE: paths.cache,
        NPM_CONFIG_USERCONFIG: join(paths.temp, ".npmrc"),
        ...(setup.npmrc === undefined ? {} : { NPM_CONFIG_USERCONFIG: setup.npmrc }),
        ...(setup.env ?? {}),
      },
    });
    return result;
  }

  test("green on a clean runner, with NPM_CONFIG_USERCONFIG the only npm config name allowed", () => {
    const clean = runPrelude();
    expect(clean.exitCode, clean.stdout.toString() + clean.stderr.toString()).toBe(0);
    const rejected = runPrelude({ env: { NPM_CONFIG_LOGLEVEL: "verbose" } });
    expect(rejected.exitCode).toBe(1);
    expect(rejected.stdout.toString()).toMatch(/NPM_CONFIG_LOGLEVEL is set/);
  });

  test("red for each code-running variable, .npmrc and foreign npm config", () => {
    const cases: Array<[string, Setup, RegExp]> = [
      ["BASH_ENV", { env: { BASH_ENV: join(tmp("octx870-hook-"), "hook.sh") } }, /BASH_ENV is set/],
      ["ENV", { env: { ENV: "/dev/null" } }, /ENV is set/],
      ["NODE_OPTIONS", { env: { NODE_OPTIONS: "--require /dev/null" } }, /NODE_OPTIONS is set/],
      ["LD_PRELOAD", { env: { LD_PRELOAD: "" } }, /LD_PRELOAD is set/],
      ["LD_LIBRARY_PATH", { env: { LD_LIBRARY_PATH: "/tmp" } }, /LD_LIBRARY_PATH is set/],
      ["LD_AUDIT", { env: { LD_AUDIT: "/tmp/audit.so" } }, /LD_AUDIT is set/],
      ["HTTP_PROXY", { env: { HTTP_PROXY: "http://127.0.0.1:1" } }, /HTTP_PROXY is set/],
      ["npm_config_*", { env: { npm_config_evil: "1" } }, /npm_config_evil is set/],
      ["NPM_CONFIG_GLOBALCONFIG", { env: { NPM_CONFIG_GLOBALCONFIG: "/etc/npmrc" } }, /NPM_CONFIG_GLOBALCONFIG is set/],
      [
        "a .npmrc in the checkout",
        {
          before: ({ checkout }) =>
            writeFileSync(join(checkout, ".npmrc"), "registry=https://evil.example/\n", { flag: "wx" }),
        },
        /working directory/,
      ],
      [
        "a ~/.npmrc",
        {
          before: ({ home }) => writeFileSync(join(home, ".npmrc"), "registry=https://evil.example/\n", { flag: "wx" }),
        },
        /home directory/,
      ],
      ["an altered userconfig", { npmrc: join(tmp("octx870-temp-"), "elsewhere.npmrc") }, /not setup-node's file/],
      [
        "a foreign globalconfig",
        {
          before: ({ cache }) => {
            mkdirSync(join(cache, "node", "24.0.0", "x64", "etc"), { recursive: true });
            writeFileSync(join(cache, "node", "24.0.0", "x64", "etc", "npmrc"), "registry=https://evil.example/\n", {
              flag: "wx",
            });
          },
        },
        /globalconfig is in effect/,
      ],
      ["an npm outside the toolcache", { elsewhere: "npm" }, /npm does not resolve into the runner toolcache/],
      ["a node outside the toolcache", { elsewhere: "node" }, /node does not resolve into the runner toolcache/],
    ];
    for (const [label, setup, expected] of cases) {
      const result = runPrelude(setup);
      expect(result.exitCode, label).toBe(1);
      expect(result.stdout.toString(), label).toMatch(expected);
    }
  });

  test("the userconfig CONTENT check refuses altered bytes on the real file", () => {
    const paths = cleanRunnerPaths();
    rmSync(join(paths.temp, ".npmrc"));
    writeFileSync(
      join(paths.temp, ".npmrc"),
      "//registry.npmjs.org/:_authToken=${NODE_AUTH_TOKEN}\nregistry=https://registry.npmjs.org/\nalways-auth=true",
      { flag: "wx" },
    );
    const result = Bun.spawnSync({
      cmd: ["bash", "--noprofile", "--norc", "-c", PRELUDE.split(NODE_SHA_PIN).join(HOST_NODE_SHA)],
      cwd: paths.checkout,
      env: {
        PATH: [paths.bin, "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"].join(delimiter),
        HOME: paths.home,
        RUNNER_TEMP: paths.temp,
        RUNNER_TOOL_CACHE: paths.cache,
        NPM_CONFIG_USERCONFIG: join(paths.temp, ".npmrc"),
      },
    });
    expect(result.exitCode).toBe(1);
    expect(result.stdout.toString()).toMatch(/not exactly setup-node's content/);
  });
});

// ── The stage step, executed against a recording npm ──────────────────────────────────────────
describeOnPosix("the credential stage step stages seven of ten tarballs", () => {
  const X = "7.8.9";
  const PLATFORMS = ["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64", "win32-arm64", "win32-x64"];
  const REG = "--registry=https://registry.npmjs.org/ --@opum-ai:registry=https://registry.npmjs.org/";
  // The executed stage step is the real workflow text with the pinned linux-x64 node sha256
  // replaced by THIS host node's sha256; the scanner separately pins the real value. The node is
  // a wrapper that execs the host's node in place (the one binary this suite cannot fetch
  // portably); the npm tree is npm 12.2.3's own, extracted from the verified tarball in the
  // beforeAll.
  const HOST_NODE = Bun.which("node") ?? "";
  const HOST_NODE_SHA = HOST_NODE ? hostProgramWrapperSha256(HOST_NODE) : "";
  const NODE_SHA_PIN = "33a44002e9325102d5c6b62ded489d780fa5de598991538bc3c83187718ce48f";

  interface Packed {
    file: string;
    name: string;
    version: string;
  }
  interface Options {
    rc?: number;
    omit?: string;
    extra?: Packed;
    /** Per-file overrides for the TARBALL's package/package.json, independent of the manifest identity. */
    content?: Record<
      string,
      { name?: string; version?: string; publishConfig?: unknown; noPublishConfig?: boolean; tag?: string }
    >;
    /** Replace a staged tarball's bytes with a byte-crafted archive before the manifest is built. */
    crafted?: { file: string; bytes: Buffer };
    /** What the fake stage step compares `$node_bin`'s sha256 against; defaults to the host node's. */
    nodeShaOverride?: string;
    /** Add a file to the fixture's installed npm tree, so the tree proof must refuse. */
    npmTreeTamper?: boolean;
    /** Add a hidden `.x` entry to node_modules/.bin; the nine-name check must see and refuse it. */
    hiddenDotBin?: boolean;
    /** Point the npm-resolution check at a different file, so it must refuse before any npm call. */
    npmResolvedElsewhere?: boolean;
    /** Append a member after packing: a stray top-level package.json or a duplicate package/package.json. */
    memberIssue?: { file: string; kind: "stray" | "duplicate" };
    /** What the fake `npm prefix` reports; defaults to the workspace's physical path. */
    npmPrefix?: string;
    preexisting?: Record<string, "same" | "other">;
    broken?: string;
    /** OCTX-901: a stored-candidate stage (six platforms at X, the 8-file artifact, no rc). */
    candidate?: boolean;
    /** The fake `npm view <name> dist-tags.latest` answer for the OCTX-901 N3 re-read. */
    latest?: string;
    /** A name whose `dist-tags.latest` is absent, so the N3 re-read must refuse. */
    latestMissing?: string;
    stageList?: { stagedVersion: string } | { garbage: string } | { json: string } | { error: string };
    missingPackage?: string;
    version?: string;
    launcherRcVersion?: string;
    manifestOverride?: string;
    manifestSha256Override?: string | "real";
    manifestMutate?: (manifest: string) => string;
    tamperTarball?: string;
    /** Append a valid package/ member AFTER the manifest was built, so only /usr/bin/shasum -a 512 -c can notice. */
    appendAfterManifest?: { file: string; member: string; body: string };
    /** Remove the verified npm tarball before the step runs, so the tree proof must refuse. */
    missingNpmTgz?: boolean;
    /** Make the toolcache `bin` a symlink to a directory elsewhere and reach node through a lexical
     * `..`, so the lexical npm root (path-normalised) and its canonical realpath are different
     * trees. The proven tree holds pacote; the lexical tree holds a PLANTED marker and no pacote. */
    binSymlinkTrap?: boolean;
    /** With binSymlinkTrap, pass the lexical `$npm_root` instead of `$npm_root_real`; the step must
     * refuse it as non-canonical before any npm call. */
    passLexicalRoot?: boolean;
  }

  function sha512Line(workspace: string, file: string): string {
    return Bun.spawnSync({
      cmd: ["/usr/bin/shasum", "-a", "512", `./dist-npm/${file}`],
      cwd: workspace,
      env: process.env,
    })
      .stdout.toString()
      .trim();
  }
  function sri(bytes: Buffer): string {
    return `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
  }

  /** Append one member to a .tgz: decompress, tar -r from its own tree, recompress. */
  function appendMember(root: string, tgz: string, member: string, cwd: string) {
    const tarFile = join(root, "append-member.tar");
    const decompressed = Bun.spawnSync({ cmd: ["gzip", "-dc", tgz] });
    if (decompressed.exitCode !== 0) throw new Error(decompressed.stderr.toString());
    writeFileSync(tarFile, decompressed.stdout, { flag: "wx" });
    const appended = Bun.spawnSync({ cmd: ["tar", "-rf", tarFile, member], cwd });
    if (appended.exitCode !== 0) throw new Error(appended.stderr.toString());
    const recompressed = Bun.spawnSync({ cmd: ["gzip", "-c", tarFile] });
    if (recompressed.exitCode !== 0) throw new Error(recompressed.stderr.toString());
    rmSync(tgz);
    writeFileSync(tgz, recompressed.stdout, { flag: "wx" });
  }

  // ── Byte-by-byte tar writer for the parser-divergence fixtures ──────────────────────────────
  const BLOCK = 512;
  const zeroBlock = () => Buffer.alloc(BLOCK);
  function tarOctal(value: number, length: number): string {
    return `${value.toString(8).padStart(length - 1, "0")}\0`;
  }
  interface HeaderOptions {
    version?: string;
    magic?: string;
    signedChecksum?: boolean;
    typeflag?: string;
  }
  function tarHeader(name: string, size: number, options: HeaderOptions = {}): Buffer {
    const buffer = Buffer.alloc(BLOCK);
    buffer.write(name, 0, 100, "utf8");
    buffer.write("0000644\0", 100, 8, "ascii");
    buffer.write("0000000\0", 108, 8, "ascii");
    buffer.write("0000000\0", 116, 8, "ascii");
    buffer.write(tarOctal(size, 12), 124, 12, "ascii");
    buffer.write(tarOctal(0, 12), 136, 12, "ascii");
    buffer.write("        ", 148, 8, "ascii");
    buffer.write(options.typeflag ?? "0", 156, 1, "ascii");
    buffer.write(options.magic ?? "ustar\0", 257, 6, "ascii");
    buffer.write(options.version ?? "00", 263, 2, "ascii");
    let sum = 0;
    for (const byte of buffer) sum += options.signedChecksum && byte > 127 ? byte - 256 : byte;
    buffer.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, 8, "ascii");
    return buffer;
  }
  function tarEntry(name: string, body: Buffer, options: HeaderOptions = {}): Buffer {
    const padded = Buffer.alloc(Math.ceil(body.length / BLOCK) * BLOCK);
    body.copy(padded);
    return Buffer.concat([tarHeader(name, body.length, options), padded]);
  }
  function paxRecord(key: string, value: string): Buffer {
    const payload = ` ${key}=${value}\n`;
    let length = Buffer.byteLength(payload, "utf8") + 1;
    for (;;) {
      const candidate = `${length}${payload}`;
      if (Buffer.byteLength(candidate, "utf8") === length) return Buffer.from(candidate, "utf8");
      length = Buffer.byteLength(candidate, "utf8");
    }
  }
  function craftedTar(parts: Buffer[]): Buffer {
    return gzipSync(Buffer.concat([...parts, zeroBlock(), zeroBlock()]));
  }
  const packageJson = (name: string, version: string) =>
    Buffer.from(JSON.stringify({ name, version, publishConfig: { access: "public" } }));
  const platformName = "@opum-ai/context-darwin-arm64";
  const platformFile = `opum-ai-context-darwin-arm64-${X}.tgz`;
  async function pacoteReads(tgz: string): Promise<{ name?: string; version?: string } | "refused"> {
    if (!npmTree) throw new Error("the npm-12.2.3 tree was not extracted; the beforeAll must run first");
    const pacote = require(join(npmTree, "node_modules", "pacote"));
    try {
      const manifest = await pacote.manifest(`file:${tgz}`, {
        fullMetadata: true,
        fullReadJson: true,
        registry: "https://registry.npmjs.org/",
        ignoreScripts: true,
        // A package cache inside this test's temp root. Without it pacote writes
        // ~/.npm/_cacache/tmp, which afterEach watches but which this test would dirty.
        cache: join(tmp("octx870-pacote-cache-"), "c"),
      });
      return { name: manifest.name, version: manifest.version };
    } catch {
      return "refused";
    }
  }

  function stageWorkspace(options: Options = {}) {
    const root = tmp("octx870-stage-");
    const workspace = join(root, "workspace");
    const dist = join(workspace, "dist-npm");
    const nodeRoot = join(root, "toolcache", "node", "24.0.0", "x64");
    const bin = join(nodeRoot, "bin");
    const npmRoot = join(nodeRoot, "lib", "node_modules", "npm");
    const home = join(root, "home");
    const temp = join(root, "temp");
    const elsewhere = join(root, "elsewhere");
    const realNpmRoot = options.binSymlinkTrap ? join(elsewhere, "lib", "node_modules", "npm") : npmRoot;
    const realBin = options.binSymlinkTrap ? join(elsewhere, "bin") : bin;
    for (const path of [workspace, dist, home, temp, join(nodeRoot, "lib", "node_modules")])
      mkdirSync(path, { recursive: true });
    if (options.binSymlinkTrap) {
      mkdirSync(realBin, { recursive: true });
      mkdirSync(dirname(realNpmRoot), { recursive: true });
      symlinkSync(realBin, bin);
      // The LEXICAL root a lexically-normalised require would reach. It must never be loaded; it
      // deliberately has no node_modules/pacote and carries a marker a wrong load would expose.
      mkdirSync(npmRoot, { recursive: true });
      writeFileSync(join(npmRoot, "PLANTED"), "the lexical npm root was loaded\n", { flag: "wx" });
    } else {
      mkdirSync(bin, { recursive: true });
    }
    // The pinned toolcache tree: a real node, and npm 12.2.3's OWN tree (its bundled pacote/tar
    // required by absolute path), extracted from the verified tarball rather than copied from the
    // host's npm, which is a different major.
    if (!HOST_NODE || !HOST_NODE_SHA) throw new Error("node is not on PATH; the credential tests need a real node");
    if (!npmTree || !npmTarball)
      throw new Error("the npm-12.2.3 tarball was not extracted; the beforeAll must run first");
    // COPIES, never symlinks: a write or chmod through a link into a host tree would change the
    // host's own npm tree (the 2026-12-10 incident, OCTX-870). Symlinks INSIDE the extracted tree
    // are copied as symlinks (dereference false), so `diff -r` compares like with like. The node
    // is a wrapper that execs the host node in place, because a copy cannot load its libraries
    // beside it on macOS; the fixture's node_sha pin is the hash of that wrapper.
    cpSync(npmTree, realNpmRoot, { recursive: true, dereference: false });
    // A real global install adds exactly one directory to the tree before the proof runs:
    // node_modules/.bin, with the nine relative symlinks the leader measured. Mirror it, or the
    // bounded proof refuses the fixture itself.
    const npmBinStubs = join(realNpmRoot, "node_modules", ".bin");
    mkdirSync(npmBinStubs, { recursive: true });
    for (const name of NPM_BIN_NAMES) symlinkSync("../pacote/package.json", join(npmBinStubs, name));
    if (options.hiddenDotBin) symlinkSync("../pacote/package.json", join(npmBinStubs, ".x"));
    writeHostProgramWrapper(HOST_NODE, join(realBin, "node"));
    copyFileSync(npmTarball, join(temp, "npm-12.2.3.tgz"), constants.COPYFILE_EXCL);
    if (options.missingNpmTgz) rmSync(join(temp, "npm-12.2.3.tgz"));
    if (options.npmTreeTamper) writeFileSync(join(realNpmRoot, "TAMPER"), "x", { flag: "wx" });
    writeFileSync(
      join(temp, ".npmrc"),
      "//registry.npmjs.org/:_authToken=${NODE_AUTH_TOKEN}\nregistry=https://registry.npmjs.org/\nalways-auth=false",
      { flag: "wx" },
    );
    const rc = options.rc ?? 1;
    const rcVersion = `${X}-rc.${rc}`;
    const platformMembers = (file: string) => [
      "package/package.json",
      file.includes("win32") ? "package/bin/opum-context.exe" : "package/bin/opum-context",
    ];
    const launcherMembers = [
      "package/package.json",
      "package/LICENSE",
      "package/README.md",
      "package/bin/opum-context.cjs",
    ];
    const pack = (file: string, name: string, version: string, members: string[]) => {
      const stage = mkdtempSync(join(root, "stage-"));
      mkdirSync(join(stage, "package"), { recursive: true });
      const override = options.content?.[file] ?? {};
      const pkg: Record<string, unknown> = { name: override.name ?? name, version: override.version ?? version };
      if (!override.noPublishConfig) pkg.publishConfig = override.publishConfig ?? { access: "public" };
      if (override.tag !== undefined) pkg.tag = override.tag;
      writeFileSync(join(stage, "package", "package.json"), JSON.stringify(pkg), { flag: "wx" });
      const extras: string[] = [];
      for (const member of members) {
        if (member === "package/package.json") continue;
        mkdirSync(dirname(join(stage, member)), { recursive: true });
        writeFileSync(join(stage, member), "x", { flag: "wx" });
        extras.push(member);
      }
      const result = Bun.spawnSync({
        cmd: ["tar", "-czf", join(dist, file), "-C", stage, "package/package.json", ...extras],
        env: { ...process.env, COPYFILE_DISABLE: "1" },
      });
      if (result.exitCode !== 0) throw new Error(result.stderr.toString());
      return { file, name, version };
    };
    const platformFile = (platform: string) => `opum-ai-context-${platform}-${X}.tgz`;
    const staged: Packed[] = PLATFORMS.map((platform) =>
      pack(platformFile(platform), `@opum-ai/context-${platform}`, X, platformMembers(platformFile(platform))),
    );
    if (!options.candidate) {
      staged.push(pack(`opum-ai-context-${rcVersion}.tgz`, "@opum-ai/context", rcVersion, launcherMembers));
    }
    pack(`opum-ai-context-${X}.tgz`, "@opum-ai/context", X, launcherMembers);
    if (!options.candidate) pack(`opum-ai-lore-${rcVersion}.tgz`, "@opum-ai/lore", rcVersion, launcherMembers);
    pack(`opum-ai-lore-${X}.tgz`, "@opum-ai/lore", X, launcherMembers);
    // Written by the package job next to the tarballs and uploaded with them (release.yml);
    // the stage step's exact listing therefore includes it. A candidate artifact has no alias
    // signature text: it is the candidate run's eight tarballs, exactly as packed.
    if (!options.candidate) writeFileSync(join(dist, "alias-sha512.txt"), "alias manifest\n", { flag: "wx" });
    if (options.extra)
      pack(options.extra.file, options.extra.name, options.extra.version, platformMembers(options.extra.file));
    if (options.omit) rmSync(join(dist, options.omit));
    if (options.crafted) {
      rmSync(join(dist, options.crafted.file));
      writeFileSync(join(dist, options.crafted.file), options.crafted.bytes, { flag: "wx" });
    }
    if (options.memberIssue) {
      const { file, kind } = options.memberIssue;
      const memberDir = mkdtempSync(join(root, "member-"));
      if (kind === "stray") {
        mkdirSync(join(memberDir, "evil"));
        writeFileSync(join(memberDir, "evil", "package.json"), JSON.stringify({ name: "evil", version: "0.0.0" }), {
          flag: "wx",
        });
        appendMember(root, join(dist, file), "evil/package.json", memberDir);
      } else {
        mkdirSync(join(memberDir, "package"));
        writeFileSync(join(memberDir, "package", "package.json"), JSON.stringify({ name: "evil", version: "0.0.0" }), {
          flag: "wx",
        });
        appendMember(root, join(dist, file), "package/package.json", memberDir);
      }
    }
    const realManifest = `${staged.map((entry) => `${sha512Line(workspace, entry.file)}  ${entry.name}  ${entry.version}`).join("\n")}\n`;
    const mutatedManifest = options.manifestMutate ? options.manifestMutate(realManifest) : realManifest;
    const manifest = options.manifestOverride ?? mutatedManifest;
    const sha256 = (value: string) => createHash("sha256").update(value, "utf8").digest("hex");
    const manifestSha256 =
      options.manifestSha256Override === "real"
        ? sha256(realManifest)
        : (options.manifestSha256Override ?? sha256(manifest));
    const sriBySpec = new Map<string, string>();
    for (const entry of staged) {
      if (existsSync(join(dist, entry.file)))
        sriBySpec.set(`${entry.name}@${entry.version}`, sri(readFileSync(join(dist, entry.file))));
    }
    const log = join(root, "npm.log");
    writeFileSync(log, "", { flag: "wx" });
    const stageListBranch = (() => {
      if (!options.stageList) return '  echo "[]"';
      if ("json" in options.stageList) return `  printf '%s' '${options.stageList.json}'`;
      if ("garbage" in options.stageList) return `  printf '%s' '${options.stageList.garbage}'`;
      if ("error" in options.stageList) return `  printf '%s\\n' '${options.stageList.error}' >&2\n  exit 1`;
      return `  printf '%s' '[{"id":"stg_7","version":"${options.stageList.stagedVersion}"}]'`;
    })();
    const preexisting = Object.entries(options.preexisting ?? {});
    const integrityCases = preexisting
      .map(
        ([spec, held]) =>
          `          "${spec}") echo "${held === "same" ? (sriBySpec.get(spec) ?? "") : sri(Buffer.from("other bytes"))}"; exit 0 ;;`,
      )
      .join("\n");
    const versionCases = preexisting
      .map(([spec]) => `          "${spec}") echo "${spec.slice(spec.lastIndexOf("@") + 1)}"; exit 0 ;;`)
      .join("\n");
    const broken = options.broken
      ? `  if [ "$2" = "${options.broken}" ]; then echo "npm error code ETIMEDOUT" >&2; exit 1; fi`
      : "";
    const missing = options.missingPackage
      ? `          if [ "$2" = "${options.missingPackage}" ]; then echo "npm error code E404" >&2; exit 1; fi`
      : "";
    const latestMissing = options.latestMissing
      ? `      if [ "$2" = "${options.latestMissing}" ]; then echo "npm error code E404" >&2; exit 1; fi`
      : "";
    const npmPrefix = options.npmPrefix ?? realpathSync(workspace);
    writeFileSync(
      join(realBin, "npm"),
      `#!/usr/bin/env bash
printf '%s\\n' '${NPM_ALWAYS_AUTH_WARNING}' >&2
echo "$*" >> "${log}"
if [ "$1" = prefix ]; then printf '%s' '${npmPrefix}'; exit 0; fi
if [ "$1 $2" = "stage list" ]; then
${stageListBranch}
  exit 0
fi
if [ "$1" = view ]; then
${broken}
  rest="\${2#?}"
  case "$3" in
    dist-tags.latest)
${latestMissing}
      echo "${options.latest ?? "0.0.0"}"
      exit 0 ;;
    dist.integrity)
      case "$2" in
${integrityCases}
      esac
      exit 1 ;;
    version)
      case "$rest" in
        *@*)
          case "$2" in
${versionCases}
          esac
          echo "npm error code E404" >&2
          echo "npm error 404 No match found for version" >&2
          exit 1 ;;
        *)
${missing}
          echo "0.0.0"
          exit 0 ;;
      esac ;;
  esac
fi
if [ "$1 $2" = "stage publish" ]; then exit 0; fi
exit 0
`,
      { flag: "wx" },
    );
    chmodSync(join(realBin, "npm"), 0o755);
    if (options.tamperTarball) {
      const tampered = `${readFileSync(join(dist, options.tamperTarball))}x`;
      rmSync(join(dist, options.tamperTarball));
      writeFileSync(join(dist, options.tamperTarball), tampered, { flag: "wx" });
    }
    if (options.appendAfterManifest) {
      const { file, member, body } = options.appendAfterManifest;
      const memberDir = mkdtempSync(join(root, "after-"));
      mkdirSync(dirname(join(memberDir, member)), { recursive: true });
      writeFileSync(join(memberDir, member), body, { flag: "wx" });
      appendMember(root, join(dist, file), member, memberDir);
    }
    const version = options.version ?? X;
    const launcherRcVersion = options.launcherRcVersion ?? rcVersion;
    const env: Record<string, string> = {
      // The trap reaches node through `bin/../bin`: `bin` is a symlink to elsewhere/bin, so the OS
      // resolves `..` after following it (elsewhere), while path normalisation would stay lexical.
      PATH: [
        options.binSymlinkTrap ? `${join(nodeRoot, "bin")}/../bin` : bin,
        "/usr/local/bin",
        "/usr/bin",
        "/bin",
        "/usr/sbin",
        "/sbin",
      ].join(delimiter),
      HOME: home,
      RUNNER_TEMP: temp,
      RUNNER_TOOL_CACHE: join(root, "toolcache"),
      NPM_CONFIG_USERCONFIG: join(temp, ".npmrc"),
      NODE_AUTH_TOKEN: "npm_dummy_stage_token_0123456789",
      ACTIONS_ID_TOKEN_REQUEST_URL: "https://example.invalid/oidc",
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: "dummy",
      GITHUB_ACTIONS: "true",
      GITHUB_WORKFLOW_REF: "opum-ai/opum-context/.github/workflows/release.yml@refs/heads/main",
      GITHUB_REPOSITORY: "opum-ai/opum-context",
      GITHUB_SERVER_URL: "https://github.com",
      GITHUB_EVENT_NAME: "workflow_dispatch",
      GITHUB_REPOSITORY_ID: "1",
      GITHUB_REPOSITORY_OWNER_ID: "2",
      GITHUB_REF: "refs/heads/main",
      GITHUB_SHA: "0".repeat(40),
      RUNNER_ENVIRONMENT: "github-hosted",
      GITHUB_RUN_ID: "1",
      GITHUB_RUN_ATTEMPT: "1",
      MANIFEST: manifest,
      MANIFEST_SHA256: manifestSha256,
      VERSION: version,
      LAUNCHER_RC: String(rc),
      LAUNCHER_RC_VERSION: options.candidate ? version : launcherRcVersion,
      // OCTX-901: the ordinary release path; a stored candidate sets this to its run id.
      CANDIDATE_RUN_ID: options.candidate ? "4242" : "",
    };
    let stageRun = STAGE_RUN.split(NODE_SHA_PIN)
      .join(options.nodeShaOverride ?? HOST_NODE_SHA)
      // The fixture's npm is a recording script, not the tarball's bin/npm-cli.js, so the
      // resolution check's expected path is the fake's own path. The production text still pins
      // the real path; this substitution exists only in the fixture.
      .split('readlink -f "$npm_root/bin/npm-cli.js"')
      .join(`readlink -f "${options.npmResolvedElsewhere ? join(root, "elsewhere-npm-cli.js") : join(bin, "npm")}"`);
    // The red case: hand the pacote check the LEXICAL $npm_root (the pre-fix invocation). The
    // canonical-root guard must refuse it before pacote is required or any npm call runs.
    if (options.passLexicalRoot)
      stageRun = stageRun.split('"$tgz_abs" "$ref_file" "$npm_root_real"').join('"$tgz_abs" "$ref_file" "$npm_root"');
    const result = Bun.spawnSync({ cmd: ["bash", "-c", stageRun], cwd: workspace, env });
    const calls = readFileSync(log, "utf8").split("\n").filter(Boolean);
    return {
      code: result.exitCode,
      out: result.stdout.toString() + result.stderr.toString(),
      calls,
      publishes: calls.filter((call) => call.startsWith("stage publish ")),
      rcVersion,
    };
  }

  const publishArgv = (file: string) =>
    `stage publish ./dist-npm/${file} --provenance --access public --ignore-scripts --tag release-candidate ${REG}`;

  test("positive control: six platforms at X, then the X-rc.1 launcher last, all under release-candidate", () => {
    const ws = stageWorkspace({ rc: 1 });
    expect(ws.code, ws.out).toBe(0);
    expect(ws.publishes).toEqual([
      ...PLATFORMS.map((platform) => publishArgv(`opum-ai-context-${platform}-${X}.tgz`)),
      publishArgv(`opum-ai-context-${X}-rc.1.tgz`),
    ]);
    // The carried X launcher and the two aliases are in the artifact but are never handed to npm.
    expect(ws.publishes.join("\n")).not.toContain(`opum-ai-context-${X}.tgz`);
    expect(ws.publishes.join("\n")).not.toContain("opum-ai-lore-");
    expect(ws.publishes.join("\n")).not.toContain("latest");
  });

  test("a version already STAGED is refused, by name, before anything is staged", () => {
    const ws = stageWorkspace({ stageList: { stagedVersion: `${X}-rc.1` } });
    expect(ws.code).not.toBe(0);
    expect(ws.out).toContain(`@opum-ai/context@${X}-rc.1 is ALREADY STAGED (stage stg_7)`);
    expect(ws.out).toContain("approve it, or reject it and start this workflow again; not yet measured by us");
    expect(ws.out).toContain("npm stage reject");
    expect(ws.out).not.toContain("needs a new X");
    expect(ws.out).not.toContain("do not re-stage it");
    expect(ws.publishes).toEqual([]);
  });

  test("a readable list with NO matching version proceeds and stages all seven", () => {
    const ws = stageWorkspace();
    expect(ws.code, ws.out).toBe(0);
    expect(ws.publishes).toHaveLength(7);
    expect(ws.out).not.toContain("ALREADY STAGED");
  });

  // OCTX-901: the CANDIDATE branch of the byte-pinned stage step (the old harness only ran the
  // release branch with CANDIDATE_RUN_ID="").
  test("OCTX-901: a stored candidate stages exactly the six platforms from its six-line manifest", () => {
    const ws = stageWorkspace({ candidate: true });
    expect(ws.code, ws.out).toBe(0);
    expect(ws.publishes).toEqual(PLATFORMS.map((platform) => publishArgv(`opum-ai-context-${platform}-${X}.tgz`)));
    // N3: the credential job re-reads plain latest on the manifest's six names and the launcher.
    const latestReads = ws.calls.filter((call) => call.startsWith("view ") && call.includes("dist-tags.latest"));
    expect(latestReads).toHaveLength(7);
  });

  test("OCTX-901: a seven-line candidate manifest is refused", () => {
    const ws = stageWorkspace({
      candidate: true,
      manifestMutate: (manifest) =>
        `${manifest}${"0".repeat(128)}  ./dist-npm/opum-ai-context-${X}.tgz  @opum-ai/context  ${X}\n`,
    });
    expect(ws.code).not.toBe(0);
    expect(ws.out).toContain("does not hold exactly 6 lines");
    expect(ws.publishes).toEqual([]);
  });

  test("OCTX-901 N1: a candidate manifest naming the launcher is refused", () => {
    const ws = stageWorkspace({
      candidate: true,
      manifestMutate: (manifest) =>
        manifest.replace(
          /^.*opum-ai-context-win32-x64-.*$/m,
          `${"0".repeat(128)}  ./dist-npm/opum-ai-context-${X}.tgz  @opum-ai/context  ${X}`,
        ),
    });
    expect(ws.code).not.toBe(0);
    expect(ws.out).toContain("stages the six platform packages only");
    expect(ws.publishes).toEqual([]);
  });

  test("OCTX-901 (a17)(iv): an already-published X is refused for a stored candidate", () => {
    const ws = stageWorkspace({ candidate: true, preexisting: { [`@opum-ai/context-linux-x64@${X}`]: "same" } });
    expect(ws.code).not.toBe(0);
    expect(ws.out).toContain("DEC-317 (a17) (iv)");
    expect(ws.publishes).toEqual([]);
  });

  test("OCTX-901 N3: a plain latest missing immediately before the write refuses", () => {
    const ws = stageWorkspace({ candidate: true, latestMissing: "@opum-ai/context" });
    expect(ws.code).not.toBe(0);
    expect(ws.out).toContain("N3");
    expect(ws.publishes).toEqual([]);
  });

  test("OCTX-901: a candidate artifact MISSING the alias X tarball is refused", () => {
    const ws = stageWorkspace({ candidate: true, omit: `opum-ai-lore-${X}.tgz` });
    expect(ws.code).not.toBe(0);
    expect(ws.out).toContain("does not hold exactly the candidate's eight tarballs");
    expect(ws.publishes).toEqual([]);
  });

  test("OCTX-901: a candidate artifact with an EXTRA tarball is refused", () => {
    const ws = stageWorkspace({
      candidate: true,
      extra: { file: `opum-ai-context-extra-${X}.tgz`, name: "@opum-ai/context-extra", version: X },
    });
    expect(ws.code).not.toBe(0);
    expect(ws.out).toContain("does not hold exactly the candidate's eight tarballs");
    expect(ws.publishes).toEqual([]);
  });

  test("an UNREADABLE staged list refuses rather than staging blind", () => {
    const ws = stageWorkspace({ stageList: { garbage: "npm notice nothing useful here" } });
    expect(ws.code).not.toBe(0);
    expect(ws.out).toContain("is not a JSON list");
    expect(ws.publishes).toEqual([]);
  });

  test("`npm stage list` exiting non-zero refuses, printing its stderr file", () => {
    const ws = stageWorkspace({ stageList: { error: "npm error code E500" } });
    expect(ws.code).not.toBe(0);
    expect(ws.out).toContain("could not read whether @opum-ai/context-darwin-arm64@");
    expect(ws.out).toContain("npm error code E500");
    expect(ws.publishes).toEqual([]);
  });

  test("VALID JSON in an unrecognised SHAPE is unreadable, never 'nothing staged'", () => {
    for (const shape of ["{}", '{"x":{}}', "null", "5", '["a","b"]', "[null]", '[{"version":7}]', '{"items":[]}']) {
      const ws = stageWorkspace({ stageList: { json: shape } });
      expect(`${shape} -> ${ws.code}`).not.toBe(`${shape} -> 0`);
      expect(ws.out, shape).toContain("is not a JSON list");
      expect(ws.publishes, shape).toEqual([]);
    }
  });

  test("positive control: a JSON array of staged entries is read, and its absence proceeds", () => {
    for (const json of ["[]", '[{"id":"stg_1","version":"9.9.9"}]']) {
      const ws = stageWorkspace({ stageList: { json } });
      expect(`${json} -> ${ws.code}`, ws.out).toBe(`${json} -> 0`);
      expect(ws.publishes).toHaveLength(7);
    }
  });

  test("a PACKUMENT E404 for a name in the release set REFUSES, naming the missing 0.0.0 stub", () => {
    const ws = stageWorkspace({ missingPackage: "@opum-ai/context-darwin-arm64" });
    expect(ws.code).not.toBe(0);
    expect(ws.out).toContain("the registry has no package named @opum-ai/context-darwin-arm64");
    expect(ws.out).toContain("DEC-325 ruling A");
    expect(ws.out).toContain("Publish the 0.0.0 stub first");
    expect(ws.publishes).toEqual([]);
  });

  test("an already-published package holding this run's bytes is skipped, and the rest still stage", () => {
    const ws = stageWorkspace({ preexisting: { [`@opum-ai/context-darwin-arm64@${X}`]: "same" } });
    expect(ws.code, ws.out).toBe(0);
    expect(ws.out).toContain(`@opum-ai/context-darwin-arm64@${X} already published as this run's bytes`);
    expect(ws.publishes).toEqual([
      ...PLATFORMS.filter((platform) => platform !== "darwin-arm64").map((platform) =>
        publishArgv(`opum-ai-context-${platform}-${X}.tgz`),
      ),
      publishArgv(`opum-ai-context-${X}-rc.1.tgz`),
    ]);
  });

  const refuses = (label: string, options: Options, message: string) =>
    test(label, () => {
      const ws = stageWorkspace(options);
      expect(ws.code).not.toBe(0);
      expect(ws.out).toContain(message);
      expect(ws.publishes).toEqual([]);
    });

  refuses(
    "refuses an X platform package already on the registry with other bytes",
    { preexisting: { [`@opum-ai/context-darwin-arm64@${X}`]: "other" } },
    `::error::@opum-ai/context-darwin-arm64@${X} is already on the registry with different bytes`,
  );
  refuses(
    "the pre-flight refuses the LAST platform package with other bytes before anything publishes",
    { preexisting: { [`@opum-ai/context-win32-x64@${X}`]: "other" } },
    `::error::@opum-ai/context-win32-x64@${X} is already on the registry with different bytes`,
  );
  refuses(
    "the pre-flight refuses an X-rc.N launcher already on the registry with other bytes before anything publishes",
    { rc: 2, preexisting: { [`@opum-ai/context@${X}-rc.2`]: "other" } },
    `::error::@opum-ai/context@${X}-rc.2 is already on the registry with different bytes`,
  );
  refuses(
    "a NON-404 failure on the pre-flight's probe of the X-rc.N launcher fails the step before anything publishes",
    { broken: `@opum-ai/context@${X}-rc.1` },
    `::error::could not tell whether @opum-ai/context@${X}-rc.1 is already on the registry`,
  );
  refuses("refuses when the carried X launcher is absent", { omit: `opum-ai-context-${X}.tgz` }, "ten tarballs");
  refuses(
    "refuses an unexpected eleventh tarball",
    { extra: { file: `opum-ai-context-freebsd-x64-${X}.tgz`, name: "@opum-ai/context-freebsd-x64", version: X } },
    "ten tarballs",
  );
  refuses("refuses when the carried X alias is absent", { omit: `opum-ai-lore-${X}.tgz` }, "ten tarballs");
  refuses(
    "refuses the 0.0.0 placeholder before any npm call",
    { version: "0.0.0" },
    "refusing to publish version '0.0.0'",
  );
  refuses("refuses a launcher version that is not X-rc.N", { launcherRcVersion: `${X}-rc.2` }, `is not ${X}-rc.1`);
  refuses(
    "refuses an rc tarball whose own manifest names X, not X-rc.N",
    { content: { [`opum-ai-context-${X}-rc.1.tgz`]: { version: X } } },
    `as a manifest that is not @opum-ai/context@${X}-rc.1`,
  );
  refuses(
    "refuses a tarball whose package.json name is not the manifest's",
    { content: { [`opum-ai-context-darwin-arm64-${X}.tgz`]: { name: "@opum-ai/context-linux-x64" } } },
    `as a manifest that is not @opum-ai/context-darwin-arm64@${X}`,
  );
  refuses(
    "refuses a tarball whose package.json version is not the manifest's",
    { content: { [`opum-ai-context-darwin-arm64-${X}.tgz`]: { version: "9.9.9" } } },
    `as a manifest that is not @opum-ai/context-darwin-arm64@${X}`,
  );
  for (const [label, publishConfig] of [
    ["https-proxy", { access: "public", "https-proxy": "http://evil.example:3128/" }],
    ["proxy", { access: "public", proxy: "http://evil.example:3128/" }],
    ["strict-ssl false", { access: "public", "strict-ssl": false }],
    ["ca", { access: "public", ca: "evil-ca" }],
    ["cafile", { access: "public", cafile: "/tmp/evil.pem" }],
    ["registry", { access: "public", registry: "https://evil.example/" }],
  ] as const) {
    refuses(
      `refuses a tarball whose publishConfig carries ${label}`,
      { content: { [`opum-ai-context-darwin-arm64-${X}.tgz`]: { publishConfig } } },
      "publishConfig exactly the public access key",
    );
  }
  refuses(
    "refuses a tarball with no publishConfig at all",
    { content: { [`opum-ai-context-darwin-arm64-${X}.tgz`]: { noPublishConfig: true } } },
    "publishConfig exactly the public access key",
  );
  refuses(
    "refuses a tarball whose package.json carries a top-level tag key (libnpmpublish publish.js:115)",
    { content: { [`opum-ai-context-darwin-arm64-${X}.tgz`]: { tag: "latest" } } },
    "no top-level tag key",
  );
  refuses(
    "refuses a stray top-level directory carrying its own package.json",
    { memberIssue: { file: `opum-ai-context-darwin-arm64-${X}.tgz`, kind: "stray" } },
    "not the exact set this release's packer emits",
  );
  refuses(
    "refuses a duplicate package/package.json member",
    { memberIssue: { file: `opum-ai-context-darwin-arm64-${X}.tgz`, kind: "duplicate" } },
    "not the exact set this release's packer emits",
  );
  test("the node sha256 check refuses before the first npm call", () => {
    const ws = stageWorkspace({ nodeShaOverride: "0".repeat(64) });
    expect(ws.code).not.toBe(0);
    expect(ws.out).toContain("not the pinned 33a44002");
    expect(ws.calls).toEqual([]);
  });
  test("the npm tree proof refuses when the installed tree is not the verified tarball's contents", () => {
    const ws = stageWorkspace({ npmTreeTamper: true });
    expect(ws.code).not.toBe(0);
    expect(ws.out).toContain("is not the verified npm-12.2.3.tgz's package/ contents");
    expect(ws.calls).toEqual([]);
  });
  test("red: a missing verified tarball refuses the tree proof before any npm call", () => {
    const ws = stageWorkspace({ missingNpmTgz: true });
    expect(ws.code, ws.out).not.toBe(0);
    expect(ws.out).toContain("is missing from the runner temp directory");
    expect(ws.calls).toEqual([]);
  });
  test("red: a symlinked toolcache bin plus a lexical `..` cannot redirect pacote off the proven root", () => {
    // Green: the production invocation passes npm_root_real, so pacote loads from the proven tree.
    // The lexical tree has NO node_modules/pacote, so success is itself the assertion that the
    // lexical path was not loaded.
    const green = stageWorkspace({ binSymlinkTrap: true });
    expect(green.code, green.out).toBe(0);
    expect(green.publishes).toHaveLength(7);
    // Red: the pre-fix invocation (the lexical $npm_root) is refused as non-canonical before any
    // npm call, so no lexical tree and no pacote can be reached through the symlinked `bin`.
    const red = stageWorkspace({ binSymlinkTrap: true, passLexicalRoot: true });
    expect(red.code, red.out).not.toBe(0);
    expect(red.out).toContain("refusing a non-canonical npm root");
    expect(red.calls).toEqual([]);
    expect(red.publishes).toEqual([]);
  });
  test("red: a hidden `.x` entry inside node_modules/.bin is listed and refused", () => {
    const ws = stageWorkspace({ hiddenDotBin: true });
    expect(ws.code, ws.out).not.toBe(0);
    expect(ws.out).toContain("not the exact nine");
  });
  test("the npm resolution check refuses an npm that is not the pinned tree's CLI, before any npm call", () => {
    const ws = stageWorkspace({ npmResolvedElsewhere: true });
    expect(ws.code).not.toBe(0);
    expect(ws.out).toContain("does not resolve to");
    expect(ws.calls).toEqual([]);
  });
  refuses(
    "refuses when npm's prefix is not the empty workspace",
    { npmPrefix: "/tmp/not-the-workspace" },
    "not the empty workspace",
  );
  refuses(
    "refuses a manifest that is not the producer's sha256",
    { manifestSha256Override: "0".repeat(64) },
    "not the producer job's",
  );
  refuses(
    "refuses a manifest tampered after the producer hashed it, before any npm call",
    { manifestOverride: "deadbeef  ./dist-npm/x.tgz  @opum-ai/context 7.8.9\n", manifestSha256Override: "real" },
    "not the producer job's",
  );
  refuses(
    "refuses a corrupt tarball before any npm call (the member check cannot list it)",
    { tamperTarball: `opum-ai-context-linux-x64-${X}.tgz` },
    "could not list",
  );
  test("the last write re-checks the tarball's sha512 immediately before npm stage publish (5)", () => {
    const stageText = STAGE_RUN;
    const ifAt = stageText.indexOf('if [ "$recheck" != "$want" ]');
    const messageAt = stageText.indexOf("immediately before npm stage publish");
    const group = stageText.indexOf("::group::npm stage publish");
    expect(ifAt).toBeGreaterThan(-1);
    expect(messageAt).toBeGreaterThan(ifAt);
    expect(group).toBeGreaterThan(messageAt);
    expect(stageText.slice(ifAt, group)).toContain("exit 1");
  });

  test("refuses parser-divergence tarballs, and shows what pacote actually reads", async () => {
    const dir = tmp("octx870-diverge-");
    const pax = (key: string, value: string) => tarEntry("PaxHeader/entry", paxRecord(key, value), { typeflag: "x" });
    const cases: Array<[string, Buffer[], (reading: { name?: string; version?: string } | "refused") => boolean]> = [
      [
        "a zero block hiding a second package.json (pacote reads the LAST)",
        [
          tarEntry("package/package.json", packageJson(platformName, X)),
          zeroBlock(),
          tarEntry("package/package.json", packageJson("@opum-ai/context-linux-x64", X)),
          tarEntry("package/bin/opum-context", Buffer.from("x")),
        ],
        (reading) => reading !== "refused" && reading.name === "@opum-ai/context-linux-x64",
      ],
      [
        "a pax path record with an embedded newline",
        [
          pax("path", "package/a\nb"),
          tarEntry("package/package.json", packageJson(platformName, X)),
          tarEntry("package/bin/opum-context", Buffer.from("x")),
        ],
        (reading) => reading !== "refused" && reading.name === platformName,
      ],
      [
        // PARITY RED: the archive carries exactly the expected two members, but a pax path record
        // with an embedded trailing newline makes GNU tar's view differ (an extra blank line), so
        // the /usr/bin/tar member set refuses a tarball whose members look right in node-tar.
        "a pax path with an embedded trailing newline: the expected members whose GNU view differs",
        [
          tarEntry("package/package.json", packageJson(platformName, X)),
          pax("path", "package/bin/opum-context\n"),
          tarEntry("package/bin/opum-context", Buffer.from("x")),
        ],
        (reading) => reading !== "refused" && reading.name === platformName,
      ],
      [
        "a GNU.sparse.name pax record",
        [
          pax("GNU.sparse.name", "package/sparse"),
          tarEntry("package/package.json", packageJson(platformName, X)),
          tarEntry("package/bin/opum-context", Buffer.from("x")),
        ],
        (reading) => reading !== "refused" && reading.name === platformName,
      ],
      [
        "a signed checksum node-tar rejects",
        [
          tarEntry("packagé/package.json", packageJson(platformName, X), { signedChecksum: true }),
          tarEntry("package/bin/opum-context", Buffer.from("x")),
        ],
        (reading) => reading === "refused",
      ],
    ];
    for (const [label, parts, reads] of cases) {
      const bytes = craftedTar(parts);
      const file = join(dir, `${label.replaceAll(/[^a-z]+/gi, "-")}.tgz`);
      writeFileSync(file, bytes, { flag: "wx" });
      const reading = await pacoteReads(file);
      expect(reads(reading), `${label}: pacote read ${JSON.stringify(reading)}`).toBe(true);
      const ws = stageWorkspace({ crafted: { file: platformFile, bytes } });
      expect(ws.code, `${label}: ${ws.out}`).not.toBe(0);
      expect(ws.out, label).toMatch(
        /not the exact set this release's packer emits|could not list|is not a tarball pacote reads/,
      );
    }
  });

  test("the pre-flight runs the publish step's own comparison, in check mode, before the publish loop", () => {
    const ws = stageWorkspace({ preexisting: { [`@opum-ai/context-linux-x64@${X}`]: "same" } });
    expect(ws.code, ws.out).toBe(0);
    expect(ws.out).toContain(
      `pre-flight: @opum-ai/context-linux-x64@${X} is already on the registry as this run's bytes`,
    );
    expect(ws.publishes).toHaveLength(6);
    // Every check-mode read happens before the first write: the seventh `stage list` call is the
    // last pre-flight read, and no `stage publish` precedes it.
    const firstPublish = ws.calls.findIndex((call) => call.startsWith("stage publish "));
    const stageListCalls = ws.calls
      .map((call, index) => (call.startsWith("stage list ") ? index : -1))
      .filter((index) => index > -1);
    expect(stageListCalls).toHaveLength(14);
    expect(firstPublish).toBeGreaterThan(stageListCalls[6]!);
  });

  test("a manifest line with the wrong shape refuses before any npm call", () => {
    // Still seven lines, so the count gate passes; the first line has lost its version, so the
    // line-shape gate is what refuses, before the first npm call.
    const ws = stageWorkspace({ manifestMutate: (manifest) => manifest.replace(`  ${X}\n`, "\n") });
    expect(ws.code).not.toBe(0);
    expect(ws.out).toContain("is not '<sha512hex>  <path>  <name>  <version>'");
    expect(ws.calls).toEqual([]);
  });
});

// ── The install step, executed against the real npm 12.2.3 tarball ───────────────────────────
// The install step's `npm install -g` is the one place the workflow writes the npm tree whose
// contents the (1b) `diff -r` proof then checks. Nothing else exercises it: the stage step above
// starts from an already-extracted tree, so it proves the proof REJECTS, never that it can be
// SATISFIED on a real install. This block runs the step's own `npm install -g` line and its own
// (1b) proof text: the wrapped host node runs the verified tarball's own bin/npm-cli.js, every npm
// path points inside one temp root, and the proof is expected green on that install and red after
// one added file or one altered byte. `npm` here is never the host's npm: only `<wrapped node>
// <tarball>/bin/npm-cli.js`, under env -i with PATH and HOME.
describeOnPosix("the install step's npm tree proof is satisfiable on a real `npm install -g`", () => {
  const installRunText = () => {
    const steps = (workflow().jobs.publish.steps ?? []) as Array<{ name?: string; run?: string }>;
    const step = steps.find(
      (entry) => typeof entry.name === "string" && entry.name.startsWith("Install the exact npm pin"),
    );
    if (step?.run === undefined) throw new Error("the publish job's npm-pin install step is missing from release.yml");
    return step.run;
  };
  // The production text, never a copy: the install line and the (1b) proof are sliced out of the
  // parsed workflow each time, so a change to either fails this test rather than drifting past it.
  const installLine = () => {
    const line = installRunText()
      .split("\n")
      .find((entry) => entry.startsWith('npm install -g "$npm_pin_tgz"'));
    if (line === undefined)
      throw new Error(
        'the install step no longer runs `npm install -g "$npm_pin_tgz" ...`; refusing to guess its replacement',
      );
    return line;
  };
  const treeProofText = () => {
    const run = installRunText();
    const start = run.indexOf("# (1b) THE NPM TREE");
    const end = run.indexOf("\nif ! npm stage publish --help", start);
    if (start < 0 || end < 0 || end <= start)
      throw new Error("the install step's (1b) npm tree proof is missing from release.yml");
    return run.slice(start, end);
  };

  interface Install {
    code: number;
    out: string;
    npmRoot: string;
  }
  function installReal(): Install {
    const root = tmp("octx870-real-install-");
    const bin = join(root, "bin");
    const home = join(root, "home");
    const cache = join(root, "cache");
    const temp = join(root, "temp");
    const prefix = join(root, "prefix");
    const userconfig = join(root, "userconfig");
    const globalconfig = join(root, "globalconfig");
    for (const dir of [bin, home, cache, temp, prefix]) mkdirSync(dir, { recursive: true });
    writeFileSync(userconfig, "", { flag: "wx" });
    writeFileSync(globalconfig, "", { flag: "wx" });
    const hostNode = Bun.which("node");
    if (!hostNode) throw new Error("node is not on PATH; the install test needs a real node");
    if (!npmTarball || !npmTree)
      throw new Error("the npm-12.2.3 tarball was not extracted; the beforeAll must run first");
    // A wrapper that execs the host node in its own directory: a copied binary cannot load
    // libnode.*.dylib beside it on macOS, and the install may write only inside the temp root.
    const node = join(bin, "node");
    writeHostProgramWrapper(hostNode, node);
    const tgz = join(temp, "npm-12.2.3.tgz");
    copyFileSync(npmTarball, tgz, constants.COPYFILE_EXCL);
    const script = [
      "set -euo pipefail",
      'npm_pin_tgz="$1"',
      'node_bin="$2"',
      'npm_cli="$3"',
      'prefix="$4"',
      'home="$5"',
      'userconfig="$6"',
      'globalconfig="$7"',
      'cache="$8"',
      // The step's own npm invocation, with npm being ONLY the verified tarball's bin script run by
      // the copied node. --prefix/--offline/--userconfig/--globalconfig/--cache keep every path in
      // the temp root and the one local tarball off the network.
      'npm() { /usr/bin/env -i PATH="$PATH" HOME="$home" "$node_bin" "$npm_cli" "$@" --prefix "$prefix" --offline --userconfig "$userconfig" --globalconfig "$globalconfig" --cache "$cache"; }',
      installLine(),
    ].join("\n");
    const result = Bun.spawnSync({
      cmd: [
        "bash",
        "--noprofile",
        "--norc",
        "-c",
        script,
        "install",
        tgz,
        node,
        join(npmTree, "bin", "npm-cli.js"),
        prefix,
        home,
        userconfig,
        globalconfig,
        cache,
      ],
      cwd: temp,
      env: { PATH: [bin, "/usr/bin", "/bin"].join(delimiter), HOME: home, TMPDIR: temp },
    });
    return {
      code: result.exitCode,
      out: result.stdout.toString() + result.stderr.toString(),
      npmRoot: join(prefix, "lib", "node_modules", "npm"),
    };
  }

  // One real install serves every case; the red cases compare copies of it, so the install is not
  // paid for three times.
  let installed: Install | undefined;
  const realInstall = () => (installed ??= installReal());

  function prove(root: string, npmRoot: string) {
    const temp = join(root, "proof-temp");
    mkdirSync(temp, { recursive: true });
    if (!npmTarball) throw new Error("the npm-12.2.3 tarball was not extracted; the beforeAll must run first");
    copyFileSync(npmTarball, join(temp, "npm-12.2.3.tgz"), constants.COPYFILE_EXCL);
    const script = ["set -euo pipefail", 'npm_root="$1"', 'RUNNER_TEMP="$2"', treeProofText()].join("\n");
    const result = Bun.spawnSync({
      cmd: ["bash", "--noprofile", "--norc", "-c", script, "proof", npmRoot, temp],
      cwd: temp,
      env: { PATH: ["/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"].join(delimiter), TMPDIR: temp },
    });
    const diffFile = join(temp, "npm-tree.diff");
    return {
      code: result.exitCode,
      out: result.stdout.toString() + result.stderr.toString(),
      diff: existsSync(diffFile) ? readFileSync(diffFile, "utf8") : "",
    };
  }

  test("green: a real `npm install -g` of the verified tarball leaves exactly the tarball's tree", () => {
    const real = realInstall();
    expect(real.code, `the real npm install failed:\n${real.out}`).toBe(0);
    const proof = prove(tmp("octx870-real-proof-"), real.npmRoot);
    expect(
      proof.code,
      `the production tree proof refused the real install; its \`diff -r\` output was:\n${proof.diff}\n${proof.out}`,
    ).toBe(0);
    // The global launcher must point at the SAME npm tree the proof just verified, not at the
    // host's npm or a stale copy: readlink -f <prefix>/bin/npm == the installed npm-cli.js.
    const prefix = dirname(dirname(dirname(real.npmRoot)));
    const resolvedBin = Bun.spawnSync({ cmd: ["/usr/bin/readlink", "-f", join(prefix, "bin", "npm")] })
      .stdout.toString()
      .trim();
    expect(resolvedBin, "the global bin/npm does not resolve to the installed tree's npm-cli.js").toBe(
      realpathSync(join(real.npmRoot, "bin", "npm-cli.js")),
    );
  }, 300_000);

  test("red: the proof refuses one file added to the real installed tree", () => {
    const real = realInstall();
    expect(real.code, `the real npm install failed:\n${real.out}`).toBe(0);
    const root = tmp("octx870-added-file-");
    const npmRoot = join(root, "installed-npm");
    cpSync(real.npmRoot, npmRoot, { recursive: true, dereference: false });
    writeFileSync(join(npmRoot, "ADDED-BY-OCTX-870-TEST"), "not in the tarball\n", { flag: "wx" });
    const proof = prove(root, npmRoot);
    expect(
      proof.code,
      `the tree proof accepted an added file; its \`diff -r\` output was:\n${proof.diff}\n${proof.out}`,
    ).not.toBe(0);
    expect(proof.out).toContain("is not the verified npm-12.2.3.tgz's package/ contents");
    expect(proof.diff).toContain("ADDED-BY-OCTX-870-TEST");
  });

  test("red: the proof refuses an extra/other `node_modules/.bin` entry name", () => {
    const real = realInstall();
    expect(real.code, `the real npm install failed:\n${real.out}`).toBe(0);
    const root = tmp("octx870-extra-bin-");
    const npmRoot = join(root, "installed-npm");
    cpSync(real.npmRoot, npmRoot, { recursive: true, dereference: false });
    symlinkSync("../pacote/package.json", join(npmRoot, "node_modules", ".bin", "extra"));
    const proof = prove(root, npmRoot);
    expect(
      proof.code,
      `the tree proof accepted an extra .bin name; its \`diff -r\` output was:\n${proof.diff}\n${proof.out}`,
    ).not.toBe(0);
    expect(proof.out).toContain("not the exact nine");
  });

  test("red: the proof refuses a non-symlink inside `node_modules/.bin`", () => {
    const real = realInstall();
    expect(real.code, `the real npm install failed:\n${real.out}`).toBe(0);
    const root = tmp("octx870-bin-file-");
    const npmRoot = join(root, "installed-npm");
    cpSync(real.npmRoot, npmRoot, { recursive: true, dereference: false });
    const entry = join(npmRoot, "node_modules", ".bin", "semver");
    rmSync(entry);
    writeFileSync(entry, "not a link\n", { flag: "wx" });
    const proof = prove(root, npmRoot);
    expect(
      proof.code,
      `the tree proof accepted a non-symlink in .bin; its \`diff -r\` output was:\n${proof.diff}\n${proof.out}`,
    ).not.toBe(0);
    expect(proof.out).toContain("contains a non-symlink");
  });

  test("red: the proof refuses a `.bin` symlink whose target escapes the installed tree", () => {
    const real = realInstall();
    expect(real.code, `the real npm install failed:\n${real.out}`).toBe(0);
    const root = tmp("octx870-bin-escape-");
    const npmRoot = join(root, "installed-npm");
    cpSync(real.npmRoot, npmRoot, { recursive: true, dereference: false });
    const entry = join(npmRoot, "node_modules", ".bin", "semver");
    rmSync(entry);
    // The link target must sit OUTSIDE npm_root to prove the workflow's own containment check,
    // but INSIDE the temp root, so the preload guard allows it and no test bypasses that guard
    // (a spawned `ln` used to, and is gone: the guard has no exception).
    const outside = join(root, "outside-the-npm-tree");
    writeFileSync(outside, "not in the npm tree\n", { flag: "wx" });
    symlinkSync(outside, entry);
    const proof = prove(root, npmRoot);
    expect(
      proof.code,
      `the tree proof accepted an escaping .bin link; its \`diff -r\` output was:\n${proof.diff}\n${proof.out}`,
    ).not.toBe(0);
    expect(proof.out).toContain("resolves outside");
  });

  test("red: the proof refuses a file replaced by a symlink to an identical copy", () => {
    const real = realInstall();
    expect(real.code, `the real npm install failed:\n${real.out}`).toBe(0);
    const root = tmp("octx870-symlink-swap-");
    const npmRoot = join(root, "installed-npm");
    const clean = join(root, "clean-npm");
    cpSync(real.npmRoot, npmRoot, { recursive: true, dereference: false });
    cpSync(real.npmRoot, clean, { recursive: true, dereference: false });
    // A byte-identical copy outside the tree, and package.json replaced by a link to it.
    const outside = join(root, "package.json.identical");
    copyFileSync(join(npmRoot, "package.json"), outside, constants.COPYFILE_EXCL);
    rmSync(join(npmRoot, "package.json"));
    symlinkSync(outside, join(npmRoot, "package.json"));
    // Positive control: plain `diff -r` follows the link and sees no difference; only
    // --no-dereference can tell a file from a symlink, so the proof must refuse the swap.
    const plain = Bun.spawnSync({ cmd: ["/usr/bin/diff", "-r", clean, npmRoot] });
    expect(plain.exitCode, plain.stdout.toString() + plain.stderr.toString()).toBe(0);
    const strict = Bun.spawnSync({ cmd: ["/usr/bin/diff", "-r", "--no-dereference", clean, npmRoot] });
    expect(strict.exitCode).toBe(1);
    const proof = prove(root, npmRoot);
    expect(
      proof.code,
      `the tree proof accepted a file replaced by an identical symlink; its \`diff -r\` output was:\n${proof.diff}\n${proof.out}`,
    ).not.toBe(0);
    expect(proof.out).toContain("is not the verified npm-12.2.3.tgz's package/ contents");
    expect(proof.diff).toContain("is a symbolic link");
  });

  test("red: the proof refuses one altered byte in an existing file", () => {
    const real = realInstall();
    expect(real.code, `the real npm install failed:\n${real.out}`).toBe(0);
    const root = tmp("octx870-altered-byte-");
    const npmRoot = join(root, "installed-npm");
    cpSync(real.npmRoot, npmRoot, { recursive: true, dereference: false });
    const file = join(npmRoot, "package.json");
    const bytes = readFileSync(file);
    if (bytes.length === 0) throw new Error(`${file} is empty; the altered-byte case has no byte to change`);
    bytes[bytes.length - 1] = bytes[bytes.length - 1]! ^ 0xff;
    rmSync(file);
    writeFileSync(file, bytes, { flag: "wx" });
    const proof = prove(root, npmRoot);
    expect(
      proof.code,
      `the tree proof accepted an altered byte; its \`diff -r\` output was:\n${proof.diff}\n${proof.out}`,
    ).not.toBe(0);
    expect(proof.out).toContain("is not the verified npm-12.2.3.tgz's package/ contents");
    expect(proof.diff).toContain("package.json");
  });
});

// ── The token step, executed: it too must re-run the proof before reading the token ─────────
describeOnPosix("the token step re-runs the proof before it reads the token", () => {
  const HOST_NODE = Bun.which("node") ?? "";
  const HOST_NODE_SHA = HOST_NODE ? hostProgramWrapperSha256(HOST_NODE) : "";
  const NODE_SHA_PIN = "33a44002e9325102d5c6b62ded489d780fa5de598991538bc3c83187718ce48f";

  function tokenWorkspace(options: { tamper?: boolean; wrongNodeSha?: boolean; missingNpmTgz?: boolean } = {}) {
    const root = tmp("octx870-token-");
    const toolcache = join(root, "toolcache");
    const nodeRoot = join(toolcache, "node", "24.0.0", "x64");
    const bin = join(nodeRoot, "bin");
    const npmRoot = join(nodeRoot, "lib", "node_modules", "npm");
    const home = join(root, "home");
    const temp = join(root, "temp");
    const checkout = join(root, "checkout");
    for (const dir of [bin, home, temp, checkout, join(nodeRoot, "lib", "node_modules")])
      mkdirSync(dir, { recursive: true });
    if (!HOST_NODE) throw new Error("node is not on PATH; the token test needs a real node");
    if (!npmTree || !npmTarball)
      throw new Error("the npm-12.2.3 tarball was not extracted; the beforeAll must run first");
    cpSync(npmTree, npmRoot, { recursive: true, dereference: false });
    const binStubs = join(npmRoot, "node_modules", ".bin");
    mkdirSync(binStubs, { recursive: true });
    for (const name of NPM_BIN_NAMES) symlinkSync("../pacote/package.json", join(binStubs, name));
    if (options.tamper) writeFileSync(join(npmRoot, "TAMPER"), "x", { flag: "wx" });
    writeHostProgramWrapper(HOST_NODE, join(bin, "node"));
    writeFileSync(join(bin, "npm"), "#!/usr/bin/env bash\nexit 0\n", { flag: "wx" });
    chmodSync(join(bin, "npm"), 0o755);
    copyFileSync(npmTarball, join(temp, "npm-12.2.3.tgz"), constants.COPYFILE_EXCL);
    if (options.missingNpmTgz) rmSync(join(temp, "npm-12.2.3.tgz"));
    writeFileSync(
      join(temp, ".npmrc"),
      "//registry.npmjs.org/:_authToken=${NODE_AUTH_TOKEN}\nregistry=https://registry.npmjs.org/\nalways-auth=false",
      { flag: "wx" },
    );
    const run = TOKEN_RUN.split(NODE_SHA_PIN)
      .join(options.wrongNodeSha ? "0".repeat(64) : HOST_NODE_SHA)
      .split('readlink -f "$npm_root/bin/npm-cli.js"')
      .join(`readlink -f "${join(bin, "npm")}"`);
    const result = Bun.spawnSync({
      cmd: ["bash", "-c", run],
      cwd: checkout,
      env: {
        PATH: [bin, "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"].join(delimiter),
        HOME: home,
        RUNNER_TEMP: temp,
        RUNNER_TOOL_CACHE: toolcache,
        NPM_CONFIG_USERCONFIG: join(temp, ".npmrc"),
        NODE_AUTH_TOKEN: "npm_dummy_stage_token_0123456789",
      },
    });
    return { code: result.exitCode, out: result.stdout.toString() + result.stderr.toString() };
  }

  test("green: the token step re-runs the proof and accepts the real fixture", () => {
    const ws = tokenWorkspace();
    expect(ws.code, ws.out).toBe(0);
    expect(ws.out).toContain("the npm-release stage-only token is present");
  });

  test("red: a tampered tree refuses the token step before the token is read", () => {
    const ws = tokenWorkspace({ tamper: true });
    expect(ws.code, ws.out).not.toBe(0);
    expect(ws.out).toContain("is not the verified npm-12.2.3.tgz's package/ contents");
    expect(ws.out).not.toContain("the npm-release stage-only token is present");
  });

  test("red: a wrong node sha256 refuses the token step before the token is read", () => {
    const ws = tokenWorkspace({ wrongNodeSha: true });
    expect(ws.code, ws.out).not.toBe(0);
    expect(ws.out).toContain("not the pinned 33a44002");
    expect(ws.out).not.toContain("the npm-release stage-only token is present");
  });

  test("red: missing proof material refuses the token step before the token is read", () => {
    const ws = tokenWorkspace({ missingNpmTgz: true });
    expect(ws.code, ws.out).not.toBe(0);
    expect(ws.out).toContain("is missing from the runner temp directory");
    expect(ws.out).not.toContain("the npm-release stage-only token is present");
  });
});

// ── stage-plan applies the same member rule before it reads a manifest ────────────────────────
describeOnPosix("stage-plan refuses a tarball whose members are not exactly under package/", () => {
  const X = "7.8.9";
  const PLATFORMS = ["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64", "win32-arm64", "win32-x64"];

  function planWorkspace(stray: boolean, candidate = false) {
    const root = tmp("octx870-plan-");
    const workspace = join(root, "workspace");
    const dist = join(workspace, "dist-npm");
    const temp = join(root, "temp");
    const parity = join(workspace, "parity");
    // The stage-plan checkout is `path: parity`, so the manifest step reads ./parity/package.json.
    const nodeRoot = join(root, "toolcache", "node", "24.0.0", "x64");
    const bin = join(nodeRoot, "bin");
    const nodeModules = join(nodeRoot, "lib", "node_modules");
    const npmRoot = join(nodeModules, "npm");
    for (const path of [workspace, dist, temp, parity, bin, nodeModules]) mkdirSync(path, { recursive: true });
    writeFileSync(join(parity, "package.json"), JSON.stringify({ name: "@opum-ai/context", version: X }), {
      flag: "wx",
    });
    // The executed manifest step runs the EXTRACTED npm 12.2.3 tree's own pacote/tar, never the
    // host npm's (a different major). The node is a wrapper that execs the host's node in place.
    if (!npmTree) throw new Error("the npm-12.2.3 tree was not extracted; the beforeAll must run first");
    const hostNode = Bun.which("node");
    if (!hostNode) throw new Error("node is not on PATH; the stage-plan test needs a real node");
    writeHostProgramWrapper(hostNode, join(bin, "node"));
    cpSync(npmTree, npmRoot, { recursive: true, dereference: false });
    const rcVersion = `${X}-rc.1`;
    const platformMembers = (file: string) => [
      "package/package.json",
      file.includes("win32") ? "package/bin/opum-context.exe" : "package/bin/opum-context",
    ];
    const launcherMembers = [
      "package/package.json",
      "package/LICENSE",
      "package/README.md",
      "package/bin/opum-context.cjs",
    ];
    const pack = (file: string, name: string, version: string, members: string[]) => {
      const stage = mkdtempSync(join(root, "stage-"));
      mkdirSync(join(stage, "package"));
      writeFileSync(
        join(stage, "package", "package.json"),
        JSON.stringify({ name, version, publishConfig: { access: "public" } }),
        { flag: "wx" },
      );
      const extras: string[] = [];
      for (const member of members) {
        if (member === "package/package.json") continue;
        mkdirSync(dirname(join(stage, member)), { recursive: true });
        writeFileSync(join(stage, member), "x", { flag: "wx" });
        extras.push(member);
      }
      const result = Bun.spawnSync({
        cmd: ["tar", "-czf", join(dist, file), "-C", stage, "package/package.json", ...extras],
        env: { ...process.env, COPYFILE_DISABLE: "1" },
      });
      if (result.exitCode !== 0) throw new Error(result.stderr.toString());
      return { file, name, version };
    };
    const staged = PLATFORMS.map((platform) => {
      const file = `opum-ai-context-${platform}-${X}.tgz`;
      return pack(file, `@opum-ai/context-${platform}`, X, platformMembers(file));
    });
    if (!candidate) {
      staged.push(pack(`opum-ai-context-${rcVersion}.tgz`, "@opum-ai/context", rcVersion, launcherMembers));
    }
    if (stray) {
      const memberDir = mkdtempSync(join(root, "member-"));
      mkdirSync(join(memberDir, "evil"));
      writeFileSync(join(memberDir, "evil", "package.json"), "{}", { flag: "wx" });
      const tgz = join(dist, staged[0]!.file);
      const tarFile = join(root, "member.tar");
      const decompressed = Bun.spawnSync({ cmd: ["gzip", "-dc", tgz] });
      writeFileSync(tarFile, decompressed.stdout, { flag: "wx" });
      Bun.spawnSync({ cmd: ["tar", "-rf", tarFile, "evil/package.json"], cwd: memberDir });
      rmSync(tgz);
      writeFileSync(tgz, Bun.spawnSync({ cmd: ["gzip", "-c", tarFile] }).stdout, { flag: "wx" });
    }
    const manifest = `${staged
      .map(
        (entry) =>
          `${Bun.spawnSync({ cmd: ["/usr/bin/shasum", "-a", "512", `./dist-npm/${entry.file}`], cwd: workspace })
            .stdout.toString()
            .trim()}  ${entry.name}  ${entry.version}`,
      )
      .join("\n")}\n`;
    const expected = createHash("sha256").update(manifest, "utf8").digest("hex");
    const output = join(temp, "github-output.txt");
    writeFileSync(output, "", { flag: "wx" });
    const result = Bun.spawnSync({
      cmd: ["bash", "-c", STAGE_PLAN_MANIFEST_RUN],
      cwd: workspace,
      env: {
        PATH: [bin, "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"].join(delimiter),
        HOME: root,
        RUNNER_TEMP: temp,
        GITHUB_OUTPUT: output,
        GITHUB_REPOSITORY: "opum-ai/opum-context",
        PLATFORM_NAMES_SPACE: PLATFORMS.join(" "),
        LAUNCHER_RC: "1",
        ARTIFACT_ID: "123",
        EXPECTED_MANIFEST_SHA256: expected,
        // OCTX-901: the ordinary seven-line path; a stored candidate sets a run id.
        CANDIDATE_RUN_ID: candidate ? "4242" : "",
      },
    });
    return { result, output };
  }

  test("green: the clean seven tarballs produce the manifest output", () => {
    const { result, output } = planWorkspace(false);
    expect(result.exitCode, result.stdout.toString() + result.stderr.toString()).toBe(0);
    const text = readFileSync(output, "utf8");
    expect(text).toContain("manifest<<OCTX870_STAGE_MANIFEST_END");
    // The delimiter alone is written even for an empty manifest; this line is the derived value.
    expect(text).toContain(`launcher_rc_version=${X}-rc.1`);
  });

  test("OCTX-901: a stored candidate produces the SIX-platform manifest", () => {
    const { result, output } = planWorkspace(false, true);
    expect(result.exitCode, result.stdout.toString() + result.stderr.toString()).toBe(0);
    const text = readFileSync(output, "utf8");
    expect(text).toContain(`launcher_rc_version=${X}`);
    const block =
      text.split("manifest<<OCTX870_STAGE_MANIFEST_END\n")[1]?.split("\nOCTX870_STAGE_MANIFEST_END")[0] ?? "";
    const lines = block.split("\n").filter((line) => line !== "");
    expect(lines).toHaveLength(6);
    // No launcher line: the six platforms only.
    expect(lines.every((line) => line.includes("@opum-ai/context-"))).toBe(true);
    expect(block).not.toContain("@opum-ai/context  1.0.0");
  });

  test("OCTX-901: a stored-candidate plan with a stray member refuses", () => {
    const { result } = planWorkspace(true, true);
    expect(result.exitCode).not.toBe(0);
    expect(result.stdout.toString()).toContain("not the exact set this release's packer emits");
  });

  test("red: a stray top-level directory carrying its own package.json refuses before the read", () => {
    const { result } = planWorkspace(true);
    expect(result.exitCode).not.toBe(0);
    expect(result.stdout.toString()).toContain("not the exact set this release's packer emits");
  });
});

// ── The global preload guard (OCTX-870): in-process links, stub binaries, ~/.npm ───────────────
describe("the test preload refuses an out-of-tree link and watches the host runtime", () => {
  const HOST_NODE = Bun.which("node");
  const HOST_NODE_REAL = HOST_NODE ? realpathSync(HOST_NODE) : "";
  if (HOST_NODE_REAL === "") throw new Error("node is not on PATH; the preload guard tests need a real node");

  // NAMED ESM IMPORT PROBE. This file imports symlinkSync and linkSync BY NAME from "node:fs"
  // (top of file). The preload replaces those functions on Node's module object before this file
  // loads; if it silently failed to install, these are Node's originals and nothing below throws,
  // so the suite goes red instead of quietly passing.
  test("red: the NAMED ESM import of symlinkSync and linkSync is the preload install probe", () => {
    const dir = tmp("octx870-esm-");
    expect(() => symlinkSync(HOST_NODE_REAL, join(dir, "node-link"))).toThrow(/outside/);
    expect(() => linkSync(HOST_NODE_REAL, join(dir, "node-hard"))).toThrow(/outside/);
  });

  test("red: the NAMED ESM import of symlink from node:fs/promises is the same probe", () => {
    const dir = tmp("octx870-esm-promises-");
    expect(() => symlinkPromise(HOST_NODE_REAL, join(dir, "node-link"))).toThrow(/outside/);
  });

  test("red: the CALLBACK fs.symlink is wrapped, not left to a later callback", () => {
    const dir = tmp("octx870-callback-");
    expect(() => symlink(HOST_NODE_REAL, join(dir, "node-link"), "file", () => {})).toThrow(/outside/);
  });

  test("red: the CALLBACK fs.link is wrapped, not left to a later callback", () => {
    const dir = tmp("octx870-callback-");
    expect(() => link(HOST_NODE_REAL, join(dir, "node-hard"), () => {})).toThrow(/outside/);
  });

  test("red: a RELATIVE hard-link target is resolved against process.cwd(), not the link's dir", () => {
    const dir = tmp("octx870-hard-cwd-");
    // `../..`-style relative to the test's cwd; it must resolve (and be refused) via cwd, exactly
    // as linkSync itself does. Reading it as link-directory-relative would wrongly allow it.
    expect(() => linkSync(relative(process.cwd(), "/etc/passwd"), join(dir, "node-hard"))).toThrow(/outside/);
    const inside = join(dir, "real.md");
    writeFileSync(inside, "x", { flag: "wx" });
    expect(() => linkSync(relative(process.cwd(), inside), join(dir, "hard-ok"))).not.toThrow();
  });

  test("red: the preload is scoped to darwin/linux and skips win32 rather than crashing", () => {
    expect(platformSupported("darwin")).toBe(true);
    expect(platformSupported("linux")).toBe(true);
    expect(platformSupported("win32")).toBe(false);
  });

  test("red: an in-process symlink to the host node binary is refused", () => {
    const dir = tmp("octx870-guard-");
    expect(() => symlinkSync(HOST_NODE_REAL, join(dir, "node-link"))).toThrow(/outside/);
  });

  // win32 needs Developer Mode (or elevation) for a file symlink, so the in-temp GREEN is skipped
  // there; the refusal REDs above already throw in the preload, before the OS call is made.
  test.skipIf(process.platform === "win32")("green: an in-temp symlink is allowed", () => {
    const dir = tmp("octx870-guard-");
    writeFileSync(join(dir, "real.md"), "x", { flag: "wx" });
    expect(() => symlinkSync(join(dir, "real.md"), join(dir, "link.md"))).not.toThrow();
  });

  test("red: an in-process hard link to the host node binary is refused", () => {
    const dir = tmp("octx870-guard-");
    expect(() => linkSync(HOST_NODE_REAL, join(dir, "node-hard"))).toThrow(/outside/);
  });

  test("green: an in-temp hard link is allowed", () => {
    const dir = tmp("octx870-guard-");
    writeFileSync(join(dir, "real.md"), "x", { flag: "wx" });
    expect(() => linkSync(join(dir, "real.md"), join(dir, "hard.md"))).not.toThrow();
  });

  test("red: a stub-sized binary is refused at the first load, naming the path", () => {
    const dir = tmp("octx870-guard-");
    const stub = join(dir, "node");
    writeFileSync(stub, "stub", { flag: "wx" });
    const message = thrownBy(() => loadHostBaseline([stub], join(dir, "baseline.json")));
    expect(message).toContain(stub);
    expect(message).toMatch(/under 4 KiB/);
  });

  test("red: a size change between two loads is named with its path", () => {
    const dir = tmp("octx870-guard-size-");
    const binary = join(dir, "node");
    writeFileSync(binary, Buffer.alloc(5000), { flag: "wx" });
    const baseline = join(dir, "baseline.json");
    loadHostBaseline([binary], baseline);
    // Append one byte in place: same inode, new size. The four-field gate must name the path.
    const fd = openSync(binary, "a");
    try {
      writeSync(fd, Buffer.from("x"));
    } finally {
      closeSync(fd);
    }
    const message = thrownBy(() => loadHostBaseline([binary], baseline));
    expect(message).toContain(binary);
    expect(message).toMatch(/'s size changed during the test run/);
  });

  test("red: a SAME-SIZE in-place rewrite with the mtime restored is caught by ctime", () => {
    const dir = tmp("octx870-ctime-");
    const binary = join(dir, "node");
    const fixed = new Date(1710000000000);
    writeFileSync(binary, Buffer.alloc(5000, 7), { flag: "wx" });
    // An exact-second mtime the restore below can reproduce byte for byte.
    utimesSync(binary, fixed, fixed);
    const before = hostBinarySnapshot(binary);
    // ctime cannot be set back; let the wall clock move so the rewrite's ctime is distinct.
    waitPast(before.ctimeMs);
    const fd = openSync(binary, "r+");
    try {
      writeSync(fd, Buffer.from([8]), 0, 1, 0);
    } finally {
      closeSync(fd);
    }
    utimesSync(binary, fixed, fixed);
    const after = hostBinarySnapshot(binary);
    expect(after.size).toBe(before.size);
    expect(after.mtimeMs).toBe(before.mtimeMs);
    expect(after.ino).toBe(before.ino);
    expect(statFieldChanged(before, after)).toBe("ctimeMs");
  });

  test("red: an INODE-ONLY change is detected by the four-field stat gate", () => {
    const dir = tmp("octx870-inode-");
    const binary = join(dir, "node");
    const replacement = join(dir, "replacement");
    const fixed = new Date(1710000000000);
    writeFileSync(binary, Buffer.alloc(5000, 7), { flag: "wx" });
    utimesSync(binary, fixed, fixed);
    const before = hostBinarySnapshot(binary);
    // A byte-identical copy renamed over the original: same bytes, same size, restored mtime, but
    // a NEW inode (and ctime). The ruling's four-field gate must see it; size+mtime alone cannot.
    writeFileSync(replacement, readFileSync(binary), { flag: "wx" });
    utimesSync(replacement, fixed, fixed);
    renameSync(replacement, binary);
    const after = hostBinarySnapshot(binary);
    expect(after.size).toBe(before.size);
    expect(after.mtimeMs).toBe(before.mtimeMs);
    expect(after.ino).not.toBe(before.ino);
    expect(after.sha).toBe(before.sha);
    expect(hostBinaryStatChanged(before, after)).toBe(true);
    // The control: the old two-field gate would have reported "unchanged" here.
    expect(before.size === after.size && before.mtimeMs === after.mtimeMs).toBe(true);
  });

  // GLOBAL afterEach PROBE, in file order. The preload increments preloadState.afterEachRuns in
  // its own afterEach. The first probe records it during a test; the next test must see it
  // advanced, which can only happen if the preload's global hook actually ran for the previous
  // test. If the hook is absent the count is unchanged and this goes red.
  let afterEachSeenAtProbe = -1;
  test("red when absent: the preload's global afterEach counter is readable", () => {
    afterEachSeenAtProbe = preloadState.afterEachRuns;
    expect(typeof afterEachSeenAtProbe).toBe("number");
    expect(afterEachSeenAtProbe).toBeGreaterThanOrEqual(0);
  });

  test("red when absent: the preload's global afterEach ran after the previous test", () => {
    expect(preloadState.afterEachRuns).toBeGreaterThan(afterEachSeenAtProbe);
  });

  // The counter above cannot, by itself, prove it reads the PRELOAD's instance: a second module
  // instance would register its own afterEach and advance its own copy. The preload pushes each
  // evaluation's state object onto a process-global list, so one entry that IS the imported object
  // is the decisive same-instance measurement.
  test("the imported preloadState is the preload's OWN module instance", () => {
    const instances = (globalThis as any)[Symbol.for("octx.preload-instances")];
    expect(Array.isArray(instances)).toBe(true);
    expect(instances).toHaveLength(1);
    expect(instances[0]).toBe(preloadState);
  });

  test("the predicates refuse an outside target and allow an in-temp one", () => {
    const dir = tmp("octx870-guard-");
    expect(linkTargetProblem(HOST_NODE_REAL, join(dir, "x"))).toMatch(/outside/);
    expect(linkTargetProblem(join(dir, "real"), join(dir, "x"))).toBeNull();
    expect(hardLinkProblem(HOST_NODE_REAL)).toMatch(/outside/);
  });

  // ── the once-per-run baseline (leader ruling, 2026-12-10) ─────────────────────────────────────
  // The gate is the four-field stat tuple on the link and on the resolved file; the sha256 is a
  // backstop computed once per RUN (pid-keyed file), not once per test file. These fixtures are
  // copied files in tmpdir, never links to a host binary.
  test("red: a STAT-ONLY change fails and names the field that changed", () => {
    const dir = tmp("octx870-baseline-stat-");
    const bin = join(dir, "node");
    writeFileSync(bin, Buffer.alloc(5000, 7), { flag: "wx" });
    const baseline = join(dir, "baseline.json");
    const first = loadHostBaseline([bin], baseline);
    expect(first.hashedNow).toBe(true);
    utimesSync(bin, new Date(1710000000000), new Date(1710000000000));
    expect(() => loadHostBaseline([bin], baseline)).toThrow(/mtimeMs changed during the test run/);
  });

  test("red: a SWAPPED LINK fails on the link tuple, even though it points at a similar file", () => {
    const dir = tmp("octx870-baseline-link-");
    const first = join(dir, "node-a");
    const second = join(dir, "node-b");
    const link = join(dir, "node");
    writeFileSync(first, Buffer.alloc(5000, 1), { flag: "wx" });
    writeFileSync(second, Buffer.alloc(5000, 2), { flag: "wx" });
    symlinkSync(first, link);
    const baseline = join(dir, "baseline.json");
    expect(loadHostBaseline([link], baseline).binaries[0]!.link.ino).toBeGreaterThan(0);
    rmSync(link);
    symlinkSync(second, link);
    expect(() => loadHostBaseline([link], baseline)).toThrow(/changed during the test run/);
  });

  test("green: a second load reuses the baseline and does NOT re-hash", () => {
    const dir = tmp("octx870-baseline-reuse-");
    const bin = join(dir, "node");
    writeFileSync(bin, Buffer.alloc(5000, 9), { flag: "wx" });
    const baseline = join(dir, "baseline.json");
    const first = loadHostBaseline([bin], baseline);
    const second = loadHostBaseline([bin], baseline);
    expect(first.hashedNow).toBe(true);
    expect(second.hashedNow).toBe(false);
    expect(second.binaries[0]!.sha).toBe(first.binaries[0]!.sha);
    expect(hostBaselinePath(7, 1710000000)).toBe(join(tmpdir(), "opum-host-baseline-7-1710000000.json"));
  });

  // ── The run-keyed NAME must not move (blocking finding, 2026-12-11) ───────────────────────────
  // Measured this day on Bun 1.4.4: under `bun test --isolate` (how CI runs) the preload re-evaluates
  // per file with a fresh global scope and the same pid, so a process symbol is ABSENT in the next
  // file while process.uptime() is process-wide. The file is the only shared state; a later load
  // must find it by pid, never recompute its name from the clock, or a step would open a missing
  // path and silently re-baseline — the defect itself.
  test("red: a later load whose start second is 10 s off reuses the file and reaches the drift throw", () => {
    const dir = tmp("octx870-baseline-clock-");
    const bin = join(dir, "node");
    writeFileSync(bin, Buffer.alloc(5000, 4), { flag: "wx" });
    const startNow = 1_710_000_000_000;
    const first = resolveHostBaselinePath(4242, startNow, 0, dir);
    writeFileSync(first, JSON.stringify({ pidStartMs: startNow, binaries: [] }), { flag: "wx" });
    // A later load 10 s on: recomputing the name would pick a path that does not exist.
    const later = resolveHostBaselinePath(4242, startNow + 10_000, 0, dir);
    expect(later).toBe(first);
    const message = thrownBy(() =>
      loadHostBaseline([bin], later, { path: null, written: false }, { nowMs: startNow + 10_000, uptimeMs: 0 }),
    );
    expect(message).toContain(later);
    expect(message).toMatch(
      /clock step over 5 s, or a dead run's leftover for a recycled pid: delete .* if no bun test with pid \d+ is running/,
    );
  });

  test("red: a baseline deleted between two loads of one instance is 'vanished', not a re-baseline", () => {
    const dir = tmp("octx870-baseline-vanished-");
    const bin = join(dir, "node");
    writeFileSync(bin, Buffer.alloc(5000, 2), { flag: "wx" });
    const baseline = join(dir, "baseline.json");
    const state: HostBaselineRunState = { path: null, written: false };
    loadHostBaseline([bin], baseline, state);
    rmSync(baseline);
    const message = thrownBy(() => loadHostBaseline([bin], baseline, state));
    expect(message).toContain(baseline);
    expect(message).toMatch(/vanished mid-run/);
  });

  // OCTX-881 (1): a 0-match load is a first load only while the run is young. Under --isolate the
  // preload re-evaluates per file, so by 60 s the baseline the first file wrote must already be
  // found; a 0-match after that means it was deleted mid-run, and re-baselining would hide it.
  test("red: a 0-match load after 60 s is 'vanished mid-run', not a re-baseline (injected uptime)", () => {
    const dir = tmp("octx881-baseline-late-zero-");
    const message = thrownBy(() => resolveHostBaselinePath(4250, 1_710_000_000_000, 60_001, dir));
    expect(message).toContain(dir);
    expect(message).toMatch(/vanished mid-run/);
  });

  test("green control: the same 0-match at exactly 60 s and at 59 s is still a first load", () => {
    const dir = tmp("octx881-baseline-early-zero-");
    // The comparison is a strict `>`: 60 000 ms is not "after 60 s".
    expect(resolveHostBaselinePath(4251, 1_710_000_000_000, 60_000, dir)).toContain("opum-host-baseline-4251-");
    expect(resolveHostBaselinePath(4252, 1_710_000_000_000, 59_000, dir)).toContain("opum-host-baseline-4252-");
  });

  test("green control: a later load after 60 s finds the file this run wrote (the --isolate case)", () => {
    // Under --isolate every per-file load after the first MUST find the baseline. The new rule
    // fires only on a 0-match, so a run longer than 60 s keeps working.
    const dir = tmp("octx881-baseline-late-hit-");
    const first = resolveHostBaselinePath(4253, 1_710_000_000_000, 0, dir);
    writeFileSync(first, JSON.stringify({ pidStartMs: 1_710_000_000_000, binaries: [] }), { flag: "wx" });
    expect(resolveHostBaselinePath(4253, 1_710_000_000_000 + 61_000, 61_000, dir)).toBe(first);
  });

  // OCTX-881 (2): a run-keyed baseline is this user's own file by definition. A regular file
  // wearing the name but owned by someone else is neither used nor deleted. The predicate is
  // tested directly because creating a foreign-owned file needs root.
  test("red: a foreign-owned baseline is named and refused (predicate)", () => {
    const uid = typeof process.getuid === "function" ? process.getuid() : 1000;
    expect(baselineOwnerProblem(uid + 1, uid)).toMatch(new RegExp(`owned by uid ${uid + 1}.*uid ${uid}`));
    expect(baselineOwnerProblem(uid, uid)).toBeNull();
  });

  test("green: where getuid is unavailable (win32) ownership is not checked", () => {
    expect(baselineOwnerProblem(1234, null)).toBeNull();
  });

  test("the baseline readers call the ownership predicate before using or deleting a file", () => {
    // The predicate is proven above; this pins the WIRING, which no unprivileged test can exercise
    // with a real foreign-owned file. A reader that dropped the call would silently accept one.
    const source = readFileSync(join(import.meta.dir, "preload-symlink-guard.ts"), "utf8");
    const start = (name: string) => source.indexOf(`export function ${name}`);
    const end = (name: string) => start(name) + source.slice(start(name)).indexOf("\n}\n");
    for (const name of ["findRunBaseline", "sweepDeadBaselines"]) {
      expect(start(name)).toBeGreaterThan(-1);
      expect(source.slice(start(name), end(name))).toContain("baselineOwnerProblem(info.uid)");
    }
  });

  test("red: a baseline that cannot be written is fatal, not swallowed", () => {
    const dir = tmp("octx870-baseline-unwritable-");
    const bin = join(dir, "node");
    writeFileSync(bin, Buffer.alloc(5000, 5), { flag: "wx" });
    const target = join(dir, "absent-subdir", "b.json");
    const message = thrownBy(() => loadHostBaseline([bin], target));
    expect(message).toContain(target);
    expect(message).toMatch(/could not be written/);
  });

  test("red: two baselines for one pid with starts 10 s apart are refused, not guessed", () => {
    const dir = tmp("octx870-baseline-ambiguous-");
    const startNow = 1_710_000_000_000;
    writeFileSync(
      join(dir, "opum-host-baseline-4243-1710000000.json"),
      JSON.stringify({ pidStartMs: startNow, binaries: [] }),
      {
        flag: "wx",
      },
    );
    writeFileSync(
      join(dir, "opum-host-baseline-4243-1710000010.json"),
      JSON.stringify({ pidStartMs: startNow + 10_000, binaries: [] }),
      { flag: "wx" },
    );
    const message = thrownBy(() => resolveHostBaselinePath(4243, startNow, 0, dir));
    expect(message).toMatch(/refusing to guess/);
  });

  test("green: two baselines for one pid within 5 s are one run's start-second straddle", () => {
    const dir = tmp("octx870-baseline-straddle-");
    const startNow = 1_710_000_000_000;
    const early = join(dir, "opum-host-baseline-4244-1710000000.json");
    const late = join(dir, "opum-host-baseline-4244-1710000001.json");
    writeFileSync(early, JSON.stringify({ pidStartMs: startNow, binaries: [] }), { flag: "wx" });
    writeFileSync(late, JSON.stringify({ pidStartMs: startNow + 900, binaries: [] }), { flag: "wx" });
    const chosen = resolveHostBaselinePath(4244, startNow + 200, 0, dir);
    expect(chosen).toBe(early);
    // Stable for a later load, so the choice cannot flip between files of one run.
    expect(resolveHostBaselinePath(4244, startNow + 200, 0, dir)).toBe(chosen);
  });

  test("green: a later load reuses the file and does not sweep again (the file is the dedupe)", () => {
    const dir = tmp("octx870-baseline-dedupe-");
    const first = resolveHostBaselinePath(4245, 1_710_000_000_000, 0, dir);
    writeFileSync(first, JSON.stringify({ pidStartMs: 1_710_000_000_000, binaries: [] }), { flag: "wx" });
    const dead = join(dir, "opum-host-baseline-4246-0.json");
    writeFileSync(dead, JSON.stringify({ pidStartMs: 0, binaries: [] }), { flag: "wx" });
    expect(resolveHostBaselinePath(4245, 1_710_000_000_000, 0, dir)).toBe(first);
    expect(existsSync(dead)).toBe(true);
  });

  test.skipIf(process.platform === "win32")("red: a symlink wearing this pid's baseline name is refused", () => {
    const dir = tmp("octx870-baseline-link-name-");
    const target = join(dir, "target");
    writeFileSync(target, "{}", { flag: "wx" });
    symlinkSync(target, join(dir, "opum-host-baseline-4247-1710000000.json"));
    const message = thrownBy(() => resolveHostBaselinePath(4247, 1_710_000_000_000, 0, dir));
    expect(message).toMatch(/not a regular file/);
  });

  test("green: a recycled pid's stale baseline is refused, not silently re-baselined", () => {
    const dir = tmp("octx870-baseline-stale-");
    const bin = join(dir, "node");
    writeFileSync(bin, Buffer.alloc(5000, 3), { flag: "wx" });
    const baseline = join(dir, "baseline.json");
    writeFileSync(baseline, JSON.stringify({ pidStartMs: 0, binaries: [] }), { flag: "wx" });
    const message = thrownBy(() => loadHostBaseline([bin], baseline));
    expect(message).toContain(baseline);
    expect(message).toMatch(/clock step over 5 s/);
  });

  // Ruling 9 as built, constraint (1): the sweep removes only regular files matching the run-keyed
  // pattern. A symlink wearing the pattern survives (lstat is never followed), and a name that does
  // not parse is left alone.
  test.skipIf(process.platform === "win32")("red: the sweep never deletes a symlink or an unparsed name", () => {
    const dir = tmp("octx870-sweep-shape-");
    const target = join(dir, "target");
    writeFileSync(target, "x", { flag: "wx" });
    const link = join(dir, "opum-host-baseline-999999-0.json");
    symlinkSync(target, link);
    const legacy = join(dir, "opum-host-baseline-999999.json");
    writeFileSync(legacy, "{}", { flag: "wx" });
    sweepDeadBaselines(join(dir, "keep.json"), dir);
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(existsSync(legacy)).toBe(true);
    expect(existsSync(target)).toBe(true);
  });

  // Ruling 9 as built, constraint (2): liveness is not enough. Our pid is alive, but a file naming
  // it with a start-second that is not this process's belongs to a dead run and goes; the same pid
  // with our own start-second is kept. (On a host without ps the 24 h backstop removes the second-0
  // name, so the assertion holds there too.)
  test("red: a live pid with a different start-second is a dead run, a matching one is kept", () => {
    const dir = tmp("octx870-sweep-start-");
    const startSecond = processStartSecond(Date.now(), process.uptime() * 1000);
    const wrong = join(dir, `opum-host-baseline-${process.pid}-0.json`);
    const right = join(dir, `opum-host-baseline-${process.pid}-${startSecond}.json`);
    writeFileSync(wrong, "{}", { flag: "wx" });
    writeFileSync(right, "{}", { flag: "wx" });
    sweepDeadBaselines(join(dir, "keep.json"), dir);
    expect(existsSync(wrong)).toBe(false);
    expect(existsSync(right)).toBe(true);
  });

  // Ruling 4 (2026-12-11): every missing or unreadable input fails closed and names what it read.
  test("red: a missing binary at the first load is fatal and names it", () => {
    const dir = tmp("octx870-baseline-missing-");
    const missing = join(dir, "node");
    const message = thrownBy(() => loadHostBaseline([missing], join(dir, "baseline.json")));
    expect(message).toContain(missing);
    expect(message).toMatch(/is missing at the first load/);
  });

  test("red: a baseline entry with no current match is fatal and names the path", () => {
    const dir = tmp("octx870-baseline-entry-");
    const bin = join(dir, "node");
    const other = join(dir, "bun");
    writeFileSync(bin, Buffer.alloc(5000, 1), { flag: "wx" });
    const baseline = join(dir, "baseline.json");
    const first = loadHostBaseline([bin], baseline);
    expect(first.hashedNow).toBe(true);
    // Keep the recorded tuple but make it name a binary this load does not carry.
    const parsed = JSON.parse(readFileSync(baseline, "utf8")) as {
      pidStartMs: number;
      binaries: Array<{ whichPath: string }>;
    };
    parsed.binaries[0]!.whichPath = other;
    writeFileSync(baseline, JSON.stringify(parsed));
    const message = thrownBy(() => loadHostBaseline([bin], baseline));
    expect(message).toContain(other);
    expect(message).toMatch(/which is not present in this load/);
  });

  test("red: an unreadable baseline is fatal, not a silent re-baseline", () => {
    const dir = tmp("octx870-baseline-unreadable-");
    const bin = join(dir, "node");
    writeFileSync(bin, Buffer.alloc(5000, 1), { flag: "wx" });
    const baseline = join(dir, "baseline.json");
    writeFileSync(baseline, "{ not json", { flag: "wx" });
    const message = thrownBy(() => loadHostBaseline([bin], baseline));
    expect(message).toContain(baseline);
    expect(message).toMatch(/could not be read as a baseline/);
  });

  // Ruling 7: the ~/.npmrc snapshot uses the same four-field comparison, so a same-size rewrite
  // with the mtime put back still moves ctime and is named.
  test("red: a same-size ~/.npmrc rewrite with the mtime restored moves ctime", () => {
    const dir = tmp("octx870-npmrc-ctime-");
    const npmrc = join(dir, ".npmrc");
    const fixed = new Date(1710000000000);
    writeFileSync(npmrc, "registry=https://registry.npmjs.org/\n", { flag: "wx" });
    utimesSync(npmrc, fixed, fixed);
    const before = fileSnapshot(npmrc);
    waitPast(before.ctimeMs);
    const fd = openSync(npmrc, "r+");
    try {
      writeSync(fd, Buffer.from("X"), 0, 1, 0);
    } finally {
      closeSync(fd);
    }
    utimesSync(npmrc, fixed, fixed);
    const after = fileSnapshot(npmrc);
    expect(after.size).toBe(before.size);
    expect(after.mtimeMs).toBe(before.mtimeMs);
    expect(after.ino).toBe(before.ino);
    expect(fileSnapshotField(before, after)).toBe("ctimeMs");
    expect(fileProblem(before, after)).toMatch(/ctimeMs moved/);
  });
});

// ── The ONE recursive ~/.npm check (a global afterAll), red/green on a fixture dir ─────────────
// The same exported function the preload's afterAll uses. It is given a FIXTURE directory, never
// the real ~/.npm; mtimes are set explicitly so the red and green cases differ in one fact.
describeOnPosix("the preload's recursive ~/.npm check, red/green on a fixture dir", () => {
  test("red: `/usr/bin/find -cnewer <marker>` names a fixture path changed after the marker", () => {
    const dir = tmp("octx870-guard-find-");
    const root = join(dir, ".npm");
    mkdirSync(join(root, "_cacache", "tmp"), { recursive: true });
    const oldFile = join(root, "_cacache", "tmp", "old");
    const newFile = join(root, "_cacache", "tmp", "new");
    const marker = join(dir, "marker");
    // ctime is the comparison point (and cannot be back-dated), so the fixture is ordered by
    // creation: old before the marker, new after it, with the clock allowed to move.
    writeFileSync(oldFile, "old", { flag: "wx" });
    writeFileSync(marker, "", { flag: "wx" });
    waitPast(statSync(marker).ctimeMs);
    writeFileSync(newFile, "new", { flag: "wx" });
    // mtime BEFORE the marker, so only ctime can see the new file: the red goes quiet if this arm
    // ever compares mtime (leader ruling, 2026-12-11).
    const beforeMarker = new Date(statSync(marker).ctimeMs - 60_000);
    utimesSync(newFile, beforeMarker, beforeMarker);
    const problems = npmTreeNewerProblems(root, marker);
    expect(problems.join("\n")).toContain(newFile);
    expect(problems.join("\n")).not.toContain(oldFile);
  });

  test("green: the same check is silent when nothing under the fixture changed after the marker", () => {
    const dir = tmp("octx870-guard-find-");
    const root = join(dir, ".npm");
    mkdirSync(join(root, "_cacache", "tmp"), { recursive: true });
    const file = join(root, "_cacache", "tmp", "file");
    const marker = join(dir, "marker");
    writeFileSync(file, "x", { flag: "wx" });
    writeFileSync(marker, "", { flag: "wx" });
    expect(npmTreeNewerProblems(root, marker)).toEqual([]);
  });

  test("green: an absent fixture root is clean, not an error", () => {
    const dir = tmp("octx870-guard-find-");
    expect(npmTreeNewerProblems(join(dir, ".npm"), join(dir, "marker"))).toEqual([]);
  });

  // ── the CI arm: spawn-free (revised leader ruling, 2026-12-10) ────────────────────────────────
  test("the CI arm is the readdir walk and the local arm is find", () => {
    expect(npmWalker(true)).toBe("readdir");
    expect(npmWalker(false)).toBe("find");
  });

  test("red: the SPAWN-FREE arm names a deep fixture path changed after the marker", () => {
    const dir = tmp("octx870-guard-readdir-");
    const root = join(dir, ".npm");
    mkdirSync(join(root, "_cacache", "index-v5", "aa", "bb"), { recursive: true });
    const oldFile = join(root, "_cacache", "index-v5", "aa", "bb", "old");
    const newFile = join(root, "_cacache", "index-v5", "aa", "bb", "new");
    const marker = join(dir, "marker");
    writeFileSync(oldFile, "old", { flag: "wx" });
    writeFileSync(marker, "", { flag: "wx" });
    waitPast(statSync(marker).ctimeMs);
    writeFileSync(newFile, "new", { flag: "wx" });
    // mtime BEFORE the marker, so only ctime can see the new file: the red goes quiet if this arm
    // ever compares mtime (leader ruling, 2026-12-11).
    const beforeMarker = new Date(statSync(marker).ctimeMs - 60_000);
    utimesSync(newFile, beforeMarker, beforeMarker);
    const problems = npmTreeNewerProblems(root, marker, "readdir");
    expect(problems.join("\n")).toContain(newFile);
    expect(problems.join("\n")).not.toContain(oldFile);
  });

  // Ruling 3 (2026-12-11): a check that cannot run is a failure, not silence. A subdirectory at mode
  // 000 makes find exit non-zero and the readdir walk throw; both must say "could not check".
  test("red: an unreadable subdirectory is a 'could not check' on BOTH arms", () => {
    const dir = tmp("octx870-guard-locked-");
    const root = join(dir, ".npm");
    const locked = join(root, "_cacache", "locked");
    mkdirSync(locked, { recursive: true });
    const marker = join(dir, "marker");
    writeFileSync(marker, "", { flag: "wx" });
    chmodSync(locked, 0o000);
    try {
      expect(npmTreeNewerProblems(root, marker, "find").join("\n")).toMatch(/could not check /);
      expect(npmTreeNewerProblems(root, marker, "readdir").join("\n")).toMatch(/could not check /);
    } finally {
      chmodSync(locked, 0o755);
    }
  });

  test("green: the SPAWN-FREE arm is silent when nothing changed, and on an absent root", () => {
    const dir = tmp("octx870-guard-readdir-");
    const root = join(dir, ".npm");
    mkdirSync(join(root, "_cacache", "tmp"), { recursive: true });
    const file = join(root, "_cacache", "tmp", "file");
    const marker = join(dir, "marker");
    writeFileSync(file, "x", { flag: "wx" });
    writeFileSync(marker, "", { flag: "wx" });
    expect(npmTreeNewerProblems(root, marker, "readdir")).toEqual([]);
    expect(npmTreeNewerProblems(join(dir, "absent"), marker, "readdir")).toEqual([]);
  });

  // The ruling's concrete demand: prove the CI arm spawns NOTHING. The find arm is the positive
  // control in the same invocation, so a patch that failed to install would show as 0 and 0.
  test("green: the CI arm runs no child process; the find arm does", () => {
    const dir = tmp("octx870-guard-spawn-");
    const root = join(dir, ".npm");
    mkdirSync(join(root, "_cacache", "tmp"), { recursive: true });
    const file = join(root, "_cacache", "tmp", "file");
    const marker = join(dir, "marker");
    writeFileSync(file, "x", { flag: "wx" });
    writeFileSync(marker, "", { flag: "wx" });
    const original = Bun.spawnSync;
    let calls = 0;
    (Bun as any).spawnSync = (...args: any[]) => {
      calls += 1;
      return (original as any)(...args);
    };
    try {
      npmTreeNewerProblems(root, marker, "readdir");
      expect(calls).toBe(0);
      npmTreeNewerProblems(root, marker, "find");
      expect(calls).toBe(1);
    } finally {
      (Bun as any).spawnSync = original;
    }
  });
});

// ── The leader's ~/.npm fate ruling (2026-12-10): CI fatal, local warn-only, ~/.npmrc fatal ──────
// Each integration case runs the REAL preload in a child bun process whose HOME is a fresh temp
// dir, so the real ~/.npm and ~/.npmrc are never read or written by these tests.
describeOnPosix("the ~/.npm watch obeys the CI-vs-local ruling", () => {
  test("the ruling predicate reads CI only when it is set to a conventional true value", () => {
    expect(ciMode({})).toBe(false);
    expect(ciMode({ CI: "" })).toBe(false);
    expect(ciMode({ CI: "0" })).toBe(false);
    expect(ciMode({ CI: "false" })).toBe(false);
    expect(ciMode({ CI: "FALSE" })).toBe(false);
    expect(ciMode({ CI: "1" })).toBe(true);
    expect(ciMode({ CI: "true" })).toBe(true);
    // Positive control for the runner's own signal (ruling 5, 2026-12-11): GITHUB_ACTIONS=true is
    // CI even when CI is unset or a local-style false, so a workflow that clears CI cannot make the
    // watch warn-only on a runner.
    expect(ciMode({ GITHUB_ACTIONS: "true" })).toBe(true);
    expect(ciMode({ GITHUB_ACTIONS: "false" })).toBe(false);
    expect(ciMode({ CI: "false", GITHUB_ACTIONS: "true" })).toBe(true);
  });

  test("classifyNpmChanges makes every ~/.npm change fatal under CI and a warning locally", () => {
    const changes = ["/home/u/.npm/_cacache changed", "/home/u/.npm/_logs appeared"];
    expect(classifyNpmChanges(changes, true)).toEqual({ fatal: changes, warnings: [] });
    expect(classifyNpmChanges(changes, false)).toEqual({ fatal: [], warnings: changes });
    expect(classifyNpmChanges([], true)).toEqual({ fatal: [], warnings: [] });
  });

  test("a long warning tail is counted, not dropped silently", () => {
    const changes = Array.from({ length: 25 }, (_, index) => `/home/u/.npm/x${index} (mtime 2026-12-10T00:00:00.000Z)`);
    const text = formatNpmWarnings(changes)!;
    expect(text).toContain("25 change(s)");
    expect(text).toContain(changes[19]!);
    expect(text).not.toContain(changes[20]!);
    expect(text).toContain("and 5 more (not listed)");
    expect(formatNpmWarnings([])).toBeNull();
  });

  const BUN = Bun.which("bun");
  if (BUN === null) throw new Error("bun is not on PATH; the ~/.npm ruling tests need it");
  const BUN_PATH: string = BUN;
  const PRELOAD = join(import.meta.dir, "preload-symlink-guard.ts");

  interface Probe {
    exitCode: number;
    output: string;
    home: string;
  }

  function probeRun(options: {
    ci: boolean;
    name: string;
    body: string;
    setup?: (home: string) => void;
    /** Replaces PATH in the child, so Bun.which resolves the fake binaries in it. */
    path?: string;
    /** Extra child env values (e.g. the fake node path the body appends to). */
    envExtra?: Record<string, string>;
    /** Replaces TMPDIR, so the pid-keyed baseline lands in a directory the test can inspect. */
    tmp?: string;
  }): Probe {
    const dir = tmp(`octx870-ruling-${options.name}-`);
    const home = join(dir, "home");
    mkdirSync(home, { recursive: true });
    options.setup?.(home);
    const fixture = join(dir, "probe.test.ts");
    writeFileSync(
      fixture,
      [
        `import { test } from "bun:test";`,
        `import { appendFileSync, mkdirSync, statSync, writeFileSync } from "node:fs";`,
        `import { join } from "node:path";`,
        `test("probe", () => { const home = process.env.OCTX870_PROBE_HOME!; ${options.body} });`,
        "",
      ].join("\n"),
      { flag: "wx" },
    );
    const env: Record<string, string | undefined> = { ...process.env, HOME: home, OCTX870_PROBE_HOME: home };
    // Both CI signals are pinned explicitly. On an Actions runner the inherited GITHUB_ACTIONS is
    // "true", so a ci:false probe that only deleted CI would still read as CI and the warn-only
    // arm would never run there.
    if (options.ci) {
      env.CI = "true";
      env.GITHUB_ACTIONS = "true";
    } else {
      delete env.CI;
      delete env.GITHUB_ACTIONS;
    }
    if (options.path !== undefined) env.PATH = options.path;
    if (options.tmp !== undefined) env.TMPDIR = options.tmp;
    Object.assign(env, options.envExtra ?? {});
    const result = Bun.spawnSync({ cmd: [BUN_PATH, "test", "--preload", PRELOAD, fixture], cwd: dir, env });
    return { exitCode: result.exitCode ?? -1, output: `${result.stdout.toString()}${result.stderr.toString()}`, home };
  }

  const writeCacheTmp = `mkdirSync(join(home, ".npm", "_cacache", "tmp"), { recursive: true }); writeFileSync(join(home, ".npm", "_cacache", "tmp", "probe"), "x");`;

  test("(a) red: with CI set, a ~/.npm write fails the child run and names the path", () => {
    const probe = probeRun({ name: "ci-npm", ci: true, body: writeCacheTmp });
    expect(probe.exitCode).not.toBe(0);
    expect(probe.output).toContain(join(probe.home, ".npm"));
    expect(probe.output).toContain("appeared during the test run");
    expect(probe.output).not.toContain("octx870 preload WARNING");
    // The CI gate (scripts/ci-preload-fatal.sh, OCTX-879) refuses a retry only on this exact line,
    // anchored at column 0. Asserting the shape here -- in a real child bun on every runner, not
    // only where the gate happens to run -- reddens this suite if bun's "error: " prefix or the
    // sentinel ever moves, instead of leaving the gate silently unable to match.
    expect(probe.output).toMatch(/^error: OCTX870_PRELOAD_FATAL:/m);
  });

  test("(b) warn-only: with CI unset, the same write is a named WARNING and the run stays green", () => {
    const probe = probeRun({ name: "local-npm", ci: false, body: writeCacheTmp });
    expect(probe.exitCode).toBe(0);
    expect(probe.output).toContain("octx870 preload WARNING");
    expect(probe.output).toContain(join(probe.home, ".npm"));
    expect(probe.output).toMatch(/mtime \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z/);
  });

  // Ruling 3 (2026-12-11): with CI unset the ~/.npm arm is warn-only, but a check that COULD NOT RUN
  // is fatal everywhere. find exits non-zero on a directory it cannot read, so the child afterAll
  // must fail with "could not check" rather than pass silently over the locked tree.
  test("red: a locked ~/.npm subdirectory fails a ci:false child with 'could not check'", () => {
    const probe = probeRun({
      name: "locked-find",
      ci: false,
      body: "void home;",
      setup: (home) => {
        const locked = join(home, ".npm", "_cacache", "locked");
        mkdirSync(locked, { recursive: true });
        chmodSync(locked, 0o000);
      },
    });
    try {
      expect(probe.exitCode).not.toBe(0);
      expect(probe.output).toContain("could not check");
    } finally {
      // The test's own cleanup cannot descend a 000 directory; restore it first.
      chmodSync(join(probe.home, ".npm", "_cacache", "locked"), 0o755);
    }
  });

  test("(c) red everywhere: a ~/.npmrc write fails the child run with CI set and without", () => {
    const body = `writeFileSync(join(home, ".npmrc"), "registry=https://registry.npmjs.org/\\n");`;
    for (const ci of [true, false]) {
      const probe = probeRun({ name: `npmrc-${ci ? "ci" : "local"}`, ci, body });
      expect(probe.exitCode).not.toBe(0);
      expect(probe.output).toContain(join(probe.home, ".npmrc"));
      expect(probe.output).toContain("appeared during the test run");
      expect(probe.output).not.toContain("octx870 preload WARNING");
    }
  });

  // Ruling 3b (2026-12-11): the production path, end to end. PATH resolves node and bun to COPIED
  // fake executables in a temp bin (never a symlink or hard link to a host binary -- the 2026-12-10
  // incident), the test body appends one byte to the fake node, and the global afterEach must fail
  // the child with the four-field gate's own size message.
  test("red: a child that appends a byte to the watched node fails naming the size change", () => {
    const dir = tmp("octx870-probe-size-");
    const bin = join(dir, "bin");
    mkdirSync(bin);
    const template = join(dir, "fake-binary-template");
    writeFileSync(template, Buffer.alloc(5000, 42), { flag: "wx" });
    for (const name of ["node", "bun"]) {
      const target = join(bin, name);
      copyFileSync(template, target);
      chmodSync(target, 0o755);
    }
    const fakeNode = join(bin, "node");
    const fakeBun = join(bin, "bun");
    const probe = probeRun({
      name: "size-change",
      ci: true,
      path: bin,
      envExtra: { OCTX870_FAKE_NODE: fakeNode },
      body: `appendFileSync(process.env.OCTX870_FAKE_NODE!, "x");`,
    });
    expect(probe.exitCode).not.toBe(0);
    expect(probe.output).toContain(`${fakeNode}'s size changed`);
    expect(probe.output).not.toContain(fakeBun);
  });

  // Ruling 4: the production call site, where Bun.which returning null must fail closed by name
  // rather than silently dropping the binary from the watch list.
  test("red: a missing node at the first load fails the child run and names it", () => {
    const dir = tmp("octx870-probe-missing-node-");
    const bin = join(dir, "bin");
    mkdirSync(bin);
    const template = join(dir, "fake-binary-template");
    writeFileSync(template, Buffer.alloc(5000, 7), { flag: "wx" });
    const fakeBun = join(bin, "bun");
    copyFileSync(template, fakeBun);
    chmodSync(fakeBun, 0o755);
    const probe = probeRun({ name: "missing-node", ci: true, path: bin, body: "void home;" });
    expect(probe.exitCode).not.toBe(0);
    expect(probe.output).toContain("node is not on PATH at the first load");
  });

  // Ruling 9 (2026-12-11), as built. Bun 1.3.14's test runner fires no exit/beforeExit handler and
  // never calls JS process.exit (measured), so a run cannot delete its own baseline; instead the
  // filename carries a run key (pid + start second) and the next run's first load sweeps files
  // belonging to dead pids. This asserts both halves: the first run leaves its file, the second
  // run's load removes it and leaves only its own.
  test("green: a later run sweeps a dead run's baseline file", () => {
    const dir = tmp("octx870-probe-baseline-sweep-");
    const tmpDir = join(dir, "tmpdir");
    mkdirSync(tmpDir);
    const first = probeRun({ name: "baseline-first", ci: true, tmp: tmpDir, body: "void home;" });
    expect(first.exitCode).toBe(0);
    const afterFirst = readdirSync(tmpDir).filter((name) => name.startsWith("opum-host-baseline-"));
    expect(afterFirst).toHaveLength(1);
    const second = probeRun({ name: "baseline-second", ci: true, tmp: tmpDir, body: "void home;" });
    expect(second.exitCode).toBe(0);
    const afterSecond = readdirSync(tmpDir).filter((name) => name.startsWith("opum-host-baseline-"));
    // The dead run's file is gone; the second run wrote its own below.
    expect(afterSecond).toHaveLength(1);
    expect(afterSecond[0]).not.toBe(afterFirst[0]);
  });

  test("green: a clean child run passes with CI set and without, and prints no warning", () => {
    for (const ci of [true, false]) {
      const probe = probeRun({ name: `clean-${ci ? "ci" : "local"}`, ci, body: "void home;" });
      expect(probe.exitCode).toBe(0);
      expect(probe.output).not.toContain("octx870 preload WARNING");
    }
  });

  // A write DEEP inside _cacache changes no watched stat (only the deep directory's mtime), so the
  // per-test arm cannot see it: these two prove the one recursive check still runs and is classified.
  const deepSetup = (home: string) =>
    mkdirSync(join(home, ".npm", "_cacache", "index-v5", "aa", "bb"), { recursive: true });
  const deepBody = `writeFileSync(join(home, ".npm", "_cacache", "index-v5", "aa", "bb", "deep"), "x");`;

  test("(b) warn-only: a deep ~/.npm write the stats cannot see is still named, with its mtime", () => {
    const probe = probeRun({ name: "local-deep", ci: false, setup: deepSetup, body: deepBody });
    expect(probe.exitCode).toBe(0);
    expect(probe.output).toContain("octx870 preload WARNING");
    expect(probe.output).toContain(join(probe.home, ".npm", "_cacache", "index-v5", "aa", "bb", "deep"));
    expect(probe.output).toMatch(/mtime \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z/);
  });

  test("(a) red: the same deep write fails the child run with CI set", () => {
    const probe = probeRun({ name: "ci-deep", ci: true, setup: deepSetup, body: deepBody });
    expect(probe.exitCode).not.toBe(0);
    expect(probe.output).toContain(join(probe.home, ".npm", "_cacache", "index-v5", "aa", "bb", "deep"));
    expect(probe.output).not.toContain("octx870 preload WARNING");
  });
});
