import { readFileSync } from "node:fs";
import { join } from "node:path";

import {
  DOWNLOAD_ARTIFACT,
  INSTALL_RUN,
  NPM_WRAPPER,
  PRELUDE,
  SETUP_NODE,
  TOKEN_RUN,
  TREE_PROOF,
  yamlKeyProblems,
} from "./release-credential-scan";

// The structural scanner over .github/workflows/release-promote.yml (OCTX-865).
//
// DEC-331 (a7) option B, extended to release-promote's `promote` and `alias` jobs: a job that
// holds the npm-release environment, NPM_STAGE_TOKEN and id-token: write runs NO checkout and NO
// repository code. Only SHA-pinned first-party actions, the pinned npm 12.2.3 install, the
// pinned prelude and inline pinned bash appear in it. Every registry read, the prior-latest
// record and the tarball binding happen in the credential-free `plan` job.
//
// AC0 is the first guard: promote and alias each open with a pinned re-check guard at step 0
// (inputs.phase and every gate output re-checked by grammar), and nothing may precede it -- not
// a download, not setup-node, not a checkout. OCTX-867 removed OCTX-865 AC0's blanket refusal in
// the same change that added `finalize`'s G3 read and tag peel assertion: the scanner requires
// promote/alias step 0 to carry the re-check WITHOUT any closure refusal AND requires finalize to
// carry the G3 read (--post --promoted over all eight at X with both source expectations) and the
// independent tag peel assertion. AC3/AC4 are the guard list scanned below; every rule is proved
// red by a minimal mutation of the real workflow text in test/release-promote-scan.test.ts,
// beside the green (real-file) case.
//
// The forbidden variable names are refused at workflow, job and step level. The pinned prelude
// refuses BASH_ENV, ENV and NODE_OPTIONS AT RUNTIME with patterns that spell none of the literal
// names (`BA*_ENV`, `E""NV`, `NODE*_OPTIONS`), so the scanner needs no exemption for them.

const fixture = (name: string) => readFileSync(join(import.meta.dir, "fixtures", name), "utf8");

export const CHECKOUT = "actions/checkout@d23441a48e516b6c34aea4fa41551a30e30af803";
export const UPLOAD_ARTIFACT = "actions/upload-artifact@ea165f8d65b6e75b540449e92b4886f43607fa02";
/** The exact re-check guard step 0 of each credential job. */
export const RECHECK_RUN_PROMOTE = fixture("release-promote-recheck-promote-run.txt");
export const RECHECK_RUN_ALIAS = fixture("release-promote-recheck-alias-run.txt");
/** The download-digest binding step (prelude + pinned body; no token in this step). */
export const PROMOTE_BIND_RUN = `${PRELUDE}\n${fixture("release-promote-bind-promote-body.txt")}`;
export const ALIAS_BIND_RUN = `${PRELUDE}\n${fixture("release-promote-bind-alias-body.txt")}`;
/** The token write steps: TOKEN_RUN (prelude + tree proof + token presence) then pinned body. */
export const PROMOTE_WRITE_RUN = `${TOKEN_RUN}${fixture("release-promote-write-body.txt")}`;
export const ALIAS_WRITE_RUN = `${TOKEN_RUN}${fixture("release-promote-alias-write-body.txt")}`;
export const PROMOTE_NOTICE_RUN = fixture("release-promote-notice-promote-run.txt");
export const ALIAS_NOTICE_RUN = fixture("release-promote-notice-alias-run.txt");

export const RECHECK_NAME_PROMOTE =
  "Re-check -- the promote credential job re-checks inputs.phase and the gate outputs before any other step (OCTX-865 AC0 guard)";
export const RECHECK_NAME_ALIAS =
  "Re-check -- the alias credential job re-checks inputs.phase and the gate outputs before any other step (OCTX-865 AC0 guard)";
export const INSTALL_NAME = "Install the exact npm pin that carries `npm stage` (DEC-331, G2)";
export const TOKEN_NAME = "Require the npm-release environment's stage-only token (DEC-331)";
export const PROMOTE_BIND_NAME = "Bind the downloaded tarball to the plan's digest and the launcher integrity";
export const ALIAS_BIND_NAME = "Bind the downloaded tarball to the plan's digest and the alias integrity";
export const PROMOTE_WRITE_NAME = "Move the six platform dist-tags to X and stage the launcher X at latest";
export const ALIAS_WRITE_NAME = "Stage the @opum-ai/lore alias X at latest after the consumer-side read";
export const PROMOTE_NOTICE_NAME = "Print the alias dispatch";
export const ALIAS_NOTICE_NAME = "Print the finalize dispatch";

const TOKEN_EXPR = "${{ secrets.NPM_STAGE_TOKEN }}";
const STAGE_IF = "needs.plan.outputs.stage_needed == 'true'";
export const PLAN_IF = "inputs.phase == 'promote' || inputs.phase == 'alias'";
export const PROMOTE_IF = "inputs.phase == 'promote'";
export const ALIAS_IF = "inputs.phase == 'alias'";
export const FINALIZE_IF = "inputs.phase == 'finalize'";

export const FINALIZE_PACKAGE_NAMES = [
  "@opum-ai/context-darwin-arm64",
  "@opum-ai/context-darwin-x64",
  "@opum-ai/context-linux-arm64",
  "@opum-ai/context-linux-x64",
  "@opum-ai/context-win32-arm64",
  "@opum-ai/context-win32-x64",
  "@opum-ai/context",
  "@opum-ai/lore",
];
export const FINALIZE_SPARSE_CHECKOUT = `${[
  "/package.json",
  "/scripts/release-provenance.mjs",
  "/scripts/verify-promoted-latest.mjs",
  "/scripts/github-release.mjs",
  "/scripts/pair-receipt.mjs",
  "/scripts/is-main.mjs",
].join("\n")}\n`;
export const FINALIZE_PROVE_NAME = "Prove the checked-out commit is the candidate sha S and equals the release head M";
export const FINALIZE_DOWNLOAD_NAME = "Download the release run's candidate receipt";
export const FINALIZE_LATEST_NAME = "Verify latest and served dist.integrity on all eight packages";
export const FINALIZE_G3_NAME = "Verify the promoted release's attestations (DEC-331 G3)";
export const FINALIZE_TAG_NAME = "Create the release tag at the candidate sha S (idempotent, never force)";
export const FINALIZE_PEEL_NAME = "Assert the release tag peels to the candidate sha S (second gate)";
export const FINALIZE_RELEASE_NAME = "Cut the GitHub Release";
export const FINALIZE_NOTICE_NAME = "Print the restore instructions on failure (never unpublish)";
export const FINALIZE_G3_RUN =
  'node scripts/release-provenance.mjs --post --promoted --require-attestations --control "$CONTROL" --wait-seconds "$PROVENANCE_WAIT_SECONDS" --expect-repo "$EXPECT_REPO" --expect-commit "$PROVEN_SHA"';
