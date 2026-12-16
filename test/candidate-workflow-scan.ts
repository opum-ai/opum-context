// OCTX-883: the structural scanner over .github/workflows/release.yml's pack-only candidate mode
// (DEC-317 Q11 and (a13)). It parses the YAML and scans the PARSED document, so a YAML comment
// drops out while a `#` line inside a block scalar is still scanned. The candidate job's live
// steps are pinned whole (uses/with, or the exact run text, env and id), so a softened command
// (`|| true`), a removed re-proof step or a replaced invocation goes red rather than passing on a
// substring. The mode resolver's run text is pinned byte for byte, with a mutant per hole.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as yaml from "js-yaml";

export const WORKFLOW_PATH = join(import.meta.dir, "..", ".github", "workflows", "release.yml");

/** The gate's mode/ref/X/N resolver, byte for byte (OCTX-883). */
export const RESOLVE_RUN = `safe() { local q; q="$(printf '%q' "$1")"; printf '%s' "\${q//%/%25}"; }
# A dispatch is from a NAMED BRANCH ref, never a tag: release.yml has no tag trigger, and
# a candidate is packed from the branch whose commit its receipt names (DEC-317 a13).
if [[ "$REF" == refs/tags/* ]]; then
  echo "::error::release.yml must be dispatched from a named branch ref, never a tag: $(safe "$REF")"
  exit 1
fi
if [[ "$REF" != refs/heads/* ]]; then
  echo "::error::release.yml must be dispatched from a named branch ref (refs/heads/<name>), not $(safe "$REF")"
  exit 1
fi
VERSION="$(node -p "require('./package.json').version")"
case "$MODE" in
  release)
    ;;
  candidate)
    if ! [[ $VERSION =~ ^[0-9]+\\.[0-9]+\\.[0-9]+$ ]] || [ "$VERSION" = "0.0.0" ]; then
      echo "::error::a candidate's X, read from the committed package.json, is $(safe "$VERSION"), not a stable X.Y.Z other than 0.0.0"
      exit 1
    fi
    ;;
  *)
    echo "::error::mode $(safe "$MODE") is not release or candidate"
    exit 1 ;;
esac
if ! [[ $LAUNCHER_RC =~ ^[1-9][0-9]*$ ]]; then
  echo "::error::launcher_rc $(safe "$LAUNCHER_RC") is not a positive integer with no leading zero (N in the release launcher X-rc.N; a candidate label only)"
  exit 1
fi
if ! [[ "$SHA" =~ ^[0-9a-f]{40}$ ]]; then
  echo "::error::the dispatched sha $(safe "$SHA") is not 40 lowercase hex characters"
  exit 1
fi
echo "mode=$MODE" >> "$GITHUB_OUTPUT"
echo "proven_sha=$SHA" >> "$GITHUB_OUTPUT"
echo "version=$VERSION" >> "$GITHUB_OUTPUT"
echo "launcher_rc=$LAUNCHER_RC" >> "$GITHUB_OUTPUT"
`;

/** The mode input, pinned whole: a changed default or a widened option set is a reviewed change. */
export const MODE_INPUT = {
  description:
    "release runs the existing release path; candidate packs the exact X candidate from a named branch, attests it, and reaches no stage, registry write, environment or credential step (OCTX-883, DEC-317 a13 Q1).",
  type: "choice",
  options: ["release", "candidate"],
  default: "release",
};

/** OCTX-883 (DEC-317 a13): the exact guard every release-only job carries. */
export const RELEASE_ONLY_IF = "${{ needs.gate.outputs.mode == 'release' && inputs.publish == true }}";
export const CANDIDATE_IF = "${{ needs.gate.outputs.mode == 'candidate' }}";
/** The jobs that can reach a stage, a registry write, an environment or a credential step. */
export const RELEASE_ONLY_JOBS = ["stage-plan", "publish"];
/**
 * Jobs a candidate does not need at all (they read publish history rather than pack bytes), so
 * the exact mode guard keeps them off the candidate path. Their guard has no publish clause: a
 * release-mode dry run still runs them.
 */
