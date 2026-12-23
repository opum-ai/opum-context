/**
 * release-workflow.test.ts — safety-gate invariants for `.github/workflows/release.yml`'s
 * `publish` job (LORE-255).
 *
 * `release.yml` is manually rehearsed with `npm publish --dry-run` (see
 * docs/runbooks/release-publishing.md's "Dry-run rehearsal" section) rather than executed
 * by CI — bun:test has no GitHub Actions runner. What CAN be checked here, statically, is
 * the one property that matters most for an irreversible action like a real `npm publish`:
 * that the `publish` job stays gated behind an explicit `workflow_dispatch` input and never
 * inherits registry-publishing credentials by accident. A future edit that drops the `if:`
 * guard, widens the trigger beyond `workflow_dispatch`, or hoists `id-token: write` to the
 * workflow-level `permissions:` block (granting it to every job, not just `publish`) would
 * pass `bun run typecheck`/`bun run lint` and even `actionlint` (both are silent on this
 * kind of policy drift) — this test is the guard for exactly that regression.
 *
 * LORE-268 adds one more assertion in the same spirit: the `publish` job must declare
 * `environment: npm-release` (DEC-331; it was `release` under LCLI-268). That declaration is an
 * OUT-OF-FILE gate — it ties the job to GitHub Environment protection rules (required reviewers /
 * allowed deployment branches) configured in repo Settings, not in this file — which is what keeps
 * a wholesale-replaced copy of release.yml on an attacker-controlled branch from bypassing every
 * in-file guard this suite already checks. Under DEC-331 that gate carries more weight than it did:
 * the job holds the environment's stage-only token, so the environment's branch restriction is the
 * thing that keeps a forged copy from staging under it. Removing the `environment:` line fails this
 * file's test even though it would still pass `typecheck`/`lint`/`actionlint`.
 */

import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, posix } from "node:path";
import * as yaml from "js-yaml";

import { PUBLISH_IF } from "./candidate-workflow-scan";
import { NPM_ALWAYS_AUTH_WARNING, PRELUDE } from "./release-credential-scan";

const WORKFLOW_PATH = join(import.meta.dir, "..", ".github", "workflows", "release.yml");
/** DEC-331's post-approval half: no credential, no environment, every consumer-side read. */
const VERIFY_WORKFLOW_PATH = join(import.meta.dir, "..", ".github", "workflows", "release-verify.yml");

/** The handful of `release.yml` fields this file's assertions actually read. */
interface WorkflowStep {
  id?: string;
  name?: string;
  if?: string;
  uses?: string;
  with?: Record<string, string | boolean>;
  env?: Record<string, string>;
  run?: string;
  shell?: string;
  "continue-on-error"?: boolean;
}

interface WorkflowJob {
  name?: string;
  if?: string;
  env?: Record<string, string>;
  needs?: string[] | string;
  permissions?: Record<string, string>;
  environment?: string;
  steps?: WorkflowStep[];
  "continue-on-error"?: boolean;
  "timeout-minutes"?: number;
}

interface WorkflowDoc {
  on: {
    workflow_dispatch?: {
      inputs?: {
        publish?: { default?: boolean };
        acknowledge_dangling_provenance?: { type?: string; default?: string };
        launcher_rc?: { type?: string; default?: number };
      };
    };
  };
  permissions: Record<string, string>;
  env?: Record<string, string>;
  jobs: Record<string, WorkflowJob>;
}

// JSON_SCHEMA (not the default schema): this repo's established YAML-safety idiom
// (src/core/concept.ts) — rejects YAML 1.1 extras (e.g. `on`/`off` as booleans) that
// would otherwise silently misparse a GitHub Actions workflow's `on:` top-level key.
function loadWorkflow(path: string = WORKFLOW_PATH): WorkflowDoc {
  return yaml.load(readFileSync(path, "utf8"), { schema: yaml.JSON_SCHEMA }) as WorkflowDoc;
}
const loadVerifyWorkflow = () => loadWorkflow(VERIFY_WORKFLOW_PATH);

/**
 * The one step that puts bytes on npm. DEC-331 renamed the command from `npm publish` to
 * `npm stage publish`, so every assertion about the publish loop must find it by the new text --
 * a finder that still looks for `npm publish` silently finds nothing and the tests below become
 * vacuously true.
 */
const stagingStep = (doc: WorkflowDoc = loadWorkflow()) =>
  doc.jobs.publish?.steps?.find((s) => s.run?.includes('npm stage publish "$tgz"'));

const describeOnPosix = process.platform === "win32" ? describe.skip : describe;

/** An inline quest install, flagged or not: DEC-240 added --ignore-scripts, which the old literal pin no longer matched. */
const INLINE_QUEST_INSTALL = /npm install(\s+-\S+)*\s+"?@opum-ai\/quest@/;

describe("release.yml publish job stays safely gated", () => {
  test("the workflow only ever triggers on workflow_dispatch (never push/tag)", () => {
    const doc = loadWorkflow();
    expect(Object.keys(doc.on)).toEqual(["workflow_dispatch"]);
  });

  test("the publish input defaults to false", () => {
    const doc = loadWorkflow();
    expect(doc.on.workflow_dispatch?.inputs?.publish?.default).toBe(false);
  });

  test("the publish job requires an explicit publish:true dispatch", () => {
    const doc = loadWorkflow();
    expect(doc.jobs.publish).toBeDefined();
    // OCTX-883 (DEC-317 a13): the same job also carries the exact release-mode guard, so a
    // candidate dispatch can never reach the credential path. Both clauses are one expression.
    // biome-ignore lint/suspicious/noTemplateCurlyInString: literal GitHub Actions expression syntax (release.yml's own `if:` value), not a JS template placeholder.
    expect(doc.jobs.publish?.if).toBe(PUBLISH_IF);
  });

  test("the publish job depends on packages produced by matching-host qualification", () => {
    const doc = loadWorkflow();
    expect(doc.jobs.publish?.needs).toContain("package");
    expect(doc.jobs.package?.needs).toContain("package-qualification");
    expect(doc.jobs["package-qualification"]?.needs).toContain("verify-versions");
    expect(doc.jobs.build).toBeUndefined();
  });

  test("id-token: write is scoped to the publish job only, not the workflow", () => {
    const doc = loadWorkflow();
    // Workflow-level permissions stay read-only — no job silently inherits an OIDC
    // token by omitting its own `permissions:` block.
    expect(doc.permissions).toEqual({ contents: "read" });
    expect(doc.jobs.publish?.permissions?.["id-token"]).toBe("write");
    // No OTHER job declares id-token: write -- except the candidate job, which carries exactly
    // `id-token: write` and `attestations: write` for the pinned actions/attest-build-provenance
    // step (DEC-317 (a13) Q2 refinement, OCTX-883). Both are explicit, not inherited.
    for (const [name, job] of Object.entries(doc.jobs)) {
      if (name === "publish") continue;
      if (name === "candidate-receipt") {
        expect(job.permissions).toEqual({ contents: "read", "id-token": "write", attestations: "write" });
        continue;
      }
      if (name === "stage-candidate") {
        // OCTX-901: the candidate verify path READS attestations and holds no write scope.
        expect(job.permissions).toEqual({ contents: "read", actions: "read", attestations: "read" });
        continue;
      }
      expect(job.permissions?.["id-token"]).not.toBe("write");
      expect(job.permissions?.attestations).toBeUndefined();
    }
  });

  test("the publish job requires the 'npm-release' GitHub Environment — an out-of-file gate (LORE-268, DEC-331)", () => {
    const doc = loadWorkflow();
    // Regression this guards: `if:`/version/floor guards all live INSIDE release.yml, so an
    // actor with write access can push a branch carrying a copy of this file with every one
    // of them stripped and dispatch it there. Only a control configured OUTSIDE this file
    // (GitHub Environment protection rules, evaluated from repo Settings, not from workflow
    // content) can survive the file itself being replaced. DEC-331 made that control carry MORE
    // weight than LCLI-268 gave it: this job now holds the environment's stage-only granular
    // token, so the environment's allowed-branch restriction is what keeps a forged copy from
    // staging under it. This assertion only proves the job still NAMES the environment — the
    // protection rules themselves are repo-admin configuration this test cannot see or enforce.
    expect(doc.jobs.publish?.environment).toBe("npm-release");
  });

  test("the staging job holds no OIDC token and no token beyond the environment's one secret (DEC-331)", () => {
    const doc = loadWorkflow();
    // `id-token: write` STAYS: `npm stage publish --provenance` needs the runner's OIDC token to
    // mint the attestation G3 later requires. What changed is the AUTH path -- the stage itself
    // authenticates with the environment's granular token.
    expect(doc.jobs.publish?.permissions?.["id-token"]).toBe("write");
    const secrets = JSON.stringify(doc.jobs.publish).match(/secrets\.[A-Za-z0-9_]+/g) ?? [];
    // Twice: the require-token step and the staging step's own env. One secret, named once.
    expect([...new Set(secrets)]).toEqual(["secrets.NPM_STAGE_TOKEN"]);
    // And the workflow CREATES no credential of its own: no `npm config set`, no `npm login`, no
    // step writing an auth-token line. Comments that mention the mechanism are prose; the check is
    // on what executes.
    const text = readFileSync(WORKFLOW_PATH, "utf8");
    expect(text).not.toContain("npm config set");
    expect(text).not.toContain("npm login");
    for (const job of Object.values(doc.jobs))
      for (const step of job.steps ?? []) {
        // The pinned PRELUDE legitimately names .npmrc and _authToken to REFUSE and VALIDATE
        // them; strip it first, then no step may create or carry such a line.
        const run = String(step.run ?? "").replace(PRELUDE, "");
        expect(run).not.toContain("_authToken");
        expect(run).not.toContain(".npmrc");
      }
  });

  test("the publish job publishes via npm (no unrelated registry)", () => {
    const doc = loadWorkflow();
    const setupNodeStep = doc.jobs.publish?.steps?.find((s) => s.uses?.startsWith("actions/setup-node@"));
    expect(setupNodeStep).toBeDefined();
    expect(setupNodeStep?.with?.["registry-url"]).toBe("https://registry.npmjs.org");
  });

  test("the launcher is staged LAST, after every platform, from the manifest order — never a naive glob loop", () => {
    const doc = loadWorkflow();
    // The PRODUCER writes the manifest with the platforms in namesSpace order and the rc launcher
    // appended last; the credential job consumes that order and never globs dist-npm for staging.
    const packageScript =
      doc.jobs.package?.steps?.find((s) => s.name?.startsWith("Build the stage manifest"))?.run ?? "";
    const platformAppend = packageScript.indexOf('append_manifest_line "opum-ai-context-${name}-${version}.tgz"');
    const launcherAppend = packageScript.indexOf('append_manifest_line "opum-ai-context-${rc_version}.tgz"');
    expect(platformAppend).toBeGreaterThan(-1);
    expect(launcherAppend).toBeGreaterThan(platformAppend);
    const script = stagingStep(doc)?.run ?? "";
    expect(script).not.toMatch(/for\s+\w+\s+in\s+dist-npm\/\*\.tgz;\s*do\b/);
    // The pre-flight (check mode) runs the same comparison over all seven before the publish loop,
    // and both loops walk the manifest in order: platforms first, launcher last.
    const checkCall = script.indexOf('publish_or_skip "$tgz" check');
    const checkLoop = script.lastIndexOf("while IFS= read -r line; do", checkCall);
    const publishLoop = script.indexOf("while IFS= read -r line; do", checkCall);
    const publishCall = script.indexOf('publish_or_skip "$tgz" publish', publishLoop);
    expect(checkCall).toBeGreaterThan(-1);
    expect(checkLoop).toBeGreaterThan(-1);
    expect(publishLoop).toBeGreaterThan(checkCall);
    expect(publishCall).toBeGreaterThan(publishLoop);
    // Resumable: a skip is only ever this run's bytes, and other bytes refuse.
    const integrityRead = script.indexOf('npm view "${name}@${version}" dist.integrity');
    const refusal = script.indexOf("is already on the registry with different bytes", integrityRead);
    const skip = script.indexOf("already published as this run's bytes", integrityRead);
    expect(integrityRead).toBeGreaterThan(-1);
    expect(refusal).toBeGreaterThan(integrityRead);
    expect(skip).toBeGreaterThan(refusal);
    expect(script.slice(refusal, skip)).toContain("exit 1");
  });

  test("the 0.0.0 placeholder is refused in the producer, in stage-plan, and again before any npm call", () => {
    const doc = loadWorkflow();
    const packageScript =
      doc.jobs.package?.steps?.find((s) => s.name?.startsWith("Build the stage manifest"))?.run ?? "";
    expect(packageScript).toMatch(/refusing to publish version/);
    expect(packageScript).toContain("0.0.0");
    const planScript = doc.jobs["stage-plan"]?.steps?.find((s) => s.id === "manifest")?.run ?? "";
    expect(planScript).toMatch(/refusing to publish version/);
    expect(planScript).toContain("0.0.0");
    const stageScript = stagingStep(doc)?.run ?? "";
    expect(stageScript).toMatch(/refusing to publish version/);
    expect(stageScript).toContain("0.0.0");
    // The credential job cannot start without stage-plan, and stage-plan without the producer.
    expect(doc.jobs.publish?.needs).toContain("stage-plan");
    expect(doc.jobs["stage-plan"]?.needs).toContain("package");
  });

  test("a malformed manifest line refuses before any npm call, not just at publish time", () => {
    const script = stagingStep()?.run ?? "";
    const shapeAt = script.indexOf("a stage manifest line is not");
    const npmAt = script.indexOf('npm view "$name" version');
    expect(shapeAt).toBeGreaterThan(-1);
    expect(npmAt).toBeGreaterThan(shapeAt);
    // Empty is not a name/version/hex: the field guard runs before any comparison.
    // biome-ignore lint/suspicious/noTemplateCurlyInString: literal bash parameter expansion from release.yml, not a JS template.
    expect(script).toContain('[ -z "$hex" ] || [ -z "$tgz" ] || [ -z "$name" ] || [ -z "$version" ]');
    expect(script).toContain('${#hex}" -ne 128');
  });

  test("the ten-tarball inventory is derived from the platform matrix, before upload and before staging", () => {
    const doc = loadWorkflow();
    const packageScript =
      doc.jobs.package?.steps?.find((s) => s.name?.startsWith("Build the stage manifest"))?.run ?? "";
    expect(packageScript).toContain("for name in $PLATFORM_NAMES_SPACE; do");
    expect(packageScript).toContain('"opum-ai-context-${rc_version}.tgz"');
    expect(packageScript).toContain('"opum-ai-context-${version}.tgz"');
    expect(packageScript).toContain('"opum-ai-lore-${rc_version}.tgz"');
    expect(packageScript).toContain('"opum-ai-lore-${version}.tgz"');
    // The exact-set check precedes the upload, so the artifact can never carry an extra/missing file.
    const steps = doc.jobs.package?.steps ?? [];
    const manifestAt = steps.findIndex((s) => s.name?.startsWith("Build the stage manifest"));
    const uploadAt = steps.findIndex((s) => s.uses?.startsWith("actions/upload-artifact@"));
    expect(manifestAt).toBeGreaterThan(-1);
    expect(uploadAt).toBeGreaterThan(manifestAt);
    // The credential job re-asserts the same ten names before the first registry read.
    const stageScript = stagingStep(doc)?.run ?? "";
    expect(stageScript).toContain('"opum-ai-context-${VERSION}.tgz"');
    expect(stageScript).toContain('"opum-ai-lore-${LAUNCHER_RC_VERSION}.tgz"');
    expect(stageScript).toContain('"opum-ai-lore-${VERSION}.tgz"');
  });

  test("install sanity rejects runtime dependencies and an installed Ladybug package", () => {
    const workflow = readFileSync(WORKFLOW_PATH, "utf8");
    expect(workflow).toContain("published launcher unexpectedly contains runtime dependencies");
    expect(workflow).toContain("published launcher unexpectedly installed @ladybugdb/core");
  });
});