export const FINALIZE_G3_ENV: Record<string, string> = {
  CONTROL: "@opum-ai/lore@0.6.0",
  PROVENANCE_WAIT_SECONDS: "${{ vars.PROVENANCE_WAIT_SECONDS || 180 }}",
  EXPECT_REPO: "${{ github.repository }}",
  PROVEN_SHA: "${{ needs.gate.outputs.sha }}",
};
export const FINALIZE_PROVE_RUN = [
  "set -euo pipefail",
  'got="$(git rev-parse HEAD)"',
  '[ "$got" = "$PROVEN" ] || { echo "::error::the finalize checkout is ${got}, not the gate\'s candidate sha S ${PROVEN}; refusing"; exit 1; }',
  '[ "$PROVEN" = "$RELEASE_SHA" ] || { echo "::error::the gate\'s sha ${PROVEN} is not the release head M ${RELEASE_SHA} (DEC-317 (a47): M MUST EQUAL S); refusing"; exit 1; }',
  "",
].join("\n");
export const FINALIZE_DOWNLOAD_RUN = [
  "set -euo pipefail",
  "rm -rf release-candidate-receipt",
  'if ! gh run download "$RUN_ID" --repo "$REPOSITORY" --name release-candidate-receipt --dir release-candidate-receipt; then',
  '  echo "::error::could not download the release-candidate-receipt artifact of release run ${RUN_ID}; release.yml uploads it with retention-days 45, and without it the candidate receipt cannot be bound. Refusing. Nothing was finalized."',
  "  exit 2",
  "fi",
  '[ -f release-candidate-receipt/candidate-receipt.json ] || { echo "::error::the release-candidate-receipt artifact carries no candidate-receipt.json; refusing. Nothing was finalized."; exit 2; }',
  "",
].join("\n");
export const FINALIZE_LATEST_RUN = [
  "set -euo pipefail",
  "node scripts/verify-promoted-latest.mjs \\",
  "  --receipt release-candidate-receipt/candidate-receipt.json \\",
  '  --version "$VERSION" \\',
  '  --repository "$REPOSITORY" \\',
  '  --expect-sha "$SHA" \\',
  '  --launcher-rc "$LAUNCHER_RC" \\',
  '  --wait-seconds "$WAIT_SECONDS"',
  "",
].join("\n");
export const FINALIZE_RELEASE_RUN = [
  "set -euo pipefail",
  'node scripts/github-release.mjs --version "$VERSION" --create',
  "",
].join("\n");
export const FINALIZE_PROVE_ENV: Record<string, string> = {
  PROVEN: "${{ needs.gate.outputs.sha }}",
  RELEASE_SHA: "${{ needs.gate.outputs.release_sha }}",
};
export const FINALIZE_DOWNLOAD_ENV: Record<string, string> = {
  GH_TOKEN: "${{ github.token }}",
  RUN_ID: "${{ inputs.run_id }}",
  REPOSITORY: "${{ github.repository }}",
};
export const FINALIZE_LATEST_ENV: Record<string, string> = {
  VERSION: "${{ needs.gate.outputs.version }}",
  REPOSITORY: "${{ github.repository }}",
  SHA: "${{ needs.gate.outputs.sha }}",
  LAUNCHER_RC: "${{ inputs.launcher_rc }}",
  WAIT_SECONDS: "${{ vars.PROVENANCE_WAIT_SECONDS || 180 }}",
};
export const FINALIZE_TAG_ENV: Record<string, string> = {
  GH_TOKEN: "${{ github.token }}",
  REPOSITORY: "${{ github.repository }}",
  VERSION: "${{ needs.gate.outputs.version }}",
  SHA: "${{ needs.gate.outputs.sha }}",
};
export const FINALIZE_RELEASE_ENV: Record<string, string> = {
  GH_TOKEN: "${{ github.token }}",
  VERSION: "${{ needs.gate.outputs.version }}",
};
export const FINALIZE_NOTICE_ENV: Record<string, string> = {
  VERSION: "${{ needs.gate.outputs.version }}",
  REPOSITORY: "${{ github.repository }}",
};
export const FINALIZE_JOB_KEYS = [
  "name",
  "if",
  "needs",
  "runs-on",
  "timeout-minutes",
  "concurrency",
  "permissions",
  "steps",
];

const GATE_OUTPUTS_ENV: Record<string, string> = {
  SHA: "${{ needs.gate.outputs.sha }}",
  RELEASE_SHA: "${{ needs.gate.outputs.release_sha }}",
  VERSION: "${{ needs.gate.outputs.version }}",
  LAUNCHER_VERSION: "${{ needs.gate.outputs.launcher_version }}",
  ALIAS_INTEGRITY: "${{ needs.gate.outputs.alias_integrity }}",
  CANDIDATE_RUN_ID: "${{ needs.gate.outputs.candidate_run_id }}",
  LAUNCHER_INTEGRITY: "${{ needs.gate.outputs.launcher_integrity }}",
};

/** The fixed job-level env of each credential job: validated needs outputs only, in exact maps. */
export const PROMOTE_JOB_ENV: Record<string, string> = {
  ...GATE_OUTPUTS_ENV,
  STAGE_NEEDED: "${{ needs.plan.outputs.stage_needed }}",
  TARBALL_BASENAME: "${{ needs.plan.outputs.tarball_basename }}",
  TARBALL_SHA512: "${{ needs.plan.outputs.tarball_sha512 }}",
  PRIOR_LATEST: "${{ needs.plan.outputs.prior_latest_lines }}",
  PLATFORM_INTEGRITIES: "${{ needs.plan.outputs.platform_integrities }}",
};
export const ALIAS_JOB_ENV: Record<string, string> = {
  ...GATE_OUTPUTS_ENV,
  STAGE_NEEDED: "${{ needs.plan.outputs.stage_needed }}",
  TARBALL_BASENAME: "${{ needs.plan.outputs.tarball_basename }}",
  TARBALL_SHA512: "${{ needs.plan.outputs.tarball_sha512 }}",
  PRIOR_LATEST: "${{ needs.plan.outputs.prior_latest_lines }}",
};

export const JOB_NAMES = ["gate", "plan", "promote", "alias", "finalize"];
export const CREDENTIAL_JOB_KEYS = [
  "name",
  "if",
  "needs",
  "runs-on",
  "timeout-minutes",
  "environment",
  "concurrency",
  "permissions",
  "env",
  "steps",
];
export const PLAN_JOB_KEYS = ["name", "if", "needs", "runs-on", "timeout-minutes", "permissions", "outputs", "steps"];
export const PLAN_OUTPUTS: Record<string, string> = {
  stage_needed: "${{ steps.decide.outputs.stage_needed }}",
  tarball_basename: "${{ steps.bind.outputs.tarball_basename }}",
  tarball_sha512: "${{ steps.bind.outputs.tarball_sha512 }}",
  tarball_artifact_id: "${{ steps.upload.outputs.artifact-id }}",
  platform_integrities: "${{ steps.decide.outputs.platform_integrities }}",
  prior_latest_lines: "${{ steps.decide.outputs.prior_latest_lines }}",
};

const FORBIDDEN_ENV_NAMES = ["BASH_ENV", "ENV", "NODE_OPTIONS", "GITHUB_ENV", "GITHUB_PATH"];
/** The four the AC names for refusal at workflow, job and step level (ENV is refused in text and at runtime). */
const FORBIDDEN_WORKFLOW_NAMES = ["BASH_ENV", "NODE_OPTIONS", "GITHUB_ENV", "GITHUB_PATH"];