export const RELEASE_MODE_ONLY_IF = "${{ needs.gate.outputs.mode == 'release' }}";
export const RELEASE_MODE_ONLY_JOBS = ["provenance-pre"];

const CHECKOUT = "actions/checkout@d23441a48e516b6c34aea4fa41551a30e30af803";
const SETUP_NODE = "actions/setup-node@a0853c24544627f65ddf259abe73b1d18a591444";
const DOWNLOAD = "actions/download-artifact@d3f86a106a0bac45b974a628896c90dbdf5c8093";
const UPLOAD = "actions/upload-artifact@ea165f8d65b6e75b540449e92b4886f43607fa02";
const PROVEN = "${{ needs.gate.outputs.proven_sha }}";

const CANDIDATE_HEAD_RUN = 'test "$(git rev-parse HEAD)" = "$PROVEN"\ntest "$PROVEN" = "$GITHUB_SHA"\n';
const COLLECT_RUN = "mkdir candidate-out\ncp downloaded/*.tgz candidate-out/\n";
const RECEIPT_RUN =
  "mkdir candidate-receipt\n" +
  'echo "candidate label: launcher_rc=${LAUNCHER_RC} (a label only; no package carries an rc version)" >> "$GITHUB_STEP_SUMMARY"\n' +
  "node scripts/candidate-receipt.mjs \\\n" +
  '  --repository "$REPOSITORY" \\\n' +
  '  --workflow-ref "$WORKFLOW_REF" \\\n' +
  '  --run-id "$RUN_ID" \\\n' +
  '  --run-attempt "$RUN_ATTEMPT" \\\n' +
  '  --ref "$REF" \\\n' +
  '  --sha "$SHA" \\\n' +
  '  --rc "$LAUNCHER_RC" \\\n' +
  '  --version "$VERSION" \\\n' +
  '  --attestation-id "$ATTESTATION_ID" \\\n' +
  '  --platforms "$PLATFORMS" \\\n' +
  "  --dir candidate-out \\\n" +
  "  --out candidate-receipt/candidate-receipt.json\n" +
  'cat candidate-receipt/candidate-receipt.json >> "$GITHUB_STEP_SUMMARY"\n';
const REPROVE_RUN =
  "node scripts/candidate-receipt.mjs --verify \\\n" +
  '  --repository "$REPOSITORY" \\\n' +
  '  --workflow-ref "$WORKFLOW_REF" \\\n' +
  '  --run-id "$RUN_ID" \\\n' +
  '  --run-attempt "$RUN_ATTEMPT" \\\n' +
  '  --ref "$REF" \\\n' +
  '  --sha "$SHA" \\\n' +
  '  --rc "$LAUNCHER_RC" \\\n' +
  '  --version "$VERSION" \\\n' +
  '  --attestation-id "$ATTESTATION_ID" \\\n' +
  '  --platforms "$PLATFORMS" \\\n' +
  "  --dir candidate-out \\\n" +
  "  --receipt candidate-receipt/candidate-receipt.json\n";
