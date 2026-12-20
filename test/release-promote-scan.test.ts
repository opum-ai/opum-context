import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import {
  ALIAS_JOB_ENV,
  ALIAS_WRITE_NAME,
  ALIAS_WRITE_RUN,
  committedNpmrcPaths,
  INSTALL_NAME,
  npmRegistryProblems,
  PROMOTE_BIND_NAME,
  PROMOTE_JOB_ENV,
  PROMOTE_NOTICE_NAME,
  PROMOTE_WRITE_NAME,
  PROMOTE_WRITE_RUN,
  REFUSAL_NAME_PROMOTE,
  REFUSAL_RUN_ALIAS,
  REFUSAL_RUN_PROMOTE,
  releasePromoteProblems,
  TOKEN_NAME,
  tokenHelperScriptProblems,
} from "./release-promote-scan";

/**
 * OCTX-865's structural guard list (AC3, AC4): the real .github/workflows/release-promote.yml
 * scans clean, and EVERY rule has a red mutation of the real workflow text whose reported problem
 * is asserted. The positive control (the real file, zero problems) runs beside them, so a scanner
 * that silently stopped reading the file would fail the green test.
 */

const ROOT = join(import.meta.dir, "..");
const WORKFLOW_PATH = join(ROOT, ".github", "workflows", "release-promote.yml");
const source = () => readFileSync(WORKFLOW_PATH, "utf8");
const JOB_ORDER = ["gate", "plan", "promote", "alias"];

function jobRange(text: string, job: string): [number, number] {
  const marker = `\n  ${job}:\n`;
  const at = text.indexOf(marker);
  if (at < 0) throw new Error(`job ${job} not found`);
  const start = at + 1;
  let next = text.length;
  for (const other of JOB_ORDER) {
    if (other === job) continue;
    const otherAt = text.indexOf(`\n  ${other}:\n`, start + 1);
    if (otherAt !== -1 && otherAt + 1 > start && otherAt + 1 < next) next = otherAt + 1;
  }
  return [start, next];
}

function inJob(text: string, job: string, change: (region: string) => string): string {
  const [start, end] = jobRange(text, job);
  const region = text.slice(start, end);
  const changed = change(region);
  if (changed === region) throw new Error(`mutation in job ${job} did not change the text`);
  return text.slice(0, start) + changed + text.slice(end);
}

function inStep(text: string, job: string, stepName: string, change: (region: string) => string): string {
  return inJob(text, job, (region) => {
    const marker = `      - name: ${stepName}\n`;
    const at = region.indexOf(marker);
    if (at < 0) throw new Error(`step ${stepName} not found in job ${job}`);
    const next = region.indexOf("\n      - ", at + marker.length);
    const stop = next === -1 ? region.length : next + 1;
    const stepRegion = region.slice(at, stop);
    const changed = change(stepRegion);
    if (changed === stepRegion) throw new Error(`mutation in step ${stepName} did not change the text`);
    return region.slice(0, at) + changed + region.slice(stop);
  });
}

const replaceInJob = (job: string, from: string, to: string, all = false) =>
  inJob(source(), job, (region) => {
    if (!region.includes(from)) throw new Error(`text not found in ${job}: ${from}`);
    return all ? region.replaceAll(from, to) : region.replace(from, to);
  });

const replaceInStep = (job: string, stepName: string, from: string, to: string, all = false) =>
  inStep(source(), job, stepName, (region) => {
    if (!region.includes(from)) throw new Error(`text not found in ${job}/${stepName}: ${from}`);
    return all ? region.replaceAll(from, to) : region.replace(from, to);
  });

const replaceWhole = (from: string, to: string) => {
  const text = source();
  if (!text.includes(from)) throw new Error(`text not found in workflow: ${from}`);
  return text.replace(from, to);
};

