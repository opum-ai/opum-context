import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import {
  ALIAS_JOB_ENV,
  ALIAS_WRITE_NAME,
  ALIAS_WRITE_RUN,
  committedNpmrcPaths,
  FINALIZE_DOWNLOAD_NAME,
  FINALIZE_G3_ENV,
  FINALIZE_G3_NAME,
  FINALIZE_G3_RUN,
  FINALIZE_JOB_KEYS,
  FINALIZE_LATEST_NAME,
  FINALIZE_NOTICE_NAME,
  FINALIZE_PEEL_NAME,
  FINALIZE_PROVE_NAME,
  FINALIZE_RELEASE_NAME,
  FINALIZE_SPARSE_CHECKOUT,
  FINALIZE_TAG_NAME,
  INSTALL_NAME,
  npmRegistryProblems,
  PROMOTE_BIND_NAME,
  PROMOTE_JOB_ENV,
  PROMOTE_NOTICE_NAME,
  PROMOTE_WRITE_NAME,
  PROMOTE_WRITE_RUN,
  RECHECK_NAME_ALIAS,
  RECHECK_NAME_PROMOTE,
  RECHECK_RUN_ALIAS,
  RECHECK_RUN_PROMOTE,
  releasePromoteProblems,
  TOKEN_NAME,
  tokenHelperScriptProblems,
} from "./release-promote-scan";

/**
 * OCTX-865's structural guard list (AC3, AC4), extended by OCTX-867 AC0/AC1: the real
 * .github/workflows/release-promote.yml scans clean, and EVERY rule has a red mutation of the
 * real workflow text whose reported problem is asserted. The positive control (the real file,
 * zero problems) runs beside them, so a scanner that silently stopped reading the file would fail
 * the green test.
 */