// ── DEC-331: staging, under the npm-release environment's stage-only token ────────────────────
describe("release.yml stages with `npm stage publish` (DEC-331)", () => {
  const text = () => readFileSync(WORKFLOW_PATH, "utf8");

  test("the publish job is renamed, because its old name described a command it no longer runs", () => {
    // condition (1): the name is now matched by release-verify.yml and by scripts/promote-latest.mjs,
    // so an edit here has to reach both deliberately. The old name said "OIDC trusted publishing"
    // while the job stages under a token.
    expect(loadWorkflow().jobs.publish?.name).toBe("publish (npm stage, DEC-331)");
  });

  test("the npm pin is EXACT and `npm stage` is proved by PRESENCE, never a version comparison (G2)", () => {
    const doc = loadWorkflow();
    const steps = doc.jobs.publish?.steps ?? [];
    const installStep = steps.find((s) => (s.run ?? "").includes("npm pack npm@12.2.3"));
    expect(installStep).toBeDefined();
    const run = installStep?.run ?? "";
    // The old floor assertion parsed a version string; DEC-331 (a1) refuses that proof, because a
    // version string can name two different byte-sets.
    expect(text()).not.toContain("npm install -g npm@^11");
    expect(text()).not.toContain("trusted-publishing floor");
    // (1) npm 12.2.3 is fetched, verified against the pinned registry dist.integrity, and only the
    // verified local tarball is installed.
    const packAt = run.indexOf("npm pack npm@12.2.3");
    const verifyAt = run.indexOf(
      "sha512-ovmNRRe76Jvcp1E6iOePQ6H9Zr4XMOrqgfaeGNhtRvP3XSl2Lo/a9C1N5/jRlLLrsqCem/omgGdZHpZ5a6yn1Q==",
    );
    const installAt = run.indexOf('npm install -g "$npm_pin_tgz" --ignore-scripts');
    expect(packAt).toBeGreaterThan(-1);
    expect(verifyAt).toBeGreaterThan(packAt);
    expect(installAt).toBeGreaterThan(verifyAt);
    const presenceAt = run.indexOf("npm stage publish --help");
    expect(presenceAt).toBeGreaterThan(installAt);
    // Both npm calls carry the pinned registries.
    for (const line of [
      run.slice(packAt, run.indexOf("\n", packAt)),
      run.slice(presenceAt, run.indexOf("\n", presenceAt)),
    ]) {
      expect(line).toContain("--registry=https://registry.npmjs.org/");
      expect(line).toContain("--@opum-ai:registry=https://registry.npmjs.org/");
    }
    // A presence check that cannot fail is not a check, and it must come before anything can put
    // bytes on npm.
    expect(run).toContain("exit 1");
    const staging = steps.findIndex((s) => (s.run ?? "").includes('npm stage publish "$tgz"'));
    expect(staging).toBeGreaterThan(steps.indexOf(installStep!));
  });

  test("the job requires the npm-release environment's stage-only token, and refuses a missing one", () => {
    const doc = loadWorkflow();
    const steps = doc.jobs.publish?.steps ?? [];
    const requireToken = steps.findIndex((s) => s.env?.NODE_AUTH_TOKEN === "${{ secrets.NPM_STAGE_TOKEN }}");
    expect(requireToken).toBeGreaterThan(-1);
    const run = steps[requireToken]?.run ?? "";
    // Empty, setup-node's placeholder and the string "undefined" are the three ways a secret can be
    // "present" and useless; all three refuse, and the refusal never prints the value.
    expect(run).toContain('""|undefined|null|XXXXX-XXXXX-XXXXX-XXXXX)');
    expect(run).toContain("exit 2");
    expect(run).not.toContain('echo "$token"');
    expect(run).not.toContain("echo ${token}");
    // The staging step itself carries the same secret, or the command would authenticate with
    // nothing.
    const staging = steps.findIndex((s) => (s.run ?? "").includes('npm stage publish "$tgz"'));
    expect(steps[staging]?.env?.NODE_AUTH_TOKEN).toBe("${{ secrets.NPM_STAGE_TOKEN }}");
    // And it is the ONLY secret this job reads (twice: the require step and the staging step's env).
    expect([...new Set(JSON.stringify(doc.jobs.publish).match(/secrets\.[A-Za-z0-9_]+/g))]).toEqual([
      "secrets.NPM_STAGE_TOKEN",
    ]);
  });

  test("the staged-list read is PACKAGE-LEVEL, matched by version — a version specifier is refused", () => {
    const script = stagingStep()?.run ?? "";
    // MEASURED on npm 12.2.3: `npm stage list <name@version>` exits with EUSAGE "Version
    // specifiers are not supported for listing staged packages". The spec-scoped form must not
    // appear anywhere, or the check takes its error path on every release -- a gate that can
    // never pass. Matched as the literal, because an argued-about spelling is how it comes back.
    expect(script).not.toContain('npm stage list "${name}@${version}"');
    expect(script).not.toMatch(/npm stage list "\$\{name\}@\$\{version\}"/);
    expect(script).toContain('npm stage list "$name" --json');
    // The name-level list is read before the version probe, so the pre-flight over all seven
    // refuses before the first write.
    const stageList = script.indexOf('npm stage list "$name" --json');
    const view = script.indexOf('npm view "${name}@${version}" version');
    const group = script.indexOf("::group::npm stage publish");
    expect(stageList).toBeGreaterThan(-1);
    expect(stageList).toBeLessThan(view);
    expect(view).toBeLessThan(group);
    // Matching is by `version`, with the id read tolerantly: `id // stageId`. The ANSWER SHAPE is
    // strict (leader review of this PR, 2026-12-09): a JSON array of objects each carrying a STRING
    // version; any other shape (an object, {"x":{}}, null, a number, an array of non-objects) is
    // unreadable and refuses, because a shape tolerance that turned it into [] would mean "nothing
    // staged, proceed and stage". The parse is /usr/bin/jq, asserted by absolute path.
    expect(script).toContain('type == "array" and all(.[]; type == "object" and (.version | type == "string"))');
    expect(script).toContain("map(select(.version == $want))");
    expect(script).toContain(".id // .stageId");
    // A match -> refuse with the operator's remedy, and never re-stage.
    expect(script).toContain("is ALREADY STAGED");
    expect(script).toContain("approve it, or reject it and start this workflow again; not yet measured by us");
    expect(script).toContain("npm stage reject");
    expect(script).not.toContain("needs a new X");
    expect(script).not.toContain("do not re-stage it");
    // Unreadable -> fail closed (a guess of "nothing staged" is the one that re-stages).
    expect(script).toContain("is not a JSON list of objects each carrying a string version");
    expect(script).toContain("'npm stage list ${name} --json' exited ${staged_rc}");
    // NO first_publication input, and no account-wide fallback: DEC-325 ruling A puts a 0.0.0
    // stub under every name before G1, so a missing NAME is a missing stub and refuses.
    expect(readFileSync(WORKFLOW_PATH, "utf8")).not.toContain("first_publication");
    expect(script).not.toContain("npm stage list --json");
    expect(script).toContain("the registry has no package named ${name}");
    expect(script).toContain("DEC-325 ruling A");
  });

  test("the stage command carries every DEC-331 flag, and nothing sets latest", () => {
    const script = stagingStep()?.run ?? "";
    expect(script).toContain(
      'npm stage publish "$tgz" --provenance --access public --ignore-scripts --tag release-candidate',
    );
  });

  test("NO consumer-side registry read happens after the stage step (DEC-331 a1(1))", () => {
    const doc = loadWorkflow();
    const steps = doc.jobs.publish?.steps ?? [];
    const staging = steps.findIndex((s) => s.run?.includes('npm stage publish "$tgz"'));
    expect(staging).toBeGreaterThan(-1);
    for (const step of steps.slice(staging + 1)) expect(step.run ?? "").not.toContain("npm view");
    // The three deliberate deletions, pinned so a revert has to be argued for.
    expect(doc.jobs["provenance-post"]).toBeUndefined();
    expect(text()).not.toContain("Verify the registry serves what was published");
    expect(text()).not.toContain("Refuse a malformed window before the first publish");
  });

  test("the job ends by naming the exact verify dispatch", () => {
    const doc = loadWorkflow();
    const steps = doc.jobs.publish?.steps ?? [];
    const notice = steps.find((s) => (s.run ?? "").includes("gh workflow run release-verify.yml"));
    expect(notice).toBeDefined();
    const run = notice?.run ?? "";
    expect(run).toContain("--repo ${GITHUB_REPOSITORY}");
    expect(run).toContain("--ref ${GITHUB_REF_NAME}");
    expect(run).toContain("-f run_id=${GITHUB_RUN_ID}");
    expect(run).toContain("-f launcher_rc=${LAUNCHER_RC}");
    // It is the LAST step of the job: nothing runs after a staging run that could be mistaken for
    // a post-stage check.
    expect(steps.at(-1)).toBe(notice);
  });
});

/**
 * Every command substitution that captures an npm answer while merging stderr into it with
 * `2>&1` (OCTX-966). The value read as data must be pure stdout: npm 12.2.3 writes its
 * `always-auth` warning, and every error, to stderr.
 */