const RECEIPT_ENV = {
  REPOSITORY: "${{ github.repository }}",
  WORKFLOW_REF: "${{ github.workflow_ref }}",
  RUN_ID: "${{ github.run_id }}",
  RUN_ATTEMPT: "${{ github.run_attempt }}",
  REF: "${{ github.ref }}",
  SHA: PROVEN,
  VERSION: "${{ needs.gate.outputs.version }}",
  LAUNCHER_RC: "${{ needs.gate.outputs.launcher_rc }}",
  PLATFORMS: "${{ needs.setup.outputs.namesSpace }}",
  ATTESTATION_ID: "${{ steps.attest.outputs.attestation-id }}",
};
/** The re-proof needs the identity inputs and the same attestation id; the label is not one. */
const REPROVE_ENV = {
  REPOSITORY: RECEIPT_ENV.REPOSITORY,
  WORKFLOW_REF: RECEIPT_ENV.WORKFLOW_REF,
  RUN_ID: RECEIPT_ENV.RUN_ID,
  RUN_ATTEMPT: RECEIPT_ENV.RUN_ATTEMPT,
  REF: RECEIPT_ENV.REF,
  SHA: RECEIPT_ENV.SHA,
  LAUNCHER_RC: RECEIPT_ENV.LAUNCHER_RC,
  VERSION: RECEIPT_ENV.VERSION,
  PLATFORMS: RECEIPT_ENV.PLATFORMS,
  ATTESTATION_ID: RECEIPT_ENV.ATTESTATION_ID,
};
/** The pinned provenance action; the ONLY consumer of the candidate job's two write scopes. */
export const ATTEST = "actions/attest-build-provenance@4d101475d8b20a2381f78447822ac1eab6504dd8";
/** The candidate job's exact permissions: read for the checkout, and the two attestation scopes. */
export const CANDIDATE_PERMISSIONS = { contents: "read", "id-token": "write", attestations: "write" };
/**
 * The package job runs in BOTH modes, so its release-only steps carry the release-mode guard and
 * its candidate alias step carries the candidate one. Each is pinned by name so a deleted guard
 * goes red (OCTX-883 / DEC-317 a13 Q1).
 */
export const PACKAGE_RELEASE_ONLY_STEPS = [
  "npm pack the release-candidate launcher X-rc.N (constitution Article 3 clause 5, LCLI-621)",
  "npm pack the alias at X-rc.N and X, and record their sha512 (DEC-317 Q11 a1, OCTX-836)",
  "Launcher equivalence: X-rc.N and X differ only by the version string (Article 3 clause 5, LCLI-621)",
  "Build the stage manifest: the seven staged tarballs' sha512, name and version (DEC-331 a7, OCTX-870)",
];
/**
 * N1 (OCTX-883 review): the X halves of these steps run in BOTH modes — a candidate's X launcher
 * is the shipping bytes — with the rc half inside a `if [ "$MODE" = "release" ]` branch. They must
 * carry NO step-level `if:`.
 */
export const PACKAGE_SHARED_STEPS = [
  "Shipped-README version assertions against the PACKED tarball (LCLI-510)",
  "Install-sanity — npx-equivalent resolution through the real launcher (LCLI-9 AC#2)",
];
export const PACKAGE_CANDIDATE_STEP = "npm pack the alias at X for the qualifying candidate (DEC-317 a13 Q1, OCTX-883)";
export const PACKAGE_EQUIVALENCE_STEP =
  "Launcher equivalence: X-rc.N and X differ only by the version string (Article 3 clause 5, LCLI-621)";
/** N4: the equivalence run text is pinned exactly, so a `|| true` cannot soften it. */
export const EQUIVALENCE_RUN =
  'version="$(node -p "require(\'./package.json\').version")"\n' +
  'node scripts/launcher-equivalence.mjs --rc "$RC_TARBALL" --final "$ROOT_TARBALL" \\\n' +
  '  --version "$version" --rc-version "$LAUNCHER_RC_VERSION"\n';
/**
 * OCTX-907 N1: the shared README/install-sanity steps' run text is pinned byte for byte, and
 * their env is exactly the `MODE` the release-only branch reads. Dropping `env: MODE` used to
 * leave the run's `if [ "$MODE" = "release" ]` false (unset), silently skipping the rc README
 * and install-sanity checks in RELEASE mode. The fixtures are extracted from release.yml.
 */
const sharedStepRun = (file: string) => readFileSync(join(import.meta.dir, "fixtures", file), "utf8");
export const README_ASSERT_RUN = sharedStepRun("release-package-readme-run.txt");
export const INSTALL_SANITY_RUN = sharedStepRun("release-package-install-sanity-run.txt");
export const SHARED_STEP_ENV = { MODE: "${{ needs.gate.outputs.mode }}" };

type Step = Record<string, unknown>;
type Want = {
  name?: string;
  uses?: string;
  with?: Record<string, unknown>;
  run?: string;
  env?: Record<string, string>;
  id?: string;
};