const ROOT = join(import.meta.dir, "..");
const WORKFLOW_PATH = join(ROOT, ".github", "workflows", "release-promote.yml");
const source = () => readFileSync(WORKFLOW_PATH, "utf8");
const JOB_ORDER = ["gate", "plan", "promote", "alias", "finalize"];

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
    // Semantic floor on the byte-pinned re-check guard: it re-checks inputs.phase and every gate
    // output on this route, and OCTX-865 AC0's blanket closure refusal is gone (OCTX-867 AC0).
    for (const needle of [
      "PHASE",
      "CANDIDATE_RUN_ID",
      "SHA",
      "RELEASE_SHA",
      "GITHUB_SHA",
      "VERSION",
      "LAUNCHER_VERSION",
      "ALIAS_INTEGRITY",
      "LAUNCHER_INTEGRITY",
    ]) {
      expect(RECHECK_RUN_PROMOTE, needle).toContain(needle);
      expect(RECHECK_RUN_ALIAS, needle).toContain(needle);
    }
    for (const banned of ["CLOSED", "fail-closed", "OCTX-867", "exit 1"]) {
      expect(RECHECK_RUN_PROMOTE, banned).not.toContain(banned);
      expect(RECHECK_RUN_ALIAS, banned).not.toContain(banned);
      expect(RECHECK_NAME_PROMOTE, banned).not.toContain(banned);
      expect(RECHECK_NAME_ALIAS, banned).not.toContain(banned);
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
    // OCTX-867: finalize exists, with the G3 read over all eight at X and the tag peel assertion.
    expect(Object.keys(doc.jobs)).toEqual(["gate", "plan", "promote", "alias", "finalize"]);
    expect(Object.keys(doc.jobs.finalize).sort()).toEqual([...FINALIZE_JOB_KEYS].sort());
    expect(doc.jobs.finalize.if).toBe("inputs.phase == 'finalize'");
    expect(doc.jobs.finalize.permissions).toEqual({ contents: "write", actions: "read" });
    expect(doc.jobs.finalize.environment).toBeUndefined();
    expect(doc.jobs.finalize.steps.map((step: any) => step.name ?? step.uses)).toEqual([
      "actions/checkout@d23441a48e516b6c34aea4fa41551a30e30af803",
      FINALIZE_PROVE_NAME,
      "actions/setup-node@a0853c24544627f65ddf259abe73b1d18a591444",
      FINALIZE_DOWNLOAD_NAME,
      FINALIZE_LATEST_NAME,
      FINALIZE_G3_NAME,
      FINALIZE_TAG_NAME,
      FINALIZE_PEEL_NAME,
      FINALIZE_RELEASE_NAME,
      FINALIZE_NOTICE_NAME,
    ]);
    expect(doc.jobs.finalize.steps[5].run).toBe(FINALIZE_G3_RUN);
    expect(doc.jobs.finalize.steps[5].env).toEqual(FINALIZE_G3_ENV);
    expect(doc.jobs.finalize.steps[0].with["sparse-checkout"]).toBe(FINALIZE_SPARSE_CHECKOUT);
    expect(doc.jobs.finalize.steps[9].if).toBe("failure()");
    expect(JSON.stringify(doc.jobs.finalize)).toContain("promotion-record");
    // AC0 invariant on the real file: the promote/alias routes carry no closure refusal, and the
    // finalize job that licenses them carries the G3 read and the peel assertion.
    expect(doc.jobs.promote.steps[0].run).not.toContain("CLOSED");
    expect(doc.jobs.alias.steps[0].run).not.toContain("CLOSED");
    expect(JSON.stringify(doc.jobs.finalize)).toContain("git/ref/tags/v${process.env.VERSION}");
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
    // AC0 red mutation: moving the re-check guard off index 0 is refused by the workflow scanner.
    const moved = inJob(source(), "promote", (region) => {
      const first = region.indexOf(`      - name: ${RECHECK_NAME_PROMOTE}\n`);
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
    // AC0 red mutation: moving the re-check guard off index 0 is refused by the workflow scanner.
    expect(releasePromoteProblems(moved).join("\n")).toMatch(/re-check step 0 is missing|step 0 .* not exactly/);
  }, 60_000);

  test("OCTX-867 AC0/AC1: the finalize job, the re-check guard and every mandatory G3 flag have a red mutation", () => {
    const cases: Array<[string, string, RegExp]> = [
      // ── AC0: the blanket refusal stays gone; the route invariant holds both ways ────────────
      [
        "promote step 0 re-gains the closed refusal",
        inStep(source(), "promote", RECHECK_NAME_PROMOTE, (region) =>
          region.replace(
            "        run: |\n",
            "        run: |\n          printf '::error::the promote credential job is CLOSED (fail-closed, OCTX-865 AC0)\\n'\n          exit 1\n",
          ),
        ),
        /removed closure refusal text|step 0 run text is not byte for byte/,
      ],
      [
        "alias step 0 re-gains the closed refusal",
        inStep(source(), "alias", RECHECK_NAME_ALIAS, (region) =>
          region.replace(
            "        run: |\n",
            "        run: |\n          printf '::error::the alias credential job is CLOSED (fail-closed, OCTX-865 AC0)\\n'\n          exit 1\n",
          ),
        ),
        /removed closure refusal text|step 0 run text is not byte for byte/,
      ],
      // ── B1: step 0 must require the dispatch GITHUB_SHA == the gate's proven S ──────────────
      [
        "promote step 0 drops the dispatch GITHUB_SHA check",
        inStep(source(), "promote", RECHECK_NAME_PROMOTE, (region) =>
          region.replace(
            '          [ "${GITHUB_SHA:-}" = "${SHA:-}" ] || fail "the dispatch GITHUB_SHA $(shown "${GITHUB_SHA:-}") is not the gate sha S $(shown "${SHA:-}"); npm provenance would name the wrong commit. Nothing was promoted."\n',
            "",
          ),
        ),
        /step 0 run text is not byte for byte/,
      ],
      [
        "alias step 0 drops the dispatch GITHUB_SHA check",
        inStep(source(), "alias", RECHECK_NAME_ALIAS, (region) =>
          region.replace(
            '          [ "${GITHUB_SHA:-}" = "${SHA:-}" ] || fail "the dispatch GITHUB_SHA $(shown "${GITHUB_SHA:-}") is not the gate sha S $(shown "${SHA:-}"); npm provenance would name the wrong commit. Nothing was staged."\n',
            "",
          ),
        ),
        /step 0 run text is not byte for byte/,
      ],
      ["finalize job removed", inJob(source(), "finalize", () => ""), /there is no finalize job|job names are/],
      // ── AC1: the G3 read with both expectations and all refusal-engaging flags ──────────────
      [
        "G3 drops --post",
        replaceWhole(FINALIZE_G3_RUN, FINALIZE_G3_RUN.replace("--post ", "")),
        /step 5 run text is not byte for byte|does not carry the pinned G3 read/,
      ],
      [
        "G3 drops --promoted",
        replaceWhole(FINALIZE_G3_RUN, FINALIZE_G3_RUN.replace(" --promoted", "")),
        /step 5 run text is not byte for byte|does not carry the pinned G3 read/,
      ],
      [
        "G3 drops --require-attestations",
        replaceWhole(FINALIZE_G3_RUN, FINALIZE_G3_RUN.replace(" --require-attestations", "")),
        /step 5 run text is not byte for byte|does not carry the pinned G3 read/,
      ],
      [
        "G3 drops --control",
        replaceWhole(FINALIZE_G3_RUN, FINALIZE_G3_RUN.replace(' --control "$CONTROL"', "")),
        /step 5 run text is not byte for byte|does not carry the pinned G3 read/,
      ],
      [
        "G3 drops --expect-repo",
        replaceWhole(FINALIZE_G3_RUN, FINALIZE_G3_RUN.replace(' --expect-repo "$EXPECT_REPO"', "")),
        /step 5 run text is not byte for byte|does not carry the pinned G3 read/,
      ],
      [
        "G3 drops --expect-commit",
        replaceWhole(FINALIZE_G3_RUN, FINALIZE_G3_RUN.replace(' --expect-commit "$PROVEN_SHA"', "")),
        /step 5 run text is not byte for byte|does not carry the pinned G3 read/,
      ],
      ...[
        "--package @opum-ai/context",
        "--acknowledge OCTX-866",
        "--candidate",
        "--launcher-rc 1",
        "--publish-result success",
      ].map((flag): [string, string, RegExp] => [
        `G3 gains ${flag.split(" ")[0]}`,
        replaceWhole(FINALIZE_G3_RUN, `${FINALIZE_G3_RUN} ${flag}`),
        /forbidden flag|step 5 run text is not byte for byte/,
      ]),
      [
        "G3 expected commit is github.sha",
        replaceInStep(
          "finalize",
          FINALIZE_G3_NAME,
          "PROVEN_SHA: ${{ needs.gate.outputs.sha }}",
          "PROVEN_SHA: ${{ github.sha }}",
        ),
        /step 5 env is not exactly|github\.sha/,
      ],
      [
        "G3 expected repository is not github.repository",
        replaceInStep(
          "finalize",
          FINALIZE_G3_NAME,
          "EXPECT_REPO: ${{ github.repository }}",
          "EXPECT_REPO: opum-ai/other",
        ),
        /step 5 env is not exactly/,
      ],
      // ── finalize credential surface and wiring ─────────────────────────────────────────────
      [
        "finalize gains an environment",
        replaceInJob(
          "finalize",
          "    timeout-minutes: 30\n",
          "    timeout-minutes: 30\n    environment: npm-release\n",
        ),
        /finalize job carries environment|finalize job keys are not exactly/,
      ],
      [
        "finalize gains id-token",
        replaceInJob(
          "finalize",
          "    permissions:\n      contents: write\n      actions: read\n",
          "    permissions:\n      contents: write\n      actions: read\n      id-token: write\n",
        ),
        /finalize job permissions are not exactly|finalize job names id-token/,
      ],
      [
        "finalize reads a secret",
        replaceInJob(
          "finalize",
          "          GH_TOKEN: ${{ github.token }}\n          RUN_ID: ${{ inputs.run_id }}\n",
          "          GH_TOKEN: ${{ secrets.NPM_STAGE_TOKEN }}\n          RUN_ID: ${{ inputs.run_id }}\n",
        ),
        /finalize job reads a secret|finalize job names an npm token variable|env is not exactly/,
      ],
      [
        "finalize checkout persists credentials",
        replaceInJob(
          "finalize",
          "          persist-credentials: false\n          sparse-checkout-cone-mode: false\n",
          "          persist-credentials: true\n          sparse-checkout-cone-mode: false\n",
        ),
        /finalize step 0 with: is not exactly|persists/,
      ],
      [
        "finalize checkout not at S",
        replaceInJob(
          "finalize",
          "          ref: ${{ needs.gate.outputs.sha }}\n          persist-credentials: false\n",
          "          ref: ${{ github.sha }}\n          persist-credentials: false\n",
        ),
        /finalize step 0 with: is not exactly/,
      ],
      [
        "finalize sparse checkout drops verify-promoted-latest",
        replaceInJob("finalize", "            /scripts/verify-promoted-latest.mjs\n", ""),
        /finalize step 0 with: is not exactly|omits \/scripts\/verify-promoted-latest\.mjs/,
      ],
      [
        "finalize setup-node gains registry-url",
        replaceInJob(
          "finalize",
          "        with:\n          node-version: 24\n      - name: Download the release run's candidate receipt\n",
          "        with:\n          node-version: 24\n          registry-url: https://registry.npmjs.org\n      - name: Download the release run's candidate receipt\n",
        ),
        /finalize step 2 with: is not exactly|registry-url/,
      ],
      [
        "finalize tag step drops the annotated type=commit",
        replaceInStep("finalize", FINALIZE_TAG_NAME, '"-f", "type=commit",', '"-f", "type=tree",'),
        /tag step lacks type=commit/,
      ],
      [
        "finalize tag step may force the ref",
        replaceInStep(
          "finalize",
          FINALIZE_TAG_NAME,
          "          const refName =",
          "          const force = true;\n          const refName =",
        ),
        /finalize tag step may force a ref/,
      ],
      [
        "finalize tag step runs a local git tag",
        replaceInStep(
          "finalize",
          FINALIZE_TAG_NAME,
          "          const refName =",
          "          git tag v1.0.0\n          const refName =",
        ),
        /local git tag\/push/,
      ],
      [
        "finalize peel assertion neutralised",
        replaceInStep("finalize", FINALIZE_PEEL_NAME, "if (commit !== sha) fail(", "if (false) fail("),
        /peel assertion lacks commit !== sha/,
      ],
      [
        "finalize peel assertion does not re-read the tag ref",
        replaceInStep(
          "finalize",
          FINALIZE_PEEL_NAME,
          "const answer = read(`git/ref/tags/v${process.env.VERSION}`);",
          "const answer = read(`git/refs/heads/main`);",
        ),
        /peel assertion lacks git\/ref\/tags|does not carry the tag peel assertion/,
      ],
      [
        "finalize runs npm unpublish",
        replaceInStep(
          "finalize",
          FINALIZE_NOTICE_NAME,
          "          echo \"::notice::This dispatch's run_id",
          '          npm unpublish "@opum-ai/lore@${VERSION}" --force\n          echo "::notice::This dispatch\'s run_id',
        ),
        /runs npm unpublish/,
      ],
      [
        "finalize executes a dist-tag add",
        replaceInStep(
          "finalize",
          FINALIZE_NOTICE_NAME,
          "          echo \"::notice::This dispatch's run_id",
          '          npm dist-tag add "@opum-ai/lore@0.6.0" latest --registry=https://registry.npmjs.org/ --@opum-ai:registry=https://registry.npmjs.org/\n          echo "::notice::This dispatch\'s run_id',
        ),
        /executed dist-tag move/,
      ],
      [
        "finalize step carries a status function",
        replaceInStep(
          "finalize",
          FINALIZE_RELEASE_NAME,
          "        shell: bash\n",
          "        shell: bash\n        if: always()\n",
        ),
        /finalize step 8 carries an unexpected if|finalize step 8 keys/,
      ],
      [
        "finalize job if uses always()",
        replaceInJob(
          "finalize",
          "    if: inputs.phase == 'finalize'\n",
          "    if: always() && inputs.phase == 'finalize'\n",
        ),
        /disallowed status function always\(\)|not exactly "inputs\.phase == 'finalize'"/,
      ],
    ];
    for (const [label, mutated, expected] of cases) {
      expect(mutated, `${label} did not change the workflow`).not.toBe(source());
      const problems = releasePromoteProblems(mutated);
      expect(problems.length, `${label} reported no problem`).toBeGreaterThan(0);
      expect(problems.join("\n"), label).toMatch(expected);
    }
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