describe("release-promote.yml scans clean and every AC3/AC4 guard has a red mutation", () => {
  test("positive control: the real workflow yields zero problems, and the pins are enforced on real text", () => {
    const problems = releasePromoteProblems(source());
    expect(problems, problems.join("\n")).toEqual([]);
    // Semantic floor on the byte-pinned refusal: it re-checks inputs.phase and every gate output
    // on this route before refusing non-zero (build requirement (2), AC0).
    for (const needle of [
      "PHASE",
      "CANDIDATE_RUN_ID",
      "SHA",
      "RELEASE_SHA",
      "VERSION",
      "LAUNCHER_VERSION",
      "ALIAS_INTEGRITY",
      "LAUNCHER_INTEGRITY",
      "exit 1",
      "OCTX-867",
    ]) {
      expect(REFUSAL_RUN_PROMOTE, needle).toContain(needle);
      expect(REFUSAL_RUN_ALIAS, needle).toContain(needle);
    }
    // AC4: the token step refuses BASH_ENV, ENV and NODE_OPTIONS at runtime; AC4 checks .npmrc and
    // the setup-node-only userconfig/globalconfig; both registry flags are on every npm call.
    expect(PROMOTE_WRITE_RUN).toContain("test ! -e .npmrc");
    expect(PROMOTE_WRITE_RUN).toContain('BA*_ENV|E""NV|NODE*_OPTIONS');
    expect(PROMOTE_WRITE_RUN).toContain("NPM_CONFIG_USERCONFIG");
    expect(PROMOTE_WRITE_RUN).toContain("globalconfig");
    expect(PROMOTE_WRITE_RUN).toContain("--registry=https://registry.npmjs.org/");
    expect(PROMOTE_WRITE_RUN).toContain("--@opum-ai:registry=https://registry.npmjs.org/");
    expect(ALIAS_WRITE_RUN).toContain("test ! -e .npmrc");
    expect(ALIAS_WRITE_RUN).toContain("ALIAS_INTEGRITY");
    expect(ALIAS_WRITE_RUN).toContain("does not resolve for a consumer");
    expect(npmRegistryProblems("unit", PROMOTE_WRITE_RUN)).toEqual([]);
    expect(npmRegistryProblems("unit", ALIAS_WRITE_RUN)).toEqual([]);
    // The exact env maps the scanner enforces are the ones the real jobs carry.
    const doc = Bun.YAML.parse(source()) as any;
    expect(Object.keys(doc.jobs.promote.env).sort()).toEqual(Object.keys(PROMOTE_JOB_ENV).sort());
    expect(Object.keys(doc.jobs.alias.env).sort()).toEqual(Object.keys(ALIAS_JOB_ENV).sort());
    expect(doc.jobs.promote.steps.map((step: any) => step.name ?? step.uses)).toHaveLength(8);
    expect(doc.jobs.alias.steps.map((step: any) => step.name ?? step.uses)).toHaveLength(8);
  });

  test("each guard refuses a minimal mutation of the real workflow text", () => {
    const cases: Array<[string, string, RegExp]> = [
      // ── runs-on exact pinned label ───────────────────────────────────────────────────────────
      [
        "runs-on: a custom label on the credential job",
        replaceInJob("promote", "    runs-on: ubuntu-latest\n", "    runs-on: ubuntu-24.04\n"),
        /job promote runs-on is "ubuntu-24\.04", not exactly "ubuntu-latest"/,
      ],
      [
        "runs-on: a label array / expression",
        replaceInJob("plan", "    runs-on: ubuntu-latest\n", "    runs-on: [self-hosted, linux]\n"),
        /job plan runs-on is .*not exactly "ubuntu-latest"/,
      ],
      // ── credential job has no container, services or outputs ────────────────────────────────
      [
        "credential job container",
        replaceInJob("promote", "    timeout-minutes: 30\n", "    timeout-minutes: 30\n    container: node:24\n"),
        /promote credential job carries container/,
      ],
      [
        "credential job services",
        replaceInJob(
          "alias",
          "    timeout-minutes: 30\n",
          "    timeout-minutes: 30\n    services:\n      redis:\n        image: redis\n",
        ),
        /alias credential job carries services/,
      ],
      [
        "credential job outputs",
        replaceInJob("promote", "    timeout-minutes: 30\n", "    timeout-minutes: 30\n    outputs:\n      leak: x\n"),
        /promote credential job carries outputs/,
      ],
      // ── forbidden names at workflow, job and step level ────────────────────────────────────
      [
        "workflow-level env",
        replaceWhole("\njobs:\n", "\nenv:\n  FOO: bar\njobs:\n"),
        /workflow has a workflow-level env/,
      ],
      [
        "workflow-level defaults",
        replaceWhole("\njobs:\n", "\ndefaults:\n  run:\n    shell: bash\njobs:\n"),
        /workflow has a workflow-level defaults/,
      ],
      [
        "workflow-level BASH_ENV name",
        replaceWhole("\njobs:\n", "\nenv:\n  BASH_ENV: /tmp/hook.sh\njobs:\n"),
        /workflow-level env names BASH_ENV/,
      ],
      [
        "job-level NODE_OPTIONS name",
        replaceInJob(
          "plan",
          "    runs-on: ubuntu-latest\n",
          "    runs-on: ubuntu-latest\n    env:\n      NODE_OPTIONS: --require /tmp/x.js\n",
        ),
        /job plan env names NODE_OPTIONS/,
      ],
      [
        "step-level GITHUB_ENV name",
        replaceInJob(
          "plan",
          "          RELEASE_SHA: ${{ needs.gate.outputs.release_sha }}\n",
          "          RELEASE_SHA: ${{ needs.gate.outputs.release_sha }}\n          GITHUB_ENV: /tmp/env\n",
        ),
        /job plan step 1 env names GITHUB_ENV/,
      ],
      [
        "step-level GITHUB_PATH name",
        replaceInStep(
          "promote",
          PROMOTE_WRITE_NAME,
          "\n          restore_lines() {\n",
          "\n          GITHUB_PATH=/tmp/path\n          restore_lines() {\n",
        ),
        /GITHUB_PATH appears in the workflow text/,
      ],
      [
        "NODE_OPTIONS in a run text",
        replaceInStep(
          "promote",
          PROMOTE_NOTICE_NAME,
          "\n          set -euo pipefail\n",
          "\n          NODE_OPTIONS=--inspect\n          set -euo pipefail\n",
        ),
        /NODE_OPTIONS appears in the workflow text/,
      ],
      [
        'BASH_ENV spelled with quotes (BASH_"ENV")',
        replaceWhole("\njobs:\n", '\nenv:\n  X: BASH_"ENV"\njobs:\n'),
        /BASH_ENV appears in the workflow once quotes are removed/,
      ],
      // ── exact env-key allowlists ────────────────────────────────────────────────────────────
      [
        "credential job env extra key",
        replaceInJob(
          "promote",
          "      PLATFORM_INTEGRITIES: ${{ needs.plan.outputs.platform_integrities }}\n",
          "      PLATFORM_INTEGRITIES: ${{ needs.plan.outputs.platform_integrities }}\n      EXTRA: x\n",
        ),
        /promote credential job env keys are not exactly/,
      ],
      [
        "credential job env missing key",
        replaceInJob("alias", "      VERSION: ${{ needs.gate.outputs.version }}\n", ""),
        /alias credential job env keys are not exactly/,
      ],
      [
        "credential job env changed value",
        replaceInJob(
          "promote",
          "      VERSION: ${{ needs.gate.outputs.version }}\n",
          "      VERSION: ${{ inputs.version }}\n",
        ),
        /promote credential job env keys are not exactly/,
      ],
      [
        "token step env extra key",
        replaceInStep(
          "promote",
          TOKEN_NAME,
          "        env:\n          NODE_AUTH_TOKEN: ${{ secrets.NPM_STAGE_TOKEN }}\n",
          "        env:\n          NODE_AUTH_TOKEN: ${{ secrets.NPM_STAGE_TOKEN }}\n          EXTRA: x\n",
        ),
        /step 5 env is not exactly|token env is not exactly/,
      ],
      [
        "token step env missing the token",
        replaceInStep(
          "promote",
          TOKEN_NAME,
          "          NODE_AUTH_TOKEN: ${{ secrets.NPM_STAGE_TOKEN }}\n",
          "          OTHER_TOKEN: x\n",
        ),
        /step 5 env is not exactly|token env is not exactly|not exactly \{NODE_AUTH_TOKEN\}/,
      ],
      [
        "token step env names another secret",
        replaceInStep(
          "promote",
          TOKEN_NAME,
          "          NODE_AUTH_TOKEN: ${{ secrets.NPM_STAGE_TOKEN }}\n",
          "          NODE_AUTH_TOKEN: ${{ secrets.GITHUB_TOKEN }}\n",
        ),
        /reads .*secrets\.GITHUB_TOKEN|step 5 env is not exactly/,
      ],
      // ── no working-directory in the credential job ─────────────────────────────────────────
      [
        "credential job working-directory",
        replaceInStep(
          "promote",
          INSTALL_NAME,
          "        shell: bash\n",
          "        shell: bash\n        working-directory: .\n",
        ),
        /sets a working-directory/,
      ],
      // ── exact uses allowlist, first-party and SHA-pinned ──────────────────────────────────
      [
        "credential job uses checkout",
        replaceInStep(
          "promote",
          PROMOTE_BIND_NAME,
          `      - name: ${PROMOTE_BIND_NAME}\n`,
          `      - uses: actions/checkout@d23441a48e516b6c34aea4fa41551a30e30af803\n      - name: ${PROMOTE_BIND_NAME}\n`,
        ),
        /runs a checkout|outside its exact uses allowlist|not exactly 8 steps/,
      ],
      [
        "credential job uses a third-party action",
        replaceInJob(
          "alias",
          "actions/download-artifact@d3f86a106a0bac45b974a628896c90dbdf5c8093",
          "attacker/action@0123456789abcdef0123456789abcdef01234567",
        ),
        /non-first-party action|outside its exact uses allowlist/,
      ],
      [
        "credential job uses an unpinned action",
        replaceInJob("promote", "actions/setup-node@a0853c24544627f65ddf259abe73b1d18a591444", "actions/setup-node@v5"),
        /not pinned to a 40-hex SHA|is .*not "actions\/setup-node@/,
      ],
      // ── token steps' run text pinned ───────────────────────────────────────────────────────
      [
        "token write step softened with || true",
        replaceInJob(
          "promote",
          'npm stage publish "$tarball" --provenance --access public --ignore-scripts --tag latest --registry=https://registry.npmjs.org/ --@opum-ai:registry=https://registry.npmjs.org/',
          'npm stage publish "$tarball" --provenance --access public --ignore-scripts --tag latest --registry=https://registry.npmjs.org/ --@opum-ai:registry=https://registry.npmjs.org/ || true',
        ),
        /step 6 run text is not byte for byte/,
      ],
      [
        "token write step drops --provenance",
        replaceInJob(
          "alias",
          'npm stage publish "$tarball" --provenance --access public --ignore-scripts --tag latest --registry=https://registry.npmjs.org/ --@opum-ai:registry=https://registry.npmjs.org/',
          'npm stage publish "$tarball" --access public --ignore-scripts --tag latest --registry=https://registry.npmjs.org/ --@opum-ai:registry=https://registry.npmjs.org/',
        ),
        /step 6 run text is not byte for byte/,
      ],
      // ── every npm call carries both explicit registry flags ────────────────────────────────
      [
        "promote dist-tag add drops the scoped registry flag",
        replaceInJob(
          "promote",
          'npm dist-tag add "${name}@${VERSION}" latest --registry=https://registry.npmjs.org/ --@opum-ai:registry=https://registry.npmjs.org/',
          'npm dist-tag add "${name}@${VERSION}" latest --registry=https://registry.npmjs.org/',
        ),
        /lacks --@opum-ai:registry=https:\/\/registry\.npmjs\.org\//,
      ],
      [
        "alias npm view drops the registry flag",
        replaceInJob(
          "alias",
          'npm view "@opum-ai/context@${VERSION}" version --registry=https://registry.npmjs.org/ --@opum-ai:registry=https://registry.npmjs.org/',
          'npm view "@opum-ai/context@${VERSION}" version --@opum-ai:registry=https://registry.npmjs.org/',
        ),
        /lacks --registry=https:\/\/registry\.npmjs\.org\//,
      ],
      // ── helper scripts in a token step run with env -u NODE_AUTH_TOKEN ─────────────────────
      [
        "helper script in a token step without env -u NODE_AUTH_TOKEN",
        replaceInStep(
          "promote",
          PROMOTE_WRITE_NAME,
          "\n          restore_lines() {\n",
          "\n          node -e 'console.log(1)'\n          restore_lines() {\n",
        ),
        /helper script without env -u NODE_AUTH_TOKEN|invokes a runtime outside the pinned prelude/,
      ],
      [
        "repository script named in a credential step",
        replaceInStep(
          "promote",
          PROMOTE_WRITE_NAME,
          "\n          restore_lines() {\n",
          "\n          /usr/bin/env -u NODE_AUTH_TOKEN node scripts/release-promote-plan.mjs\n          restore_lines() {\n",
        ),
        /names repository code|invokes a runtime/,
      ],
      // ── secrets regexes case-insensitive ────────────────────────────────────────────────────
      [
        "plan reads a secret written with mixed case",
        replaceInJob(
          "plan",
          "          GH_TOKEN: ${{ github.token }}\n",
          "          GH_TOKEN: ${{ SeCrEtS.NPM_STAGE_TOKEN }}\n",
        ),
        /plan job reads a secret|plan job names an npm token variable/,
      ],
      // ── continue-on-error refused ──────────────────────────────────────────────────────────
      [
        "job-level continue-on-error",
        replaceInJob("promote", "    timeout-minutes: 30\n", "    timeout-minutes: 30\n    continue-on-error: true\n"),
        /promote credential job carries continue-on-error|job promote has continue-on-error/,
      ],
      [
        "step-level continue-on-error",
        replaceInStep(
          "promote",
          INSTALL_NAME,
          "        shell: bash\n",
          "        shell: bash\n        continue-on-error: true\n",
        ),
        /step .* has continue-on-error/,
      ],
      // ── AC4: .npmrc and setup-node userconfig/globalconfig ────────────────────────────────
      [
        "token step loses the .npmrc refusal",
        replaceInStep("promote", TOKEN_NAME, "test ! -e .npmrc && test ! -L .npmrc", "true"),
        /does not carry the \.npmrc refusal|step 5 run text is not byte for byte/,
      ],
      [
        "token step loses the userconfig check",
        replaceInStep(
          "promote",
          TOKEN_NAME,
          '[ "${NPM_CONFIG_USERCONFIG:-}" = "$RUNNER_TEMP/.npmrc" ] || { echo "::error::the npm userconfig is not setup-node\'s file; refusing. Nothing was staged."; exit 1; }',
          ":",
        ),
        /does not check the npm userconfig|step 5 run text is not byte for byte/,
      ],
      [
        "token step loses the globalconfig check",
        replaceInStep("promote", TOKEN_NAME, "globalconfig", "gconf", true),
        /does not check the npm globalconfig|step 5 run text is not byte for byte/,
      ],
      // ── AC0 / phase guards / concurrency / permissions / environment ───────────────────────
      [
        "promote phase job if uses always()",
        replaceInJob(
          "promote",
          "    if: inputs.phase == 'promote'\n",
          "    if: always() && inputs.phase == 'promote'\n",
        ),
        /disallowed status function always\(\)|not exactly "inputs\.phase == 'promote'"/,
      ],
      [
        "alias phase job if uses !cancelled()",
        replaceInJob(
          "alias",
          "    if: inputs.phase == 'alias'\n",
          "    if: \"!cancelled() && inputs.phase == 'alias'\"\n",
        ),
        /disallowed status function|not exactly/,
      ],
      [
        "plan step if uses failure()",
        replaceInStep(
          "plan",
          "Prove the checked-out commit is the candidate sha S and equals the release head M",
          "        shell: bash\n",
          "        shell: bash\n        if: failure()\n",
        ),
        /disallowed status function failure\(\)|unexpected if|step .* keys/,
      ],
      [
        "credential job concurrency can cancel",
        replaceInJob("promote", "      cancel-in-progress: false\n", "      cancel-in-progress: true\n"),
        /concurrency is not exactly group release-promote-credential, cancel-in-progress false/,
      ],
      [
        "credential job permissions widen",
        replaceInJob(
          "promote",
          "    permissions:\n      contents: read\n      actions: read\n      id-token: write\n",
          "    permissions:\n      contents: write\n      actions: read\n      id-token: write\n",
        ),
        /permissions are not exactly contents: read, actions: read and id-token: write/,
      ],
      [
        "credential job leaves npm-release",
        replaceInJob("promote", "    environment: npm-release\n", "    environment: other\n"),
        /not in the npm-release environment/,
      ],
      [
        "credential job names github.token",
        replaceInStep(
          "promote",
          PROMOTE_NOTICE_NAME,
          "\n          set -euo pipefail\n",
          "\n          GH=${{ github.token }}\n          set -euo pipefail\n",
        ),
        /reads github\.token|step 7 env is not exactly|step 7 run text is not byte for byte/,
      ],
      // ── plan stays credential-free ──────────────────────────────────────────────────────────
      [
        "plan gets an environment",
        replaceInJob("plan", "    timeout-minutes: 20\n", "    timeout-minutes: 20\n    environment: npm-release\n"),
        /plan job carries environment|plan job keys are not exactly/,
      ],
      [
        "plan permissions widen to write",
        replaceInJob(
          "plan",
          "    permissions:\n      contents: read\n      actions: read\n",
          "    permissions:\n      contents: read\n      actions: write\n",
        ),
        /plan job permissions are not exactly/,
      ],
      [
        "plan gains id-token",
        replaceInJob(
          "plan",
          "    permissions:\n      contents: read\n      actions: read\n",
          "    permissions:\n      contents: read\n      actions: read\n      id-token: write\n",
        ),
        /plan job permissions are not exactly|plan job names id-token/,
      ],
      // ── AC2: nothing is ever unpublished, no automatic restore ────────────────────────────
      [
        "workflow runs npm unpublish",
        replaceInStep(
          "promote",
          PROMOTE_WRITE_NAME,
          "\n          restore_lines() {\n",
          '\n          npm unpublish "@opum-ai/lore@${VERSION}" --force\n          restore_lines() {\n',
        ),
        /runs npm unpublish|nothing is ever unpublished/,
      ],
      [
        "workflow runs an automatic dist-tag restore",
        replaceInStep(
          "promote",
          PROMOTE_WRITE_NAME,
          "\n          restore_lines() {\n",
          '\n          npm dist-tag add "@opum-ai/lore@0.6.0" latest --registry=https://registry.npmjs.org/ --@opum-ai:registry=https://registry.npmjs.org/\n          restore_lines() {\n',
        ),
        /executed dist-tag move\/restore outside the pinned forward move/,
      ],
      [
        "alias runs a dist-tag move",
        replaceInStep(
          "alias",
          ALIAS_WRITE_NAME,
          "\n          restore_lines() {\n",
          '\n          npm dist-tag add "@opum-ai/lore@${VERSION}" latest --registry=https://registry.npmjs.org/ --@opum-ai:registry=https://registry.npmjs.org/\n          restore_lines() {\n',
        ),
        /executed dist-tag move\/restore outside the pinned forward move|in the alias job/,
      ],
      // ── AC1 / consumer read: scanner-level semantic floor mutations ─────────────────────────
      [
        "alias step drops the alias_integrity binding",
        replaceInStep("alias", ALIAS_WRITE_NAME, '[ "$got" = "${ALIAS_INTEGRITY:-}" ]', "true"),
        /step 6 run text is not byte for byte/,
      ],
      [
        "alias step drops the consumer-side resolution refusal",
        replaceInStep("alias", ALIAS_WRITE_NAME, "does not resolve for a consumer", "was read"),
        /step 6 run text is not byte for byte/,
      ],
    ];
    // AC0 red mutation: moving the refusal off index 0 is refused by the workflow scanner.
    const moved = inJob(source(), "promote", (region) => {
      const first = region.indexOf(`      - name: ${REFUSAL_NAME_PROMOTE}\n`);
      const second = region.indexOf("      - uses: actions/download-artifact@");
      const third = region.indexOf("\n      - uses: actions/setup-node@", second);
      if (first < 0 || second < 0 || third < 0 || second < first) throw new Error("could not locate promote steps 0/1");
      const block0 = region.slice(first, second);
      const block1 = region.slice(second, third + 1);
      return region.slice(0, first) + block1 + block0 + region.slice(third + 1);
    });
    for (const [label, mutated, expected] of cases) {
      expect(mutated, `${label} did not change the workflow`).not.toBe(source());
      const problems = releasePromoteProblems(mutated);
      expect(problems.length, `${label} reported no problem`).toBeGreaterThan(0);
      expect(problems.join("\n"), label).toMatch(expected);
    }
    // AC0 red mutation: moving the refusal off index 0 is refused by the workflow scanner.
    expect(releasePromoteProblems(moved).join("\n")).toMatch(/refusal is not step 0|step 0 .* not exactly/);
  }, 60_000);

  test("each guard check is itself a real check (mutate the CHECK): helper-script, registry and .npmrc predicates", () => {
    // Token helper scripts: bare and quoted spellings refuse; the pinned env -u wrapper passes.
    expect(tokenHelperScriptProblems("unit", "node -e '1'")).toHaveLength(1);
    expect(tokenHelperScriptProblems("unit", "jq . < x")).toHaveLength(1);
    expect(tokenHelperScriptProblems("unit", "/usr/bin/env -u NODE_AUTH_TOKEN node -e '1'")).toEqual([]);
    expect(tokenHelperScriptProblems("unit", "/usr/bin/env -u NODE_AUTH_TOKEN jq .")).toEqual([]);
    expect(tokenHelperScriptProblems("unit", "node scripts/x.mjs")).not.toEqual([]);
    // The comment line is not a helper script call.
    expect(tokenHelperScriptProblems("unit", "# node -e '1'")).toEqual([]);
    // Every npm command needs both flags; the restore printf line is a printed command, not one.
    expect(
      npmRegistryProblems(
        "unit",
        "npm view @opum-ai/lore latest --registry=https://registry.npmjs.org/ --@opum-ai:registry=https://registry.npmjs.org/",
      ),
    ).toEqual([]);
    expect(
      npmRegistryProblems("unit", "npm view @opum-ai/lore latest --registry=https://registry.npmjs.org/"),
    ).toHaveLength(1);
    expect(npmRegistryProblems("unit", "printf 'npm dist-tag add x latest'")).toEqual([]);
    // Committed .npmrc anywhere: case-folded segment match, real repository tracked paths are clean.
    expect(committedNpmrcPaths([".npmrc", "sub/.npmrc", "ok.txt", ".NPMRC"])).toEqual([
      ".npmrc",
      "sub/.npmrc",
      ".NPMRC",
    ]);
    expect(committedNpmrcPaths(["docs/readme.md", "src/npmrc.ts"])).toEqual([]);
    const result = spawnSync("git", ["ls-files", "-z"], { cwd: ROOT, encoding: "utf8" });
    expect(result.status, result.stderr).toBe(0);
    const tracked = result.stdout.split("\0").filter((entry) => entry !== "");
    // Positive control: the sweep must have read a real tree, not zero files.
    expect(tracked.length).toBeGreaterThan(100);
    expect(committedNpmrcPaths(tracked)).toEqual([]);
  });
});