/** The candidate job's live steps, in order, each pinned whole. */
export const CANDIDATE_BODY: Want[] = [
  { uses: CHECKOUT, with: { ref: PROVEN, "persist-credentials": false } },
  { name: "Prove the checked-out commit is the candidate's SHA", run: CANDIDATE_HEAD_RUN, env: { PROVEN } },
  { uses: SETUP_NODE, with: { "node-version": 24 } },
  {
    uses: DOWNLOAD,
    with: {
      "artifact-ids": "${{ needs.package.outputs.artifact_id }}",
      path: "downloaded",
      "merge-multiple": true,
    },
  },
  { name: "Collect exactly the eight candidate tarballs", run: COLLECT_RUN },
  {
    name: "Attest the candidate tarballs (the bytes that ship)",
    id: "attest",
    uses: ATTEST,
    with: { "subject-path": "candidate-out/*.tgz" },
  },
  { name: "Write the candidate receipt, recomputing every tarball's integrity", run: RECEIPT_RUN, env: RECEIPT_ENV },
  { name: "Re-prove the receipt names these inputs and these bytes", run: REPROVE_RUN, env: REPROVE_ENV },
  {
    name: "Upload the candidate tarballs",
    uses: UPLOAD,
    with: {
      name: "candidate-tarballs",
      path: "candidate-out/*.tgz",
      "if-no-files-found": "error",
      overwrite: true,
      "retention-days": 45,
    },
  },
  {
    name: "Upload the candidate receipt",
    uses: UPLOAD,
    with: {
      name: "candidate-receipt",
      path: "candidate-receipt/",
      "if-no-files-found": "error",
      overwrite: true,
      "retention-days": 45,
    },
  },
];
export const CANDIDATE_KEYS = ["name", "needs", "if", "runs-on", "timeout-minutes", "permissions", "steps"];

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));
const runOf = (step: Step | undefined) => String(step?.run ?? "");
const isCheckout = (step: Step | undefined) => /actions\/checkout@/.test(String(step?.uses ?? ""));