function npmMergedErrorCaptures(text: string): Array<{ line: number; text: string }> {
  const found: Array<{ line: number; text: string }> = [];
  const lines = text.split(/\r?\n/);
  lines.forEach((line, index) => {
    if (/^\s*#/.test(line)) return;
    for (let at = line.indexOf("$("); at !== -1; at = line.indexOf("$(", at + 1)) {
      const rest = line.slice(at + 2);
      if (!/^\s*(?:npm\b|"\$npm_bin"|"\$\{npm_bin\}"|\$npm_bin\b)/.test(rest)) continue;
      let depth = 0;
      let quote: string | null = null;
      let end = line.length;
      for (let i = at + 1; i < line.length; i++) {
        const char = line[i]!;
        if (quote !== null) {
          if (char === quote && line[i - 1] !== "\\") quote = null;
          continue;
        }
        if (char === '"' || char === "'") {
          quote = char;
          continue;
        }
        if (char === "(") depth++;
        else if (char === ")") {
          depth--;
          if (depth === 0) {
            end = i + 1;
            break;
          }
        }
      }
      const capture = line.slice(at, end);
      if (capture.includes("2>&1")) found.push({ line: index + 1, text: line.trim() });
    }
  });
  return found;
}

describe("workflow npm captures keep stderr out of the answer (OCTX-966)", () => {
  const WORKFLOWS_DIR = join(import.meta.dir, "..", ".github", "workflows");

  test("no file in .github/workflows captures an npm answer with 2>&1", () => {
    const files = readdirSync(WORKFLOWS_DIR, { withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => entry.name)
      .sort();
    expect(files.length).toBeGreaterThan(0);
    const problems: string[] = [];
    for (const file of files) {
      const text = readFileSync(join(WORKFLOWS_DIR, file), "utf8");
      for (const capture of npmMergedErrorCaptures(text)) {
        problems.push(`${file}:${capture.line}: ${capture.text}`);
      }
    }
    expect(problems).toEqual([]);
  });

  test("the scanner finds the old staged-list lines and the $npm_bin form", () => {
    const oldPublishLine =
      'staged_json="$(npm stage list "$name" --json --registry=https://registry.npmjs.org/ --@opum-ai:registry=https://registry.npmjs.org/ 2>&1)" || staged_rc=$?';
    const oldVerifyLine = 'staged_json="$(npm stage list "@opum-ai/lore" --json 2>&1)" || staged_rc=$?';
    expect(npmMergedErrorCaptures(oldPublishLine)).toEqual([{ line: 1, text: oldPublishLine }]);
    expect(npmMergedErrorCaptures(oldVerifyLine)).toEqual([{ line: 1, text: oldVerifyLine }]);
    expect(
      npmMergedErrorCaptures('probe="$("$npm_bin" view "@opum-ai/lore@1.0.0" version 2>&1)" || probe_rc=$?'),
    ).toHaveLength(1);
    expect(npmMergedErrorCaptures('probe="$(npm view x version 2> "$probe_err")" || probe_rc=$?')).toEqual([]);
  });
});

describeOnPosix("release.yml's stage-candidate published probe keeps stderr apart (OCTX-966)", () => {
  const stageCandidateProbeStep = () => {
    const steps = loadWorkflow().jobs["stage-candidate"]?.steps ?? [];
    const matches = steps.filter((step) => (step.name ?? "").includes("already-published X"));
    expect(matches).toHaveLength(1);
    return matches[0]!;
  };

  function runProbe(options: { stdout?: string; stderr?: string; code?: number; runText?: string } = {}) {
    const root = mkdtempSync(join(tmpdir(), "octx966-stage-candidate-probe-"));
    const bin = join(root, "bin");
    const temp = join(root, "runner-temp");
    mkdirSync(bin, { recursive: true });
    mkdirSync(temp, { recursive: true });
    writeFileSync(
      join(bin, "npm"),
      `#!/usr/bin/env bash\nprintf '%s\\n' '${NPM_ALWAYS_AUTH_WARNING}' >&2\nprintf '%s' "$NPM_OUT"\nprintf '%s' "$NPM_ERR" >&2\nexit "$NPM_RC"\n`,
    );
    chmodSync(join(bin, "npm"), 0o755);
    const result = Bun.spawnSync({
      cmd: ["bash", "-e", "-c", options.runText ?? stageCandidateProbeStep().run ?? ""],
      cwd: root,
      env: {
        ...process.env,
        PATH: `${bin}${delimiter}${process.env.PATH}`,
        RUNNER_TEMP: temp,
        PLATFORM_NAMES_SPACE: "linux-x64",
        VERSION: "1.2.3",
        NPM_OUT: options.stdout ?? "",
        NPM_ERR: options.stderr ?? "",
        NPM_RC: String(options.code ?? 0),
      },
    });
    return {
      code: result.exitCode,
      out: result.stdout.toString() + result.stderr.toString(),
      cleanup: () => rmSync(root, { recursive: true, force: true }),
    };
  }

  test("an E404 on stderr with the npm warning proceeds, and the warning stays out of the answer", () => {
    const ws = runProbe({ stderr: "npm error code E404\nnpm error 404 No match found for version", code: 1 });
    try {
      expect(ws.code, ws.out).toBe(0);
      expect(ws.out).toContain("not published (npm view: npm's E404): @opum-ai/context-linux-x64@1.2.3");
      expect(ws.out).not.toContain("already on the registry");
    } finally {
      ws.cleanup();
    }
  });

  test("exit 0 with empty stdout proceeds even with the npm warning on stderr", () => {
    const ws = runProbe();
    try {
      expect(ws.code, ws.out).toBe(0);
      expect(ws.out).toContain("not published (npm view: exit 0 with empty output): @opum-ai/context-linux-x64@1.2.3");
    } finally {
      ws.cleanup();
    }
  });

  test("a published answer refuses", () => {
    const ws = runProbe({ stdout: "1.2.3\n" });
    try {
      expect(ws.code, ws.out).toBe(1);
      expect(ws.out).toContain("@opum-ai/context-linux-x64@1.2.3 is already on the registry");
      expect(ws.out).toContain("DEC-317 (a17) (iv)");
    } finally {
      ws.cleanup();
    }
  });

  test("a non-404 npm error refuses and prints its stderr", () => {
    const ws = runProbe({ stderr: "npm error code ETIMEDOUT", code: 1 });
    try {
      expect(ws.code, ws.out).toBe(1);
      expect(ws.out).toContain("could not tell whether @opum-ai/context-linux-x64@1.2.3");
      expect(ws.out).toContain("npm error code ETIMEDOUT");
    } finally {
      ws.cleanup();
    }
  });

  test("MUTATION: joining stderr with 2>&1 turns the npm warning into an already-published refusal", () => {
    const step = stageCandidateProbeStep();
    const runText = String(step.run)
      .replace('probe_err="$RUNNER_TEMP/stage-candidate-published-probe.err"', 'probe_err="/dev/null"')
      .replace('2> "$probe_err"', "2>&1");
    expect(runText).not.toBe(step.run);
    const ws = runProbe({ runText });
    try {
      expect(ws.code, ws.out).toBe(1);
      expect(ws.out).toContain("@opum-ai/context-linux-x64@1.2.3 is already on the registry");
    } finally {
      ws.cleanup();
    }
  });
});

describe("release.yml keeps the provenance gate ENFORCING, not merely present (LCLI-481)", () => {
  /**
   * These assertions are about enforcement, not shape. The first revision of this block
   * checked that the jobs existed and ran the right flags — and every standard way of
   * disabling a gate passed it: adding `continue-on-error: true` to the job (GitHub runs the
   * dependents of a job that failed under it, so `publish` proceeds past a red gate), adding
   * `|| true` to the step, or adding an `if:` that never matches. A test that a gate is
   * PRESENT is not a test that it can still STOP anything.
   */
  const NEUTERING_RUN_PATTERNS = [/\|\|\s*true/, /\|\|\s*:/, /;\s*true\s*$/m, /set\s+\+e/, /continue-on-error/];

  function provenanceStep(job: WorkflowJob | undefined): WorkflowStep | undefined {
    return job?.steps?.find((s) => s.run?.includes("release-provenance.mjs"));
  }

  test("the pre-publish provenance check gates the publish job", () => {
    const doc = loadWorkflow();
    expect(doc.jobs["provenance-pre"]).toBeDefined();
    // The credential job needs stage-plan; provenance-pre gates stage-plan, so it gates publish
    // transitively. Both edges are asserted rather than inferred from the graph.
    expect(doc.jobs["stage-plan"]?.needs).toContain("provenance-pre");
    expect(doc.jobs.publish?.needs).toContain("stage-plan");
    expect(provenanceStep(doc.jobs["provenance-pre"])?.run).toContain("--pre");
  });

  test("a failure of the pre check actually stops the publish job", () => {
    const doc = loadWorkflow();
    const job = doc.jobs["provenance-pre"];
    // continue-on-error at either level converts the gate into a log message: the job reports
    // failure, GitHub treats it as success for `needs:` purposes, and publish runs anyway.
    expect(job?.["continue-on-error"]).toBeUndefined();
    for (const step of job?.steps ?? []) expect(step["continue-on-error"]).toBeUndefined();
    // OCTX-883: the only condition is the exact release-mode guard. A candidate packs and never
    // publishes, so it is not the pre-publish history check's subject; on a release dispatch
    // (dry run included) the job is unconditional. An edit that widens this to any other
    // expression is refused here.
    expect(job?.if).toBe("${{ needs.gate.outputs.mode == 'release' }}");
    expect(job?.needs).toEqual(["gate"]);
    // And the command itself must not swallow its own exit code.
    const run = provenanceStep(job)?.run ?? "";
    expect(run).not.toBe("");
    for (const pattern of NEUTERING_RUN_PATTERNS) expect(run).not.toMatch(pattern);
  });

  test("the waiver can only ever come from the dispatch input, never from the file", () => {
    const doc = loadWorkflow();
    const run = provenanceStep(doc.jobs["provenance-pre"])?.run ?? "";
    // A hardcoded `--acknowledge LCLI-481` in the workflow would waive every dangling finding
    // on every run, permanently and invisibly — a deleted gate that still looks wired up. The
    // only permitted form is the dispatch input, which is per-run and shows in the run record.
    expect(run).toContain('--acknowledge "$ACKNOWLEDGE"');
    expect(run.replace('--acknowledge "$ACKNOWLEDGE"', "")).not.toContain("--acknowledge");
    const input = doc.on.workflow_dispatch?.inputs?.acknowledge_dangling_provenance;
    expect(input?.type).toBe("string");
    expect(input?.default).toBe("");
  });

  test("the post-approval provenance check lives in release-verify.yml, not the staging workflow (DEC-331)", () => {
    // Under staging there is nothing on the registry to read until the operator approves, so the
    // --post run moved out of release.yml entirely. Both halves are pinned: the staging workflow
    // must not read the registry after its stage step, and the verify workflow must be the only
    // place --post runs.
    const release = loadWorkflow();
    expect(release.jobs["provenance-post"]).toBeUndefined();
    for (const job of Object.values(release.jobs))
      for (const step of job.steps ?? []) expect(step.run ?? "").not.toContain("--post");
    const verify = loadVerifyWorkflow();
    const steps = verify.jobs.verify?.steps ?? [];
    const post = steps.filter((s) => (s.run ?? "").includes("--post"));
    expect(post).toHaveLength(1);
    expect(post[0]?.run).toContain("--post");
    for (const pattern of NEUTERING_RUN_PATTERNS) expect(post[0]?.run ?? "").not.toMatch(pattern);
  });

  test("the post-approval check is told which X-rc.N launcher this release staged (LCLI-625)", () => {
    // A staging run stages the launcher at X-rc.N, never at X, and the script refuses --post
    // without --launcher-rc. N must come from THIS dispatch's launcher_rc input -- never from a
    // literal, which would check rc.1 on every re-stage that staged rc.2.
    const verify = loadVerifyWorkflow();
    const step = (verify.jobs.verify?.steps ?? []).find((s) => (s.run ?? "").includes("--post"));
    // biome-ignore lint/suspicious/noTemplateCurlyInString: literal GitHub Actions expression syntax from release-verify.yml, not a JS template placeholder.
    expect(step?.env?.LAUNCHER_RC).toBe("${{ inputs.launcher_rc }}");
    const run = step?.run ?? "";
    expect(run).toContain('--launcher-rc "$LAUNCHER_RC"');
    expect(run.replace('--launcher-rc "$LAUNCHER_RC"', "")).not.toContain("--launcher-rc");
    // --pre scans published history and must not be handed an rc (the script refuses it).
    expect(provenanceStep(loadWorkflow().jobs["provenance-pre"])?.run ?? "").not.toContain("--launcher-rc");
  });

  test("the post-approval check is told the staging run's publish conclusion, and that conclusion is PROVEN (LCLI-635, DEC-331 condition (1))", () => {
    // A not-published finding has two explanations -- a partial publish, or the registry read API
    // lagging a publish that succeeded (LCLI-460) -- and only the staging run's own result
    // distinguishes them. Under DEC-331 that result is not `needs.<job>.result` (a different
    // workflow) but a value the resolution step wrote after checking it: an empty value must never
    // reach the script, which refuses anything outside its four-word vocabulary.
    const verify = loadVerifyWorkflow();
    const step = (verify.jobs.verify?.steps ?? []).find((s) => (s.run ?? "").includes("--post"));
    // biome-ignore lint/suspicious/noTemplateCurlyInString: literal GitHub Actions expression syntax from release-verify.yml, not a JS template placeholder.
    expect(step?.env?.PUBLISH_RESULT).toBe("${{ steps.staging.outputs.publish_result }}");
    const run = step?.run ?? "";
    expect(run).toContain('--publish-result "$PUBLISH_RESULT"');
    expect(run.replace('--publish-result "$PUBLISH_RESULT"', "")).not.toContain("--publish-result");
    // The only place `publish_result` is written, and it is written only after the conclusion was
    // checked: a literal `success` in the env would describe a run nobody read.
    const resolution = (verify.jobs.verify?.steps ?? []).find((s) => s.id === "staging");
    expect(resolution?.run).toContain('console.log("publish_result=success")');
    expect(resolution?.run).toContain('if (conclusion !== "success") die(');
    // --pre has no not-published branch for it to change, and the script refuses it there.
    expect(provenanceStep(loadWorkflow().jobs["provenance-pre"])?.run ?? "").not.toContain("--publish-result");
  });

  test("the post-approval check REQUIRES attestations, with the 0.6.0 positive control in the same run (DEC-331 G3)", () => {
    const verify = loadVerifyWorkflow();
    const step = (verify.jobs.verify?.steps ?? []).find((s) => (s.run ?? "").includes("--post"));
    const run = step?.run ?? "";
    expect(run).toContain("--require-attestations");
    expect(run).toContain('--control "$CONTROL"');
    // The control is a real, published package whose attestation is present (measured 2026-12-09:
    // the registry's attestation endpoint answers 200 for it). It must not be a placeholder, and it
    // must not be this repository's own package: a control that the release itself publishes cannot
    // prove the reader works before the release exists.
    expect(step?.env?.CONTROL).toBe("@opum-ai/lore@0.6.0");
  });

  test("the verify job is time-bounded", () => {
    // A hung connection would otherwise hold a runner for the 6-hour default.
    const timeout = loadVerifyWorkflow().jobs.verify?.["timeout-minutes"];
    expect(typeof timeout).toBe("number");
    expect(timeout).toBeGreaterThan(0);
  });

  test("neither provenance job is handed a registry credential line", () => {
    // `actions/setup-node` writes `//registry.npmjs.org/:_authToken=...` into .npmrc whenever
    // `registry-url` is set. These jobs only GET public JSON; a publish-shaped credential in a
    // job that never publishes is surface for nothing. Both live in release.yml
    // (`provenance-pre`) and release-verify.yml (`verify`, which must hold nothing at all).
    for (const [doc, name] of [
      [loadWorkflow(), "provenance-pre"],
      [loadVerifyWorkflow(), "verify"],
    ] as const) {
      const setupNode = doc.jobs[name]?.steps?.find((s) => s.uses?.startsWith("actions/setup-node@"));
      expect(setupNode).toBeDefined();
      expect(setupNode?.with?.["registry-url"]).toBeUndefined();
      expect(JSON.stringify(doc.jobs[name])).not.toContain("NODE_AUTH_TOKEN");
      // provenance-pre reads `secrets.GITHUB_TOKEN` for the GitHub API, which is not a registry
      // credential. What neither job may carry is an npm token.
      expect(JSON.stringify(doc.jobs[name])).not.toMatch(/secrets\.[A-Z0-9_]*(?:NPM|TOKEN_TOKEN)/);
      if (name === "verify") expect(JSON.stringify(doc.jobs[name])).not.toContain("secrets.");
    }
  });
});

// ── Constitution Article 3 (LCLI-613) ──────────────────────────────────────────────────────────
// Clause 6: the release workflow refuses to publish when lore's and quest's versions differ.
// Clause 5: publication stages under `release-candidate` and never moves `latest`. Both are
// asserted against the parsed workflow, so a reordering or a dropped flag fails here even though
// actionlint and typecheck stay silent on it.
// ── The publish-site scanner (LCLI-621 refinement iv; hardened after final review F4) ─────────────
type ScannedFile = { path: string; text: string };
type PublishSite = { path: string; text: string };

/**
 * Tracked paths NOT scanned, each for a stated reason. Everything else that git tracks and that is
 * text is scanned, whatever its directory or extension.
 */
const PUBLISH_SCAN_EXCLUDED: RegExp[] = [
  // prose: runbooks, CHANGELOG, CLAUDE.md and ADRs describe `npm publish` by the dozen. ONE region of
  // one .md file is EXECUTED, and is scanned anyway: README.md's quickstart block, which ci.yml runs
  // with bash through scripts/readme-quickstart.sh (see readmeQuickstartBlock).
  /\.md$/,
  /^\.quest\//, // tracker records: prose in JSON, never executed
  /^docs\//, // the documentation bundle, prose (its .md is excluded above; this covers any data beside it)
  /^archive\//, // retired material kept for history, never executed
  /^research\//, // survey data about other tools, never executed
  // Test sources and their fixtures: they spell publish argv on purpose, to drive stub `npm`s and to
  // assert on what the scripts hand to npm. They never run in a release. Scanning them would turn
  // this allowlist into a copy of every test's expectations.
  /^test\//,
];

const SHELL_LIKE = /(\.(sh|bash|zsh|ya?ml|toml)|#quickstart)$/;

/** The path the README quickstart block is scanned under: shell, per SHELL_LIKE. */
const QUICKSTART_PATH = "README.md#quickstart";

/**
 * README.md's executed region, sliced exactly as scripts/readme-quickstart.sh slices it: the lines
 * strictly between `<!-- quickstart:start -->` and `<!-- quickstart:end -->`, code-fence lines
 * dropped (its `awk ... | sed -e '/^```/d'`). That script runs the result with bash in ci.yml.
 */
function readmeQuickstartBlock(readme: string): string {
  const kept: string[] = [];
  let on = false;
  for (const line of readme.split("\n")) {
    if (line.includes("<!-- quickstart:start -->")) {
      on = true;
      continue;
    }
    if (line.includes("<!-- quickstart:end -->")) on = false;
    if (on && !line.startsWith("```")) kept.push(line);
  }
  return kept.join("\n");
}
const JS_LIKE = /\.(js|mjs|cjs|ts|mts|cts|tsx|jsx)$/;

/**
 * Every line that could be a publish. Rule A: a `publish` word on a line that also names npm, pnpm,
 * bun or yarn ANYWHERE -- so `x && npm publish`, `npm --registry r publish`, `- run: npm publish`,
 * `pnpm publish`, `bun publish` and a JS template all count. Rule B: a "publish" string literal in
 * JS/TS source, which catches an argv array built apart from its `npm`. Rule C: a shell array whose
 * first word is `publish` (`args=(publish ...)`, `args+=(publish ...)`), the bash form of the same
 * thing -- publish-release.sh's own site is one, and names no package manager on its line, so rule
 * A alone missed it (found by running this scanner on the real tree). Only FULL-LINE comments are
 * skipped (`#` in shell-like files, `//`, `*`, `/*` in JS/TS); a trailing comment is still read.
 * Known limit: a shell command split across lines with `\` (`npm \` then `publish`) is not seen.
 */
function publishSites(files: ScannedFile[]): PublishSite[] {
  const sites: PublishSite[] = [];
  for (const { path, text } of files) {
    const shellLike = SHELL_LIKE.test(path);
    const jsLike = JS_LIKE.test(path);
    for (const raw of text.split("\n")) {
      const line = raw.trim();
      if (shellLike && line.startsWith("#")) continue;
      if (jsLike && (line.startsWith("//") || line.startsWith("*") || line.startsWith("/*"))) continue;
      const ruleA = /\bpublish\b/.test(line) && /\b(npm|pnpm|bun|yarn)\b/.test(line);
      const ruleB = jsLike && /["'`]publish["'`]/.test(line);
      const ruleC = shellLike && /\(\s*["']?publish\b/.test(line);
      if (ruleA || ruleB || ruleC) sites.push({ path, text: line });
    }
  }
  return sites;
}

/**
 * EVERY line the scanner finds in the repository today, exact, in `git ls-files` order. Three run a
 * publish (marked RUNS); the rest are messages, a job name and a Keychain service name that happen
 * to name npm and publish together. Editing any of these lines means editing this list.
 * readme-readback.sh's two lines belong to LCLI-616's file: an edit there lands here too.
 */
const PUBLISH_SITE_ALLOWLIST: PublishSite[] = [
  // OCTX-864: release-promote.yml's job-name constant -- a read of the publish job, not a publish site.
  {
    path: ".github/workflows/release-promote.yml",
    text: 'const NAME = "publish (npm stage, DEC-331)";',
  },
  // OCTX-865: promote's G2 presence check and refusal (INSTALL_RUN, pinned byte for byte in
  // test/release-promote-scan.ts), and its one fresh `npm stage publish ... --tag latest` for the
  // launcher X.
  {
    path: ".github/workflows/release-promote.yml",
    text: "if ! npm stage publish --help --registry=https://registry.npmjs.org/ --@opum-ai:registry=https://registry.npmjs.org/ >/dev/null 2>&1; then",
  },
  {
    path: ".github/workflows/release-promote.yml",
    text: "echo \"::error::this npm has no 'npm stage' command: 'npm stage publish --help' exited non-zero. DEC-331 stages with 'npm stage publish', which needs npm 12.2.3 or later, and the exact pin above did not deliver it. Nothing was staged.\"",
  },
  // RUNS: promote stages the launcher X at latest (the fresh publish; no X-rc.N on this route).
  {
    path: ".github/workflows/release-promote.yml",
    text: 'npm stage publish "$tarball" --provenance --access public --ignore-scripts --tag latest --registry=https://registry.npmjs.org/ --@opum-ai:registry=https://registry.npmjs.org/',
  },
  // OCTX-865: alias's G2 presence check and refusal (INSTALL_RUN), and its one fresh
  // `npm stage publish ... --tag latest` for the @opum-ai/lore alias X after the consumer read.
  {
    path: ".github/workflows/release-promote.yml",
    text: "if ! npm stage publish --help --registry=https://registry.npmjs.org/ --@opum-ai:registry=https://registry.npmjs.org/ >/dev/null 2>&1; then",
  },
  {
    path: ".github/workflows/release-promote.yml",
    text: "echo \"::error::this npm has no 'npm stage' command: 'npm stage publish --help' exited non-zero. DEC-331 stages with 'npm stage publish', which needs npm 12.2.3 or later, and the exact pin above did not deliver it. Nothing was staged.\"",
  },
  // RUNS: alias stages the @opum-ai/lore alias X at latest.
  {
    path: ".github/workflows/release-promote.yml",
    text: 'npm stage publish "$tarball" --provenance --access public --ignore-scripts --tag latest --registry=https://registry.npmjs.org/ --@opum-ai:registry=https://registry.npmjs.org/',
  },
  // release-verify.yml sorts before release.yml (git ls-files is by path bytes: "-" < ".").
  {
    path: ".github/workflows/release-verify.yml",
    text: 'const NAME = "publish (npm stage, DEC-331)";',
  },
  {
    path: ".github/workflows/release-verify.yml",
    // biome-ignore lint/suspicious/noTemplateCurlyInString: exact text of a tracked file the scanner reads, not a JS template.
    text: 'echo "::warning::still not visible on the registry read API after ${REGISTRY_WINDOW_SECONDS}s:${pending}. This is NOT proof the publish failed -- npm already confirmed it, and only the registry read API is behind (LCLI-460: 0.4.5 ~15s, 0.4.6 ~35s, 0.5.0 ~25min). Do NOT unpublish. Re-check before treating it as a failure."',
  },
  // OCTX-837 (P8b), now in release-verify.yml's `stage-alias`: G2's presence check and refusal
  // run no publish, and the group/ and stage lines are the eighth stage.
  { path: ".github/workflows/release-verify.yml", text: "if ! npm stage publish --help >/dev/null 2>&1; then" },
  {
    path: ".github/workflows/release-verify.yml",
    text: "echo \"::error::this npm has no 'npm stage' command: 'npm stage publish --help' exited non-zero. DEC-331 stages with 'npm stage publish', which needs npm 12.2.3 or later, and the exact pin above did not deliver it. Nothing was staged.\"",
  },
  {
    path: ".github/workflows/release-verify.yml",
    // biome-ignore lint/suspicious/noTemplateCurlyInString: exact text of a tracked file the scanner reads, not a JS template.
    text: 'echo "::group::npm stage publish $alias_tgz (@opum-ai/lore@${LAUNCHER_VERSION})"',
  },
  // RUNS: staging the alias, under release-candidate, public, without lifecycle scripts.
  {
    path: ".github/workflows/release-verify.yml",
    text: 'npm stage publish "$alias_tgz" --provenance --access public --ignore-scripts --tag release-candidate',
  },
  // The `publish` dispatch input's own description (DEC-331): prose in the workflow, not a command.
  {
    path: ".github/workflows/release.yml",
    text: 'description: "Stage every platform package and the launcher on npm with `npm stage publish` (DEC-331), under the npm-release environment\'s stage-only token. Nothing goes live: the operator approves the staged versions on npmjs.com, then dispatches release-verify.yml. Leave false to only build/package/dry-run."',
  },
  { path: ".github/workflows/release.yml", text: "name: publish (npm stage, DEC-331)" },
  // G2's presence check and its refusal (DEC-331): neither runs a publish.
  {
    path: ".github/workflows/release.yml",
    text: "if ! npm stage publish --help --registry=https://registry.npmjs.org/ --@opum-ai:registry=https://registry.npmjs.org/ >/dev/null 2>&1; then",
  },
  {
    path: ".github/workflows/release.yml",
    text: "echo \"::error::this npm has no 'npm stage' command: 'npm stage publish --help' exited non-zero. DEC-331 stages with 'npm stage publish', which needs npm 12.2.3 or later, and the exact pin above did not deliver it. Nothing was staged.\"",
  },
  {
    path: ".github/workflows/release.yml",
    text: "echo \"::error::npm's prefix is '${npm_prefix}', not the empty workspace $(pwd -P); an ancestor package.json, node_modules or userconfig could change the publish. Refusing. Nothing was staged.\"",
  },
  {
    path: ".github/workflows/release.yml",
    // biome-ignore lint/suspicious/noTemplateCurlyInString: exact text of a tracked file the scanner reads, not a JS template.
    text: 'echo "::error::the registry has no package named ${name} (npm view exited ${pkg_rc} with npm\'s not-found; its output is above). DEC-325 ruling A has the operator publish a 0.0.0 stub for all seven @opum-ai/context names before G1, so a missing name means its stub is missing. Publish the 0.0.0 stub first; do NOT infer that this release should create the name. Nothing was staged."',
  },
  {
    path: ".github/workflows/release.yml",
    // biome-ignore lint/suspicious/noTemplateCurlyInString: exact text of a tracked file the scanner reads, not a JS template.
    text: "echo \"::error::${name}@${version} is already on the registry with different bytes (registry dist.integrity '${got}', this run's ${tgz} ${want}). It was published outside this run. npm versions are immutable: for the X-rc.N launcher, re-dispatch with launcher_rc set to the next N; for an X platform package a new rc cannot help (every rc pins X), so re-run the failed publish job of the Release run whose platform tarballs are the registry's ('Re-run failed jobs', NOT 'Re-run all jobs', which re-runs package and overwrites npm-packages; a re-dispatch rebuilds and may not match), or, if those platforms were staged by the repository's publish-release.sh from a publish: false run that has no failed publish job, run 'publish-release.sh ${version} <that run id>' from that script's directory; otherwise cut a new version. Do NOT run npm unpublish.\"",
  },
  {
    path: ".github/workflows/release.yml",
    // biome-ignore lint/suspicious/noTemplateCurlyInString: exact text of a tracked file the scanner reads, not a JS template.
    text: 'echo "::error::${tgz} no longer hashes to the manifest\'s bytes immediately before npm stage publish (now ${recheck}); refusing. Nothing was staged."',
  },
  { path: ".github/workflows/release.yml", text: 'echo "::group::npm stage publish $tgz ($name@$version)"' },
  // RUNS: staging, under release-candidate. THE ONLY LINE IN THIS WORKFLOW THAT PUTS BYTES ON NPM.
  {
    path: ".github/workflows/release.yml",
    text: 'npm stage publish "$tgz" --provenance --access public --ignore-scripts --tag release-candidate --registry=https://registry.npmjs.org/ --@opum-ai:registry=https://registry.npmjs.org/',
  },
  // OCTX-922: printer-only lines in the first-publication stub packer. publishArgs() renders an
  // operator command and never spawns npm; this script's only npm spawns are `npm pack` and
  // `npm --version`, and it publishes nothing (the operator runs the printed commands).
  {
    path: "scripts/pack-first-publication-stubs.mjs",
    text: 'return ["publish", tarball, "--access", "public", "--tag", "latest", ...REGISTRY_PINS];',
  },
  {
    path: "scripts/pack-first-publication-stubs.mjs",
    text: '"# After each publish, compare the integrity npm prints with the hash above",',
  },
  // OCTX-837 (P8b) moved the alias stage to release-verify.yml's `stage-alias`; its sites are
  // admitted with that file above.
  { path: "scripts/promote-latest.mjs", text: 'export const KEYCHAIN_SERVICE = "npm-opum-ai-publish";' },
  // RUNS: the ONE publish without release-candidate -- the X launcher, --tag latest.
  {
    path: "scripts/promote-latest.mjs",
    text: 'return ["publish", tarball, "--tag", PROMOTE_TAG, ...REGISTRY_PINS, ...(otp ? ["--otp", otp] : [])];',
  },
  // A job NAME the DEC-204 (a4) excuse matches exactly (LCLI-744); it runs nothing.
  {
    path: "scripts/promote-latest.mjs",
    text: 'const PUBLISH_JOB_NAME = "publish (npm stage, DEC-331)";',
  },
  {
    path: "scripts/promote-latest.mjs",
    // biome-ignore lint/suspicious/noTemplateCurlyInString: exact text of a tracked file the scanner reads, not a JS template.
    text: "`Refusing to promote ${version}: ${reason(error)}. Whether ${version} is already on npm decides publish or tag-move. Nothing has moved.`,",
  },
  // biome-ignore lint/suspicious/noTemplateCurlyInString: exact text of a tracked file the scanner reads, not a JS template.
  { path: "scripts/publish-release.sh", text: 'KEYCHAIN_SERVICE="${KEYCHAIN_SERVICE:-npm-opum-ai-publish}"' },
  {
    path: "scripts/publish-release.sh",
    text: "gate and before npm publish. Something outside this script wrote to $ARTIFACTS. Find out what",
  },
  {
    path: "scripts/publish-release.sh",
    text: 'say "  IT MAY ALSO NOT BE LAG AT ALL (LCLI-502). npm 12 can park a publish in a non-public"',
  },
  {
    path: "scripts/publish-release.sh",
    text: 'workflow with launcher_rc set to the next N, then publish that run. Do NOT run npm unpublish."',
  },
  // RUNS: staging -- STAGE_TAG is release-candidate, asserted below.
  { path: "scripts/publish-release.sh", text: 'local npm_args=(publish "$tarball" --tag "$STAGE_TAG")' },
  {
    path: "scripts/publish-release.sh",
    text: 'die "npm publish for $pkg@$ver printed text this script recognises as a 2FA challenge',
  },
  {
    path: "scripts/readme-readback.sh",
    // biome-ignore lint/suspicious/noTemplateCurlyInString: exact text of a tracked file the scanner reads, not a JS template.
    text: "echo \"::warning::${name}: after ${REGISTRY_WINDOW_SECONDS}s the registry is still serving the README of the PREVIOUS release (${prev}), not ${version}'s. It satisfies ${prev}'s assertions exactly, which is what propagation lag looks like on an established package -- npm's readme field is package-level and updates when the publish finishes propagating (LCLI-460: 0.5.0 took ~25min). This is NOT a confirmed defect and NOT a reason to unpublish. Re-read 'npm view ${name} readme' later; if it still shows ${prev} once propagation is plainly done, THAT is the defect, and the fix is the next release.\"",
  },
  {
    path: "scripts/readme-readback.sh",
    // biome-ignore lint/suspicious/noTemplateCurlyInString: exact text of a tracked file the scanner reads, not a JS template.
    text: "echo \"::error::A4 FAILED for package '${name}', release '${version}', read $(date -u +%FT%TZ) after ${attempt} attempt(s) over ${REGISTRY_WINDOW_SECONDS}s. The readme npm serves satisfies NEITHER ${version}'s assertions NOR ${prev:-the previous release}'s, so propagation lag has been ruled out -- this is not a replica catching up, it is a page that matches no release we published. The packed tarball passed the gate, so the divergence was introduced at or after publish. This page is IMMUTABLE: the fix is the next release, never an unpublish. Findings against ${version}:\"",
  },
  // DEC-331's G3 failure message: prose about the stage command, not a command. Last, because
  // `scripts/release-provenance.mjs` sorts after `readme-readback.sh`.
  {
    path: "scripts/release-provenance.mjs",
    // biome-ignore lint/suspicious/noTemplateCurlyInString: exact text of a tracked file the scanner reads, not a JS template.
    text: "`::error::${unattested.length} package version(s) of this release did not DEMONSTRATE a provenance attestation: ${unattested.map((r) => `${r.spec} (${r.outcome})`).join(\", \")}. Every version here was staged with 'npm stage publish --provenance' (DEC-331), so under G3 this fails the run rather than being the LCLI-482 gap it was under trusted publishing: npm attempts the OIDC exchange first and silently falls back to the configured stage token when it fails, which stages the version WITHOUT provenance and exits 0. One exception is honest but still red: a version the registry does not list yet may be the read API lagging a publish that did succeed (LCLI-460), so re-dispatch THIS verify run once propagation completes. Until then, 'latest' must not move: scripts/promote-latest.mjs is what would move it.`,",
  },
];

describe("release.yml enforces constitution Article 3 (LCLI-613)", () => {
  const stagePlanSteps = () => loadWorkflow().jobs["stage-plan"]?.steps ?? [];
  const parityIndex = (steps: WorkflowStep[]) =>
    steps.findIndex((s) => /node parity\/scripts\/version-parity\.mjs --require\s*$/.test(s.run ?? ""));

  test("the credential job is gated on lore/quest version parity before its first npm publish", () => {
    const doc = loadWorkflow();
    const steps = stagePlanSteps();
    const gate = parityIndex(steps);
    expect(gate).toBeGreaterThan(-1);
    // Order is by the job graph now: the credential job needs stage-plan, and stage-plan runs the
    // gate; no publish-shaped command exists in stage-plan at all.
    expect(doc.jobs.publish?.needs).toContain("stage-plan");
    for (const step of steps) expect(step.run ?? "").not.toMatch(/^\s*npm stage publish\b/m);
    const step = steps[gate] as WorkflowStep;
    // Fail closed: nothing lets a red gate through, and the read has a token to make.
    expect(step["continue-on-error"]).toBeUndefined();
    // biome-ignore lint/suspicious/noTemplateCurlyInString: literal GitHub Actions expression syntax from release.yml, not a JS template placeholder.
    expect(step.env?.GH_TOKEN).toBe("${{ github.token }}");
  });

  test("the gate runs the checker it names, from a sparse checkout with no persisted credential", () => {
    const steps = stagePlanSteps();
    const gate = parityIndex(steps);
    const checkout = steps.slice(0, gate).find((s) => s.uses?.startsWith("actions/checkout@"));
    expect(checkout).toBeDefined();
    expect(checkout?.with?.path).toBe("parity");
    expect(checkout?.with?.["persist-credentials"]).toBe(false);
    const sparse = String(checkout?.with?.["sparse-checkout"] ?? "")
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean);
    // Anchored: in non-cone mode an unanchored "package.json" matches at every depth.
    // is-main.mjs is the sibling the checker imports (LCLI-637): without it node fails to LOAD the
    // module (ERR_MODULE_NOT_FOUND, exit 1) and this gate never runs -- measured in a real
    // --no-cone sparse clone, on every dispatch including publish:false rehearsals.
    expect(sparse.sort()).toEqual([
      "/package.json",
      "/scripts/is-main.mjs",
      "/scripts/release-peer.mjs",
      "/scripts/version-parity.mjs",
    ]);
    expect(checkout?.with?.["sparse-checkout-cone-mode"]).toBe(false);
    // The file the gate runs exists at that path in this repository.
    expect(readFileSync(join(import.meta.dir, "..", "scripts", "version-parity.mjs"), "utf8")).toContain(
      "export function checkVersionParity",
    );
  });

  // LCLI-620: the publish job is skipped on a publish:false dispatch, taking its parity step with
  // it, so a rehearsal went green on a mismatched pair. A second job evaluates it on every dispatch.
  test("parity is evaluated on EVERY dispatch, and publish cannot start without it (LCLI-620)", () => {
    const doc = loadWorkflow();
    const job = doc.jobs["version-parity"];
    expect(job).toBeDefined();
    // No condition at all: any `if:` could reintroduce the publish-only skip, directly or not.
    expect(job?.if).toBeUndefined();
    expect(job?.["continue-on-error"]).toBeUndefined();
    // A `needs:` on any conditionally skipped job would skip this one with it, silently.
    expect(job?.needs).toBeUndefined();
    const steps = job?.steps ?? [];
    // A step-level `if:` would leave the job running and the gate skipped: green over a mismatch
    // (LCLI-620 review finding 1). No step in this job may carry one.
    expect(steps.length).toBeGreaterThan(0);
    for (const s of steps) expect(s.if).toBeUndefined();
    const gate = parityIndex(steps);
    expect(gate).toBeGreaterThan(-1);
    const step = steps[gate] as WorkflowStep;
    expect(step["continue-on-error"]).toBeUndefined();
    // biome-ignore lint/suspicious/noTemplateCurlyInString: literal GitHub Actions expression syntax from release.yml, not a JS template placeholder.
    expect(step.env?.GH_TOKEN).toBe("${{ github.token }}");
    const checkout = steps.slice(0, gate).find((s) => s.uses?.startsWith("actions/checkout@"));
    expect(checkout?.with?.path).toBe("parity");
    expect(checkout?.with?.["persist-credentials"]).toBe(false);
    expect(checkout?.with?.["sparse-checkout-cone-mode"]).toBe(false);
    const sparse = String(checkout?.with?.["sparse-checkout"] ?? "")
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean);
    expect(sparse.sort()).toEqual([
      "/package.json",
      "/scripts/is-main.mjs",
      "/scripts/release-peer.mjs",
      "/scripts/version-parity.mjs",
    ]);
    // A red parity job must block the real publish, not merely sit beside it: stage-plan needs it,
    // and the credential job needs stage-plan.
    expect(doc.jobs["stage-plan"]?.needs).toContain("version-parity");
    expect(doc.jobs.publish?.needs).toContain("stage-plan");
  });

  test("every package put on npm by release.yml is STAGED under release-candidate, and no bare `npm publish` remains (DEC-331)", () => {
    const doc = loadWorkflow();
    const commands: string[] = [];
    for (const job of Object.values(doc.jobs))
      for (const step of job.steps ?? [])
        for (const line of (step.run ?? "").split("\n")) {
          // G2's presence probe runs no publish: it asks npm's help for the subcommand.
          if (/^\s*npm stage publish --help\b/.test(line)) continue;
          if (/^\s*npm (stage publish|publish|dist-tag)\b/.test(line)) commands.push(line.trim());
        }
    // Positive control: the loop below must have something to check, or it passes vacuously.
    expect(commands.filter((c) => c.startsWith("npm stage publish")).length).toBeGreaterThanOrEqual(1);
    // NO EXCEPTION IN THIS FILE (LCLI-621). The paired design settled with quest-cli (QCLI-399,
    // refinement iv) admits exactly one publish without --tag release-candidate anywhere: the X
    // launcher's fresh publish with --tag latest, in the promote script only -- pinned repository-
    // wide by the next test. release.yml stages; the X launcher it packs is carried and never
    // published here, which the executed test of the publish step below pins.
    for (const command of commands) {
      if (command.startsWith("npm stage publish")) expect(command).toContain("--tag release-candidate");
      expect(command.split(/\s+/)).not.toContain("latest");
    }
    // DEC-331's first acceptance criterion, as a pin: NO `npm publish` LINE REMAINS anywhere in the
    // workflow. Under staging a bare publish would put bytes on npm without deferring 2FA, which is
    // the whole property DEC-331 chose staging for.
    expect(commands.filter((c) => c.startsWith("npm publish"))).toEqual([]);
  });

  // LCLI-621, the paired design's refinement iv: EXACTLY ONE `npm publish` in this repository omits
  // --tag release-candidate -- the X launcher's fresh publish with --tag latest -- and it is in
  // scripts/promote-latest.mjs's launcherPublishArgs and nowhere else. The scanner (publishSites,
  // below) reads EVERY git-tracked text file bar the prose/fixture classes in PUBLISH_SCAN_EXCLUDED
  // and reports every line that could be a publish, and the set must equal PUBLISH_SITE_ALLOWLIST
  // exactly. A new site anywhere, in any spelling the scanner sees, has to be admitted by editing
  // that list, which is the point: the exception is a reviewed line, not a pattern. Hardened after
  // the final review (F4) got eight spellings past a scanner that looked only at `npm publish` at
  // the start of a line in scripts/ and .github/; each spelling is a case below.
  test("exactly one RUNNING publish site omits --tag release-candidate: promote-latest.mjs's X launcher, --tag latest", async () => {
    const repo = join(import.meta.dir, "..");
    const tracked = execFileSync("git", ["ls-files"], { cwd: repo, encoding: "utf8" }).split("\n").filter(Boolean);
    const files: ScannedFile[] = [];
    for (const path of tracked) {
      if (PUBLISH_SCAN_EXCLUDED.some((rule) => rule.test(path))) continue;
      let bytes: Buffer;
      try {
        bytes = readFileSync(join(repo, path));
      } catch {
        continue; // a tracked path deleted in the working tree is not a site
      }
      if (bytes.subarray(0, 8000).includes(0)) continue; // binary
      files.push({ path, text: bytes.toString("utf8") });
    }
    // README.md is excluded as prose, but its quickstart block is executed, so it is scanned too.
    const quickstart = readmeQuickstartBlock(readFileSync(join(repo, "README.md"), "utf8"));
    expect(quickstart).toContain("opum-tasks init"); // positive control: the markers were found
    files.push({ path: QUICKSTART_PATH, text: quickstart });
    // Positive control: the scan read every tracked non-excluded text file, the known sites' among them.
    expect(files.length).toBeGreaterThan(100);
    for (const path of [
      ".github/workflows/release.yml",
      "scripts/publish-release.sh",
      "scripts/promote-latest.mjs",
      "package.json",
    ])
      expect(files.map((f) => f.path)).toContain(path);
    expect(publishSites(files)).toEqual(PUBLISH_SITE_ALLOWLIST);

    // Of the allowlisted sites, exactly three RUN a publish; two stage, one is the X launcher.
    const script = readFileSync(join(repo, "scripts", "publish-release.sh"), "utf8");
    expect(script.match(/^\s*STAGE_TAG=.*$/gm)).toEqual(['STAGE_TAG="release-candidate"']);
    expect(script).toContain('local npm_args=(publish "$tarball" --tag "$STAGE_TAG")');
    const promoteSource = readFileSync(join(repo, "scripts", "promote-latest.mjs"), "utf8").split("\n");
    const site = PUBLISH_SITE_ALLOWLIST.find(
      (s) => s.path === "scripts/promote-latest.mjs" && s.text.startsWith("return ["),
    );
    const index = promoteSource.findIndex((line) => line.trim() === site?.text);
    const owner = promoteSource
      .slice(0, index)
      .reverse()
      .find((line) => /^export function /.test(line));
    expect(owner).toBe("export function launcherPublishArgs(tarball, { otp } = {}) {");
    const promote = await import("../scripts/promote-latest.mjs");
    expect(promote.PROMOTE_TAG).toBe("latest");
    expect(promote.launcherPublishArgs("/artifact/opum-ai-context-1.2.3.tgz")).toEqual([
      "publish",
      "/artifact/opum-ai-context-1.2.3.tgz",
      "--tag",
      "latest",
      "--registry=https://registry.npmjs.org/",
      "--@opum-ai:registry=https://registry.npmjs.org/",
    ]);
  });

  // The eight spellings the final review got past the previous scanner, plus a package.json script,
  // each fed to the scanner as a file of its own: every one must surface as a site the allowlist
  // does not admit.
  const evasions: Array<[string, ScannedFile]> = [
    ["a publish after &&", { path: "scripts/x.sh", text: "build && npm publish out.tgz\n" }],
    // biome-ignore lint/suspicious/noTemplateCurlyInString: exact text of a tracked file the scanner reads, not a JS template.
    ["a JS template string", { path: "scripts/x.mjs", text: "await sh(`npm publish ${tarball}`);\n" }],
    ["a JS argv built by concat", { path: "scripts/x.mjs", text: 'const argv = ["publish"].concat(args);\n' }],
    ["a run: step in another workflow", { path: ".github/workflows/other.yml", text: "      - run: npm publish\n" }],
    ["pnpm", { path: "scripts/x.sh", text: "pnpm publish --no-git-checks\n" }],
    ["bun", { path: "scripts/x.sh", text: "bun publish\n" }],
    ["a .bash file", { path: "scripts/release.bash", text: "npm publish dist/x.tgz\n" }],
    [
      "flags between npm and publish",
      { path: "scripts/x.sh", text: "npm --registry https://r.example publish x.tgz\n" },
    ],
    ["a package.json script", { path: "package.json", text: '    "release": "npm publish --tag latest",\n' }],
    ["yarn, outside scripts/", { path: "src/release.ts", text: 'execSync("yarn npm publish");\n' }],
    ["a bash argv array built apart from its npm", { path: "scripts/x.sh", text: 'args+=(publish "$t")\n' }],
  ];
  for (const [label, file] of evasions)
    test(`the scanner flags ${label} as an unadmitted publish site`, () => {
      const sites = publishSites([file]);
      expect(sites.length).toBe(1);
      expect(PUBLISH_SITE_ALLOWLIST).not.toContainEqual(sites[0]);
    });

  test("a publish inside README.md's executed quickstart block is flagged; the same line as prose is not scanned", () => {
    const readme = [
      "# lore",
      "Run `npm publish` yourself if you fork this.",
      "<!-- quickstart:start -->",
      "```sh",
      "lore init",
      "npm publish ./x.tgz",
      "```",
      "<!-- quickstart:end -->",
      "",
    ].join("\n");
    const block = readmeQuickstartBlock(readme);
    expect(block).toBe("lore init\nnpm publish ./x.tgz");
    const sites = publishSites([{ path: QUICKSTART_PATH, text: block }]);
    expect(sites).toEqual([{ path: QUICKSTART_PATH, text: "npm publish ./x.tgz" }]);
    expect(PUBLISH_SITE_ALLOWLIST).not.toContainEqual(sites[0]);
    // A shell comment inside the block is a comment to bash too.
    expect(publishSites([{ path: QUICKSTART_PATH, text: "# npm publish x" }])).toEqual([]);
  });

  // OCTX-864 red control: the allowlist entry above admits release-promote.yml's job-name constant
  // and nothing else in that file. A REAL publish line appended to the same file must still surface
  // as a site the allowlist does not admit -- the entry covers one exact line, not the file.
  test("the scanner still flags a real publish line in release-promote.yml beyond its job-name constant", () => {
    const path = ".github/workflows/release-promote.yml";
    const constant = 'const NAME = "publish (npm stage, DEC-331)";';
    const real = 'npm stage publish "$tgz" --provenance --tag latest';
    const text = `${readFileSync(join(import.meta.dir, "..", path), "utf8")}\n${real}\n`;
    const sites = publishSites([{ path, text }]);
    // Positive control: the file was read, and the admitted constant is seen beside the appended line.
    expect(sites).toContainEqual({ path, text: constant });
    expect(sites).toContainEqual({ path, text: real });
    // The appended line is a real publish site, not the allowlisted constant.
    expect(PUBLISH_SITE_ALLOWLIST).not.toContainEqual({ path, text: real });
  });

  test("the scanner skips full-line comments, and only full-line comments", () => {
    expect(publishSites([{ path: "scripts/x.sh", text: "# npm publish x.tgz\n" }])).toEqual([]);
    expect(publishSites([{ path: "scripts/x.mjs", text: "// npm publish x.tgz\n * npm publish\n" }])).toEqual([]);
    expect(publishSites([{ path: "scripts/x.sh", text: "true # npm publish x.tgz\n" }])).toHaveLength(1);
    // JSON has no comments, so a `#` does not hide a line there.
    expect(publishSites([{ path: "package.json", text: '"#": "npm publish"\n' }])).toHaveLength(1);
  });
});

// ── The launcher stages as X-rc.N; the X launcher is carried and never staged (LCLI-621) ───────
// Constitution Article 3 clause 5 as amended by ODOC-302. The package job must produce and gate
// ten tarballs, and the publish job must stage exactly seven of them (the two alias tarballs are
// carried here; the rc one is staged by release-verify.yml's stage-alias job, after verify). The
// publish step's REAL
// `run:` block is executed below against a stub npm, because a static read of a selection loop
// cannot show which tarballs it actually hands to `npm publish`.

describe("release.yml packs and gates both launchers (LCLI-621)", () => {
  const packageSteps = () => loadWorkflow().jobs.package?.steps ?? [];
  const indexOf = (steps: WorkflowStep[], pattern: RegExp) => steps.findIndex((s) => pattern.test(s.run ?? ""));

  test("the launcher_rc input is a number defaulting to 1, and every job that validates it does so", () => {
    const doc = loadWorkflow();
    expect(doc.on.workflow_dispatch?.inputs?.launcher_rc?.type).toBe("number");
    expect(doc.on.workflow_dispatch?.inputs?.launcher_rc?.default).toBe(1);
    const packageStep = packageSteps().find((s) => s.name?.startsWith("Build the stage manifest"));
    const planStep = (doc.jobs["stage-plan"]?.steps ?? []).find((s) => s.id === "manifest");
    for (const step of [packageStep, planStep]) {
      // biome-ignore lint/suspicious/noTemplateCurlyInString: literal GitHub Actions expression syntax from release.yml.
      expect(step?.env?.LAUNCHER_RC).toBe("${{ inputs.launcher_rc }}");
      expect(step?.run).toContain('""|0*|*[!0-9]*)');
    }
    // The credential job never reads the input: it consumes stage-plan's validated output.
    expect(stagingStep(doc)?.env?.LAUNCHER_RC).toBe("${{ needs.stage-plan.outputs.launcher_rc }}");
  });

  test("the rc launcher is packed from the generator, restored, then README-gated, equivalence-gated and install-checked", () => {
    const steps = packageSteps();
    const packX = indexOf(steps, /npm pack --pack-destination/);
    const packRc = indexOf(steps, /shipped-readme-version\.mjs --write/);
    const readme = indexOf(steps, /--tarball "\$RC_TARBALL"/);
    const equivalence = indexOf(steps, /launcher-equivalence\.mjs --rc "\$RC_TARBALL" --final "\$ROOT_TARBALL"/);
    const sanity = indexOf(steps, /sanity "\$RC_TARBALL" "\$LAUNCHER_RC_VERSION"/);
    const upload = steps.findIndex((s) => s.uses?.startsWith("actions/upload-artifact@"));
    for (const i of [packX, packRc, readme, equivalence, sanity, upload]) expect(i).toBeGreaterThan(-1);
    expect(packX).toBeLessThan(packRc);
    expect(packRc).toBeLessThan(readme);
    expect(readme).toBeLessThan(upload);
    expect(equivalence).toBeLessThan(upload);
    expect(sanity).toBeLessThan(upload);
    const rcRun = steps[packRc]?.run ?? "";
    expect(rcRun).toContain("git checkout -- package.json README.md");
    expect(rcRun).toContain("git diff --exit-code -- package.json README.md");
    // Both launchers get the LCLI-510 assertion, and both get install-sanity.
    expect(steps[readme]?.run).toContain('--tarball "$ROOT_TARBALL"');
    expect(steps[sanity]?.run).toContain('sanity "$ROOT_TARBALL" "$expected"');
    for (const i of [packRc, readme, equivalence, sanity]) expect(steps[i]?.["continue-on-error"]).toBeUndefined();
    expect(readFileSync(join(import.meta.dir, "..", "scripts", "launcher-equivalence.mjs"), "utf8")).toContain(
      "export function compareLauncherTarballs",
    );
  });

  // OCTX-836 F1: a scripts key on the alias is refused by the source-tree validator, and both
  // alias packs run with --ignore-scripts so that even a copy the validator never saw cannot
  // execute a prepack inside the release job. Two defences, because this file is where the one
  // that fails only during a release lives.
  test("both alias npm pack calls carry --ignore-scripts (OCTX-836 F1)", () => {
    const aliasStep = packageSteps().find((s) => s.run?.includes("npm/lore-alias"));
    expect(aliasStep).toBeDefined();
    const packs = (aliasStep?.run ?? "").split("\n").filter((line) => /npm pack\b/.test(line));
    expect(packs).toHaveLength(2);
    for (const line of packs) expect(line).toContain("npm pack --ignore-scripts");
  });
});

// ── Every scripts/ file a job runs is in that job's checkout (LCLI-616) ──────────────────────────
//
// The `publish` job's last step ran `bash scripts/readme-readback.sh`, but the job's only checkout
// was a sparse one of package.json and the parity checker, so the file was never there and every
// `publish: true` run concluded failure -- which scripts/promote-latest.mjs then refuses, because it
// requires the Release run to have concluded `success`. Nothing caught it: actionlint cannot know
// which files a checkout brings, and the step only ever executed inside a real publish. This reads
// every job, collects each `scripts/<path>` a `run:` invokes by direct path (through bash, sh, node
// or bun, or as the command itself), and requires an EARLIER checkout step in the same job to bring
// it: a full checkout, or a sparse one that lists it. A job with no checkout at all brings nothing,
// and neither does a checkout whose `repository:` names another repository.
//
// IT FOLLOWS RELATIVE IMPORTS (LCLI-637 review F1). A file being present is not the same as the
// script being LOADABLE: `scripts/version-parity.mjs` imports `./is-main.mjs`, and a sparse tree
// that lists only the entry point leaves node failing with ERR_MODULE_NOT_FOUND before the gate
// runs at all -- red on every dispatch, including rehearsals. That happened: LCLI-637 added the
// sibling and three sparse lists did not carry it, and this scan was green on the broken tree
// because it asked about the path in the `run:` line and nothing the file imports. So each
// invocation now requires its transitive relative imports too, which are checked exactly like the
// entry point (same earlier-checkout requirement, same sparse-listing rule).
//
// WHAT IT DOES NOT SEE (LCLI-616 review F6), so a green here is not a proof about these:
//   - a path held in a variable (`s=scripts/x.sh; bash "$s"`), or built from $GITHUB_WORKSPACE or
//     ${{ github.workspace }};
//   - runners it does not name: `bun run <script>`, `npx tsx`, `python3`, `.`/`source`, or anything
//     a composite or JavaScript action runs on the step's behalf;
//   - `working-directory:` or a `cd` before the invocation: a path is resolved against the
//     workspace root, so a relative path that only works from a subdirectory is misjudged;
//   - an import that is not a static top-of-file `import ... from "./x"` / `import "./x"`: a
//     dynamic `await import(...)`, a re-export-only `export ... from "./x"`, or a specifier built
//     from a variable all reach a file this scan will not name;
//   - any workflow but release.yml.
/** One `scripts/` file a step runs, as written (relative to the workspace), and where it runs. */
interface ScriptInvocation {
  job: string;
  step: number;
  path: string;
}

/**
 * Every `scripts/<path>` a `run:` block invokes by direct path. Full-line shell comments are
 * skipped; a path that only appears inside a string or a `node -e` program is not an invocation,
 * because it is not in command or interpreter-argument position.
 */
function scriptInvocations(jobs: Record<string, WorkflowJob>): ScriptInvocation[] {
  const found: ScriptInvocation[] = [];
  const path = String.raw`["']?((?:\.\/)?(?:[\w.-]+\/)*scripts\/[\w./-]+)`;
  // An interpreter, any flags, then the path: `node scripts/x.mjs`, `bash -eu scripts/x.sh`.
  const viaInterpreter = new RegExp(
    String.raw`(?:^|[\s;&|(])(?:bash|sh|node|bun)\s+(?:-[\w-]+(?:=\S+)?\s+)*${path}`,
    "g",
  );
  // The path as the command itself: `scripts/x.sh`, `./scripts/x.sh`, after a separator or keyword.
  const asCommand = new RegExp(String.raw`(?:^|[;&|(]\s*|\b(?:then|do|else|exec)\s+)${path}`, "g");
  for (const [job, spec] of Object.entries(jobs))
    (spec.steps ?? []).forEach((step, index) => {
      for (const raw of (step.run ?? "").split("\n")) {
        const line = raw.trim();
        if (line.startsWith("#")) continue;
        const paths = new Set<string>();
        for (const re of [viaInterpreter, asCommand]) for (const m of line.matchAll(re)) paths.add(m[1] as string);
        for (const p of paths) found.push({ job, step: index, path: p.replace(/^\.\//, "") });
      }
    });
  return found;
}

/**
 * Does this checkout step bring `path` (workspace-relative)? `with.path` roots the checkout; no
 * `sparse-checkout` means everything; otherwise cone mode (actions/checkout's default) brings the
 * listed directories plus root files, and non-cone mode brings what its gitignore-style patterns
 * match -- a leading "/" anchors to the checkout root, an unanchored pattern matches at any depth.
 */
function checkoutBrings(step: WorkflowStep, path: string): boolean {
  // A checkout of ANOTHER repository brings none of this repository's files.
  const repository = String(step.with?.repository ?? "").trim();
  // biome-ignore lint/suspicious/noTemplateCurlyInString: the GitHub Actions expression, not a JS template.
  if (repository && repository !== "opum-ai/opum-context" && repository !== "${{ github.repository }}") return false;
  const root = String(step.with?.path ?? "")
    .replace(/^\.\/?/, "")
    .replace(/\/$/, "");
  if (root && !path.startsWith(`${root}/`)) return false;
  const rel = root ? path.slice(root.length + 1) : path;
  const sparse = step.with?.["sparse-checkout"];
  if (sparse === undefined || String(sparse).trim() === "") return true;
  const entries = String(sparse)
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#"));
  if (step.with?.["sparse-checkout-cone-mode"] !== false)
    return !rel.includes("/") || entries.some((dir) => rel.startsWith(`${dir.replace(/^\/|\/$/g, "")}/`));
  // `**` spans directories, `*` and `?` do not; everything else is literal.
  const glob = (text: string) =>
    text
      .split("**")
      .map((part) =>
        part
          .replace(/[.+^${}()|[\]\\]/g, "\\$&")
          .replace(/\*/g, "[^/]*")
          .replace(/\?/g, "[^/]"),
      )
      .join(".*");
  return entries.some((pattern) => {
    const anchored = pattern.startsWith("/");
    const body = glob(pattern.replace(/^\//, "").replace(/\/$/, ""));
    // A pattern naming a directory brings everything beneath it.
    return new RegExp(`^${anchored ? "" : "(?:.*/)?"}${body}(?:/.*)?$`).test(rel);
  });
}

/**
 * Every relative import specifier (`import ... from "./x.mjs"`, `import "./x.mjs"`) in one
 * repository file. Top-of-file static imports only, which is the shape these scripts use; the
 * comment above names the shapes this does not reach.
 */
function relativeImports(repoRoot: string, file: string): string[] {
  const full = join(repoRoot, file);
  if (!existsSync(full)) return [];
  const specifiers: string[] = [];
  for (const line of readFileSync(full, "utf8").split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("import")) continue;
    const match = /["'](\.{1,2}\/[^"']+)["']/.exec(trimmed);
    if (match?.[1]) specifiers.push(match[1]);
  }
  return specifiers;
}

/**
 * Every repository file a script needs in order to RUN: itself plus its transitive relative
 * imports, as repository-relative paths (a specifier that resolves to nothing -- a builtin, a
 * package, a file this repository does not carry -- is skipped, because a checkout cannot bring
 * what does not exist).
 */
function loadSet(repoRoot: string, entry: string): string[] {
  const seen = new Set<string>([entry]);
  const queue = [entry];
  while (queue.length > 0) {
    const current = queue.pop() as string;
    for (const specifier of relativeImports(repoRoot, current)) {
      // POSIX arithmetic on purpose, NOT node:path's default: these paths are compared against
      // workflow text, which always uses "/". Node's `join`/`normalize` emit "\" on Windows, so the
      // resolved import never matched the sparse listing there and this gate reported a sibling
      // that really was listed -- three tests red on windows-latest and green everywhere else
      // (measured on opum-ai/opum-context#389's run 36505443110).
      const resolved = posix.normalize(posix.join(posix.dirname(current), specifier));
      if (seen.has(resolved) || !existsSync(join(repoRoot, resolved))) continue;
      seen.add(resolved);
      queue.push(resolved);
    }
  }
  return [...seen];
}

/** Every invocation no earlier checkout in its job brings, as a readable problem. */
function uncheckedOutScripts(jobs: Record<string, WorkflowJob>): string[] {
  const repoRoot = join(import.meta.dir, "..");
  const problems: string[] = [];
  for (const { job, step, path } of scriptInvocations(jobs)) {
    const earlier = (jobs[job]?.steps ?? []).slice(0, step).filter((s) => s.uses?.startsWith("actions/checkout@"));
    // The checkout can be rooted somewhere other than the repository root (the parity jobs check
    // out into parity/), so the load set is computed from the repository and then re-prefixed into
    // the tree the job actually runs in.
    const root = path.startsWith("parity/") ? "parity/" : "";
    const entry = path.slice(root.length);
    for (const needed of loadSet(repoRoot, entry)) {
      const required = needed === entry ? path : `${root}${needed}`;
      if (earlier.some((checkout) => checkoutBrings(checkout, required))) continue;
      const missing = required === path ? "it" : `${required}, which it imports`;
      problems.push(
        `${job} step ${step} runs ${path}, but ${earlier.length ? `no earlier checkout in the job brings ${missing}` : "the job has no checkout before it"}`,
      );
    }
  }
  return problems;
}

describe("release.yml: every scripts/ file a job runs is in that job's checkout (LCLI-616)", () => {
  const withSteps = (steps: WorkflowStep[]): Record<string, WorkflowJob> => ({ j: { steps } });
  const CHECKOUT = "actions/checkout@d23441a48e516b6c34aea4fa41551a30e30af803";

  test("every scripts/ invocation in release.yml is brought by an earlier checkout in its own job", () => {
    const jobs = loadWorkflow().jobs;
    const invocations = scriptInvocations(jobs);
    // Positive control: the scan finds the invocations known today -- the parity checker in two jobs
    // through a sparse checkout rooted at parity/, and the full-checkout jobs' own scripts -- so an
    // empty result cannot pass for a clean one.
    expect(invocations.length).toBeGreaterThanOrEqual(8);
    expect(invocations).toContainEqual({
      job: "stage-plan",
      step: expect.any(Number),
      path: "parity/scripts/version-parity.mjs",
    });
    expect(invocations).toContainEqual({
      job: "package",
      step: expect.any(Number),
      path: "scripts/launcher-equivalence.mjs",
    });
    expect(uncheckedOutScripts(jobs)).toEqual([]);
    // Each file is really in the repository at the path the checkout brings it from.
    const repo = join(import.meta.dir, "..");
    for (const { path } of invocations) expect(existsSync(join(repo, path.replace(/^parity\//, "")))).toBe(true);
  });

  test("restoring the old read-back step in the credential job is caught: it has no checkout at all", () => {
    const jobs = loadWorkflow().jobs;
    const publish = jobs.publish as WorkflowJob;
    const restored = {
      ...jobs,
      publish: { ...publish, steps: [...(publish.steps ?? []), { run: "bash scripts/readme-readback.sh" }] },
    };
    expect(uncheckedOutScripts(restored)).toEqual([
      `publish step ${publish.steps?.length} runs scripts/readme-readback.sh, but the job has no checkout before it`,
    ]);
    // The tempting wrong fix: point the step into the parity/ checkout. The credential job has no
    // checkout at all now -- the parity checkout moved to stage-plan -- so the same refusal holds.
    const repointed = {
      ...jobs,
      publish: { ...publish, steps: [...(publish.steps ?? []), { run: "bash parity/scripts/readme-readback.sh" }] },
    };
    expect(uncheckedOutScripts(repointed)).toEqual([
      `publish step ${publish.steps?.length} runs parity/scripts/readme-readback.sh, but the job has no checkout before it`,
    ]);
  });

  test("a sparse list missing a script's RELATIVE IMPORT is caught, in the tree the job runs it from (LCLI-637 review F1)", () => {
    // The regression this pins: `scripts/version-parity.mjs` and `scripts/check-breaking-bump.mjs`
    // import ./is-main.mjs. Dropping that entry leaves the sparse tree complete by the old scan's
    // reading -- every path a `run:` names is present -- while node cannot load the module at all,
    // so the gate is red on every dispatch. Measured on the broken tree: this file's LCLI-616 test
    // was green while a real `git sparse-checkout --no-cone` clone exited 1 with
    // ERR_MODULE_NOT_FOUND. Predicted subset: exactly the three sparse-listed jobs that run a
    // script importing the sibling (version-parity, stage-plan, breaking-bump) and nothing else.
    const jobs = loadWorkflow().jobs;
    const withoutSibling = Object.fromEntries(
      Object.entries(jobs).map(([name, job]) => [
        name,
        {
          ...job,
          steps: (job.steps ?? []).map((step) =>
            step.with?.["sparse-checkout"]
              ? {
                  ...step,
                  with: {
                    ...step.with,
                    "sparse-checkout": String(step.with["sparse-checkout"]).replace(
                      /^\s*\/scripts\/is-main\.mjs\s*$/m,
                      "",
                    ),
                  },
                }
              : step,
          ),
        },
      ]),
    );
    expect(uncheckedOutScripts(withoutSibling)).toEqual([
      "version-parity step 2 runs parity/scripts/version-parity.mjs, but no earlier checkout in the job brings parity/scripts/is-main.mjs, which it imports",
      "breaking-bump step 2 runs scripts/check-breaking-bump.mjs, but no earlier checkout in the job brings scripts/is-main.mjs, which it imports",
      "stage-plan step 3 runs parity/scripts/version-parity.mjs, but no earlier checkout in the job brings parity/scripts/is-main.mjs, which it imports",
    ]);
    // The paths travelling through this gate are workflow text, so they always use "/": a resolved
    // import carrying "\" can never match a sparse listing, whatever the host separator is. That is
    // what reddened three tests on windows-latest only (run 36505443110), so the convention is
    // pinned here rather than left to whichever node:path flavour the runner uses.
    expect(uncheckedOutScripts(withoutSibling).join(" ")).not.toContain("\\");
    // And with the sibling listed, the same scan is clean -- so the assertion above is about the
    // entry, not about this file being unable to see imports at all.
    expect(uncheckedOutScripts(jobs)).toEqual([]);
  });

  test("a job with NO checkout that runs a scripts/ file fails", () => {
    expect(uncheckedOutScripts(withSteps([{ run: "node scripts/x.mjs --flag" }]))).toEqual([
      "j step 0 runs scripts/x.mjs, but the job has no checkout before it",
    ]);
  });

  test("a checkout AFTER the step does not count", () => {
    expect(uncheckedOutScripts(withSteps([{ run: "bash scripts/x.sh" }, { uses: CHECKOUT }]))).toHaveLength(1);
  });

  test("a full checkout brings everything; a sparse one brings only what it lists", () => {
    const sparse = (listing: string, extra: Record<string, string | boolean> = {}): WorkflowStep => ({
      uses: CHECKOUT,
      with: { "sparse-checkout-cone-mode": false, "sparse-checkout": listing, ...extra },
    });
    expect(uncheckedOutScripts(withSteps([{ uses: CHECKOUT }, { run: "bash scripts/x.sh" }]))).toEqual([]);
    expect(uncheckedOutScripts(withSteps([sparse("/scripts/x.sh\n"), { run: "bash scripts/x.sh" }]))).toEqual([]);
    expect(uncheckedOutScripts(withSteps([sparse("/scripts/\n"), { run: "bash scripts/x.sh" }]))).toEqual([]);
    expect(uncheckedOutScripts(withSteps([sparse("/scripts/y.sh\n"), { run: "bash scripts/x.sh" }]))).toHaveLength(1);
    // Rooted with `path:`, the invocation must go through that root.
    expect(
      uncheckedOutScripts(withSteps([sparse("/scripts/x.sh\n", { path: "p" }), { run: "node p/scripts/x.sh" }])),
    ).toEqual([]);
    expect(
      uncheckedOutScripts(withSteps([sparse("/scripts/x.sh\n", { path: "p" }), { run: "node scripts/x.sh" }])),
    ).toHaveLength(1);
    // Cone mode (the default) brings listed directories and root files, not a file under an unlisted one.
    const cone = (listing: string): WorkflowStep => ({ uses: CHECKOUT, with: { "sparse-checkout": listing } });
    // A checkout of another repository brings nothing of this one's; naming this one is a checkout.
    const other = (repository: string): WorkflowStep => ({ uses: CHECKOUT, with: { repository } });
    expect(uncheckedOutScripts(withSteps([other("opum-ai/quest-cli"), { run: "bash scripts/x.sh" }]))).toHaveLength(1);
    expect(uncheckedOutScripts(withSteps([other("opum-ai/opum-context"), { run: "bash scripts/x.sh" }]))).toEqual([]);
    expect(
      // biome-ignore lint/suspicious/noTemplateCurlyInString: the GitHub Actions expression, not a JS template.
      uncheckedOutScripts(withSteps([other("${{ github.repository }}"), { run: "bash scripts/x.sh" }])),
    ).toEqual([]);
    expect(uncheckedOutScripts(withSteps([cone("scripts\n"), { run: "bash scripts/x.sh" }]))).toEqual([]);
    expect(uncheckedOutScripts(withSteps([cone("src\n"), { run: "bash scripts/x.sh" }]))).toHaveLength(1);
  });

  test("it sees the spellings a step runs a script with, and not a path merely mentioned", () => {
    const seen = (run: string) => scriptInvocations(withSteps([{ run }])).map((i) => i.path);
    expect(seen("bash scripts/a.sh")).toEqual(["scripts/a.sh"]);
    expect(seen("sh -eu ./scripts/b.sh arg")).toEqual(["scripts/b.sh"]);
    expect(seen('node "scripts/c.mjs" --x')).toEqual(["scripts/c.mjs"]);
    expect(seen("./scripts/d.sh")).toEqual(["scripts/d.sh"]);
    expect(seen("set -e; scripts/e.sh")).toEqual(["scripts/e.sh"]);
    expect(seen("if true; then scripts/f.sh; fi")).toEqual(["scripts/f.sh"]);
    expect(seen("x && bun scripts/g.ts")).toEqual(["scripts/g.ts"]);
    // Mentions, not invocations: an echo, a comment, prose.
    expect(seen('echo "run scripts/publish-release.sh by hand"')).toEqual([]);
    expect(seen("# bash scripts/h.sh")).toEqual([]);
  });
});

/**
 * LCLI-738, DEC-204 (b). The release gate probe proves that the binary this release QUALIFIED
 * can do something the previous published release cannot, and its whole safety property is an
 * EDGE in this file: `publish` must not start without it. A probe job that exists but is not in
 * `publish.needs` is a green badge beside an ungated publish — every shape check passes and the
 * gate is not wired. This asserts the edge, and its mutation control removes the edge from the
 * workflow TEXT (not from a parsed copy) so the assertion is shown to go red on removal.
 */
describe("release.yml publish is gated by the release gate probe (LCLI-738)", () => {
  const PROBE_JOB = "release-gate-probe";

  function needsList(needs: string[] | string | undefined): string[] {
    if (needs === undefined) return [];
    return Array.isArray(needs) ? needs : [needs];
  }

  /** True when stage-plan lists the probe and the credential job needs stage-plan: the probe is an edge on the secret-free predecessor now. */
  function publishDependsOnProbe(workflowText: string): boolean {
    const doc = yaml.load(workflowText, { schema: yaml.JSON_SCHEMA }) as WorkflowDoc;
    return (
      needsList(doc.jobs["stage-plan"]?.needs).includes(PROBE_JOB) &&
      needsList(doc.jobs.publish?.needs).includes("stage-plan")
    );
  }

  test("the credential job is gated by the release gate probe through stage-plan", () => {
    expect(publishDependsOnProbe(readFileSync(WORKFLOW_PATH, "utf8"))).toBe(true);
  });

  test("MUTATION CONTROL: removing it from stage-plan.needs turns the assertion above red", () => {
    const text = readFileSync(WORKFLOW_PATH, "utf8");
    const mutated = text.replace(
      "stage-candidate, release-gate-probe, provenance-pre",
      "stage-candidate, provenance-pre",
    );
    // The replacement must have MATCHED. If a reformat ever stops it matching, this control
    // would pass by accident and would be defending nothing — so that is its own failure.
    expect(mutated).not.toBe(text);
    expect(publishDependsOnProbe(mutated)).toBe(false);
  });

  test("the probe job exists and runs on the qualified artifact it needs", () => {
    const doc = loadWorkflow();
    expect(doc.jobs[PROBE_JOB]).toBeDefined();
    expect(needsList(doc.jobs[PROBE_JOB]?.needs)).toContain("package-qualification");
  });
});

/**
 * LCLI-714, re-based by LCLI-751. The probe job's FRESH arm USED to run `lore check`, which drives
 * the `quest` binary and exits 3 when it is not on PATH — before the `[targets]` feature was ever
 * reached. That is how the v0.14.0 dispatch (run 39347496150) reddened all six probe jobs while the
 * artifact itself was clean. The probe now runs `lore agents --check --target codex`, which never
 * reaches quest (no quest adapter on its import path), so the step is probably dead weight; these
 * pins stay on purpose because promote-latest.mjs's DEC-204 (a4) Windows excuse keys on the step's
 * residual refusal (DEC-317 (a36)(3), narrowed to Windows by DEC-317 (a43): on Windows the action
 * substitutes the newest published quest first and refuses by the source fallback only when that
 * substitution itself fails). They assert the WIRING rather than the prose that describes it.
 */
describe("release.yml's release gate probe can obtain the quest peer it once drove (LCLI-714)", () => {
  function parseDoc(text: string): WorkflowDoc {
    return yaml.load(text, { schema: yaml.JSON_SCHEMA }) as WorkflowDoc;
  }

  function loadDoc(path: string): WorkflowDoc {
    return parseDoc(readFileSync(path, "utf8"));
  }

  test("the probe extracts the fresh binary from inside its directory, never `tar -C <runner temp>` (LCLI-751)", () => {
    // GNU tar on Windows reads `D:\\a\\_temp` as host:path and exits 2 before the probe runs
    // (run 39826035054, and again on dev in 39831687843). A `-C "$fresh_dir"` here puts that
    // back, and it is invisible on the Linux and macOS legs where the same line works.
    const step = (loadDoc(WORKFLOW_PATH).jobs["release-gate-probe"]?.steps ?? []).find((s) =>
      (s.run ?? "").includes("release-gate-probe.mjs"),
    );
    const run = step?.run ?? "";
    expect(run).toContain('(cd "$fresh_dir" && tar -xzf "$tarball_abs"');
    expect(run).toContain('tarball_abs="$PWD/$tarball"');
    // Any tar spelling that names a directory: `-C <d>` in any position, `-C<d>` with no space,
    // and `--directory`. Comment lines are dropped first so this file's own explanation of the
    // defect (which says "tar" and "-C") cannot trip it.
    const TAR_WITH_DIRECTORY = /\btar\b[^\n]*(\s-C|--directory)/;
    const code = run
      .split("\n")
      .filter((line) => !line.trim().startsWith("#"))
      .join("\n");
    expect(code).not.toMatch(TAR_WITH_DIRECTORY);
    // The pattern must really catch each spelling it exists for, or the line above is vacuous.
    for (const bad of [
      'tar -xzf "$t" -C "$d" x',
      'tar -C "$d" -xzf "$t"',
      'tar -xzf "$t" -C"$d" x',
      'tar -xzf "$t" --directory "$d" x',
    ])
      expect(bad).toMatch(TAR_WITH_DIRECTORY);
  });

  test("the probe job calls setup-quest with CLAUDE.md's declared version and the one pinned source ref this file carries (LCLI-784)", () => {
    const job = loadDoc(WORKFLOW_PATH).jobs["release-gate-probe"];
    const steps = job?.steps ?? [];
    const derive = steps.find((step) => step.id === "quest");
    expect(derive).toBeDefined();
    // The matrix includes Windows runners, where the default shell is PowerShell and `sed` is
    // not there. A derive step without `shell: bash` fails on those legs for a reason that has
    // nothing to do with the release — which is the defect class this whole block is about.
    expect(derive?.shell).toBe("bash");
    expect(derive?.run ?? "").toContain("scripts/read-declared-quest-version.sh");
    const setup = steps.find((step) => step.uses === "./.github/actions/setup-quest");
    expect(setup).toBeDefined();
    expect(setup?.with?.version).toBe("${{ steps.quest.outputs.version }}");
    // LCLI-784: the probe needs quest installable at dispatch time, before quest can stage (its
    // staging needs a receipt that needs this run), so the call carries a source ref. The guard is
    // the PARSED tree first (a flow mapping, a trailing comment or a job-level override all parse the
    // same as the block form), with the text count as a second net that is deliberately unanchored.
    expect(setup?.with?.["source-ref"]).toBe("${{ env.QUEST_SOURCE_REF }}");
    const doc = loadDoc(WORKFLOW_PATH);
    expect(doc.env?.QUEST_SOURCE_REF).toMatch(/^[0-9a-f]{40}$/);
    expect(Object.keys(doc.env ?? {})).toEqual(["QUEST_SOURCE_REF"]);
    for (const job of Object.values(doc.jobs)) {
      expect(job.env?.QUEST_SOURCE_REF).toBeUndefined();
      for (const step of job.steps ?? []) expect(step.env?.QUEST_SOURCE_REF).toBeUndefined();
    }
    // Only the probe's setup-quest step passes a source-ref, anywhere in the file.
    const passing = Object.entries(doc.jobs).flatMap(([id, job]) =>
      (job.steps ?? []).filter((step) => step.with?.["source-ref"] !== undefined).map(() => id),
    );
    expect(passing).toEqual(["release-gate-probe"]);
    const text = readFileSync(WORKFLOW_PATH, "utf8");
    expect([...text.matchAll(/QUEST_SOURCE_REF\s*:/g)]).toHaveLength(1);
    expect([...text.matchAll(/source-ref\s*:/g)]).toHaveLength(1);
    // The resolution stays in the ONE action: an inline install here would skip the
    // npm-then-source fallback and red the window the action exists to cover.
    // The pin is only as good as its pattern: it must see the hardened shape and the old one, and not a pinned reader.
    expect(INLINE_QUEST_INSTALL.test('npm install -g --ignore-scripts "@opum-ai/quest@$V"')).toBe(true);
    expect(INLINE_QUEST_INSTALL.test('npm install -g "@opum-ai/quest@$V"')).toBe(true);
    expect(INLINE_QUEST_INSTALL.test("scripts/read-declared-quest-version.sh")).toBe(false);
    expect(steps.filter((step) => INLINE_QUEST_INSTALL.test(step.run ?? ""))).toEqual([]);
  });
});

/**
 * OCTX-939: a cancelled release run must never reach `stage-plan` or `publish`. GitHub re-evaluates
 * a job-level `if:` on cancellation, and `always()` remains true then, so a cancelled run whose
 * upstream needs had already succeeded could still stage packages on npm. The guards use
 * `!cancelled()` instead, which is false once the run is cancelled. This evaluates the ACTUAL guard
 * expressions parsed from release.yml under GitHub's expression semantics, with a negative control
 * proving the previous `always()` expression would have let the cancelled run through.
 */
describe("release.yml stage-plan and publish guards stop a cancelled run (OCTX-939)", () => {
  type GuardState = {
    cancelled: boolean;
    needs: Record<string, { result?: string; outputs?: Record<string, string> }>;
    inputs: Record<string, boolean | string>;
  };
  type GuardValue = boolean | string | undefined;
  type GuardToken =
    | { kind: "op"; value: string }
    | { kind: "string"; value: string }
    | { kind: "ident"; value: string };

  const tokenize = (expression: string): GuardToken[] => {
    const tokens: GuardToken[] = [];
    let rest = expression;
    while (rest.trimStart().length > 0) {
      rest = rest.trimStart();
      const op = /^(&&|\|\||==|!|\(|\))/.exec(rest)?.[1];
      if (op !== undefined) {
        tokens.push({ kind: "op", value: op });
        rest = rest.slice(op.length);
        continue;
      }
      const quoted = /^'([^']*)'/.exec(rest) ?? /^"([^"]*)"/.exec(rest);
      const quotedText = quoted?.[1];
      if (quoted !== null && quotedText !== undefined) {
        tokens.push({ kind: "string", value: quotedText });
        rest = rest.slice(quoted[0].length);
        continue;
      }
      const ident = /^[A-Za-z_][A-Za-z0-9_.-]*/.exec(rest)?.[0];
      if (ident !== undefined) {
        tokens.push({ kind: "ident", value: ident });
        rest = rest.slice(ident.length);
        continue;
      }
      throw new Error(`unsupported token in release.yml guard at ${JSON.stringify(rest.slice(0, 20))}`);
    }
    return tokens;
  };

  const resolve = (path: string, state: GuardState): string | boolean | undefined => {
    const parts = path.split(".");
    const [head, job, third, fourth] = parts;
    if (head === "needs" && job !== undefined && third === "result" && parts.length === 3) {
      return state.needs[job]?.result;
    }
    if (head === "needs" && job !== undefined && third === "outputs" && fourth !== undefined && parts.length === 4) {
      return state.needs[job]?.outputs?.[fourth];
    }
    if (head === "inputs" && job !== undefined && parts.length === 2) return state.inputs[job];
    throw new Error(`unsupported release.yml guard reference: ${path}`);
  };

  // A small recursive-descent evaluator for the GitHub expression subset the two guards use:
  // always(), cancelled(), !, &&, ||, parentheses, == and needs/inputs paths. Precedence matches
  // GitHub: `!` binds tighter than `==`, which binds tighter than `&&`, then `||`.
  // Scope (OCTX-941 N3): the == below is strict JavaScript equality (===). GitHub compares strings
  // case-insensitively and coerces types; every operand here is a boolean or an exact lowercase
  // literal, so no row depends on that difference. Do not extend this evaluator to an expression
  // where the difference matters.
  const evaluateGuard = (expression: string, state: GuardState): boolean => {
    const tokens = tokenize(expression);
    let pos = 0;
    const peek = () => tokens[pos];
    const take = () => tokens[pos++];
    const isOp = (value: string) => peek()?.kind === "op" && peek()?.value === value;

    const parseOr = (): GuardValue => {
      let left = parseAnd();
      while (isOp("||")) {
        take();
        const right = parseAnd();
        left = Boolean(left) || Boolean(right);
      }
      return left;
    };
    const parseAnd = (): GuardValue => {
      let left = parseComparison();
      while (isOp("&&")) {
        take();
        const right = parseComparison();
        left = Boolean(left) && Boolean(right);
      }
      return left;
    };
    const parseComparison = (): GuardValue => {
      const left = parseUnary();
      if (isOp("==")) {
        take();
        return left === parseUnary();
      }
      return left;
    };
    const parseUnary = (): GuardValue => {
      if (isOp("!")) {
        take();
        return !Boolean(parseUnary());
      }
      return parsePrimary();
    };
    const parsePrimary = (): GuardValue => {
      if (isOp("(")) {
        take();
        const value = parseOr();
        if (!isOp(")")) throw new Error(`unclosed parenthesis in release.yml guard: ${expression}`);
        take();
        return value;
      }
      const token = take();
      if (token === undefined) throw new Error(`unexpected end of release.yml guard: ${expression}`);
      if (token.kind === "string") return token.value;
      if (token.kind !== "ident") throw new Error(`expected a value in release.yml guard, got ${token.value}`);
      if (token.value === "true") return true;
      if (token.value === "false") return false;
      if (token.value === "always" || token.value === "cancelled") {
        if (!isOp("(")) throw new Error(`${token.value} is not called in release.yml guard: ${expression}`);
        take();
        if (!isOp(")")) throw new Error(`${token.value}( takes arguments in release.yml guard: ${expression}`);
        take();
        // GitHub's cancellation semantics: always() stays true on a cancelled run; cancelled() is
        // true once the run is cancelled, so !cancelled() is false.
        return token.value === "always" ? true : state.cancelled;
      }
      return resolve(token.value, state);
    };

    const value = parseOr();
    if (pos !== tokens.length) {
      throw new Error(
        `trailing tokens in release.yml guard: ${JSON.stringify(tokens.slice(pos).map((token) => token.value))}`,
      );
    }
    return Boolean(value);
  };

  const succeeded = { result: "success" };
  const skipped = { result: "skipped" };
  const failed = { result: "failure" };
  const cancelledNeed = { result: "cancelled" };
  const mode = (value: string) => ({ result: "success", outputs: { mode: value } });
  const allSucceededNeeds = {
    gate: mode("release"),
    setup: succeeded,
    "version-parity": succeeded,
    "release-window": succeeded,
    "breaking-bump": succeeded,
    "release-gate-probe": succeeded,
    "provenance-pre": succeeded,
    package: succeeded,
    "stage-candidate": succeeded,
    "stage-plan": succeeded,
  };
  const state = (
    cancelled: boolean,
    overrides: Record<string, { result?: string; outputs?: Record<string, string> }> = {},
    inputs: Record<string, boolean | string> = { publish: true },
  ): GuardState => ({ cancelled, needs: { ...allSucceededNeeds, ...overrides }, inputs });

  // Rows whose `want` names only one job assert that job alone; the other job's value is what
  // this row's state makes it, not an assertion. The two publish-only rows say so in their names:
  // stage-plan is held at success in the needs map (or its own guard still passes) while publish
  // is tested on its own.
  const cases: Array<{
    name: string;
    state: GuardState;
    want: { "stage-plan"?: boolean; publish?: boolean };
  }> = [
    {
      name: "a cancelled run whose needs all succeeded reaches neither stage-plan nor publish",
      state: state(true),
      want: { "stage-plan": false, publish: false },
    },
    {
      name: "POSITIVE CONTROL: the same run, not cancelled, reaches both",
      state: state(false),
      want: { "stage-plan": true, publish: true },
    },
    {
      name: "a skipped producer still reaches both when every explicit success check passes",
      state: state(false, { "stage-candidate": skipped }),
      want: { "stage-plan": true, publish: true },
    },
    {
      name: "a skipped package need likewise reaches both",
      state: state(false, { package: skipped }),
      want: { "stage-plan": true, publish: true },
    },
    {
      name: "not cancelled, but a required need failed: neither job runs",
      state: state(false, { gate: failed, "stage-plan": skipped }),
      want: { "stage-plan": false, publish: false },
    },
    {
      name: "not cancelled, but a required need was cancelled: neither job runs",
      state: state(false, { "provenance-pre": cancelledNeed, "stage-plan": skipped }),
      want: { "stage-plan": false, publish: false },
    },
    {
      name: "publish tested on its own, stage-plan held at success in the needs map: the producer failed and the other was skipped, so publish refuses",
      state: state(false, { package: failed, "stage-candidate": skipped }),
      want: { publish: false },
    },
    {
      name: "publish tested on its own, stage-plan's own guard still passes (its result was cancelled): publish refuses",
      state: state(false, { "stage-plan": cancelledNeed }),
      want: { publish: false },
    },
    {
      name: "a candidate-mode dispatch reaches neither job",
      state: state(false, { gate: mode("candidate") }),
      want: { "stage-plan": false, publish: false },
    },
    {
      name: "a publish:false rehearsal reaches neither job",
      state: state(false, {}, { publish: false }),
      want: { "stage-plan": false, publish: false },
    },
  ];

  test("the real guards are false on a cancelled run and true on the same uncancelled run", () => {
    const doc = loadWorkflow();
    const guards = { "stage-plan": doc.jobs["stage-plan"]?.if, publish: doc.jobs.publish?.if };
    for (const [job, guard] of Object.entries(guards)) {
      expect(typeof guard, job).toBe("string");
      expect(guard, job).toStartWith("!cancelled() && ");
    }
    for (const { name, state: guardState, want } of cases) {
      for (const [job, expected] of Object.entries(want)) {
        const guard = guards[job as keyof typeof guards] as string;
        expect(evaluateGuard(guard, guardState), `${name} (${job})`).toBe(expected);
      }
    }
  });

  test("NEGATIVE CONTROL: the previous always() guard would have allowed the cancelled run", () => {
    const doc = loadWorkflow();
    const cancelledAllSucceeded = state(true);
    for (const job of ["stage-plan", "publish"] as const) {
      const guard = doc.jobs[job]?.if ?? "";
      expect(guard, job).not.toContain("always()");
      const previous = guard.replace("!cancelled()", "always()");
      expect(previous, `${job} did not carry the !cancelled() prefix`).not.toBe(guard);
      expect(evaluateGuard(previous, cancelledAllSucceeded), `${job} previous always()`).toBe(true);
    }
  });
});