type Step = Record<string, any>;
type Job = Record<string, any>;
const canon = (value: unknown): string =>
  JSON.stringify(value, (_key, v) =>
    v && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1)))
      : v,
  );
const isObject = (value: unknown): value is Record<string, any> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);
const runOf = (step: Step | undefined) => String(step?.run ?? "");
const keysOf = (value: unknown) => Object.keys(isObject(value) ? value : {}).sort();
const sameKeys = (actual: string[], expected: string[]) =>
  [...actual].sort().join(",") === [...expected].sort().join(",");

const NPM_COMMAND = /(^|[\s;|&(\x60])(npm\s+(?:stage|dist-tag|view|pack|install|prefix)\b[^\n]*)/g;
/** Every npm invocation in a run text must carry both explicit registry flags. */
export function npmRegistryProblems(label: string, text: string): string[] {
  const problems: string[] = [];
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (line.startsWith("#")) continue;
    for (const match of line.matchAll(NPM_COMMAND)) {
      const command = match[2] ?? "";
      if (!command.includes("--registry=https://registry.npmjs.org/")) {
        problems.push(`${label} npm command lacks --registry=https://registry.npmjs.org/: ${line}`);
      }
      if (!command.includes("--@opum-ai:registry=https://registry.npmjs.org/")) {
        problems.push(`${label} npm command lacks --@opum-ai:registry=https://registry.npmjs.org/: ${line}`);
      }
    }
  }
  return problems;
}

/**
 * Helper scripts in a token step must run with `env -u NODE_AUTH_TOKEN` so only npm sees the
 * token. The pinned prelude and tree proof are shell/coreutils plus `npm`, and the pinned bodies
 * call no helper script at all; any node/jq/bun/python/perl/ruby invocation is refused unless the
 * invocation is wrapped in `env -u NODE_AUTH_TOKEN`. Comments are ignored.
 */