/** Key-order-insensitive JSON, for exact `with:`/`env:` comparisons. */
export function canon(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map((entry) => canon(entry)).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canon(record[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

/** Pins a job's live steps against a Want list; returns the problems, labelled by step number. */
function pinSteps(label: string, steps: Step[], want: Want[]): string[] {
  const problems: string[] = [];
  if (steps.length !== want.length)
    problems.push(`the ${label} job has ${steps.length} live steps, expected exactly ${want.length}`);
  steps.forEach((step, index) => {
    const expected = want[index];
    if (expected === undefined) return;
    const wantKeys = expected.uses
      ? ["uses", "with", ...(expected.name !== undefined ? ["name"] : []), ...(expected.id ? ["id"] : [])]
      : ["name", "shell", "run", ...(expected.env ? ["env"] : []), ...(expected.id ? ["id"] : [])];
    if (Object.keys(step).sort().join() !== wantKeys.sort().join()) {
      problems.push(`${label} step ${index + 1} keys [${Object.keys(step)}] are not exactly [${wantKeys}]`);
    }
    if (expected.uses !== undefined) {
      if (expected.name !== undefined && step.name !== expected.name) {
        problems.push(`${label} step ${index + 1} name is not ${JSON.stringify(expected.name)}`);
      }
      if (expected.id !== undefined && step.id !== expected.id) {
        problems.push(`${label} step ${index + 1} id is not ${expected.id}`);
      }
      if (String(step.uses).split(" ")[0] !== expected.uses)
        problems.push(`${label} step ${index + 1} is not ${expected.uses}`);
      if (canon(step.with) !== canon(expected.with)) {
        problems.push(
          `${label} step ${index + 1} (${expected.uses.split("@")[0]}) with: is not exactly its pinned keys and values`,
        );
      }
    } else {
      if (runOf(step) !== expected.run)
        problems.push(`${label} step ${index + 1} run text is not byte for byte its pinned text`);
      if (canon(step.env) !== canon(expected.env))
        problems.push(`${label} step ${index + 1} env is not exactly its pinned env`);
      if (step.name !== expected.name)
        problems.push(`${label} step ${index + 1} name is not ${JSON.stringify(expected.name)}`);
      if (step.shell !== "bash") problems.push(`${label} step ${index + 1} does not declare shell: bash`);
    }
  });
  return problems;
}

/**
 * Every structural problem in a release workflow text for the candidate mode. The clean file
 * returns `[]`; each rule is mutated red in test/octx883-candidate-mode.test.ts.
 */
export function workflowProblems(source: string): string[] {
  const problems: string[] = [];
  let doc: {
    on?: Record<string, unknown>;
    jobs?: Record<string, Record<string, unknown>>;
  };
  try {
    doc = yaml.load(source, { schema: yaml.JSON_SCHEMA }) as typeof doc;
  } catch (error) {
    return [`the workflow does not parse: ${messageOf(error)}`];
  }
  if (doc === null || typeof doc !== "object") return ["the workflow is not a mapping"];
  if (Object.keys(doc.on ?? {}).join() !== "workflow_dispatch")
    problems.push("the trigger is not workflow_dispatch only");

  const dispatch = doc.on?.workflow_dispatch as { inputs?: Record<string, unknown> } | undefined;
  if (canon(dispatch?.inputs?.mode) !== canon(MODE_INPUT)) {
    problems.push(
      `the workflow_dispatch mode input is not exactly the pinned release|candidate choice (found ${canon(dispatch?.inputs?.mode)})`,
    );
  }

  // The gate: the byte-pinned resolver, its outputs, and a checkout bound to the dispatched SHA.
  const gate = doc.jobs?.gate as Record<string, unknown> | undefined;
  if (gate === undefined) {
    problems.push("there is no gate job");
  } else {
    const steps = (gate.steps ?? []) as Step[];
    const resolve = steps.find((step) => step.id === "resolve");
    if (resolve === undefined) problems.push("the gate has no resolve step");
    else if (runOf(resolve) !== RESOLVE_RUN) {
      problems.push("the gate's mode/ref/version resolver run text is not byte for byte its pinned text");
    }
    const outputs = (gate.outputs ?? {}) as Record<string, unknown>;
    if (outputs.mode !== "${{ steps.resolve.outputs.mode }}")
      problems.push("the gate does not export mode from the resolver");
    if (outputs.proven_sha !== "${{ steps.resolve.outputs.proven_sha }}") {
      problems.push("the gate does not export proven_sha from the resolver");
    }
    if (outputs.version !== "${{ steps.resolve.outputs.version }}")
      problems.push("the gate does not export version from the resolver");
    if (outputs.launcher_rc !== "${{ steps.resolve.outputs.launcher_rc }}") {
      problems.push("the gate does not export launcher_rc from the resolver");
    }
    const checkout = steps[0];
    const checkoutWith = (checkout?.with ?? {}) as Record<string, unknown>;
    if (
      !isCheckout(checkout) ||
      checkoutWith.ref !== "${{ github.sha }}" ||
      checkoutWith["persist-credentials"] !== false
    ) {
      problems.push("the gate does not start with a checkout of the dispatched SHA and no persisted credential");
    }
    if (resolve !== undefined && resolve.shell !== "bash")
      problems.push("the gate resolver does not declare shell: bash");
  }

  // The exact release-mode guard on every job that can reach a stage, registry write, environment
  // or credential step, so deleting one goes red.
  for (const name of RELEASE_ONLY_JOBS) {
    const job = doc.jobs?.[name] as Record<string, unknown> | undefined;
    if (job === undefined) {
      problems.push(`there is no ${name} job`);
      continue;
    }
    if (job.if !== RELEASE_ONLY_IF) {
      problems.push(`job ${name} is not gated on exactly the release mode (if: ${JSON.stringify(job.if)})`);
    }
    if (![job.needs].flat().includes("gate")) problems.push(`job ${name} does not need the gate`);
  }

  // A job a candidate does not need carries the exact release-mode guard, so its work (and any
  // credential it reads) is unreachable from a candidate dispatch.
  for (const name of RELEASE_MODE_ONLY_JOBS) {
    const job = doc.jobs?.[name] as Record<string, unknown> | undefined;
    if (job === undefined) {
      problems.push(`there is no ${name} job`);
      continue;
    }
    if (job.if !== RELEASE_MODE_ONLY_IF) {
      problems.push(`job ${name} is not gated on exactly the release mode (if: ${JSON.stringify(job.if)})`);
    }
    if (![job.needs].flat().includes("gate")) problems.push(`job ${name} does not need the gate`);
  }

  // Nothing outside the publish job may name an environment, an npm token or id-token — except
  // the candidate job's exact attestation permission set, checked below. A `secrets.` read is
  // allowed only in a job that carries the exact release-mode guard (provenance-pre), so no
  // secret is reachable from candidate mode. The automatic read-only `github.token` used by the
  // always-run version-parity and breaking-bump reads (LCLI-620) is not a publishing credential
  // and is deliberately not refused here.
  for (const [name, job] of Object.entries(doc.jobs ?? {})) {
    if (name === "publish") continue;
    if (job.environment !== undefined) problems.push(`job ${name} names an environment`);
    if (/NODE_AUTH_TOKEN|NPM_TOKEN|NPM_STAGE_TOKEN/i.test(JSON.stringify(job))) {
      problems.push(`job ${name} carries an npm token variable`);
    }
    if (name !== "candidate-receipt" && /id-token|attestations/i.test(JSON.stringify(job))) {
      problems.push(`job ${name} mentions id-token or attestations`);
    }
    // `\bsecrets\b`, not `secrets\.`: a bracketed access (`secrets["X"]`) is the same read
    // (review B2). The whole job is serialised, so a key named `toJSON` cannot hide one either.
    if (/\bsecrets\b/i.test(JSON.stringify(job)) && job.if !== RELEASE_MODE_ONLY_IF) {
      problems.push(`job ${name} reads a secret and is not gated on exactly the release mode`);
    }
  }

  // The package job runs in both modes, so its release-only steps carry the release guard and its
  // candidate alias step the candidate guard. A deleted or widened guard goes red here.
  const pkg = doc.jobs?.package as Record<string, unknown> | undefined;
  if (pkg === undefined) {
    problems.push("there is no package job");
  } else {
    if (![pkg.needs].flat().includes("gate")) {
      problems.push("the package job does not need the gate, so its step guards cannot read the mode");
    }
    // N11: a job-level continue-on-error would neuter the equivalence step (and every other
    // package step) just as surely as the step-level key refused below.
    if (pkg["continue-on-error"] !== undefined) {
      problems.push("the package job carries continue-on-error");
    }
    const pkgSteps = (pkg.steps ?? []) as Step[];
    for (const name of PACKAGE_RELEASE_ONLY_STEPS) {
      const step = pkgSteps.find((entry) => entry.name === name);
      if (step === undefined) problems.push(`the package job has no step named ${JSON.stringify(name)}`);
      else if (step.if !== "${{ needs.gate.outputs.mode == 'release' }}") {
        problems.push(`the package step ${JSON.stringify(name)} is not gated on exactly the release mode`);
      }
    }
    const candidateAlias = pkgSteps.find((entry) => entry.name === PACKAGE_CANDIDATE_STEP);
    if (candidateAlias === undefined) problems.push("the package job has no candidate alias step");
    else if (candidateAlias.if !== CANDIDATE_IF) {
      problems.push("the package candidate alias step is not gated on exactly the candidate mode");
    }
    // N1: the X halves of the README and install-sanity checks run in BOTH modes, with the rc
    // half inside a release-only branch; a step-level if would take the X half away from a
    // candidate too. OCTX-907: pin the run text AND the MODE env byte for byte, so dropping
    // `env: MODE` (which makes the release-only branch false) goes red.
    for (const name of PACKAGE_SHARED_STEPS) {
      const step = pkgSteps.find((entry) => entry.name === name);
      if (step === undefined) problems.push(`the package job has no step named ${JSON.stringify(name)}`);
      else {
        if (step.if !== undefined) {
          problems.push(
            `package shared step ${JSON.stringify(name)} carries a step-level if: it must run in both modes`,
          );
        }
        if (canon(step.env) !== canon(SHARED_STEP_ENV)) {
          problems.push(`package shared step ${JSON.stringify(name)} does not carry exactly the MODE env`);
        }
        const want = name === PACKAGE_SHARED_STEPS[0] ? README_ASSERT_RUN : INSTALL_SANITY_RUN;
        if (String(step.run ?? "") !== want) {
          problems.push(`package shared step ${JSON.stringify(name)} run text is not byte for byte its pinned text`);
        }
      }
    }
    // N4: the equivalence run text is pinned exactly, and continue-on-error cannot neuter it.
    const equivalence = pkgSteps.find((entry) => entry.name === PACKAGE_EQUIVALENCE_STEP);
    if (equivalence === undefined) problems.push("the package job has no launcher equivalence step");
    else {
      if (equivalence["continue-on-error"] !== undefined) {
        problems.push("the launcher equivalence step carries continue-on-error");
      }
      if (String(equivalence.run ?? "") !== EQUIVALENCE_RUN) {
        problems.push("the launcher equivalence step's run text is not byte for byte its pinned text");
      }
    }
  }

  // The candidate job: candidate-only, pack-only, and every step pinned whole.
  const candidate = doc.jobs?.["candidate-receipt"] as Record<string, unknown> | undefined;
  if (candidate === undefined) {
    problems.push("there is no candidate-receipt job");
  } else {
    if (Object.keys(candidate).sort().join() !== CANDIDATE_KEYS.slice().sort().join()) {
      problems.push(`the candidate-receipt job keys [${Object.keys(candidate)}] are not exactly [${CANDIDATE_KEYS}]`);
    }
    if (candidate.if !== CANDIDATE_IF) {
      problems.push(
        `the candidate-receipt job is not gated on exactly the candidate mode (if: ${JSON.stringify(candidate.if)})`,
      );
    }
    if (canon([candidate.needs].flat().slice().sort()) !== canon(["gate", "package", "setup"])) {
      problems.push("the candidate-receipt job does not need exactly the gate, setup and package");
    }
    if (canon(candidate.permissions) !== canon(CANDIDATE_PERMISSIONS)) {
      problems.push(
        "the candidate-receipt job permissions are not exactly contents: read, id-token: write and attestations: write",
      );
    }
    if (candidate["timeout-minutes"] !== 20)
      problems.push("the candidate-receipt job timeout is not exactly 20 minutes");
    const steps = (candidate.steps ?? []) as Step[];
    const text = JSON.stringify(candidate) + "\n" + steps.map(runOf).join("\n");
    if (/registry\.npmjs\.org|NODE_AUTH_TOKEN|NPM_TOKEN|NPM_STAGE_TOKEN|\bsecrets\b|environment/i.test(text)) {
      problems.push("the candidate-receipt job names a registry, a token, a secret or an environment");
    }
    if (/\b(?:npm|bun|yarn|pnpm|npx|bunx)\b[^\n]*\b(?:publish|stage)\b/i.test(text)) {
      problems.push("the candidate-receipt job runs a stage or publish command");
    }
    if (steps.some((step) => step.if !== undefined)) problems.push("a candidate-receipt step has an if:");
    problems.push(...pinSteps("candidate-receipt", steps, CANDIDATE_BODY));
    const uploads = steps.filter((step) => /actions\/upload-artifact@/.test(String(step.uses ?? "")));
    if (uploads.length !== 2)
      problems.push(`the candidate-receipt job has ${uploads.length} upload-artifact steps, expected exactly 2`);
  }

  // The new jobs must not interpolate an expression into a run body: every input reaches the
  // shell through env.
  for (const name of ["gate", "candidate-receipt"]) {
    for (const step of ((doc.jobs?.[name]?.steps ?? []) as Step[]).filter((entry) => entry.run !== undefined)) {
      if (runOf(step).includes("${{")) problems.push(`the ${name} job interpolates an expression into run:`);
    }
  }

  return problems;
}

/** The clean release workflow text, as shipped. */
export const releaseText = () => readFileSync(WORKFLOW_PATH, "utf8");
