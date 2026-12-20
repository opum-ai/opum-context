/**
 * release-promote-workflow.test.ts — `.github/workflows/release-promote.yml`, the credential-free
 * gate in front of DEC-331's promotion (OCTX-838 / OCTX-864), rebound to the stored-candidate route
 * (DEC-317 (a38) and (a44), OCTX-931), with S-vs-M narrowed to M == S by DEC-317 (a47) (OCTX-940).
 *
 * The gate's defining property is NEGATIVE: no environment, no id-token, no npm credential, no
 * checkout. That is exactly what a later "just add the token here" edit removes, so the surface is
 * pinned to one step and one secret. Every refusal is proved BOTH WAYS against a stub `gh` (a
 * positive control plus the negative case), and then the CHECK is mutated -- neutralised, so the
 * same failing fixture passes -- which shows the clause, not something else in the step, refuses.
 *
 * N3 (verdict-context108-9968ee9.md) is folded in: the stub now feeds RAW API payloads through the
 * real `jq` binary on the workflow's own `--jq` projections, `continue-on-error` and a job- or
 * step-level `if:` are refused structurally, `${{` is refused inside any `run:` text, the skipped
 * publish conclusion is covered, and the event, head_branch and compare clauses each have a mutant.
 */

import { describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import * as yaml from "js-yaml";

const ROOT = join(import.meta.dir, "..");
const FILE = join(ROOT, ".github/workflows/release-promote.yml");
const RELEASE_FILE = join(ROOT, ".github/workflows/release.yml");
const REPO = "opum-ai/opum-context";
const S = "b".repeat(40); // the candidate run head S
const M = "c".repeat(40); // the release run head M
const VERSION = "0.15.1";
const RC = "4";
const RUN_ID = "123456";
const CANDIDATE_RUN_ID = "654321";
const ALIAS_INTEGRITY = `sha512-${"A".repeat(86)}==`;
const OTHER_INTEGRITY = `sha512-${"Z".repeat(86)}==`;
const PLATFORMS = ["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64", "win32-arm64", "win32-x64"];
const PUBLISH_JOB = "publish (npm stage, DEC-331)";
const STAGE_CANDIDATE_JOB = "stage from a stored candidate (verify; no credential)";
/** An Actions expression without writing the literal delimiter into JS source. */
const I = (value: string) => ["$", "{{ ", value, " }}"].join("");
const STEP = {
  ref: "Refuse any ref but main",
  inputs: "Refuse malformed inputs",
  run: "Resolve the release run and prove it is this repository's dispatched main run",
  candidate: "Read the release run's staged candidate receipt and bind the candidate run",
  version: "Prove the version at the candidate sha, read through the API (no checkout)",
  receipt: "Read the opum-e2e receipt and require the X alias integrity match",
};

interface Step {
  name?: string;
  run?: string;
  uses?: string;
  with?: Record<string, unknown>;
  env?: Record<string, string>;
  if?: unknown;
  "continue-on-error"?: unknown;
}
interface Job {
  name?: string;
  environment?: string;
  if?: unknown;
  "continue-on-error"?: unknown;
  permissions?: Record<string, string>;
  outputs?: Record<string, string>;
  needs?: string | string[];
  "runs-on"?: unknown;
  env?: Record<string, string>;
  steps?: Step[];
}
interface Workflow {
  on: {
    workflow_dispatch?: {
      inputs?: Record<string, { type?: string; required?: boolean; options?: string[] }>;
    };
  };
  permissions?: Record<string, string>;
  jobs: Record<string, Job>;
}

const raw = () => readFileSync(FILE, "utf8");
const doc = () => yaml.load(raw(), { schema: yaml.JSON_SCHEMA }) as Workflow;
const releaseDoc = () => yaml.load(readFileSync(RELEASE_FILE, "utf8"), { schema: yaml.JSON_SCHEMA }) as Workflow;
const steps = () => doc().jobs.gate?.steps ?? [];
const stepRun = (name: string) => {
  const found = steps().find((step) => step.name === name);
  if (!found?.run) throw new Error(`no runnable step ${name}`);
  return found.run;
};

const integrityFor = (name: string) => (name === "@opum-ai/lore" ? ALIAS_INTEGRITY : `sha512-${"B".repeat(86)}==`);
const candidateTarballs = () => [
  ...PLATFORMS.map((platform) => {
    const name = `@opum-ai/context-${platform}`;
    return {
      name,
      version: VERSION,
      filename: `opum-ai-context-${platform}-${VERSION}.tgz`,
      integrity: integrityFor(name),
      attestation_id: "att-candidate",
    };
  }),
  {
    name: "@opum-ai/context",
    version: VERSION,
    filename: `opum-ai-context-${VERSION}.tgz`,
    integrity: integrityFor("@opum-ai/context"),
    attestation_id: "att-candidate",
  },
  {
    name: "@opum-ai/lore",
    version: VERSION,
    filename: `opum-ai-lore-${VERSION}.tgz`,
    integrity: ALIAS_INTEGRITY,
    attestation_id: "att-candidate",
  },
];
const candidateReceipt = (over: Record<string, unknown> = {}) => ({
  repository: REPO,
  workflow: ".github/workflows/release.yml",
  run_id: Number(CANDIDATE_RUN_ID),
  run_attempt: 1,
  ref: "refs/heads/dev",
  sha: S,
  rc: Number(RC),
  tarballs: candidateTarballs(),
  ...over,
});
const goodCandidateRun = {
  id: Number(CANDIDATE_RUN_ID),
  path: ".github/workflows/release.yml",
  event: "workflow_dispatch",
  repository: { full_name: REPO },
  head_repository: { full_name: REPO },
  status: "completed",
  conclusion: "success",
  head_sha: S,
  head_branch: "dev",
  run_attempt: 1,
};
const aliasBlock = (over: Record<string, unknown> = {}) => ({
  filename: `opum-ai-lore-${VERSION}.tgz`,
  integrity: ALIAS_INTEGRITY,
  ...over,
});
const receipt = (over: Record<string, unknown> = {}) => ({
  kind: "opum.qualification-receipt.v1",
  schemaVersion: 1,
  product: "lore",
  version: VERSION,
  commit: S,
  releaseRunId: Number(CANDIDATE_RUN_ID),
  launcherVersion: VERSION,
  verdict: "QUALIFIED",
  aliasIntegrity: aliasBlock(),
  ...over,
});
const goodRun = {
  path: ".github/workflows/release.yml",
  event: "workflow_dispatch",
  head_branch: "main",
  head_repository: { full_name: REPO },
  conclusion: "success",
  head_sha: M,
};
const goodJobs = [
  { name: PUBLISH_JOB, conclusion: "success" },
  { name: STAGE_CANDIDATE_JOB, conclusion: "success" },
];

interface Fixtures {
  run?: unknown;
  runFails?: boolean;
  jobs?: Record<string, unknown>[] | string;
  jobsFails?: boolean;
  compare?: string;
  compareFails?: boolean;
  compareAncestor?: string;
  compareAncestorFails?: boolean;
  artifacts?: unknown;
  artifactsFails?: boolean;
  downloadFails?: boolean;
  downloadEmpty?: boolean;
  candidateReceipt?: unknown;
  candidateRun?: unknown;
  candidateRunFails?: boolean;
  pkg?: unknown;
  pkgFails?: boolean;
  receipt?: unknown;
  receiptFails?: boolean;
}

function workspace(fixtures: Fixtures = {}) {
  // The stub must feed the RAW payload through the workflow's own --jq expression, so a wrong
  // projection fails here rather than being hidden by a fixture that already applied it.
  if (!Bun.which("jq")) throw new Error("jq is required to exercise the workflow's real --jq projections");
  const root = mkdtempSync(join(tmpdir(), "promote-"));
  // Paths embedded in the bash stub use forward slashes: MSYS bash on Windows accepts C:/...
  // everywhere, while a backslash path is easy for a quoting layer to mangle.
  const sh = (name: string) => join(root, name).replaceAll("\\", "/");
  const bin = join(root, "bin");
  mkdirSync(bin);
  const put = (name: string, value: unknown) =>
    writeFileSync(join(root, name), typeof value === "string" ? value : JSON.stringify(value));
  put("run.json", fixtures.run ?? goodRun);
  put("pkg.json", fixtures.pkg ?? { version: VERSION });
  const jobsValue = fixtures.jobs ?? goodJobs;
  put("jobs.json", typeof jobsValue === "string" ? jobsValue : { total_count: jobsValue.length, jobs: jobsValue });
  put("candidate-receipt.json", fixtures.candidateReceipt ?? candidateReceipt());
  put("candidate-run-fixture.json", fixtures.candidateRun ?? goodCandidateRun);
  put("artifacts.json", fixtures.artifacts ?? { total_count: 1, artifacts: [{ name: "release-candidate-receipt" }] });
  // Not `receipt.json`: the step redirects its own gh read into that name.
  put("fixture-receipt.json", fixtures.receipt ?? receipt());
  const log = join(root, "gh.log");
  writeFileSync(log, "");
  writeFileSync(
    join(bin, "gh"),
    `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "${sh("gh.log")}"
if [ "$1" = "run" ] && [ "$2" = "download" ]; then
  shift 2
  name=""; dir=""
  while [ $# -gt 0 ]; do
    case "$1" in
      --name|-n) name="$2"; shift 2 ;;
      --dir|-D) dir="$2"; shift 2 ;;
      --repo|-R) shift 2 ;;
      *) shift ;;
    esac
  done
  [ "\${DOWNLOAD_FAILS:-0}" = 1 ] && { echo "gh: download failed" >&2; exit 1; }
  if [ "$name" = "release-candidate-receipt" ] && [ -n "$dir" ]; then
    mkdir -p "$dir"
    [ "\${DOWNLOAD_EMPTY:-0}" = 1 ] || cat "${sh("candidate-receipt.json")}" > "$dir/candidate-receipt.json"
    exit 0
  fi
  echo "gh: no such artifact" >&2
  exit 1
fi
[ "$1" = api ] || exit 1
shift
jq_expr=""
url=""
while [ $# -gt 0 ]; do
  case "$1" in
    --jq) jq_expr="$2"; shift 2 ;;
    --paginate|--slurp) shift ;;
    -H) shift 2 ;;
    *) url="$1"; shift ;;
  esac
done
emit() {
  if [ -n "$jq_expr" ]; then jq -r -c "$jq_expr"; else cat; fi
}
case "$url" in
  */actions/runs/*/jobs)
    [ "\${JOBS_FAILS:-0}" = 1 ] && { echo "gh: no jobs" >&2; exit 1; }
    emit < "${sh("jobs.json")}" ;;
  */actions/runs/*/artifacts*)
    [ "\${ARTIFACTS_FAILS:-0}" = 1 ] && { echo "gh: no artifacts" >&2; exit 1; }
    emit < "${sh("artifacts.json")}" ;;
  */actions/runs/${CANDIDATE_RUN_ID})
    [ "\${CANDIDATE_RUN_FAILS:-0}" = 1 ] && { echo "gh: no candidate run" >&2; exit 1; }
    emit < "${sh("candidate-run-fixture.json")}" ;;
  */actions/runs/*)
    [ "\${RUN_FAILS:-0}" = 1 ] && { echo "gh: no run" >&2; exit 1; }
    emit < "${sh("run.json")}" ;;
  */compare/*)
    key="\${url#*/compare/}"
    if [ "$key" = "${M}...main" ]; then
      [ "\${COMPARE_FAILS:-0}" = 1 ] && { echo "gh: no compare" >&2; exit 1; }
      status="\${COMPARE_STATUS:-ahead}"
    elif [ "$key" = "${S}...${S}" ] || [ "$key" = "${S}...${M}" ]; then
      [ "\${COMPARE_ANCESTOR_FAILS:-0}" = 1 ] && { echo "gh: no compare" >&2; exit 1; }
      status="\${COMPARE_ANCESTOR_STATUS:-identical}"
    else
      echo "gh: unexpected compare $key" >&2; exit 1
    fi
    printf '{"status":"%s"}\\n' "$status" | emit ;;
  */contents/package.json?ref=*)
    [ "\${PKG_FAILS:-0}" = 1 ] && { echo "gh: 404" >&2; exit 1; }
    emit < "${sh("pkg.json")}" ;;
  */contents/receipts/lore/*)
    [ "\${RECEIPT_FAILS:-0}" = 1 ] && { echo "gh: 404" >&2; exit 1; }
    emit < "${sh("fixture-receipt.json")}" ;;
  *) echo "gh: unexpected url $url" >&2; exit 1 ;;
esac
`,
  );
  chmodSync(join(bin, "gh"), 0o755);
  const output = join(root, "out.txt");
  writeFileSync(output, "");
  const invokeScript = (script: string, env: Record<string, string>) => {
    // Run the step from a FILE, never `bash -c <script>`: on the Windows runner an argument this
    // long (the candidate step is 11,798 chars) is truncated around 8 KiB, and the truncated
    // `node -e '...'` block surfaces as "line 77: unexpected EOF while looking for matching `'`".
    // A step file has no command-line length limit on any OS, and GitHub's runner runs steps from
    // a file too.
    writeFileSync(join(root, "step.sh"), script);
    const result = Bun.spawnSync({
      cmd: ["bash", "-e", "step.sh"],
      cwd: root,
      env: {
        ...process.env,
        PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
        GITHUB_OUTPUT: output,
        RUN_FAILS: fixtures.runFails ? "1" : "0",
        JOBS_FAILS: fixtures.jobsFails ? "1" : "0",
        ARTIFACTS_FAILS: fixtures.artifactsFails ? "1" : "0",
        DOWNLOAD_FAILS: fixtures.downloadFails ? "1" : "0",
        DOWNLOAD_EMPTY: fixtures.downloadEmpty ? "1" : "0",
        CANDIDATE_RUN_FAILS: fixtures.candidateRunFails ? "1" : "0",
        COMPARE_FAILS: fixtures.compareFails ? "1" : "0",
        COMPARE_STATUS: fixtures.compare ?? "ahead",
        COMPARE_ANCESTOR_FAILS: fixtures.compareAncestorFails ? "1" : "0",
        COMPARE_ANCESTOR_STATUS: fixtures.compareAncestor ?? "identical",
        PKG_FAILS: fixtures.pkgFails ? "1" : "0",
        RECEIPT_FAILS: fixtures.receiptFails ? "1" : "0",
        ...env,
      } as Record<string, string>,
    });
    return {
      code: result.exitCode,
      out: result.stdout.toString() + result.stderr.toString(),
      output: readFileSync(output, "utf8"),
      calls: readFileSync(log, "utf8"),
    };
  };
  return {
    invokeScript,
    invoke: (name: string, env: Record<string, string>) => invokeScript(stepRun(name), env),
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

describe("shape and credential surface (DEC-331 a1(1), a3; N3)", () => {
  test("the gate job is credential-free, with one secret in one step and no checkout (the job list is pinned)", () => {
    const workflow = doc();
    expect(Object.keys(workflow.on)).toEqual(["workflow_dispatch"]);
    const inputs = workflow.on.workflow_dispatch?.inputs ?? {};
    expect([inputs.phase?.type, inputs.phase?.options, inputs.phase?.required]).toEqual([
      "choice",
      ["promote", "alias", "finalize"],
      true,
    ]);
    expect([inputs.version?.type, inputs.version?.required]).toEqual(["string", true]);
    expect([inputs.run_id?.type, inputs.run_id?.required]).toEqual(["string", true]);
    expect([inputs.launcher_rc?.type, inputs.launcher_rc?.required]).toEqual(["number", true]);
    expect(workflow.permissions).toEqual({ contents: "read" });
    // OCTX-865 added the credential-free plan job and the promote/alias jobs; OCTX-867 added
    // finalize (latest verification, attestations, GitHub Release).
    expect(Object.keys(workflow.jobs)).toEqual(["gate", "plan", "promote", "alias", "finalize"]);
    const gate = workflow.jobs.gate ?? {};
    expect(gate.environment).toBeUndefined();
    expect(gate.if).toBeUndefined();
    expect(gate.permissions).toEqual({ contents: "read", actions: "read" });
    expect(steps().filter((step) => step.uses !== undefined)).toHaveLength(0);
    expect(steps()[0]?.name).toBe(STEP.ref);
    // OCTX-865 build requirement (1): the three whole-file assertions are rescoped to the gate job,
    // not deleted. Gate carries exactly one secret reference, in one step; no npm token and no
    // secrets.GITHUB_TOKEN anywhere in the gate; the receipt token appears once in the whole file.
    const gateText = JSON.stringify(gate);
    expect(gateText.match(/secrets\.[A-Za-z0-9_]+/g)).toEqual(["secrets.E2E_RECEIPT_READ_TOKEN"]);
    expect(
      steps()
        .filter((step) => JSON.stringify(step).includes("secrets."))
        .map((step) => step.name),
    ).toEqual([STEP.receipt]);
    expect(gateText).not.toMatch(/secrets\.GITHUB_TOKEN|NPM_STAGE_TOKEN/);
    expect(raw().match(/secrets\.E2E_RECEIPT_READ_TOKEN/g)).toEqual(["secrets.E2E_RECEIPT_READ_TOKEN"]);
    // OCTX-931 (a38)/(a44), narrowed by (a47): S is the proven commit and the tag target, M the
    // release run head (which MUST EQUAL S).
    expect(gate.outputs?.sha).toContain("steps.candidate.outputs.sha");
    expect(gate.outputs?.release_sha).toContain("steps.staging.outputs.release_sha");
    expect(gate.outputs?.version).toContain("steps.version.outputs.version");
    expect(gate.outputs?.launcher_version).toContain("steps.version.outputs.launcher_version");
    expect(gate.outputs?.alias_integrity).toContain("steps.receipt.outputs.alias_integrity");
    // OCTX-865 additive gate outputs the credential-free plan job binds the dispatch to.
    expect(gate.outputs?.candidate_run_id).toContain("steps.candidate.outputs.candidate_run_id");
    expect(gate.outputs?.launcher_integrity).toContain("steps.candidate.outputs.launcher_integrity");
  });

  test("N3 + OCTX-865 (3) + OCTX-867: no continue-on-error, no ${{ inside run:, no gate-side if:, and phase/candidate status functions only where pinned", () => {
    const workflow = doc();
    const phaseIfs: Record<string, string> = {
      plan: "inputs.phase == 'promote' || inputs.phase == 'alias'",
      promote: "inputs.phase == 'promote'",
      alias: "inputs.phase == 'alias'",
      finalize: "inputs.phase == 'finalize'",
    };
    // OCTX-867: the finalize job's ONLY step-level status function is the on-failure restore
    // notice, narrowly pinned by name. Any other step's status function is refused.
    const FINALIZE_FAILURE_NOTICE = "Print the restore instructions on failure (never unpublish)";
    const statusFunction = /!?\s*\b(?:always|failure|cancelled)\s*\(\s*\)/i;
    for (const [jobId, job] of Object.entries(workflow.jobs)) {
      expect(`${jobId}.continue-on-error=${String(job["continue-on-error"])}`).toBe(
        `${jobId}.continue-on-error=undefined`,
      );
      if (jobId === "gate") {
        expect(`${jobId}.if=${String(job.if)}`).toBe(`${jobId}.if=undefined`);
      } else {
        expect(job.if, `${jobId} phase guard`).toBe(phaseIfs[jobId]);
        expect(statusFunction.test(String(job.if)), `${jobId} status function`).toBe(false);
      }
      for (const step of job.steps ?? []) {
        expect(`${jobId}/${step.name}/continue-on-error=${String(step["continue-on-error"])}`).toBe(
          `${jobId}/${step.name}/continue-on-error=undefined`,
        );
        if (jobId === "gate") {
          expect(`${jobId}/${step.name}/if=${String(step.if)}`).toBe(`${jobId}/${step.name}/if=undefined`);
        } else if (step.if !== undefined) {
          if (jobId === "finalize" && step.name === FINALIZE_FAILURE_NOTICE) {
            expect(`${jobId}/${step.name}/if=${String(step.if)}`).toBe(`${jobId}/${step.name}/if=failure()`);
          } else {
            // OCTX-865 (3): no phase-job status function at step level either; the only step guards
            // are the pinned stage_needed and promote-record conditions.
            expect(statusFunction.test(String(step.if)), `${jobId}/${step.name} status function`).toBe(false);
            expect([
              "needs.plan.outputs.stage_needed == 'true'",
              "steps.decide.outputs.stage_needed == 'true'",
              "inputs.phase == 'promote'",
            ]).toContain(String(step.if));
          }
        }
        if (typeof step.run === "string") {
          expect(`${jobId}/${step.name}:${step.run.includes("${{")}`).toBe(`${jobId}/${step.name}:false`);
        }
      }
    }
  });

  test("the two release.yml job names the gate reads match the parsed release.yml", () => {
    const releaseJobNames = Object.values(releaseDoc().jobs).map((job) => (job as Job & { name?: string }).name);
    expect(releaseJobNames).toContain(PUBLISH_JOB);
    expect(releaseJobNames).toContain(STAGE_CANDIDATE_JOB);
    expect(stepRun(STEP.run)).toContain(PUBLISH_JOB);
    expect(stepRun(STEP.run)).toContain(STAGE_CANDIDATE_JOB);
  });

  test("N2: the receipt parser runs under env -u GH_TOKEN so only gh holds the receipt token", () => {
    const script = stepRun(STEP.receipt);
    expect(script).toContain("out=\"$(env -u GH_TOKEN node -e '");
    expect(script.match(/env -u GH_TOKEN node -e/g)).toHaveLength(1);
    const receiptStep = steps().find((step) => step.name === STEP.receipt);
    expect(receiptStep?.env?.GH_TOKEN).toBe(I("secrets.E2E_RECEIPT_READ_TOKEN"));
  });

  test("step wiring: each step reads the previous step's output and the right sha/run (F1)", () => {
    const envOf = (name: string) => steps().find((step) => step.name === name)?.env;
    // The isolated step tests inject their own env; a swapped wiring (e.g. SHA = the staging M, or
    // RELEASE_SHA = the candidate S) would leave them green and break the gate in production.
    expect(envOf(STEP.run)).toEqual({
      GH_TOKEN: I("github.token"),
      RUN_ID: I("inputs.run_id"),
      REPOSITORY: I("github.repository"),
    });
    expect(envOf(STEP.candidate)).toEqual({
      GH_TOKEN: I("github.token"),
      RUN_ID: I("inputs.run_id"),
      REPOSITORY: I("github.repository"),
      VERSION: I("inputs.version"),
      LAUNCHER_RC: I("inputs.launcher_rc"),
      RELEASE_SHA: I("steps.staging.outputs.release_sha"),
    });
    expect(envOf(STEP.version)).toEqual({
      GH_TOKEN: I("github.token"),
      REPOSITORY: I("github.repository"),
      SHA: I("steps.candidate.outputs.sha"),
      VERSION: I("inputs.version"),
    });
    expect(envOf(STEP.receipt)).toEqual({
      GH_TOKEN: I("secrets.E2E_RECEIPT_READ_TOKEN"),
      GH_HOST: "github.com",
      VERSION: I("inputs.version"),
      SHA: I("steps.candidate.outputs.sha"),
      CANDIDATE_RUN_ID: I("steps.candidate.outputs.candidate_run_id"),
      CANDIDATE_ALIAS_INTEGRITY: I("steps.candidate.outputs.alias_integrity"),
    });
  });
});

describe("finalize (OCTX-867): structure, credential surface, G3 over all eight at X, and the peel gate", () => {
  const PROVENANCE_PATH = join(ROOT, "scripts/release-provenance.mjs");
  const FINALIZE_STEP_NAMES = [
    "Prove the checked-out commit is the candidate sha S and equals the release head M",
    "Download the release run's candidate receipt",
    "Verify latest and served dist.integrity on all eight packages",
    "Verify the promoted release's attestations (DEC-331 G3)",
    "Create the release tag at the candidate sha S (idempotent, never force)",
    "Assert the release tag peels to the candidate sha S (second gate)",
    "Cut the GitHub Release",
    "Print the restore instructions on failure (never unpublish)",
  ];
  const FINALIZE_SPARSE =
    "/package.json\n/scripts/release-provenance.mjs\n/scripts/verify-promoted-latest.mjs\n/scripts/github-release.mjs\n/scripts/pair-receipt.mjs\n/scripts/is-main.mjs\n";
  const finalizeJob = () => doc().jobs.finalize ?? {};
  const finalizeSteps = () => finalizeJob().steps ?? [];
  const stepNamed = (name: string) => {
    const matches = finalizeSteps().filter((step) => step.name === name);
    expect(matches, name).toHaveLength(1);
    return matches[0] as Step;
  };

  test("GREEN: the finalize job holds github.token with contents: write + actions: read only and sparse-checks-out S", () => {
    const job = doc().jobs.finalize ?? {};
    expect(job.name).toBe("finalize (latest verification, attestations, GitHub Release)");
    expect(job.if).toBe("inputs.phase == 'finalize'");
    expect(job.needs).toEqual(["gate"]);
    expect(job["runs-on"]).toBe("ubuntu-latest");
    expect((job as Job & { "timeout-minutes"?: number })["timeout-minutes"]).toBe(30);
    expect((job as Job & { concurrency?: unknown }).concurrency).toEqual({
      group: "release-promote-credential",
      "cancel-in-progress": false,
    });
    expect(job.permissions).toEqual({ contents: "write", actions: "read" });
    expect(job.environment).toBeUndefined();
    expect(job.env).toBeUndefined();
    const text = JSON.stringify(job);
    expect(text).not.toMatch(/\bsecrets\b/i);
    expect(text).not.toContain("id-token");
    expect(text).not.toMatch(/NODE_AUTH_TOKEN|NPM_STAGE_TOKEN/);
    expect(text).toContain(I("github.token"));
    // Ten steps: checkout, setup-node, and eight pinned run steps.
    expect(
      finalizeSteps()
        .map((step) => step.name ?? step.uses)
        .filter(Boolean),
    ).toEqual([
      "actions/checkout@d23441a48e516b6c34aea4fa41551a30e30af803",
      FINALIZE_STEP_NAMES[0],
      "actions/setup-node@a0853c24544627f65ddf259abe73b1d18a591444",
      ...FINALIZE_STEP_NAMES.slice(1),
    ]);
    const usesSteps = finalizeSteps().filter((step) => step.uses !== undefined);
    expect(usesSteps.map((step) => step.uses)).toEqual([
      "actions/checkout@d23441a48e516b6c34aea4fa41551a30e30af803",
      "actions/setup-node@a0853c24544627f65ddf259abe73b1d18a591444",
    ]);
    const checkout = usesSteps[0] as Step;
    expect(checkout.with).toEqual({
      ref: I("needs.gate.outputs.sha"),
      "persist-credentials": false,
      "sparse-checkout-cone-mode": false,
      "sparse-checkout": FINALIZE_SPARSE,
    });
    const setup = usesSteps[1] as Step;
    expect(setup.with).toEqual({ "node-version": 24 });
    expect("registry-url" in (setup.with ?? {})).toBe(false);
    for (const step of finalizeSteps()) {
      expect(step["continue-on-error"]).toBeUndefined();
      if (typeof step.run === "string") {
        expect(`${step.name ?? "(unnamed)"}:${step.run.includes("${{")}`).toBe(`${step.name ?? "(unnamed)"}:false`);
      }
    }
    // Only the on-failure notice carries a step-level if:, pinned to failure().
    const notice = stepNamed(FINALIZE_STEP_NAMES[7]!);
    expect(notice.if).toBe("failure()");
    for (const step of finalizeSteps()) {
      if (step.name === FINALIZE_STEP_NAMES[7]) continue;
      expect(step.if).toBeUndefined();
    }
    // The failure notice points at the promote dispatch's promotion-record artifact and never
    // unpublishes; finalize executes no dist-tag move and no unpublish anywhere.
    const noticeRun = notice.run ?? "";
    for (const needle of [
      "promotion-record",
      "promotion-record.json",
      "packages[].restore",
      "30-day retention",
      "gh run download <promote-run-id> --name promotion-record",
      "nothing is ever unpublished",
    ]) {
      expect(noticeRun, needle).toContain(needle);
    }
    for (const step of finalizeSteps()) {
      for (const line of (step.run ?? "").split("\n")) {
        const trimmed = line.trim();
        expect(trimmed, step.name ?? "(unnamed)").not.toMatch(/(^|[\s;|&(`])npm\s+unpublish\b/i);
        if (!trimmed.startsWith("echo ") && !trimmed.startsWith("printf ")) {
          expect(trimmed, step.name ?? "(unnamed)").not.toContain("dist-tag add");
        }
      }
    }
    // The tag is created at S via the API (never force) and the peel is asserted independently.
    const tag = stepNamed(FINALIZE_STEP_NAMES[4]!);
    expect(tag.env?.SHA).toBe(I("needs.gate.outputs.sha"));
    expect(tag.run ?? "").toContain("git/ref/tags/v${process.env.VERSION}");
    expect(tag.run ?? "").toContain("type=commit");
    expect(tag.run ?? "").not.toMatch(/\bgit\s+(tag|push)\b/);
    const peel = stepNamed(FINALIZE_STEP_NAMES[5]!);
    expect(peel.run ?? "").toContain("git/ref/tags/v${process.env.VERSION}");
    expect(peel.run ?? "").toContain("commit !== sha");
    const release = stepNamed(FINALIZE_STEP_NAMES[6]!);
    expect(release.run).toBe('set -euo pipefail\nnode scripts/github-release.mjs --version "$VERSION" --create\n');
    // The latest verification step is fed the gate's S, X and the dispatch launcher_rc.
    const latest = stepNamed(FINALIZE_STEP_NAMES[2]!);
    expect(latest.env).toEqual({
      VERSION: I("needs.gate.outputs.version"),
      REPOSITORY: I("github.repository"),
      SHA: I("needs.gate.outputs.sha"),
      LAUNCHER_RC: I("inputs.launcher_rc"),
      WAIT_SECONDS: I("vars.PROVENANCE_WAIT_SECONDS || 180"),
    });
    expect(latest.run ?? "").toContain("node scripts/verify-promoted-latest.mjs");
    // The script it runs is built-ins only and exists beside release-provenance.mjs.
    const verifier = readFileSync(join(ROOT, "scripts", "verify-promoted-latest.mjs"), "utf8");
    expect(verifier).not.toMatch(/from\s+["']\.\//);
  });

  // ── AC1: the G3 step's INVOCATION is pinned, and no flag may leave a refusal off ────────────
  const EXPECTED_CONTROL = "@opum-ai/lore@0.6.0";
  const EXPECTED_RUN =
    'node scripts/release-provenance.mjs --post --promoted --require-attestations --control "$CONTROL" --wait-seconds "$PROVENANCE_WAIT_SECONDS" --expect-repo "$EXPECT_REPO" --expect-commit "$PROVEN_SHA"';
  const RUN_ANCHOR = "        run: node scripts/release-provenance.mjs --post --promoted";
  const g3StepOf = (workflow: Workflow): Step => {
    const matches = (workflow.jobs.finalize?.steps ?? []).filter(
      (step) => step.name === "Verify the promoted release's attestations (DEC-331 G3)",
    );
    expect(matches).toHaveLength(1);
    return matches[0] as Step;
  };
  const scriptControl = () => {
    const match = /const CONTROL_SPEC = "([^"]+)";/.exec(readFileSync(PROVENANCE_PATH, "utf8"));
    expect(match).not.toBeNull();
    return match?.[1];
  };
  type CheckName =
    | "exactRun"
    | "hasPost"
    | "hasPromoted"
    | "hasRequireAttestations"
    | "hasControlFlag"
    | "hasExpectRepoFlag"
    | "hasExpectCommitFlag"
    | "noPackage"
    | "noAcknowledge"
    | "noCandidate"
    | "noLauncherRc"
    | "noPublishResult"
    | "noContinueOnError"
    | "noStepIf"
    | "envKeysExact"
    | "expectRepoValue"
    | "expectCommitValue"
    | "controlValue"
    | "waitValue"
    | "noGithubSha"
    | "noNpmToken";
  const g3Checks = (step: Step): Record<CheckName, boolean> => {
    const run = step.run ?? "";
    const stepText = JSON.stringify(step);
    return {
      exactRun: run === EXPECTED_RUN,
      hasPost: run.includes("--post "),
      hasPromoted: run.includes(" --promoted"),
      hasRequireAttestations: run.includes(" --require-attestations"),
      hasControlFlag: run.includes(' --control "$CONTROL"'),
      hasExpectRepoFlag: run.includes(' --expect-repo "$EXPECT_REPO"'),
      hasExpectCommitFlag: run.includes(' --expect-commit "$PROVEN_SHA"'),
      noPackage: !stepText.includes("--package"),
      noAcknowledge: !stepText.includes("--acknowledge"),
      noCandidate: !stepText.includes("--candidate"),
      noLauncherRc: !stepText.includes("--launcher-rc"),
      noPublishResult: !stepText.includes("--publish-result"),
      noContinueOnError: step["continue-on-error"] === undefined,
      noStepIf: step.if === undefined,
      envKeysExact:
        JSON.stringify(Object.keys(step.env ?? {}).sort()) ===
        JSON.stringify(["CONTROL", "EXPECT_REPO", "PROVENANCE_WAIT_SECONDS", "PROVEN_SHA"].sort()),
      expectRepoValue: step.env?.EXPECT_REPO === I("github.repository"),
      expectCommitValue: step.env?.PROVEN_SHA === I("needs.gate.outputs.sha"),
      controlValue: step.env?.CONTROL === EXPECTED_CONTROL && scriptControl() === EXPECTED_CONTROL,
      waitValue: step.env?.PROVENANCE_WAIT_SECONDS === I("vars.PROVENANCE_WAIT_SECONDS || 180"),
      noGithubSha: !stepText.includes("github.sha") && !/\bHEAD\b/.test(stepText),
      noNpmToken: !/NODE_AUTH_TOKEN|NPM_STAGE_TOKEN|secrets\./.test(stepText),
    };
  };
  const allGreen: Record<CheckName, boolean> = {
    exactRun: true,
    hasPost: true,
    hasPromoted: true,
    hasRequireAttestations: true,
    hasControlFlag: true,
    hasExpectRepoFlag: true,
    hasExpectCommitFlag: true,
    noPackage: true,
    noAcknowledge: true,
    noCandidate: true,
    noLauncherRc: true,
    noPublishResult: true,
    noContinueOnError: true,
    noStepIf: true,
    envKeysExact: true,
    expectRepoValue: true,
    expectCommitValue: true,
    controlValue: true,
    waitValue: true,
    noGithubSha: true,
    noNpmToken: true,
  };

  test("GREEN: the real workflow passes every G3 invocation check (expected repo + expected commit, all four refusals engaged)", () => {
    expect(g3Checks(g3StepOf(doc()))).toEqual(allGreen);
  });

  const mutations: [string, (text: string) => string, CheckName[]][] = [
    [
      "--post dropped",
      (text) => text.replace(EXPECTED_RUN, EXPECTED_RUN.replace("--post ", "")),
      ["exactRun", "hasPost"],
    ],
    [
      "--promoted dropped",
      (text) => text.replace(EXPECTED_RUN, EXPECTED_RUN.replace(" --promoted", "")),
      ["exactRun", "hasPromoted"],
    ],
    [
      "--require-attestations dropped",
      (text) => text.replace(EXPECTED_RUN, EXPECTED_RUN.replace(" --require-attestations", "")),
      ["exactRun", "hasRequireAttestations"],
    ],
    [
      "--control dropped",
      (text) => text.replace(EXPECTED_RUN, EXPECTED_RUN.replace(' --control "$CONTROL"', "")),
      ["exactRun", "hasControlFlag"],
    ],
    [
      "--expect-repo dropped",
      (text) => text.replace(EXPECTED_RUN, EXPECTED_RUN.replace(' --expect-repo "$EXPECT_REPO"', "")),
      ["exactRun", "hasExpectRepoFlag"],
    ],
    [
      "--expect-commit dropped",
      (text) => text.replace(EXPECTED_RUN, EXPECTED_RUN.replace(' --expect-commit "$PROVEN_SHA"', "")),
      ["exactRun", "hasExpectCommitFlag"],
    ],
    [
      "--package narrows the set",
      (text) => text.replace(RUN_ANCHOR, `${RUN_ANCHOR} --package @opum-ai/context`),
      ["exactRun", "noPackage"],
    ],
    [
      "--acknowledge waives the gate",
      (text) => text.replace(RUN_ANCHOR, `${RUN_ANCHOR} --acknowledge OCTX-866`),
      ["exactRun", "noAcknowledge"],
    ],
    [
      "--candidate narrows the set",
      (text) => text.replace(RUN_ANCHOR, `${RUN_ANCHOR} --candidate`),
      ["exactRun", "noCandidate"],
    ],
    [
      "--launcher-rc given",
      (text) => text.replace(RUN_ANCHOR, `${RUN_ANCHOR} --launcher-rc 1`),
      ["exactRun", "noLauncherRc"],
    ],
    [
      "--publish-result given",
      (text) => text.replace(RUN_ANCHOR, `${RUN_ANCHOR} --publish-result success`),
      ["exactRun", "noPublishResult"],
    ],
    [
      "continue-on-error stops the step failing",
      (text) => text.replace(RUN_ANCHOR, `        continue-on-error: true\n${RUN_ANCHOR}`),
      ["noContinueOnError"],
    ],
    [
      "a step-level if: skips the step",
      (text) => text.replace(RUN_ANCHOR, `        if: false\n${RUN_ANCHOR}`),
      ["noStepIf"],
    ],
    [
      "CONTROL env is not the script's control",
      (text) => text.replace(`CONTROL: "${EXPECTED_CONTROL}"`, 'CONTROL: "@opum-ai/lore@0.6.1"'),
      ["controlValue"],
    ],
    [
      "EXPECT_REPO is not github.repository",
      (text) =>
        text.replace(
          `EXPECT_REPO: ${I("github.repository")}`,
          `EXPECT_REPO: ${I("github.event.repository.full_name")}`,
        ),
      ["expectRepoValue"],
    ],
    [
      "PROVEN_SHA is github.sha",
      (text) => text.replace(`PROVEN_SHA: ${I("needs.gate.outputs.sha")}`, `PROVEN_SHA: ${I("github.sha")}`),
      ["expectCommitValue", "noGithubSha"],
    ],
    [
      "PROVENANCE_WAIT_SECONDS env changed",
      (text) =>
        text.replace(
          `PROVENANCE_WAIT_SECONDS: ${I("vars.PROVENANCE_WAIT_SECONDS || 180")}`,
          "PROVENANCE_WAIT_SECONDS: 30",
        ),
      ["waitValue"],
    ],
  ];
  for (const [label, mutate, expectedFailed] of mutations) {
    test(`RED: ${label} is detected`, () => {
      const original = raw();
      const mutated = mutate(original);
      expect(mutated).not.toBe(original);
      const checks = g3Checks(g3StepOf(yaml.load(mutated, { schema: yaml.JSON_SCHEMA }) as Workflow));
      const failed = (Object.keys(checks) as CheckName[]).filter((name) => !checks[name]).sort();
      expect(failed).toEqual([...expectedFailed].sort());
    });
  }
});

const runEnv = () => ({ RUN_ID, REPOSITORY: REPO, GH_TOKEN: "stub" });

describe("the executable refusals, proved both ways", () => {
  test("ref and input gates: main and valid values pass; anything else exits 2 before any API read", () => {
    const cases: [string, Record<string, string>, number, string][] = [
      [STEP.ref, { REF: "refs/heads/main" }, 0, ""],
      [STEP.inputs, { PHASE: "promote", VERSION, RUN_ID, LAUNCHER_RC: RC }, 0, ""],
      [STEP.ref, { REF: "refs/tags/v0.15.1" }, 2, "dispatched from main only"],
      [STEP.ref, { REF: "refs/heads/dev" }, 2, "dispatched from main only"],
      [STEP.inputs, { PHASE: "publish", VERSION, RUN_ID: "1", LAUNCHER_RC: RC }, 2, "phase must be"],
      [STEP.inputs, { PHASE: "promote", VERSION: "0.15", RUN_ID: "1", LAUNCHER_RC: RC }, 2, "version must be"],
      [STEP.inputs, { PHASE: "promote", VERSION: "01.2.3", RUN_ID: "1", LAUNCHER_RC: RC }, 2, "version must be"],
      [STEP.inputs, { PHASE: "promote", VERSION: "1.02.3", RUN_ID: "1", LAUNCHER_RC: RC }, 2, "version must be"],
      [STEP.inputs, { PHASE: "promote", VERSION, RUN_ID: "0", LAUNCHER_RC: RC }, 2, "run_id must be"],
      [STEP.inputs, { PHASE: "promote", VERSION, RUN_ID: "01", LAUNCHER_RC: RC }, 2, "run_id must be"],
      [STEP.inputs, { PHASE: "promote", VERSION, RUN_ID: "1x", LAUNCHER_RC: RC }, 2, "run_id must be"],
      [STEP.inputs, { PHASE: "promote", VERSION, RUN_ID: "1", LAUNCHER_RC: "01" }, 2, "launcher_rc must be"],
      [STEP.inputs, { PHASE: "promote", VERSION, RUN_ID: "1", LAUNCHER_RC: "0" }, 2, "launcher_rc must be"],
      [STEP.inputs, { PHASE: "promote", VERSION, RUN_ID: "1", LAUNCHER_RC: "1x" }, 2, "launcher_rc must be"],
    ];
    for (const [name, env, code, message] of cases) {
      const ws = workspace();
      try {
        const r = ws.invoke(name, env);
        expect(`${name}:${r.code}`).toBe(`${name}:${code}`);
        if (message) expect(r.out).toContain(message);
        expect(r.calls).toBe("");
      } finally {
        ws.cleanup();
      }
    }
  });

  test("release-run proof: every clause refuses, and a mutation shows each clause is what refuses", () => {
    const ok = workspace();
    try {
      const r = ok.invoke(STEP.run, runEnv());
      expect(r.code, r.out).toBe(0);
      expect(r.output).toContain(`release_sha=${M}`);
      expect(r.calls).toContain(`compare/${M}...main`);
      expect(r.calls).toContain("/jobs");
      expect(r.calls).toContain("--paginate");
      expect(r.calls).toContain("--jq .jobs[] | {name: .name, conclusion: .conclusion}");
    } finally {
      ok.cleanup();
    }
    const refusals: [Record<string, unknown>, string][] = [
      [{ path: ".github/workflows/ci.yml" }, "was started from"],
      [{ event: "pull_request" }, "has event"],
      [{ head_branch: "dev" }, "ran from branch"],
      [{ head_repository: { full_name: "attacker/x" } }, "head repository"],
      [{ conclusion: "failure" }, "concluded"],
      [{ head_sha: "nope" }, "no readable head_sha"],
    ];
    for (const [over, message] of refusals) {
      const ws = workspace({ run: { ...goodRun, ...over } });
      try {
        const r = ws.invoke(STEP.run, runEnv());
        expect(r.code).toBe(2);
        expect(r.out).toContain(message);
        expect(r.output).toBe("");
      } finally {
        ws.cleanup();
      }
    }
    const identical = workspace({ compare: "identical" });
    try {
      const r = identical.invoke(STEP.run, runEnv());
      expect(r.code, r.out).toBe(0);
      expect(r.output).toContain(`release_sha=${M}`);
    } finally {
      identical.cleanup();
    }
    for (const compare of ["behind", "diverged"]) {
      const ws = workspace({ compare });
      try {
        const r = ws.invoke(STEP.run, runEnv());
        expect(r.code).toBe(2);
        expect(r.out).toContain("is NOT on main");
        expect(r.output).toBe("");
      } finally {
        ws.cleanup();
      }
    }
    const readRefusals: [Fixtures, string][] = [
      [{ runFails: true }, "could not read run"],
      [{ jobsFails: true }, "could not read the jobs"],
      [{ run: "not json" }, "was not JSON"],
      // The real --jq projection refuses a malformed jobs payload before the node parse runs; the
      // node NDJSON guard backstops a truncated read. Both refuse with no output.
      [{ jobs: "not-ndjson" }, "could not read the jobs"],
    ];
    for (const [fixtures, message] of readRefusals) {
      const ws = workspace(fixtures);
      try {
        const r = ws.invoke(STEP.run, runEnv());
        expect(r.code).toBe(2);
        expect(r.out).toContain(message);
        expect(r.output).toBe("");
      } finally {
        ws.cleanup();
      }
    }
    // N4: a `%` in the compare answer is escaped once more, so the runner prints it literally
    // instead of decoding `%0A` as a newline.
    const escaped = workspace({ compare: "weird%0Avalue" });
    try {
      const r = escaped.invoke(STEP.run, runEnv());
      expect(r.code).toBe(2);
      expect(r.out).toContain("weird%250Avalue");
    } finally {
      escaped.cleanup();
    }
    const failed = workspace({ compareFails: true });
    try {
      const r = failed.invoke(STEP.run, runEnv());
      expect(r.code).toBe(2);
      expect(r.out).toContain("could not ask whether");
    } finally {
      failed.cleanup();
    }
    const jobRefusals: [Record<string, unknown>[], string][] = [
      [[], "not exactly one"],
      [
        [
          { name: PUBLISH_JOB, conclusion: "success" },
          { name: PUBLISH_JOB, conclusion: "success" },
          { name: STAGE_CANDIDATE_JOB, conclusion: "success" },
        ],
        "not exactly one",
      ],
      [
        [
          { name: PUBLISH_JOB, conclusion: "failure" },
          { name: STAGE_CANDIDATE_JOB, conclusion: "success" },
        ],
        "concluded",
      ],
      // N3: the realistic rehearsal case -- a publish:false run leaves publish skipped.
      [
        [
          { name: PUBLISH_JOB, conclusion: "skipped" },
          { name: STAGE_CANDIDATE_JOB, conclusion: "success" },
        ],
        "concluded",
      ],
      // The stored-candidate route: stage-candidate must run and succeed (a publish-only run has
      // zero stage-candidate jobs).
      [[{ name: PUBLISH_JOB, conclusion: "success" }], "not exactly one"],
      [
        [
          { name: PUBLISH_JOB, conclusion: "success" },
          { name: STAGE_CANDIDATE_JOB, conclusion: "skipped" },
        ],
        "concluded",
      ],
      [
        [
          { name: PUBLISH_JOB, conclusion: "success" },
          { name: STAGE_CANDIDATE_JOB, conclusion: "failure" },
        ],
        "concluded",
      ],
      [
        [
          { name: PUBLISH_JOB, conclusion: "success" },
          { name: STAGE_CANDIDATE_JOB, conclusion: "success" },
          { name: STAGE_CANDIDATE_JOB, conclusion: "success" },
        ],
        "not exactly one",
      ],
    ];
    for (const [jobs, message] of jobRefusals) {
      const ws = workspace({ jobs });
      try {
        const r = ws.invoke(STEP.run, runEnv());
        expect(r.code).toBe(2);
        expect(r.out).toContain(message);
      } finally {
        ws.cleanup();
      }
    }
    const mutations: [string, Fixtures][] = [
      [
        'if (run.path !== ".github/workflows/release.yml") die(',
        { run: { ...goodRun, path: ".github/workflows/ci.yml" } },
      ],
      // N3: event and head_branch each have a mutant of their own.
      ['if (run.event !== "workflow_dispatch") die(', { run: { ...goodRun, event: "pull_request" } }],
      ['if (run.head_branch !== "main") die(', { run: { ...goodRun, head_branch: "dev" } }],
      ['if (run.conclusion !== "success") die(', { run: { ...goodRun, conclusion: "failure" } }],
      [
        'if (typeof headRepository !== "string" || headRepository.toLowerCase() !== String(process.env.REPOSITORY).toLowerCase()) die(',
        { run: { ...goodRun, head_repository: { full_name: "attacker/x" } } },
      ],
      [
        "if (named.length !== 1) die(",
        {
          jobs: [
            { name: PUBLISH_JOB, conclusion: "success" },
            { name: PUBLISH_JOB, conclusion: "success" },
            { name: STAGE_CANDIDATE_JOB, conclusion: "success" },
          ],
        },
      ],
      [
        'if (conclusion !== "success") die(',
        {
          jobs: [
            { name: PUBLISH_JOB, conclusion: "skipped" },
            { name: STAGE_CANDIDATE_JOB, conclusion: "success" },
          ],
        },
      ],
    ];
    for (const [from, fixtures] of mutations) {
      const script = stepRun(STEP.run);
      expect(script).toContain(from);
      const ws = workspace(fixtures);
      try {
        expect(ws.invoke(STEP.run, runEnv()).code).toBe(2);
        expect(ws.invokeScript(script.replace(from, "if (false) die("), runEnv()).code).toBe(0);
      } finally {
        ws.cleanup();
      }
    }
    // N3: the compare clause has a shell mutant of its own: accept every compare status.
    const compareFrom = "identical|ahead) ;;";
    const runScript = stepRun(STEP.run);
    expect(runScript).toContain(compareFrom);
    const compareWs = workspace({ compare: "behind" });
    try {
      expect(compareWs.invoke(STEP.run, runEnv()).code).toBe(2);
      expect(compareWs.invokeScript(runScript.replace(compareFrom, "*) ;;"), runEnv()).code).toBe(0);
    } finally {
      compareWs.cleanup();
    }
  }, 60_000);

  test("candidate binding: the release receipt names the candidate run C and S; S must equal M (DEC-317 (a47))", () => {
    const env = () => ({
      RUN_ID,
      REPOSITORY: REPO,
      VERSION,
      LAUNCHER_RC: RC,
      RELEASE_SHA: S,
      GH_TOKEN: "stub",
    });
    // The happy path has M == S (DEC-317 (a47)): the direct shell equality check passes and
    // compare/S...S then reports `identical`.
    const ok = workspace({ compareAncestor: "identical" });
    try {
      const r = ok.invoke(STEP.candidate, env());
      expect(r.code, r.out).toBe(0);
      expect(r.output).toContain(`sha=${S}`);
      expect(r.output).toContain(`candidate_run_id=${CANDIDATE_RUN_ID}`);
      expect(r.output).toContain(`alias_integrity=${ALIAS_INTEGRITY}`);
      expect(r.output).toContain(`launcher_integrity=${integrityFor("@opum-ai/context")}`);
      expect(r.calls).toContain(`/actions/runs/${RUN_ID}/artifacts?per_page=100`);
      expect(r.calls).toContain(`run download ${RUN_ID} --repo ${REPO} --name release-candidate-receipt`);
      expect(r.calls).toContain(`/actions/runs/${CANDIDATE_RUN_ID}`);
      expect(r.calls).toContain(`compare/${S}...${S}`);
      expect(r.calls).toContain("--jq .artifacts[].name");
      expect(r.calls).toContain("--jq .status");
    } finally {
      ok.cleanup();
    }
    // N1: a literal S != M is refused by the direct shell string equality check BEFORE any compare
    // API call, even though the stubbed compare would have answered `identical` (the old-style pass).
    const literalMismatch = workspace({ compareAncestor: "identical" });
    try {
      const r = literalMismatch.invoke(STEP.candidate, { ...env(), RELEASE_SHA: M });
      expect(r.code, r.out).toBe(2);
      expect(r.out).toContain("S != M");
      expect(r.out).toContain("DEC-317 (a47)");
      expect(r.output).toBe("");
      expect(r.calls).not.toContain("compare/");
    } finally {
      literalMismatch.cleanup();
    }
    const artifactRefusals: [Fixtures, string][] = [
      [{ artifactsFails: true }, "could not list the artifacts"],
      [{ artifacts: { total_count: 0, artifacts: [] } }, "carries no usable release-candidate-receipt artifact"],
      [
        { artifacts: { total_count: 1, artifacts: [{ name: "npm-packages" }] } },
        "carries no usable release-candidate-receipt",
      ],
      [{ downloadFails: true }, "could not download the release-candidate-receipt"],
      [{ downloadEmpty: true }, "carries no candidate-receipt.json"],
      [{ candidateReceipt: "not json" }, "was not JSON"],
    ];
    for (const [fixtures, message] of artifactRefusals) {
      const ws = workspace(fixtures);
      try {
        const r = ws.invoke(STEP.candidate, env());
        expect(r.code).toBe(2);
        expect(r.out).toContain(message);
        expect(r.output).toBe("");
      } finally {
        ws.cleanup();
      }
    }
    const receiptRefusals: [Record<string, unknown>, string][] = [
      [{ repository: "attacker/x" }, "belongs to"],
      [{ workflow: ".github/workflows/ci.yml" }, "names workflow"],
      [{ run_id: 0 }, "run_id"],
      [{ run_id: "654321" }, "run_id"],
      [{ run_attempt: 0 }, "run_attempt"],
      [{ ref: "refs/tags/v0.15.1" }, "not a named branch ref"],
      [{ ref: "dev" }, "not a named branch ref"],
      [{ sha: "nope" }, "not 40 lowercase hex"],
      [{ rc: 9 }, "candidate label rc"],
      [{ tarballs: candidateTarballs().slice(0, 7) }, "not the candidate contract eight"],
      [{ tarballs: candidateTarballs().slice(1) }, "not the candidate contract eight"],
      [
        {
          tarballs: candidateTarballs().map((row) =>
            row.name === "@opum-ai/lore" ? { ...row, version: "9.9.9" } : row,
          ),
        },
        "at version",
      ],
      [
        {
          tarballs: candidateTarballs().map((row) =>
            row.name === "@opum-ai/lore" ? { ...row, filename: "wrong.tgz" } : row,
          ),
        },
        `not "opum-ai-lore-${VERSION}.tgz"`,
      ],
      [
        {
          tarballs: candidateTarballs().map((row) =>
            row.name === "@opum-ai/lore" ? { ...row, integrity: "sha256-abc" } : row,
          ),
        },
        "not a sha512 npm integrity",
      ],
      [
        {
          tarballs: candidateTarballs().map((row) =>
            row.name === "@opum-ai/lore" ? { ...row, attestation_id: "" } : row,
          ),
        },
        "not a readable attestation id",
      ],
      [
        {
          tarballs: [
            ...candidateTarballs().map((row) =>
              row.name === "@opum-ai/context-darwin-arm64"
                ? { ...row, name: "@opum-ai/other", filename: `opum-ai-other-${VERSION}.tgz` }
                : row,
            ),
          ],
        },
        "not a platform package",
      ],
      [
        {
          tarballs: candidateTarballs().map((row) =>
            row.name === "@opum-ai/context-win32-x64"
              ? { ...row, name: "@opum-ai/lore", filename: `opum-ai-lore-${VERSION}.tgz` }
              : row,
          ),
        },
        "more than once",
      ],
      [
        {
          tarballs: candidateTarballs().map((row) =>
            row.name === "@opum-ai/context"
              ? { ...row, name: "@opum-ai/context-extra-arm64", filename: `opum-ai-context-extra-arm64-${VERSION}.tgz` }
              : row,
          ),
        },
        "does not carry the candidate contract eight tarballs",
      ],
      [
        {
          tarballs: candidateTarballs().map((row) =>
            row.name === "@opum-ai/context" ? { ...row, name: "@opum-ai/context-darwin-arm64" } : row,
          ),
        },
        "more than once",
      ],
    ];
    for (const [over, message] of receiptRefusals) {
      const ws = workspace({ candidateReceipt: candidateReceipt(over) });
      try {
        const r = ws.invoke(STEP.candidate, env());
        expect(r.code).toBe(2);
        expect(r.out).toContain(message);
        expect(r.output).toBe("");
      } finally {
        ws.cleanup();
      }
    }
    const runFail = workspace({ candidateRunFails: true });
    try {
      const r = runFail.invoke(STEP.candidate, env());
      expect(r.code).toBe(2);
      expect(r.out).toContain("could not read the candidate run");
      expect(r.output).toBe("");
    } finally {
      runFail.cleanup();
    }
    const runRefusals: [Record<string, unknown>, string][] = [
      [{ id: 1 }, "candidate run record is run"],
      [{ path: ".github/workflows/ci.yml" }, "was started from"],
      [{ event: "pull_request" }, "has event"],
      [{ repository: { full_name: "attacker/x" } }, "candidate run belongs to"],
      [{ head_repository: { full_name: "attacker/x" } }, "head repository"],
      [{ status: "in_progress", conclusion: null }, "not completed/success"],
      [{ conclusion: "failure" }, "not completed/success"],
      [{ head_sha: "d".repeat(40) }, "is not the candidate receipt sha"],
      [{ head_branch: "main" }, "head_branch"],
      [{ run_attempt: 2 }, "run_attempt"],
    ];
    for (const [over, message] of runRefusals) {
      const ws = workspace({ candidateRun: { ...goodCandidateRun, ...over } });
      try {
        const r = ws.invoke(STEP.candidate, env());
        expect(r.code).toBe(2);
        expect(r.out).toContain(message);
        expect(r.output).toBe("");
      } finally {
        ws.cleanup();
      }
    }
    // DEC-317 (a47) supersedes (a44)'s proper-ancestor allowance: `ahead` (M ahead of S, i.e. S a
    // proper ancestor of M) is REFUSED by name as S != M, as are `behind` and `diverged`.
    for (const compareAncestor of ["ahead", "behind", "diverged"]) {
      const ws = workspace({ compareAncestor });
      try {
        const r = ws.invoke(STEP.candidate, env());
        expect(r.code, compareAncestor).toBe(2);
        expect(r.out).toContain("S != M");
        expect(r.out).toContain("DEC-317 (a47)");
        expect(r.output).toBe("");
      } finally {
        ws.cleanup();
      }
    }
    const ancestorFails = workspace({ compareAncestorFails: true });
    try {
      const r = ancestorFails.invoke(STEP.candidate, env());
      expect(r.code).toBe(2);
      expect(r.out).toContain("could not ask whether");
    } finally {
      ancestorFails.cleanup();
    }
    const escapedAncestor = workspace({ compareAncestor: "weird%0Avalue" });
    try {
      const r = escapedAncestor.invoke(STEP.candidate, env());
      expect(r.code).toBe(2);
      expect(r.out).toContain("weird%250Avalue");
    } finally {
      escapedAncestor.cleanup();
    }
    const mutations: [string, Record<string, unknown>, Partial<Fixtures>][] = [
      ["if (doc.rc !== Number(process.env.LAUNCHER_RC)) die(", { rc: 9 }, {}],
      [
        "if (run.head_sha !== process.env.CANDIDATE_SHA) die(",
        {},
        { candidateRun: { ...goodCandidateRun, head_sha: "d".repeat(40) } },
      ],
      ["if (run.head_branch !== branch) die(", {}, { candidateRun: { ...goodCandidateRun, head_branch: "main" } }],
    ];
    for (const [from, over, fixtures] of mutations) {
      const script = stepRun(STEP.candidate);
      expect(script).toContain(from);
      const ws = workspace({ candidateReceipt: candidateReceipt(over), ...fixtures });
      try {
        expect(ws.invoke(STEP.candidate, env()).code).toBe(2);
        expect(ws.invokeScript(script.replace(from, "if (false) die("), env()).code).toBe(0);
      } finally {
        ws.cleanup();
      }
    }
    const compareFrom = "identical) ;;";
    const candidateScript = stepRun(STEP.candidate);
    expect(candidateScript).toContain(compareFrom);
    // N1: the direct equality line has its own mutant. With the S != M fixture whose stub compare
    // answers `identical` (the old-style pass), neutralising the literal check lets the step exit
    // 0 through the compare, proving the new line is what refused.
    const equalityFrom = `[ "$candidate_sha" = "$RELEASE_SHA" ] || {`;
    expect(candidateScript).toContain(equalityFrom);
    const eased = workspace({ compareAncestor: "identical" });
    try {
      const mismatchEnv = { ...env(), RELEASE_SHA: M };
      expect(eased.invoke(STEP.candidate, mismatchEnv).code).toBe(2);
      const easedResult = eased.invokeScript(candidateScript.replace(equalityFrom, "true || {"), mismatchEnv);
      expect(easedResult.code, easedResult.out).toBe(0);
      expect(easedResult.calls).toContain(`compare/${S}...${M}`);
    } finally {
      eased.cleanup();
    }
    // DEC-317 (a47): only `identical` (S == M) is accepted. Loosening the case to `*) ;;` would
    // accept every refused status -- including `ahead`, the proper-ancestor status (a44) allowed.
    for (const compareAncestor of ["ahead", "behind", "diverged"]) {
      const compareWs = workspace({ compareAncestor });
      try {
        expect(compareWs.invoke(STEP.candidate, env()).code, compareAncestor).toBe(2);
        expect(compareWs.invokeScript(candidateScript.replace(compareFrom, "*) ;;"), env()).code, compareAncestor).toBe(
          0,
        );
      } finally {
        compareWs.cleanup();
      }
    }
  }, 60_000);

  test("version proof: X at the candidate sha, and launcher_version is X (no rc launcher on this route)", () => {
    const env = () => ({ REPOSITORY: REPO, SHA: S, VERSION, GH_TOKEN: "stub" });
    const ok = workspace();
    try {
      const r = ok.invoke(STEP.version, env());
      expect(r.code, r.out).toBe(0);
      expect(r.output).toContain(`version=${VERSION}`);
      expect(r.output).toContain(`launcher_version=${VERSION}`);
      expect(r.output).not.toContain("-rc.");
      expect(r.calls).toContain(`contents/package.json?ref=${S}`);
    } finally {
      ok.cleanup();
    }
    const refusals: [Fixtures, string][] = [
      [{ pkg: { version: "next" } }, "not an X.Y.Z"],
      [{ pkg: { version: "01.2.3" } }, "not an X.Y.Z"],
      [{ pkg: { version: "0.15.2" } }, "but this dispatch names"],
      [{ pkgFails: true }, "could not read package.json"],
      [{ pkg: "no" }, "was not JSON"],
    ];
    for (const [fixtures, message] of refusals) {
      const ws = workspace(fixtures);
      try {
        const r = ws.invoke(STEP.version, env());
        expect(r.code).toBe(2);
        expect(r.out).toContain(message);
      } finally {
        ws.cleanup();
      }
    }
    const from = "if (pkg.version !== process.env.VERSION) die(";
    const script = stepRun(STEP.version);
    expect(script).toContain(from);
    const ws = workspace({ pkg: { version: "0.15.2" } });
    try {
      expect(ws.invoke(STEP.version, env()).code).toBe(2);
      expect(ws.invokeScript(script.replace(from, "if (false) die("), env()).code).toBe(0);
    } finally {
      ws.cleanup();
    }
  });

  test("receipt gate: candidate S, candidate run C, launcherVersion X, and the alias integrity must match the candidate", () => {
    const env = () => ({
      VERSION,
      SHA: S,
      CANDIDATE_RUN_ID,
      CANDIDATE_ALIAS_INTEGRITY: ALIAS_INTEGRITY,
      GH_TOKEN: "token",
    });
    const ok = workspace();
    try {
      const r = ok.invoke(STEP.receipt, env());
      expect(r.code, r.out).toBe(0);
      expect(r.calls).toContain(`receipts/lore/${VERSION}.json`);
      expect(r.out).toContain("alias integrity");
      expect(r.output.split("\n").find((line) => line.startsWith("alias_integrity="))).toBe(
        `alias_integrity=${ALIAS_INTEGRITY}`,
      );
    } finally {
      ok.cleanup();
    }
    const stringRun = workspace({ receipt: receipt({ releaseRunId: CANDIDATE_RUN_ID }) });
    try {
      expect(stringRun.invoke(STEP.receipt, env()).code).toBe(0);
    } finally {
      stringRun.cleanup();
    }
    for (const token of ["", "undefined", "XXXXX-XXXXX-XXXXX-XXXXX"]) {
      const ws = workspace();
      try {
        const r = ws.invoke(STEP.receipt, { ...env(), GH_TOKEN: token });
        expect(r.code).toBe(2);
        expect(r.out).toContain("E2E_RECEIPT_READ_TOKEN is not set");
        expect(r.calls).toBe("");
      } finally {
        ws.cleanup();
      }
    }
    const absent = workspace({ receiptFails: true });
    try {
      const r = absent.invoke(STEP.receipt, env());
      expect(r.code).toBe(2);
      expect(r.out).toContain("404 or 403 is NO RECEIPT");
    } finally {
      absent.cleanup();
    }
    const malformed = workspace({ receipt: "not json" });
    try {
      const r = malformed.invoke(STEP.receipt, env());
      expect(r.code).toBe(2);
      expect(r.out).toContain("was not JSON");
    } finally {
      malformed.cleanup();
    }
    const refusals: Array<[Record<string, unknown>, string, string?]> = [
      [{ kind: "x" }, "kind is"],
      [{ schemaVersion: 2 }, "schemaVersion"],
      [{ product: "quest" }, "product is"],
      [{ version: "9.9.9" }, "receipt version"],
      [{ commit: "f".repeat(40) }, "receipt commit"],
      [{ releaseRunId: 9 }, "releaseRunId"],
      [{ releaseRunId: Number(RUN_ID) }, "releaseRunId"],
      [{ releaseRunId: `0${CANDIDATE_RUN_ID}` }, "releaseRunId"],
      [{ launcherVersion: `${VERSION}-rc.3` }, "launcherVersion"],
      [
        {
          verdict: "NOT QUALIFIED",
          override: { by: "operator", reason: "flake", task: "OCTX-1", adr: "docs/adr/x.md@abc" },
        },
        'not "QUALIFIED"',
      ],
      [{ aliasIntegrity: undefined }, "no aliasIntegrity"],
      [{ aliasIntegrity: "no" }, "no aliasIntegrity"],
      // DEC-317 (a45): aliasSubstitution is refused by name even when a valid aliasIntegrity is
      // also present (receipt() supplies the valid two-key aliasIntegrity). Its presence is what
      // counts: null, false and {} are refused too (a truthiness check would let null/false past).
      [
        {
          aliasSubstitution: {
            verdict: "MATCH",
            finalTarball: { filename: `opum-ai-lore-${VERSION}.tgz`, sha256: "a".repeat(64) },
            mismatches: [],
          },
        },
        "aliasSubstitution",
      ],
      [{ aliasSubstitution: null }, "aliasSubstitution", "DEC-317 (a45)"],
      [{ aliasSubstitution: false }, "aliasSubstitution", "DEC-317 (a45)"],
      [{ aliasSubstitution: {} }, "aliasSubstitution", "DEC-317 (a45)"],
      // DEC-317 (a49): aliasIntegrity accepts EXACTLY {filename, integrity}; any other key is
      // refused by name.
      [{ aliasIntegrity: aliasBlock({ sha256: "a".repeat(64) }) }, "sha256"],
      [{ aliasIntegrity: aliasBlock({ filename: `opum-ai-context-${VERSION}.tgz` }) }, "not the basename"],
      [{ aliasIntegrity: aliasBlock({ integrity: "abc" }) }, "not an npm sha512 integrity"],
      [{ aliasIntegrity: aliasBlock({ integrity: `sha256-${"a".repeat(64)}` }) }, "not an npm sha512 integrity"],
      [
        { aliasIntegrity: aliasBlock({ integrity: OTHER_INTEGRITY }) },
        "not the candidate receipt @opum-ai/lore integrity",
      ],
      // DEC-317 (a49): aliasIntegrity missing either key is refused by field name.
      [{ aliasIntegrity: { filename: `opum-ai-lore-${VERSION}.tgz` } }, "aliasIntegrity.integrity"],
      [{ aliasIntegrity: { integrity: ALIAS_INTEGRITY } }, "aliasIntegrity.filename"],
    ];
    for (const [over, message, also] of refusals) {
      const ws = workspace({ receipt: receipt(over) });
      try {
        const r = ws.invoke(STEP.receipt, env());
        expect(r.code).toBe(2);
        expect(r.out).toContain(message);
        if (also !== undefined) expect(r.out).toContain(also);
        expect(r.output).toBe("");
      } finally {
        ws.cleanup();
      }
    }
    // DEC-317 (a45): the by-name aliasSubstitution refusal cites the ruling and fires even when a
    // valid aliasIntegrity is present. DEC-317 (a49): an extra aliasIntegrity key is named and
    // cites its ruling.
    const a45 = workspace({
      receipt: receipt({
        aliasSubstitution: {
          verdict: "MATCH",
          finalTarball: { filename: `opum-ai-lore-${VERSION}.tgz`, sha256: "a".repeat(64) },
          mismatches: [],
        },
      }),
    });
    try {
      const r = a45.invoke(STEP.receipt, env());
      expect(r.code).toBe(2);
      expect(r.out).toContain("aliasSubstitution");
      expect(r.out).toContain("DEC-317 (a45)");
      expect(r.out).toContain("Nothing was promoted");
      expect(r.output).toBe("");
    } finally {
      a45.cleanup();
    }
    const a49 = workspace({ receipt: receipt({ aliasIntegrity: aliasBlock({ sha256: "a".repeat(64) }) }) });
    try {
      const r = a49.invoke(STEP.receipt, env());
      expect(r.code).toBe(2);
      expect(r.out).toContain('"sha256"');
      expect(r.out).toContain("DEC-317 (a49)");
      expect(r.output).toBe("");
    } finally {
      a49.cleanup();
    }
    // N5: aliasIntegrity missing either key is refused BY FIELD NAME with the missing-key reason.
    const missingKeys: [Record<string, unknown>, string, string][] = [
      [
        { aliasIntegrity: { filename: `opum-ai-lore-${VERSION}.tgz` } },
        "aliasIntegrity.integrity",
        "not an npm sha512 integrity",
      ],
      [{ aliasIntegrity: { integrity: ALIAS_INTEGRITY } }, "aliasIntegrity.filename", "not the basename"],
    ];
    for (const [over, field, reason] of missingKeys) {
      const ws = workspace({ receipt: receipt(over) });
      try {
        const r = ws.invoke(STEP.receipt, env());
        expect(r.code).toBe(2);
        expect(r.out).toContain(field);
        expect(r.out).toContain(reason);
        expect(r.output).toBe("");
      } finally {
        ws.cleanup();
      }
    }
    const mutations: [string, Record<string, unknown>][] = [
      [
        "if (ridText === null || ridText !== process.env.CANDIDATE_RUN_ID) die(",
        { releaseRunId: `0${CANDIDATE_RUN_ID}` },
      ],
      ["if (doc.commit !== process.env.SHA) die(", { commit: "f".repeat(40) }],
      ["if (doc.launcherVersion !== version) die(", { launcherVersion: `${VERSION}-rc.3` }],
      ['if (doc.verdict !== "QUALIFIED") die(', { verdict: "NOT QUALIFIED" }],
      // N5: aimed at the NULL row, proving it depends on the `!== undefined` check. The refused
      // null and false rows above are what catch a truthiness weakening
      // (`if (doc.aliasSubstitution) die(`), which would let both through.
      ["if (doc.aliasSubstitution !== undefined) die(", { aliasSubstitution: null }],
      ["if (unexpectedAliasKeys.length > 0) die(", { aliasIntegrity: aliasBlock({ sha256: "a".repeat(64) }) }],
      ["if (alias.filename !== expected) die(", { aliasIntegrity: aliasBlock({ filename: "wrong.tgz" }) }],
      [
        "if (alias.integrity !== process.env.CANDIDATE_ALIAS_INTEGRITY) die(",
        { aliasIntegrity: aliasBlock({ integrity: OTHER_INTEGRITY }) },
      ],
    ];
    for (const [from, over] of mutations) {
      const script = stepRun(STEP.receipt);
      expect(script).toContain(from);
      const ws = workspace({ receipt: receipt(over) });
      try {
        expect(ws.invoke(STEP.receipt, env()).code).toBe(2);
        expect(ws.invokeScript(script.replace(from, "if (false) die("), env()).code).toBe(0);
      } finally {
        ws.cleanup();
      }
    }
  }, 60_000);
});