export function tokenHelperScriptProblems(label: string, text: string): string[] {
  const problems: string[] = [];
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (line.startsWith("#")) continue;
    if (/(^|[\s;|&(\x60])(node|nodejs|bun|bunx|npx|jq|python3?|ruby|perl)\s/.test(line)) {
      if (!/\/usr\/bin\/env\s+-u\s+NODE_AUTH_TOKEN\s/.test(line)) {
        problems.push(`${label} runs a helper script without env -u NODE_AUTH_TOKEN: ${line}`);
      }
    }
    for (const match of line.matchAll(/(^|[\s;|&(\x60])(?:\.\/)?scripts\/[^\s'"`;)]*/g)) {
      problems.push(`${label} names repository code ${match[0].trim()}`);
    }
  }
  return problems;
}

/** A committed .npmrc anywhere is refused (AC4). Returns one line per offending tracked path. */
export function committedNpmrcPaths(paths: readonly string[]): string[] {
  return paths.filter((path) => path.split("/").some((segment) => segment.toLowerCase() === ".npmrc"));
}

function statusFunctionProblems(label: string, guard: unknown): string[] {
  if (typeof guard !== "string") return [];
  const match = /(!?\s*\b(?:always|failure|cancelled)\s*\(\s*\))/gi.exec(guard);
  if (match === null) return [];
  return [`${label} uses the disallowed status function ${(match[1] ?? "").trim()}: ${JSON.stringify(guard)}`];
}

function forbiddenEnvNameProblems(doc: Record<string, any>, jobs: Record<string, any>): string[] {
  const problems: string[] = [];
  const workflowEnv = isObject(doc.env) ? doc.env : {};
  for (const name of FORBIDDEN_ENV_NAMES) {
    if (Object.hasOwn(workflowEnv, name)) problems.push(`the workflow-level env names ${name}`);
  }
  for (const [jobName, job] of Object.entries<Job>(jobs)) {
    if (!isObject(job)) continue;
    if (isObject(job.env)) {
      for (const name of FORBIDDEN_ENV_NAMES) {
        if (Object.hasOwn(job.env, name)) problems.push(`job ${jobName} env names ${name}`);
      }
    }
    for (const [index, step] of (Array.isArray(job.steps) ? job.steps : []).entries()) {
      if (!isObject(step)) continue;
      if (isObject(step.env)) {
        for (const name of FORBIDDEN_ENV_NAMES) {
          if (Object.hasOwn(step.env, name)) problems.push(`job ${jobName} step ${index} env names ${name}`);
        }
      }
    }
  }
  // Walk the parsed values and keys into real newlines, not JSON escapes: a name at the start of
  // a run line is preceded by a JSON `\n` escape (a word character `n`), which defeated `\b`.
  const texts: string[] = [];
  const walk = (value: unknown): void => {
    if (typeof value === "string") {
      texts.push(value);
    } else if (Array.isArray(value)) {
      for (const entry of value) walk(entry);
    } else if (isObject(value)) {
      for (const [key, entry] of Object.entries(value)) {
        texts.push(key);
        walk(entry);
      }
    }
  };
  walk(doc);
  const text = texts.join("\n");
  const stripped = text.replace(/["']/g, "");
  for (const name of FORBIDDEN_ENV_NAMES) {
    if (new RegExp(`\\b${name}\\b`).test(text)) {
      problems.push(`${name} appears in the workflow text (refused at workflow, job and step level)`);
    }
  }
  for (const name of FORBIDDEN_WORKFLOW_NAMES) {
    if (new RegExp(`\\b${name}\\b`).test(stripped)) {
      problems.push(`${name} appears in the workflow once quotes are removed`);
    }
  }
  return problems;
}

function checkRunStep(
  problems: string[],
  label: string,
  step: Step | undefined,
  want: {
    name: string;
    shell: string;
    run: string;
    env?: Record<string, string>;
    if?: string;
    optionalIf?: boolean;
  },
): void {
  const expectedKeys = [
    "name",
    "shell",
    "run",
    ...(want.env !== undefined ? ["env"] : []),
    ...(want.if !== undefined ? ["if"] : []),
  ];
  if (step === undefined) {
    problems.push(`${label} is missing`);
    return;
  }
  if (!sameKeys(keysOf(step), expectedKeys)) {
    problems.push(`${label} keys are [${keysOf(step).join(", ")}], not exactly [${expectedKeys.sort().join(", ")}]`);
  }
  if (step.name !== want.name)
    problems.push(`${label} name is ${JSON.stringify(step.name)}, not ${JSON.stringify(want.name)}`);
  if (step.shell !== want.shell)
    problems.push(`${label} shell is ${JSON.stringify(step.shell)}, not ${JSON.stringify(want.shell)}`);
  if (want.if === undefined) {
    if (step.if !== undefined) problems.push(`${label} carries an if: ${JSON.stringify(step.if)}`);
  } else if (step.if !== want.if) {
    problems.push(`${label} if: is ${JSON.stringify(step.if)}, not exactly ${JSON.stringify(want.if)}`);
  }
  if (want.env === undefined) {
    if (step.env !== undefined)
      problems.push(`${label} carries env keys [${keysOf(step.env).join(", ")}], expected none`);
  } else if (canon(step.env) !== canon(want.env)) {
    problems.push(`${label} env is not exactly its pinned keys and values`);
  }
  if (runOf(step) !== want.run) problems.push(`${label} run text is not byte for byte its pinned text`);
}

function checkUsesStep(
  problems: string[],
  label: string,
  step: Step | undefined,
  want: { uses: string; with: Record<string, unknown>; if?: string },
  allowCheckout = false,
): void {
  const expectedKeys = ["uses", "with", ...(want.if !== undefined ? ["if"] : [])];
  if (step === undefined) {
    problems.push(`${label} is missing`);
    return;
  }
  if (!sameKeys(keysOf(step), expectedKeys)) {
    problems.push(`${label} keys are [${keysOf(step).join(", ")}], not exactly [${expectedKeys.sort().join(", ")}]`);
  }
  if (step.uses !== want.uses)
    problems.push(`${label} is ${JSON.stringify(step.uses)}, not ${JSON.stringify(want.uses)}`);
  if (want.if === undefined) {
    if (step.if !== undefined) problems.push(`${label} carries an if: ${JSON.stringify(step.if)}`);
  } else if (step.if !== want.if) {
    problems.push(`${label} if: is ${JSON.stringify(step.if)}, not exactly ${JSON.stringify(want.if)}`);
  }
  if (canon(step.with) !== canon(want.with)) problems.push(`${label} with: is not exactly its pinned keys and values`);
  if (!allowCheckout && /^actions\/checkout@/.test(String(step.uses ?? ""))) problems.push(`${label} is a checkout`);
  if (step.env !== undefined) problems.push(`${label} carries env on a uses step`);
  if (!/@[0-9a-f]{40}( |$)/.test(String(step.uses ?? "")))
    problems.push(`${label} uses an action not pinned to a 40-hex SHA`);
  if (!String(step.uses ?? "").startsWith("actions/")) problems.push(`${label} uses a non-first-party action`);
}

/**
 * Every structural problem in release-promote.yml. Green on the real file; every rule is mutated
 * red in test/release-promote-scan.test.ts.
 */
export function releasePromoteProblems(source: string): string[] {
  const problems: string[] = yamlKeyProblems(source);
  const doc = Bun.YAML.parse(source) as Record<string, any> | null;
  if (!isObject(doc)) return [...problems, "the workflow is not a YAML mapping"];
  if (doc.env !== undefined) problems.push("the workflow has a workflow-level env");
  if (doc.defaults !== undefined) problems.push("the workflow has a workflow-level defaults");
  problems.push(...forbiddenEnvNameProblems(doc, isObject(doc.jobs) ? doc.jobs : {}));
  if (!isObject(doc.jobs)) return [...problems, "the workflow has no jobs mapping"];
  const jobs: Record<string, Job> = doc.jobs;
  if (!sameKeys(Object.keys(jobs), JOB_NAMES)) {
    problems.push(`the job names are [${Object.keys(jobs).join(", ")}], not exactly [${JOB_NAMES.join(", ")}]`);
  }
  if (!isObject(doc.permissions)) {
    problems.push("workflow-level permissions is not a mapping (a scalar such as write-all or read-all is refused)");
  } else if (canon(doc.permissions) !== canon({ contents: "read" })) {
    problems.push("workflow-level permissions are not exactly contents: read");
  }
  const on = doc.on ?? doc["true"];
  if (!isObject(on) || Object.keys(on).join() !== "workflow_dispatch") {
    problems.push("the workflow trigger is not workflow_dispatch only");
  }

  for (const [jobName, job] of Object.entries<Job>(jobs)) {
    if (!isObject(job)) {
      problems.push(`job ${jobName} is not a mapping`);
      continue;
    }
    if (job["runs-on"] !== "ubuntu-latest") {
      problems.push(`job ${jobName} runs-on is ${JSON.stringify(job["runs-on"])}, not exactly "ubuntu-latest"`);
    }
    if (job["continue-on-error"] !== undefined) problems.push(`job ${jobName} has continue-on-error`);
    if (job.uses !== undefined) problems.push(`job ${jobName} is a reusable-workflow call (uses:)`);
    if (JSON.stringify(job).includes("working-directory")) {
      problems.push(`job ${jobName} sets a working-directory`);
    }
    if (job.permissions !== undefined && !isObject(job.permissions)) {
      problems.push(`job ${jobName} permissions is not a mapping`);
    }
    for (const [index, step] of (Array.isArray(job.steps) ? job.steps : []).entries()) {
      if (!isObject(step)) continue;
      if (step["continue-on-error"] !== undefined) problems.push(`job ${jobName} step ${index} has continue-on-error`);
      if (typeof step.run === "string" && step.run.includes("${{")) {
        problems.push(`job ${jobName} step ${index} interpolates an expression into run:`);
      }
      if (step.uses !== undefined && !/@[0-9a-f]{40}( |$)/.test(String(step.uses))) {
        problems.push(`job ${jobName} step ${index} uses ${step.uses}, which is not pinned to a 40-hex SHA`);
      }
    }
  }

  // Plan and credential-free boundaries: no secret, environment, id-token or write scope outside
  // where the design puts it. Every secrets regex is case-insensitive.
  for (const [jobName, job] of Object.entries<Job>(jobs)) {
    if (!isObject(job)) continue;
    if (
      jobName !== "gate" &&
      jobName !== "promote" &&
      jobName !== "alias" &&
      /\bsecrets\b/i.test(JSON.stringify(job))
    ) {
      problems.push(`job ${jobName} reads a secret; only gate (the e2e receipt read), promote and alias may`);
    }
    if (jobName !== "promote" && jobName !== "alias") {
      if (/id-token/i.test(JSON.stringify(job)))
        problems.push(`job ${jobName} names id-token; it belongs only to promote and alias`);
      if (/NODE_AUTH_TOKEN|NPM_STAGE_TOKEN/i.test(JSON.stringify(job))) {
        problems.push(`job ${jobName} names an npm token variable`);
      }
    }
  }

  // The credential-free plan job: no environment, no secret, no token, exact read permissions and outputs.
  const plan = jobs.plan;
  if (!isObject(plan)) {
    problems.push("there is no plan job");
  } else {
    if (!sameKeys(keysOf(plan), PLAN_JOB_KEYS)) {
      problems.push(
        `the plan job keys are [${keysOf(plan).join(", ")}], not exactly [${[...PLAN_JOB_KEYS].sort().join(", ")}]`,
      );
    }
    for (const forbidden of ["environment", "env", "container", "services", "continue-on-error", "defaults"]) {
      if (plan[forbidden] !== undefined) problems.push(`the plan job carries ${forbidden}`);
    }
    if (plan.if !== PLAN_IF)
      problems.push(`the plan job if: is ${JSON.stringify(plan.if)}, not exactly ${JSON.stringify(PLAN_IF)}`);
    problems.push(...statusFunctionProblems("job plan", plan.if));
    if (JSON.stringify([plan.needs].flat()) !== JSON.stringify(["gate"]))
      problems.push("the plan job does not need exactly the gate");
    if (canon(plan.permissions) !== canon({ contents: "read", actions: "read" })) {
      problems.push("the plan job permissions are not exactly contents: read and actions: read");
    }
    if (canon(plan.outputs) !== canon(PLAN_OUTPUTS)) {
      problems.push(`the plan job outputs are not exactly ${Object.keys(PLAN_OUTPUTS).join(", ")} from their steps`);
    }
    if (/\bsecrets\b/i.test(JSON.stringify(plan))) problems.push("the plan job reads a secret");
    if (/id-token/i.test(JSON.stringify(plan))) problems.push("the plan job names id-token");
    if (/NODE_AUTH_TOKEN|NPM_STAGE_TOKEN/i.test(JSON.stringify(plan)))
      problems.push("the plan job names an npm token variable");
    const planSteps: Step[] = Array.isArray(plan.steps) ? plan.steps : [];
    const planIfs = planSteps.map((step) => step?.if).filter((value) => value !== undefined);
    for (const value of planIfs) {
      if (
        ![STAGE_IF, "steps.decide.outputs.stage_needed == 'true'", "inputs.phase == 'promote'"].includes(String(value))
      ) {
        problems.push(`a plan step carries an unexpected if: ${JSON.stringify(value)}`);
      }
      problems.push(...statusFunctionProblems("a plan step", value));
    }
    if (!planSteps.some((step) => /^actions\/checkout@/.test(String(step?.uses ?? "")))) {
      problems.push("the plan job does not check out the candidate sha");
    }
    const checkout = planSteps.find((step) => /^actions\/checkout@/.test(String(step?.uses ?? "")));
    if (checkout !== undefined) {
      if (checkout.with?.ref !== "${{ needs.gate.outputs.sha }}")
        problems.push("the plan checkout is not at the gate's sha S");
      if (checkout.with?.["persist-credentials"] !== false) problems.push("the plan checkout persists credentials");
    }
    for (const [index, step] of planSteps.entries()) {
      if (step?.uses !== undefined && !String(step.uses).startsWith("actions/")) {
        problems.push(`plan step ${index} uses a non-first-party action`);
      }
    }
  }

  // The gate stays credential-free apart from its one receipt read token.
  const gate = jobs.gate;
  if (isObject(gate)) {
    if (gate.environment !== undefined) problems.push("the gate job names an environment");
    if (canon(gate.permissions) !== canon({ contents: "read", actions: "read" })) {
      problems.push("the gate job permissions are not exactly contents: read and actions: read");
    }
    const gateSecrets = [...JSON.stringify(gate).matchAll(/\$\{\{\s*secrets\.[^}]*\}\}/gi)].map((match) => match[0]);
    if (gateSecrets.length !== 1 || gateSecrets[0] !== "${{ secrets.E2E_RECEIPT_READ_TOKEN }}") {
      problems.push("the gate job does not read exactly one secret: secrets.E2E_RECEIPT_READ_TOKEN");
    }
  } else {
    problems.push("there is no gate job");
  }

  const expectedCredential: Record<
    string,
    {
      if: string;
      env: Record<string, string>;
      recheckName: string;
      recheckRun: string;
      bindName: string;
      bindRun: string;
      writeName: string;
      writeRun: string;
      noticeName: string;
      noticeRun: string;
      noticeEnv?: Record<string, string>;
    }
  > = {
    promote: {
      if: PROMOTE_IF,
      env: PROMOTE_JOB_ENV,
      recheckName: RECHECK_NAME_PROMOTE,
      recheckRun: RECHECK_RUN_PROMOTE,
      bindName: PROMOTE_BIND_NAME,
      bindRun: PROMOTE_BIND_RUN,
      writeName: PROMOTE_WRITE_NAME,
      writeRun: PROMOTE_WRITE_RUN,
      noticeName: PROMOTE_NOTICE_NAME,
      noticeRun: PROMOTE_NOTICE_RUN,
      noticeEnv: { RUN_ID: "${{ inputs.run_id }}", LAUNCHER_RC: "${{ inputs.launcher_rc }}" },
    },
    alias: {
      if: ALIAS_IF,
      env: ALIAS_JOB_ENV,
      recheckName: RECHECK_NAME_ALIAS,
      recheckRun: RECHECK_RUN_ALIAS,
      bindName: ALIAS_BIND_NAME,
      bindRun: ALIAS_BIND_RUN,
      writeName: ALIAS_WRITE_NAME,
      writeRun: ALIAS_WRITE_RUN,
      noticeName: ALIAS_NOTICE_NAME,
      noticeRun: ALIAS_NOTICE_RUN,
      noticeEnv: { RUN_ID: "${{ inputs.run_id }}", LAUNCHER_RC: "${{ inputs.launcher_rc }}" },
    },
  };

  for (const [jobName, want] of Object.entries(expectedCredential)) {
    const job = jobs[jobName];
    if (!isObject(job)) {
      problems.push(`there is no ${jobName} (credential) job`);
      continue;
    }
    const keys = keysOf(job);
    if (!sameKeys(keys, CREDENTIAL_JOB_KEYS)) {
      problems.push(
        `the ${jobName} credential job keys are [${keys.join(", ")}], not exactly [${[...CREDENTIAL_JOB_KEYS].sort().join(", ")}]`,
      );
    }
    for (const forbidden of ["container", "services", "outputs", "defaults", "continue-on-error"]) {
      if (job[forbidden] !== undefined) problems.push(`the ${jobName} credential job carries ${forbidden}`);
    }
    if (job.if !== want.if) {
      problems.push(
        `the ${jobName} credential job if: is ${JSON.stringify(job.if)}, not exactly ${JSON.stringify(want.if)}`,
      );
    }
    problems.push(...statusFunctionProblems(`job ${jobName}`, job.if));
    if (JSON.stringify([job.needs].flat()) !== JSON.stringify(["gate", "plan"])) {
      problems.push(`the ${jobName} credential job does not need exactly [gate, plan]`);
    }
    if (job.environment !== "npm-release")
      problems.push(`the ${jobName} credential job is not in the npm-release environment`);
    if (canon(job.concurrency) !== canon({ group: "release-promote-credential", "cancel-in-progress": false })) {
      problems.push(
        `the ${jobName} credential job concurrency is not exactly group release-promote-credential, cancel-in-progress false`,
      );
    }
    if (canon(job.permissions) !== canon({ contents: "read", actions: "read", "id-token": "write" })) {
      problems.push(
        `the ${jobName} credential job permissions are not exactly contents: read, actions: read and id-token: write`,
      );
    }
    if (typeof job["timeout-minutes"] !== "number" || job["timeout-minutes"] <= 0) {
      problems.push(`the ${jobName} credential job has no positive timeout-minutes`);
    }
    if (canon(job.env) !== canon(want.env)) {
      problems.push(`the ${jobName} credential job env keys are not exactly its fixed allowlist and values`);
    }
    if (/\bsecrets\b/i.test(JSON.stringify(job.env ?? {}))) {
      problems.push(`the ${jobName} credential job env carries a secret`);
    }
    if (/github\.token/i.test(JSON.stringify(job))) {
      problems.push(
        `the ${jobName} credential job reads github.token; it authenticates only with secrets.NPM_STAGE_TOKEN`,
      );
    }
    if (/actions\/checkout/.test(JSON.stringify(job))) problems.push(`the ${jobName} credential job runs a checkout`);
    const secretExpressions = [...JSON.stringify(job).matchAll(/\$\{\{\s*secrets\.[^}]*\}\}/gi)].map(
      (match) => match[0],
    );
    for (const expression of secretExpressions) {
      if (expression !== TOKEN_EXPR) {
        problems.push(`${jobName} credential job reads ${expression}, not exactly ${TOKEN_EXPR}`);
      }
    }

    const steps: Step[] = Array.isArray(job.steps) ? job.steps : [];
    if (steps.length !== 8)
      problems.push(`the ${jobName} credential job has ${steps.length} steps, expected exactly 8`);
    // AC0 (OCTX-867): the re-check guard is step 0, nothing precedes it, and the OCTX-865
    // blanket closure refusal is gone (no CLOSED/fail-closed/OCTX-867/`exit 1` remains).
    if (steps[0] === undefined || steps[0].uses !== undefined || runOf(steps[0]) !== want.recheckRun) {
      problems.push(`the ${jobName} credential job's re-check step 0 is missing or not the pinned guard`);
    }
    for (const banned of ["CLOSED", "fail-closed", "OCTX-867", "exit 1"]) {
      if (
        want.recheckRun.includes(banned) ||
        String(want.recheckName).includes(banned) ||
        runOf(steps[0]).includes(banned) ||
        String(steps[0]?.name ?? "").includes(banned)
      ) {
        problems.push(`the ${jobName} credential step 0 still carries the removed closure refusal text (${banned})`);
      }
    }
    checkRunStep(problems, `${jobName} credential step 0`, steps[0], {
      name: want.recheckName,
      shell: "bash",
      run: want.recheckRun,
      env: { PHASE: "${{ inputs.phase }}" },
    });
    checkUsesStep(problems, `${jobName} credential step 1`, steps[1], {
      uses: DOWNLOAD_ARTIFACT,
      if: STAGE_IF,
      with: {
        "artifact-ids": "${{ needs.plan.outputs.tarball_artifact_id }}",
        path: "staging-tarball",
        "merge-multiple": true,
      },
    });
    checkUsesStep(problems, `${jobName} credential step 2`, steps[2], {
      uses: SETUP_NODE,
      with: {
        "node-version": "24.24.0",
        "registry-url": "https://registry.npmjs.org",
        "package-manager-cache": false,
      },
    });
    checkRunStep(problems, `${jobName} credential step 3`, steps[3], {
      name: INSTALL_NAME,
      shell: "bash",
      run: INSTALL_RUN,
    });
    checkRunStep(problems, `${jobName} credential step 4`, steps[4], {
      name: want.bindName,
      shell: "bash",
      run: want.bindRun,
      if: STAGE_IF,
    });
    checkRunStep(problems, `${jobName} credential step 5`, steps[5], {
      name: TOKEN_NAME,
      shell: "bash",
      run: TOKEN_RUN,
      env: { NODE_AUTH_TOKEN: TOKEN_EXPR },
    });
    checkRunStep(problems, `${jobName} credential step 6`, steps[6], {
      name: want.writeName,
      shell: "bash",
      run: want.writeRun,
      env: { NODE_AUTH_TOKEN: TOKEN_EXPR },
    });
    checkRunStep(problems, `${jobName} credential step 7`, steps[7], {
      name: want.noticeName,
      shell: "bash",
      run: want.noticeRun,
      ...(want.noticeEnv !== undefined ? { env: want.noticeEnv } : {}),
    });

    // The token steps: exact env {NODE_AUTH_TOKEN}; prelude + tree proof; no helper script unwrapped;
    // .npmrc/userconfig/globalconfig checks present; runtime refusal patterns present.
    const tokenSteps = steps.filter((step) => isObject(step?.env) && Object.hasOwn(step.env, "NODE_AUTH_TOKEN"));
    if (tokenSteps.length !== 2) {
      problems.push(`the ${jobName} credential job has ${tokenSteps.length} token steps, expected exactly 2`);
    }
    for (const [index, step] of steps.entries()) {
      const uses = step?.uses;
      if (uses !== undefined) {
        if (![DOWNLOAD_ARTIFACT, SETUP_NODE].includes(String(uses))) {
          problems.push(`the ${jobName} credential job runs ${uses}, outside its exact uses allowlist`);
        }
        continue;
      }
      const run = runOf(step);
      const label = `${jobName} credential step ${index}`;
      if (index === 0 || index === 7) {
        // The refusal and notice steps hold no token and run no npm; they are pinned above.
        continue;
      }
      if (!run.startsWith(PRELUDE)) problems.push(`${label} does not begin with the pinned prelude`);
      if (!run.includes("test ! -e .npmrc")) problems.push(`${label} does not carry the .npmrc refusal`);
      if (!run.includes("NPM_CONFIG_USERCONFIG")) problems.push(`${label} does not check the npm userconfig`);
      if (!run.includes("globalconfig")) problems.push(`${label} does not check the npm globalconfig`);
      const body = run.startsWith(PRELUDE) ? run.slice(PRELUDE.length) : run;
      problems.push(...npmRegistryProblems(label, run));
      problems.push(...tokenHelperScriptProblems(label, body));
      if (/(^|[\s;|&(\x60])npm\s+unpublish\b/i.test(body)) {
        problems.push(`${label} runs npm unpublish; nothing is ever unpublished (DEC-331 (a2), OCTX-838 index 4)`);
      }
      for (const line of body.split("\n")) {
        const trimmed = line.trim();
        if (trimmed.startsWith("#")) continue;
        if (/(^|[\s;|&(\x60])(node|nodejs|bun|bunx|npx|python3?|ruby|perl)\s/.test(trimmed)) {
          problems.push(`${label} invokes a runtime outside the pinned prelude: ${trimmed}`);
        }
        if (/\bgit\s/.test(trimmed) && !trimmed.startsWith("echo ")) {
          problems.push(`${label} runs git in a credential job: ${trimmed}`);
        }
        if (/\bpackage\.json\b/.test(trimmed) && !trimmed.startsWith("echo ")) {
          problems.push(`${label} names repository package.json in a credential job: ${trimmed}`);
        }
        if (trimmed.includes("dist-tag add")) {
          const forwardMove =
            trimmed ===
            'npm dist-tag add "${name}@${VERSION}" latest --registry=https://registry.npmjs.org/ --@opum-ai:registry=https://registry.npmjs.org/';
          const printedRestore = trimmed.startsWith("printf 'npm dist-tag add ");
          if (!forwardMove && !printedRestore) {
            problems.push(
              `${label} carries an executed dist-tag move/restore outside the pinned forward move: ${trimmed}`,
            );
          }
          if (forwardMove && jobName !== "promote") {
            problems.push(`${label} carries an executed dist-tag move in the ${jobName} job`);
          }
        }
      }
      if (Object.hasOwn(step.env ?? {}, "NODE_AUTH_TOKEN")) {
        if (canon(step.env) !== canon({ NODE_AUTH_TOKEN: TOKEN_EXPR })) {
          problems.push(`${label} token env is not exactly {NODE_AUTH_TOKEN}`);
        }
        if (!run.includes(TREE_PROOF)) problems.push(`${label} token step does not carry the pinned npm tree proof`);
        if (!run.includes('token="$(printf')) problems.push(`${label} token step does not check the token presence`);
        if (!run.includes("BA*_ENV") || !run.includes('E""NV') || !run.includes("NODE*_OPTIONS")) {
          problems.push(`${label} token step does not carry the runtime refusal of the dangerous variables`);
        }
      }
      if (index === 6 && run.includes('npm stage publish "$tarball"')) {
        if (!run.includes("--provenance --access public --ignore-scripts --tag latest")) {
          problems.push(`${label} npm stage publish lacks its pinned flags`);
        }
        if (!run.includes(NPM_WRAPPER)) problems.push(`${label} does not carry the pinned /usr/bin/env -i npm wrapper`);
      }
    }
  }

  // The alias job must refuse a tarball whose sha512 is not needs.gate.outputs.alias_integrity
  // (AC1) and must refuse when the consumer-side read fails.
  if (isObject(jobs.alias)) {
    const aliasJson = JSON.stringify(jobs.alias);
    if (!aliasJson.includes("ALIAS_INTEGRITY")) problems.push("the alias job does not read the gate alias_integrity");
    if (!aliasJson.includes("LAUNCHER_INTEGRITY")) {
      problems.push("the alias job does not hold the gate launcher_integrity for its consumer-side read");
    }
    if (!aliasJson.includes("does not resolve for a consumer")) {
      problems.push("the alias job carries no consumer-side resolution refusal");
    }
  }
  // The promote job's forward dist-tag loop names all six platforms and the gate's launcher stage
  // is a fresh `--tag latest` stage.
  if (isObject(jobs.promote)) {
    const promoteJson = JSON.stringify(jobs.promote);
    for (const platform of ["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64", "win32-arm64", "win32-x64"]) {
      if (!promoteJson.includes(`@opum-ai/context-${platform}`)) {
        problems.push(`the promote job does not name the platform @opum-ai/context-${platform}`);
      }
    }
  }

  // OCTX-867: the finalize job. It holds github.token with contents: write + actions: read only
  // (no environment, no id-token, no npm token), sparse-checks-out S, verifies latest and served
  // integrity on all eight, runs the G3 read with --promoted and both source expectations, creates
  // the tag vX at S idempotently, asserts the peel independently, cuts the GitHub Release, and on
  // failure points at the promote dispatch's promotion-record artifact (never unpublishes).
  const finalize = jobs.finalize;
  if (!isObject(finalize)) {
    problems.push("there is no finalize job");
  } else {
    if (!sameKeys(keysOf(finalize), FINALIZE_JOB_KEYS)) {
      problems.push(
        `the finalize job keys are [${keysOf(finalize).join(", ")}], not exactly [${[...FINALIZE_JOB_KEYS].sort().join(", ")}]`,
      );
    }
    for (const forbidden of [
      "environment",
      "env",
      "container",
      "services",
      "outputs",
      "defaults",
      "continue-on-error",
    ]) {
      if (finalize[forbidden] !== undefined) problems.push(`the finalize job carries ${forbidden}`);
    }
    if (finalize.if !== FINALIZE_IF) {
      problems.push(
        `the finalize job if: is ${JSON.stringify(finalize.if)}, not exactly ${JSON.stringify(FINALIZE_IF)}`,
      );
    }
    problems.push(...statusFunctionProblems("job finalize", finalize.if));
    if (JSON.stringify([finalize.needs].flat()) !== JSON.stringify(["gate"])) {
      problems.push("the finalize job does not need exactly [gate]");
    }
    if (canon(finalize.concurrency) !== canon({ group: "release-promote-credential", "cancel-in-progress": false })) {
      problems.push(
        "the finalize job concurrency is not exactly group release-promote-credential, cancel-in-progress false",
      );
    }
    if (canon(finalize.permissions) !== canon({ contents: "write", actions: "read" })) {
      problems.push("the finalize job permissions are not exactly contents: write and actions: read");
    }
    if (typeof finalize["timeout-minutes"] !== "number" || finalize["timeout-minutes"] <= 0) {
      problems.push("the finalize job has no positive timeout-minutes");
    }
    if (/\bsecrets\b/i.test(JSON.stringify(finalize))) problems.push("the finalize job reads a secret");
    if (/id-token/i.test(JSON.stringify(finalize))) problems.push("the finalize job names id-token");
    if (/NODE_AUTH_TOKEN|NPM_STAGE_TOKEN/i.test(JSON.stringify(finalize))) {
      problems.push("the finalize job names an npm token variable");
    }
    if (!JSON.stringify(finalize).includes("${{ github.token }}")) {
      problems.push("the finalize job does not hold github.token for its gh steps");
    }
    const finalizeSteps: Step[] = Array.isArray(finalize.steps) ? finalize.steps : [];
    if (finalizeSteps.length !== 10) {
      problems.push(`the finalize job has ${finalizeSteps.length} steps, expected exactly 10`);
    }
    checkUsesStep(
      problems,
      "finalize step 0",
      finalizeSteps[0],
      {
        uses: CHECKOUT,
        with: {
          ref: "${{ needs.gate.outputs.sha }}",
          "persist-credentials": false,
          "sparse-checkout-cone-mode": false,
          "sparse-checkout": FINALIZE_SPARSE_CHECKOUT,
        },
      },
      true,
    );
    const sparse = String(finalizeSteps[0]?.with?.["sparse-checkout"] ?? "");
    for (const path of FINALIZE_SPARSE_CHECKOUT.split("\n").filter(Boolean)) {
      if (!path.startsWith("/"))
        problems.push(`the finalize sparse-checkout path ${path} is not anchored with a leading /`);
    }
    for (const required of [
      "/package.json",
      "/scripts/release-provenance.mjs",
      "/scripts/verify-promoted-latest.mjs",
      "/scripts/github-release.mjs",
    ]) {
      if (!sparse.includes(required)) problems.push(`the finalize sparse-checkout omits ${required}`);
    }
    checkRunStep(problems, "finalize step 1", finalizeSteps[1], {
      name: FINALIZE_PROVE_NAME,
      shell: "bash",
      run: FINALIZE_PROVE_RUN,
      env: FINALIZE_PROVE_ENV,
    });
    checkUsesStep(
      problems,
      "finalize step 2",
      finalizeSteps[2],
      { uses: SETUP_NODE, with: { "node-version": 24 } },
      true,
    );
    if (finalizeSteps[2]?.with !== undefined && "registry-url" in finalizeSteps[2].with) {
      problems.push("the finalize setup-node carries registry-url, which would write an npm credential into .npmrc");
    }
    checkRunStep(problems, "finalize step 3", finalizeSteps[3], {
      name: FINALIZE_DOWNLOAD_NAME,
      shell: "bash",
      run: FINALIZE_DOWNLOAD_RUN,
      env: FINALIZE_DOWNLOAD_ENV,
    });
    checkRunStep(problems, "finalize step 4", finalizeSteps[4], {
      name: FINALIZE_LATEST_NAME,
      shell: "bash",
      run: FINALIZE_LATEST_RUN,
      env: FINALIZE_LATEST_ENV,
    });
    checkRunStep(problems, "finalize step 5", finalizeSteps[5], {
      name: FINALIZE_G3_NAME,
      shell: "bash",
      run: FINALIZE_G3_RUN,
      env: FINALIZE_G3_ENV,
    });
    const g3 = finalizeSteps[5];
    if (g3 !== undefined) {
      const g3Text = JSON.stringify(g3);
      for (const forbidden of ["--package", "--acknowledge", "--candidate", "--launcher-rc", "--publish-result"]) {
        if (String(g3.run ?? "").includes(forbidden) || g3Text.includes(forbidden)) {
          problems.push(`the finalize G3 step carries the forbidden flag ${forbidden}`);
        }
      }
      if (/github\.sha|\bHEAD\b/.test(g3Text)) {
        problems.push("the finalize G3 step names github.sha or HEAD instead of the gate's proven S");
      }
    }
    checkRunStep(problems, "finalize step 8", finalizeSteps[8], {
      name: FINALIZE_RELEASE_NAME,
      shell: "bash",
      run: FINALIZE_RELEASE_RUN,
      env: FINALIZE_RELEASE_ENV,
    });
    // Steps 6 (tag creation) and 7 (independent peel assertion) carry inline node scripts pinned
    // by their names, envs and required semantics.
    for (const [index, name, env] of [
      [6, FINALIZE_TAG_NAME, FINALIZE_TAG_ENV],
      [7, FINALIZE_PEEL_NAME, FINALIZE_TAG_ENV],
    ] as const) {
      const step = finalizeSteps[index];
      if (step === undefined) {
        problems.push(`finalize step ${index} is missing`);
        continue;
      }
      if (!sameKeys(keysOf(step), ["name", "shell", "env", "run"])) {
        problems.push(
          `finalize step ${index} keys are [${keysOf(step).join(", ")}], not exactly [env, name, run, shell]`,
        );
      }
      if (step.name !== name)
        problems.push(`finalize step ${index} name is ${JSON.stringify(step.name)}, not ${JSON.stringify(name)}`);
      if (step.shell !== "bash")
        problems.push(`finalize step ${index} shell is ${JSON.stringify(step.shell)}, not "bash"`);
      if (canon(step.env) !== canon(env))
        problems.push(`finalize step ${index} env is not exactly its pinned keys and values`);
      if (step.if !== undefined) problems.push(`finalize step ${index} carries an if: ${JSON.stringify(step.if)}`);
    }
    const tagRun = runOf(finalizeSteps[6]);
    for (const needle of [
      "refs/tags/v${process.env.VERSION}",
      "git/ref/tags/v${process.env.VERSION}",
      "git/tags/${current.sha}",
      'api("git/tags", [',
      "message=Release v${process.env.VERSION}",
      "object=${sha}",
      "type=commit",
      'api("git/refs", ["-f", `ref=${refName}`, "-f", `sha=${tagObject.sha}`])',
      "--method",
      "POST",
      "depth >= 8",
      "refusing rather than forcing the tag",
    ]) {
      if (!tagRun.includes(needle)) problems.push(`the finalize tag step lacks ${needle}`);
    }
    if (/\bgit\s+tag\b/.test(tagRun) || /\bgit\s+push\b/.test(tagRun)) {
      problems.push("the finalize tag step runs a local git tag/push instead of the API");
    }
    if (/\bforce\b\s*[:=]\s*(true|1)/.test(tagRun) || tagRun.includes('"force"')) {
      problems.push("the finalize tag step may force a ref");
    }
    const peelRun = runOf(finalizeSteps[7]);
    for (const needle of [
      "git/ref/tags/v${process.env.VERSION}",
      "git/tags/${object.sha}",
      'object.type === "commit"',
      "commit !== sha",
      "peels to commit",
      "depth >= 8",
      "Nothing was released.",
      'execFileSync("gh", ["api"',
    ]) {
      if (!peelRun.includes(needle)) problems.push(`the finalize peel assertion lacks ${needle}`);
    }
    if (peelRun.includes(`${FINALIZE_RELEASE_RUN.trim()}`) && peelRun.includes("github-release.mjs")) {
      problems.push("the finalize peel assertion is not independent of the release step");
    }
    const notice = finalizeSteps[9];
    if (notice === undefined) {
      problems.push("finalize step 9 is missing");
    } else {
      if (!sameKeys(keysOf(notice), ["name", "if", "shell", "env", "run"])) {
        problems.push(
          `finalize step 9 keys are [${keysOf(notice).join(", ")}], not exactly [env, if, name, run, shell]`,
        );
      }
      if (notice.name !== FINALIZE_NOTICE_NAME) {
        problems.push(
          `finalize step 9 name is ${JSON.stringify(notice.name)}, not ${JSON.stringify(FINALIZE_NOTICE_NAME)}`,
        );
      }
      if (notice.if !== "failure()")
        problems.push(`finalize step 9 if: is ${JSON.stringify(notice.if)}, not exactly "failure()"`);
      if (notice.shell !== "bash")
        problems.push(`finalize step 9 shell is ${JSON.stringify(notice.shell)}, not "bash"`);
      if (canon(notice.env) !== canon(FINALIZE_NOTICE_ENV)) {
        problems.push("finalize step 9 env is not exactly its pinned keys and values");
      }
      const noticeRun = runOf(notice);
      for (const needle of [
        "promotion-record",
        "promotion-record.json",
        "packages[].restore",
        "30-day retention",
        "gh run list --workflow release-promote.yml",
        "gh run download <promote-run-id> --name promotion-record",
        "moves no npm dist-tag",
        "nothing is ever unpublished",
      ]) {
        if (!noticeRun.includes(needle)) problems.push(`the finalize failure notice lacks ${needle}`);
      }
    }
    for (const [index, step] of finalizeSteps.entries()) {
      if (step === undefined) continue;
      if (index !== 9 && step.if !== undefined) {
        problems.push(`finalize step ${index} carries an unexpected if: ${JSON.stringify(step.if)}`);
      }
      for (const line of runOf(step).split("\n")) {
        const trimmed = line.trim();
        if (trimmed.startsWith("#") || trimmed.startsWith("echo ") || trimmed.startsWith("printf ")) continue;
        if (/(^|[\s;|&(`])npm\s+unpublish\b/i.test(trimmed)) {
          problems.push(`finalize step ${index} runs npm unpublish; nothing is ever unpublished`);
        }
        if (trimmed.includes("dist-tag add")) {
          problems.push(`finalize step ${index} carries an executed dist-tag move: ${trimmed}`);
        }
      }
    }
    // AC0 (OCTX-867): the finalize job IS the G3 read plus the peel assertion that lets the
    // promote/alias credential routes exist at all. A workflow missing either goes red here.
    if (isObject(jobs.finalize) && isObject(jobs.promote) && isObject(jobs.alias)) {
      if (!finalizeSteps.some((step) => runOf(step) === FINALIZE_G3_RUN)) {
        problems.push("the finalize job does not carry the pinned G3 read");
      }
      if (!finalizeSteps.some((step) => runOf(step).includes("git/ref/tags/v${process.env.VERSION}"))) {
        problems.push("the finalize job does not carry the tag peel assertion");
      }
    }
  }
  return [...new Set(problems)];
}
