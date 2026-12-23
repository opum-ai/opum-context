/**
 * release-verify-workflow.test.ts — `.github/workflows/release-verify.yml`, the post-approval half
 * of a DEC-331 release, and the manifest property that makes `--access public` a belt instead of
 * the only guard.
 *
 * WHY THIS FILE EXISTS SEPARATELY. `verify`'s defining property is a NEGATIVE one: it holds no
 * environment, no id-token and no secret, and therefore cannot stage or publish. A negative
 * property is exactly what a later "just add the token here" edit removes, and nothing else in the
 * repository would notice -- so the credential is confined to ONE sibling job, `stage-alias`
 * (OCTX-837), whose `needs: verify` makes verify's which-run proof and attestation gate its gate,
 * and whose token/registry wiring is pinned here too. The rest are the four conditions the
 * leader's verdict put on the fence, each pinned to the step that implements it:
 *
 *   (1) the job rename, and a lookup that fails closed on no match or a non-success conclusion
 *   (2) the artifact's retention, and a refusal that names expiry as the cause
 *   (3) the `verify` / `stage-alias` split, with verify's outputs as the alias's only anchor
 *   (4) a main-only ref gate, first, so a wrong-ref dispatch fails on its cause
 */

import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import * as yaml from "js-yaml";
import { validateAliasManifest } from "../scripts/lore-alias-package.mjs";
import { NPM_ALWAYS_AUTH_WARNING } from "./release-credential-scan";

const ROOT = join(import.meta.dir, "..");
const RELEASE_PATH = join(ROOT, ".github", "workflows", "release.yml");
const VERIFY_PATH = join(ROOT, ".github", "workflows", "release-verify.yml");
const PROVENANCE_PATH = join(ROOT, "scripts", "release-provenance.mjs");

interface Step {
  id?: string;
  name?: string;
  if?: string;
  uses?: string;
  with?: Record<string, string | boolean>;
  env?: Record<string, string>;
  "continue-on-error"?: boolean;
  run?: string;
}
interface Job {
  name?: string;
  needs?: string[] | string;
  environment?: string;
  permissions?: Record<string, string>;
  outputs?: Record<string, string>;
  steps?: Step[];
  "timeout-minutes"?: number;
}
interface Workflow {
  on: { workflow_dispatch?: { inputs?: Record<string, { type?: string; required?: boolean }> } };
  permissions?: Record<string, string>;
  jobs: Record<string, Job>;
}

function load(path: string): Workflow {
  return yaml.load(readFileSync(path, "utf8"), { schema: yaml.JSON_SCHEMA }) as Workflow;
}
const verifyDoc = () => load(VERIFY_PATH);
const verifySteps = () => verifyDoc().jobs.verify?.steps ?? [];
const stepNamed = (needle: string) => {
  const matches = verifySteps().filter((s) => (s.run ?? "").includes(needle));
  expect(matches).toHaveLength(1);
  return matches[0] as Step;
};

describe("the verify job holds no credential and cannot publish (DEC-331 a1(1))", () => {
  test("it is dispatched by hand, with the two inputs the staging run prints", () => {
    const doc = verifyDoc();
    expect(Object.keys(doc.on)).toEqual(["workflow_dispatch"]);
    const inputs = doc.on.workflow_dispatch?.inputs ?? {};
    expect(inputs.run_id?.type).toBe("string");
    expect(inputs.run_id?.required).toBe(true);
    expect(inputs.launcher_rc?.type).toBe("number");
    expect(inputs.launcher_rc?.required).toBe(true);
    // No `publish` input: this workflow has no path to putting bytes on a registry.
    expect(inputs.publish).toBeUndefined();
  });

  test("NO job but stage-alias declares an environment, an id-token, or reads any secret", () => {
    const doc = verifyDoc();
    for (const [id, job] of Object.entries(doc.jobs)) {
      if (id === "stage-alias") continue;
      expect(job.environment).toBeUndefined();
      expect(job.permissions?.["id-token"]).toBeUndefined();
      expect(JSON.stringify(job)).not.toContain("secrets.");
    }
    // The raw file, too, and by POSITION: everything before the stage-alias job must be free of
    // `environment:`, `id-token: write` and `secrets.`, so a future edit cannot quietly add a
    // credential to `verify` and have the YAML-object check above miss it. Comments are prose and
    // may name the thing they forbid, so full-line comments are stripped first.
    const code = readFileSync(VERIFY_PATH, "utf8")
      .split("\n")
      .filter((line) => !line.trimStart().startsWith("#"))
      .join("\n");
    const stageAliasAt = code.indexOf("\n  stage-alias:");
    expect(stageAliasAt).toBeGreaterThan(-1);
    const verifyOnly = code.slice(0, stageAliasAt);
    expect(verifyOnly).not.toMatch(/^\s*environment:/m);
    expect(verifyOnly).not.toMatch(/^\s*id-token:\s*write\s*$/m);
    expect(verifyOnly).not.toContain("secrets.");
    // And the credential is exactly one job's: one environment, one id-token, and the secret
    // named only inside stage-alias.
    expect((code.match(/^\s*environment:\s*npm-release\s*$/gm) ?? []).length).toBe(1);
    expect((code.match(/^\s*id-token:\s*write\s*$/gm) ?? []).length).toBe(1);
    expect(code.slice(stageAliasAt)).toContain("secrets.NPM_STAGE_TOKEN");
  });

  test("the workflow's own permissions are read-only", () => {
    expect(verifyDoc().permissions).toEqual({ contents: "read" });
    expect(verifyDoc().jobs.verify?.permissions).toEqual({ contents: "read", actions: "read" });
  });
});

describe("condition (3): the verify job has its `stage-alias` sibling (DEC-331 a1(2))", () => {
  test("two jobs: `verify` needs nothing, and `stage-alias` needs `verify`", () => {
    // `stage-alias` works only if verify's id is `verify`, verify has no `needs` of its own to
    // inherit a skip from, and the sibling depends on it -- that dependency IS the which-run and
    // attestation gate for the credentialed job.
    const doc = verifyDoc();
    expect(Object.keys(doc.jobs)).toEqual(["verify", "stage-alias"]);
    expect(doc.jobs.verify?.needs).toBeUndefined();
    expect(doc.jobs["stage-alias"]?.needs).toBe("verify");
    expect(doc.jobs["stage-alias"]?.environment).toBe("npm-release");
    expect(doc.jobs["stage-alias"]?.permissions).toEqual({
      contents: "read",
      actions: "read",
      "id-token": "write",
    });
  });

  test("verify exposes the sha and the launcher version it confirmed", () => {
    const doc = verifyDoc();
    // The sibling points only at bytes verify read: the commit, and X-rc.N.
    // biome-ignore lint/suspicious/noTemplateCurlyInString: literal GitHub Actions expression syntax from release-verify.yml.
    expect(doc.jobs.verify?.outputs?.sha).toBe("${{ steps.staging.outputs.head_sha }}");
    // biome-ignore lint/suspicious/noTemplateCurlyInString: literal GitHub Actions expression syntax from release-verify.yml.
    expect(doc.jobs.verify?.outputs?.launcher_version).toBe("${{ steps.derive.outputs.launcher_version }}");
    const derive = verifySteps().find((s) => s.id === "derive");
    expect(derive?.name).toContain("Derive the staged set");
    expect(derive?.run).toContain("launcher_version=");
    expect(derive?.run).toContain('>> "$GITHUB_OUTPUT"');
  });

  test("the verify job takes no alias input and reads only the release's own package set", () => {
    const doc = verifyDoc();
    expect(JSON.stringify(doc.on.workflow_dispatch?.inputs)).not.toContain("alias");
    const derive = stepNamed("optionalDependencies");
    const run = derive.run ?? "";
    // The staged set is package.json's optionalDependencies at X plus the launcher at X-rc.N --
    // never an alias: under DEC-331 (a1)(2) the alias is staged by the sibling, after THIS
    // workflow's module and attestation reads have passed.
    expect(run).toContain("pkg.optionalDependencies");
    expect(run).toContain("staged-tarballs.txt");
    // The only place an alias could sneak in is the derived set; it is built from the module's own
    // optionalDependencies plus the module launcher, and names no alias package.
    expect(run).not.toContain("lore");
  });

  test("the checkout is the staging run's own SHA, sparse, with no persisted credential", () => {
    const checkout = verifySteps().find((s) => s.uses?.startsWith("actions/checkout@"));
    expect(checkout).toBeDefined();
    // biome-ignore lint/suspicious/noTemplateCurlyInString: literal GitHub Actions expression syntax from release-verify.yml.
    expect(checkout?.with?.ref).toBe("${{ steps.staging.outputs.head_sha }}");
    expect(checkout?.with?.["persist-credentials"]).toBe(false);
    expect(checkout?.with?.["sparse-checkout-cone-mode"]).toBe(false);
    const sparse = String(checkout?.with?.["sparse-checkout"] ?? "")
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean);
    // Anchored, and exactly what release-provenance.mjs and the OCTX-901 declaration check
    // need: release-provenance imports node built-ins only, and the declaration check imports
    // only is-main.mjs.
    expect(sparse.sort()).toEqual([
      "/package.json",
      "/scripts/check-candidate-declaration.mjs",
      "/scripts/is-main.mjs",
      "/scripts/release-provenance.mjs",
    ]);
  });
});

describe("condition (1): the publish-job lookup fails closed", () => {
  test("the name matched is the one release.yml actually renders", () => {
    // Two files, one string. The staging job was renamed in DEC-331 precisely so this lookup is not
    // matching a name that describes a command the job no longer runs.
    const releaseName = load(RELEASE_PATH).jobs.publish?.name;
    expect(releaseName).toBe("publish (npm stage, DEC-331)");
    expect(stepNamed("const NAME =").run).toContain(`const NAME = ${JSON.stringify(releaseName)};`);
  });

  test("no match, a duplicate, or a non-success conclusion EXITS 2 and writes no output", () => {
    const resolution = verifySteps().find((s) => s.id === "staging");
    expect(resolution).toBeDefined();
    const run = resolution?.run ?? "";
    expect(run).toContain("if (named.length !== 1) die(");
    expect(run).toContain('if (conclusion !== "success") die(');
    expect(run).toContain("Nothing was verified.");
    // Outputs are written only after the node block exited 0: `$(...)` under `bash -e` aborts the
    // step when node exits non-zero, so an empty publish_result can never be appended.
    const writeIndex = run.indexOf('>> "$GITHUB_OUTPUT"');
    expect(writeIndex).toBeGreaterThan(-1);
    expect(run.indexOf('out="$(node -e')).toBeLessThan(writeIndex);
    // And the value written is the proved one, not a guess.
    expect(run).toContain('console.log("publish_result=success")');
  });

  test("the run id is validated before gh sees it", () => {
    const run = verifySteps().find((s) => s.id === "staging")?.run ?? "";
    expect(run).toContain('""|*[!0-9]*)');
    expect(run).toContain("exit 2");
  });
});

describe("condition (2): the artifact's retention, and an expiry refusal that names the cause", () => {
  const retentionOfUpload = (): string | undefined => {
    const doc = load(RELEASE_PATH);
    for (const job of Object.values(doc.jobs))
      for (const step of job.steps ?? [])
        if (step.uses?.startsWith("actions/upload-artifact@") && step.with?.name === "npm-packages")
          return String(step.with?.["retention-days"] ?? "");
    return undefined;
  };

  test("release.yml sets npm-packages retention EXPLICITLY, to at least 30 days", () => {
    // The operator's approval may come days after the staging run, and release-verify downloads
    // this artifact to run its checks. Left to the repository default, the window is unknowable.
    const retention = retentionOfUpload();
    expect(retention).toBeDefined();
    expect(retention).not.toBe("");
    expect(Number(retention)).toBeGreaterThanOrEqual(30);
  });

  test("the verify download reuses the same number and refuses expiry by name", () => {
    // OCTX-901 adds a second `gh run download` (the candidate receipt); this test is about the
    // npm-packages artifact, so it selects the step by the artifact name.
    const download = verifySteps().find(
      (s) => (s.run ?? "").includes("gh run download") && (s.run ?? "").includes("--name npm-packages"),
    );
    expect(download).toBeDefined();
    const run = download?.run ?? "";
    expect(download?.env?.RETENTION_DAYS).toBe(retentionOfUpload());
    expect(run).toContain("has EXPIRED");
    expect(run).toContain("retention-days");
    // The age comes from the staging run's createdAt, read in the resolution step, not from now().
    expect(download?.env?.CREATED_AT).toBe("${{ steps.staging.outputs.created_at }}");
    expect(run).toContain("Date.parse(process.env.CREATED_AT)");
    // An unreadable age is not a pass either: it says expiry cannot be ruled out.
    expect(run).toContain("artifact expiry cannot be ruled out");
    expect(run).toContain("exit 2");
  });
});

describe("condition (4): a main-only ref gate, first", () => {
  test("step 0 refuses any ref but refs/heads/main, and names the one it got", () => {
    const first = verifySteps()[0];
    expect(first?.name).toBe("Refuse any ref but main (DEC-331 a1(4))");
    const run = first?.run ?? "";
    expect(first?.env?.REF).toBe("${{ github.ref }}");
    expect(run).toContain('[ "$REF" != "refs/heads/main" ]');
    expect(run).toContain("stage-alias");
    expect(run).toContain("exit 2");
  });

  test("it runs before the staging run is even read", () => {
    const names = verifySteps().map((s) => s.name);
    expect(names.indexOf("Refuse any ref but main (DEC-331 a1(4))")).toBe(0);
    // Then the window grammar, then the run itself: every step ahead of the first registry read is
    // a refusal that can stop this run before it costs anything.
    expect(names.indexOf("Refuse a malformed REGISTRY_WINDOW_SECONDS or PROVENANCE_WAIT_SECONDS (LCLI-634)")).toBe(1);
    expect(
      names.indexOf(
        "Resolve the staging run, prove it is this repository's release run, and its publish job succeeded (DEC-331 condition (1))",
      ),
    ).toBe(2);
  });
});

// ── the G3 attestation step: source binding (DEC-331 a5, OCTX-866) ─────────────────────────────
// The G3 read must bind every package's SLSA statement to the source THIS run proved. The source
// is not a literal here: it is github.repository and the staging run's own head_sha output, which
// is also the ref the checkout pinned. github.sha would be the PR/merge ref of a dispatch, not the
// proven staging commit; HEAD would be whatever the checkout happened to leave.
describe("the G3 attestation step binds to the source this run proved (DEC-331 a5)", () => {
  const g3Step = () => {
    const matches = verifySteps().filter((s) => (s.name ?? "").includes("Verify the approved release's attestations"));
    expect(matches).toHaveLength(1);
    return matches[0] as Step;
  };

  test("it passes the staging run's own head_sha and this repository, never github.sha or HEAD", () => {
    const step = g3Step();
    // biome-ignore lint/suspicious/noTemplateCurlyInString: literal GitHub Actions expression syntax from release-verify.yml.
    expect(step.env?.PROVEN_SHA).toBe("${{ steps.staging.outputs.head_sha }}");
    // biome-ignore lint/suspicious/noTemplateCurlyInString: literal GitHub Actions expression syntax from release-verify.yml.
    expect(step.env?.EXPECT_REPO).toBe("${{ github.repository }}");
    const run = step.run ?? "";
    expect(run).toContain('--expect-commit "$PROVEN_SHA"');
    expect(run).toContain('--expect-repo "$EXPECT_REPO"');
    expect(run).toContain("--require-attestations");
    expect(run).toContain('--control "$CONTROL"');
    expect(run).not.toContain("github.sha");
    expect(run).not.toContain("HEAD");
  });

  test("the stale presence-only claim is gone, while 'never resolves' stays true", () => {
    const yamlText = readFileSync(VERIFY_PATH, "utf8");
    expect(yamlText).not.toContain("checks presence only");
    expect(yamlText).toContain("never resolves the control's pinned commit");
  });

  test("no workflow overrides the registry or GitHub API the provenance script pins", () => {
    // The script's attestation-URL pin and its GitHub reads are only as strong as the endpoints it
    // was built against. The configured-registry seam exists for tests; a workflow that SET it
    // could point the gate at another origin, so no workflow may carry it. Comments are prose and
    // are stripped first (release.yml explains the script's own timeout in a comment); only an
    // assignment would be an override.
    const dir = join(ROOT, ".github", "workflows");
    const files = readdirSync(dir).filter((file) => file.endsWith(".yml") || file.endsWith(".yaml"));
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      const code = readFileSync(join(dir, file), "utf8")
        .split(/\r?\n/)
        .filter((line) => !/^\s*#/.test(line))
        .join("\n");
      expect(`${file}:${code.includes("LORE_PROVENANCE_")}`).toBe(`${file}:false`);
    }
  });

  test("the G3 step's env is EXACTLY the seven keys it needs", () => {
    const keys = Object.keys(g3Step().env ?? {}).sort();
    expect(keys).toEqual(
      [
        "CANDIDATE_FLAG",
        "CONTROL",
        "EXPECT_REPO",
        "LAUNCHER_RC",
        "PROVENANCE_WAIT_SECONDS",
        "PROVEN_SHA",
        "PUBLISH_RESULT",
      ].sort(),
    );
  });
});

// ── N1: pin the G3 step's INVOCATION, not only the flags it must contain ─────────────────────
// The step is the only place the source-binding gate is switched on for a release. A flag that
// narrows it (--package), waives it (--acknowledge), or stops the step from failing the run
// (continue-on-error, a step-level if:) is exactly the edit a later "just make it green" change
// makes, so each is pinned as ABSENT next to the byte-for-byte run text. Every check below has a
// workflow-text mutation that makes it, and only its predicted subset, go red.
describe("the G3 step's invocation is pinned exactly (N1)", () => {
  const EXPECTED_CONTROL = "@opum-ai/lore@0.6.0";
  const EXPECTED_RUN =
    'node scripts/release-provenance.mjs --post --require-attestations --control "$CONTROL" --launcher-rc "$LAUNCHER_RC" --publish-result "$PUBLISH_RESULT" --wait-seconds "$PROVENANCE_WAIT_SECONDS" --expect-repo "$EXPECT_REPO" --expect-commit "$PROVEN_SHA" $CANDIDATE_FLAG';
  const RUN_ANCHOR = "        run: node scripts/release-provenance.mjs --post";
  const verifyText = () => readFileSync(VERIFY_PATH, "utf8");
  const loadText = (text: string): Workflow => yaml.load(text, { schema: yaml.JSON_SCHEMA }) as Workflow;
  const g3StepOf = (doc: Workflow): Step => {
    const steps = doc.jobs.verify?.steps ?? [];
    const matches = steps.filter((s) => (s.name ?? "").includes("Verify the approved release's attestations"));
    expect(matches).toHaveLength(1);
    return matches[0] as Step;
  };
  /** The control the SCRIPT accepts: `--control` must equal this, not merely be some value. */
  const scriptControl = () => {
    const match = /const CONTROL_SPEC = "([^"]+)";/.exec(readFileSync(PROVENANCE_PATH, "utf8"));
    expect(match).not.toBeNull();
    return match?.[1];
  };
  type CheckName = "exactRun" | "noPackage" | "noAcknowledge" | "noContinueOnError" | "noStepIf" | "controlValue";
  const g3Checks = (step: Step): Record<CheckName, boolean> => {
    const stepText = JSON.stringify(step);
    return {
      exactRun: step.run === EXPECTED_RUN,
      noPackage: !stepText.includes("--package"),
      noAcknowledge: !stepText.includes("--acknowledge"),
      noContinueOnError: step["continue-on-error"] === undefined,
      noStepIf: step.if === undefined,
      controlValue: step.env?.CONTROL === EXPECTED_CONTROL && scriptControl() === EXPECTED_CONTROL,
    };
  };

  test("every check holds on the real workflow", () => {
    const checks = g3Checks(g3StepOf(loadText(verifyText())));
    expect(checks).toEqual({
      exactRun: true,
      noPackage: true,
      noAcknowledge: true,
      noContinueOnError: true,
      noStepIf: true,
      controlValue: true,
    });
  });

  const mutations: [string, (text: string) => string, CheckName[]][] = [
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
      "a CONTROL value the script refuses",
      (text) => text.replace(`CONTROL: "${EXPECTED_CONTROL}"`, 'CONTROL: "@opum-ai/lore@0.6.1"'),
      ["controlValue"],
    ],
  ];
  for (const [label, mutate, expectedFailed] of mutations) {
    test(`MUTATION: ${label} is detected`, () => {
      const mutated = mutate(verifyText());
      expect(mutated).not.toBe(verifyText());
      const checks = g3Checks(g3StepOf(loadText(mutated)));
      const failed = (Object.keys(checks) as CheckName[]).filter((name) => !checks[name]).sort();
      expect(failed).toEqual([...expectedFailed].sort());
    });
  }
});

describe("every npm manifest this repository ships declares public access (DEC-331)", () => {
  test("the alias validator refuses a missing, scoped or non-public publishConfig", () => {
    const alias = JSON.parse(readFileSync(join(ROOT, "npm", "lore-alias", "package.json"), "utf8"));
    expect(validateAliasManifest(alias, alias.version)).toEqual([]);
    for (const bad of [
      { ...alias, publishConfig: undefined },
      { ...alias, publishConfig: { access: "restricted" } },
      { ...alias, publishConfig: {} },
    ]) {
      expect(validateAliasManifest(bad, alias.version).join("\n")).toContain('publishConfig.access must be "public"');
    }
  });

  test("all eight manifests -- root, six platforms, the alias -- carry publishConfig.access public", () => {
    const root = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
    // Derived from the manifest, not hardcoded: a platform added to the release matrix without its
    // publishConfig fails here rather than at stage time.
    const platforms = Object.keys(root.optionalDependencies ?? {});
    expect(platforms).toHaveLength(6);
    const manifests = [
      ["package.json", root],
      ...platforms.map((name) => {
        const dir = name.replace(/^@opum-ai\/context-/, "");
        return [`npm/${dir}/package.json`, JSON.parse(readFileSync(join(ROOT, "npm", dir, "package.json"), "utf8"))];
      }),
      [
        "npm/lore-alias/package.json",
        JSON.parse(readFileSync(join(ROOT, "npm", "lore-alias", "package.json"), "utf8")),
      ],
    ] as const;
    expect(manifests).toHaveLength(8);
    for (const [path, manifest] of manifests) {
      expect(`${path}:${(manifest as { publishConfig?: { access?: string } }).publishConfig?.access}`).toBe(
        `${path}:public`,
      );
    }
  });
});

// ── WHICH RUN (leader review of this PR, 2026-12-09) ────────────────────────────────────────────
// A run id is not an identity, and opum-context is PUBLIC: a fork PR's run sits in this
// repository's run list carrying the fork's job names, artifact and head commit, and so does a
// branch dispatch of release.yml. Executed against a stub `gh`: one case per clause, and one
// MUTATION PER CLAUSE, where the clause is neutralised in the check and the SAME fixture is
// expected to pass -- which is what proves that clause, not something else in the step, is what
// refuses. The path clause also has a negative control: the positive fixture never contains a
// foreign value that a pass could be reading by accident.
describe("condition (1): the lookup proves WHICH run it verifies", () => {
  const REPO = "opum-ai/opum-context";
  const SHA = "0123456789abcdef0123456789abcdef01234567";
  const WORKFLOW = ".github/workflows/release.yml";

  const resolutionRun = () => {
    const step = verifySteps().find((s) => s.id === "staging");
    expect(step?.run).toBeDefined();
    return step?.run ?? "";
  };

  type Run = Record<string, unknown>;
  const validRun = (over: Run = {}): Run => ({
    path: WORKFLOW,
    event: "workflow_dispatch",
    head_branch: "main",
    head_repository: { full_name: REPO },
    head_sha: SHA,
    created_at: "2026-12-09T12:00:00Z",
    ...over,
  });

  function workspace(options: { run?: Run | string; compare?: string; compareFails?: boolean; jobs?: string[] } = {}) {
    const root = mkdtempSync(join(tmpdir(), "release-verify-run-"));
    const bin = join(root, "bin");
    mkdirSync(bin, { recursive: true });
    const runFile = join(root, "run.json");
    writeFileSync(runFile, typeof options.run === "string" ? options.run : JSON.stringify(options.run ?? validRun()));
    const jobsFile = join(root, "jobs.ndjson");
    const jobs = options.jobs ?? [JSON.stringify({ name: "publish (npm stage, DEC-331)", conclusion: "success" })];
    writeFileSync(jobsFile, `${jobs.join("\n")}\n`);
    const log = join(root, "gh.log");
    writeFileSync(log, "");
    writeFileSync(
      join(bin, "gh"),
      [
        "#!/usr/bin/env bash",
        `printf '%s\\n' "$*" >> "${log}"`,
        '[ "$1" = api ] || { echo "unexpected gh $*" >&2; exit 1; }',
        "shift",
        'url=""',
        'while [ $# -gt 0 ]; do case "$1" in --paginate) shift ;; --jq) shift 2 ;; *) url="$1"; shift ;; esac; done',
        'case "$url" in',
        `  */actions/runs/*/jobs) cat "${jobsFile}" ;;`,
        `  */compare/*) if [ "$COMPARE_FAILS" = 1 ]; then echo "gh: Not Found (HTTP 404)" >&2; exit 1; fi; printf '%s\\n' "$COMPARE_STATUS" ;;`,
        `  */actions/runs/*) cat "${runFile}" ;;`,
        `  *) echo "unexpected url $url" >&2; exit 1 ;;`,
        "esac",
      ].join("\n"),
    );
    chmodSync(join(bin, "gh"), 0o755);
    const outputFile = join(root, "github-output.txt");
    writeFileSync(outputFile, "");
    const run = (script = resolutionRun()) => {
      const result = Bun.spawnSync({
        cmd: ["bash", "-e", "-c", script],
        cwd: root,
        env: {
          ...process.env,
          PATH: `${bin}${delimiter}${process.env.PATH}`,
          RUN_ID: "123456",
          REPOSITORY: REPO,
          GITHUB_OUTPUT: outputFile,
          COMPARE_STATUS: options.compare ?? "ahead",
          COMPARE_FAILS: options.compareFails ? "1" : "0",
        },
      });
      return {
        code: result.exitCode,
        out: result.stdout.toString() + result.stderr.toString(),
        output: readFileSync(outputFile, "utf8"),
        calls: readFileSync(log, "utf8").split("\n").filter(Boolean),
      };
    };
    return { run, cleanup: () => rmSync(root, { recursive: true, force: true }) };
  }

  test("positive control: this repository's dispatched main run of release.yml, head on main, resolves", () => {
    const ws = workspace();
    try {
      const r = ws.run();
      expect(r.code).toBe(0);
      expect(r.output).toContain(`head_sha=${SHA}`);
      expect(r.output).toContain("created_at=2026-12-09T12:00:00Z");
      expect(r.output).toContain("publish_result=success");
      // The compare really ran, against the head the API answered with.
      expect(r.calls.some((call) => call.startsWith(`api repos/${REPO}/compare/${SHA}...main`))).toBe(true);
    } finally {
      ws.cleanup();
    }
  });

  test("`identical` and `ahead` are the only compare statuses accepted", () => {
    for (const status of ["identical", "ahead"]) {
      const ws = workspace({ compare: status });
      try {
        expect(`${status}:${ws.run().code}`).toBe(`${status}:0`);
      } finally {
        ws.cleanup();
      }
    }
  });

  const refuses = (name: string, options: Parameters<typeof workspace>[0], message: string) =>
    test(name, () => {
      const ws = workspace(options);
      try {
        const r = ws.run();
        expect(r.code).toBe(2);
        expect(r.out).toContain(message);
        // Nothing reaches $GITHUB_OUTPUT, so a refused run cannot be forwarded as if it resolved.
        expect(r.output).toBe("");
      } finally {
        ws.cleanup();
      }
    });

  refuses(
    "refuses a run of any workflow but release.yml",
    { run: validRun({ path: ".github/workflows/ci.yml" }) },
    'was started from ".github/workflows/ci.yml"',
  );
  refuses(
    "refuses a non-dispatch event (a fork PR run is a pull_request run)",
    { run: validRun({ event: "pull_request" }) },
    'has event "pull_request"',
  );
  refuses(
    "refuses a run from a branch other than main",
    { run: validRun({ head_branch: "someone/feature" }) },
    'ran from branch "someone/feature"',
  );
  refuses(
    "refuses a run whose head repository is a fork",
    { run: validRun({ head_repository: { full_name: "attacker/opum-context" } }) },
    'has head repository "attacker/opum-context"',
  );
  refuses(
    "refuses a run whose head_sha is unreadable",
    { run: validRun({ head_sha: "not-a-sha" }) },
    "no readable head_sha",
  );
  refuses("refuses a run with no publish job under the new name", { jobs: [] }, "not exactly one");
  refuses("refuses a head commit that is not on main (behind)", { compare: "behind" }, "is NOT on main");
  refuses("refuses a head commit that diverged from main", { compare: "diverged" }, "is NOT on main");
  refuses("fails CLOSED when the compare API errors", { compareFails: true }, "could not ask whether");
  refuses("refuses a run answer that is not JSON", { run: "not json" }, "was not JSON");

  // MUTATIONS: neutralise one clause in the CHECK and the same fixture must pass.
  const mutated = (from: string, to: string) => {
    const script = resolutionRun();
    expect(script).toContain(from);
    return script.replace(from, to);
  };

  const mutationCases: [string, Parameters<typeof workspace>[0], string, string][] = [
    [
      "the path clause",
      { run: validRun({ path: ".github/workflows/ci.yml" }) },
      'if (run.path !== ".github/workflows/release.yml") die(',
      "if (false) die(",
    ],
    [
      "the event clause",
      { run: validRun({ event: "pull_request" }) },
      'if (run.event !== "workflow_dispatch") die(',
      "if (false) die(",
    ],
    [
      "the branch clause",
      { run: validRun({ head_branch: "someone/feature" }) },
      'if (run.head_branch !== "main") die(',
      "if (false) die(",
    ],
    [
      "the head-repository clause",
      { run: validRun({ head_repository: { full_name: "attacker/opum-context" } }) },
      "headRepository.toLowerCase() !== String(process.env.REPOSITORY).toLowerCase()",
      "false",
    ],
    ["the compare-status clause", { compare: "behind" }, "identical|ahead) ;;", "identical|ahead|behind|diverged) ;;"],
  ];

  for (const [clause, options, from, to] of mutationCases) {
    test(`MUTATION: neutralising ${clause} lets the bad fixture through`, () => {
      const ws = workspace(options);
      try {
        expect(ws.run().code).toBe(2);
        expect(ws.run(mutated(from, to)).code).toBe(0);
      } finally {
        ws.cleanup();
      }
    });
  }
});

// ── stage-alias: the credentialed sibling (DEC-331 a1(2), OCTX-837) ─────────────────────────────
// One blob was staged by release.yml; this job stages the EIGHTH, the @opum-ai/lore alias, and it
// may only point at module bytes verify read. Executed against stubs, with a MUTATION for the
// equality clause and one for the re-stage refusal.
describe("stage-alias: the token, the ordering, and the alias-pin equality", () => {
  const stageAliasSteps = () => verifyDoc().jobs["stage-alias"]?.steps ?? [];
  const stageStep = (needle: string) => {
    const matches = stageAliasSteps().filter((s) => (s.name ?? "").includes(needle));
    expect(matches).toHaveLength(1);
    return matches[0] as Step;
  };
  const LV = "7.8.9-rc.1";

  test("the ref gate runs FIRST, and nothing writes before the equality proof", () => {
    const names = stageAliasSteps().map((s) => s.name ?? "");
    expect(names[0]).toBe("Refuse any ref but main (DEC-331 a1(4))");
    const at = (needle: string) => names.findIndex((name) => name.includes(needle));
    const download = at("Download the tarballs the verified run uploaded");
    const equality = at("Prove the alias tarball pins the verified module version");
    const restage = at("Refuse a version that is already staged");
    const held = at("Refuse a version npm already holds");
    const publish = at("Stage the @opum-ai/lore alias at X-rc.N");
    expect(download).toBeGreaterThan(0);
    expect(equality).toBeGreaterThan(download);
    expect(restage).toBeGreaterThan(equality);
    expect(held).toBeGreaterThan(restage);
    expect(publish).toBeGreaterThan(held);
    // The ref gate names its ref and this job's own consequence.
    const gate = stageAliasSteps()[0];
    expect(gate?.env?.REF).toBe("${{ github.ref }}");
    expect(gate?.run).toContain('[ "$REF" != "refs/heads/main" ]');
    expect(gate?.run).toContain("Nothing was staged.");
  });

  test("NPM_STAGE_TOKEN is read ONLY by the steps that authenticate to npm", () => {
    const withToken = stageAliasSteps()
      .filter((step) => step.env?.NODE_AUTH_TOKEN !== undefined)
      .map((step) => step.name ?? "");
    // The presence check, the package-level stage-list read, and the stage itself. No other step,
    // and the value is never printed.
    expect(withToken).toEqual([
      "Require the npm-release environment's stage-only token (DEC-331)",
      "Refuse a version that is already staged (DEC-331)",
      "Stage the @opum-ai/lore alias at X-rc.N (DEC-317 Q11 a1, OCTX-837)",
    ]);
    for (const step of stageAliasSteps()) expect(JSON.stringify(step.run ?? "")).not.toContain('echo "$token"');
    expect(stageStep("Stage the @opum-ai/lore alias").run?.trim()).toBe(
      'alias_tgz="./dist-npm/opum-ai-lore-${LAUNCHER_VERSION}.tgz"\necho "::group::npm stage publish $alias_tgz (@opum-ai/lore@${LAUNCHER_VERSION})"\nnpm stage publish "$alias_tgz" --provenance --access public --ignore-scripts --tag release-candidate\necho "::endgroup::"',
    );
  });

  test("every job that reads NPM_STAGE_TOKEN configures registry-url; verify does not", () => {
    // npm does not read NODE_AUTH_TOKEN by itself: only an .npmrc line
    // `//registry.npmjs.org/:_authToken=${NODE_AUTH_TOKEN}` makes it count, and setup-node writes
    // that line only when `registry-url:` is set. Without it `npm stage list` answers E401 -- the
    // step refuses, so it is safe, but the gate can NEVER pass and the stage would run
    // unauthenticated. The .npmrc holds the variable REFERENCE, never the secret.
    const doc = verifyDoc();
    const readers = Object.entries(doc.jobs).filter(([, job]) =>
      JSON.stringify(job).includes("secrets.NPM_STAGE_TOKEN"),
    );
    expect(readers.map(([id]) => id)).toEqual(["stage-alias"]);
    const stageSetup = stageAliasSteps().find((step) => step.uses?.startsWith("actions/setup-node@"));
    expect(stageSetup?.with?.["registry-url"]).toBe("https://registry.npmjs.org");
    // verify reads no token, so it must NOT carry an auth line of any kind.
    const verifySetup = verifySteps().find((step) => step.uses?.startsWith("actions/setup-node@"));
    expect(verifySetup?.with?.["registry-url"]).toBeUndefined();
  });

  // ── the equality proof, executed ─────────────────────────────────────────────────────────────
  function equalityWorkspace(manifest: Record<string, unknown> | null, version = LV) {
    const root = mkdtempSync(join(tmpdir(), "stage-alias-equality-"));
    const dist = join(root, "dist-npm");
    mkdirSync(dist, { recursive: true });
    if (manifest) {
      const stageDir = mkdtempSync(join(root, "stage-"));
      mkdirSync(join(stageDir, "package"));
      writeFileSync(join(stageDir, "package", "package.json"), JSON.stringify(manifest));
      // RELATIVE output path with cwd = the staging dir: GNU tar on the Windows runner reads
      // `C:` in an absolute path as a REMOTE HOST ("Cannot connect to C: resolve failed"). The
      // step under test runs on ubuntu-latest, but the fixture must be portable so this suite can
      // run on every developer machine and in both lint·typecheck·test legs.
      execFileSync("tar", ["-czf", join("..", "dist-npm", `opum-ai-lore-${version}.tgz`), "package"], {
        cwd: stageDir,
      });
    }
    const run = (script = stageStep("Prove the alias tarball pins").run ?? "", launcherVersion = LV) => {
      const result = Bun.spawnSync({
        cmd: ["bash", "-e", "-c", script],
        cwd: root,
        env: { ...process.env, LAUNCHER_VERSION: launcherVersion },
      });
      return { code: result.exitCode, out: result.stdout.toString() + result.stderr.toString() };
    };
    return { run, cleanup: () => rmSync(root, { recursive: true, force: true }) };
  }
  const aliasManifest = (over: Record<string, unknown> = {}) => ({
    name: "@opum-ai/lore",
    version: LV,
    dependencies: { "@opum-ai/context": LV },
    ...over,
  });

  test("positive control: an alias pinned at the verified version passes, and stages nothing itself", () => {
    const ws = equalityWorkspace(aliasManifest());
    try {
      const r = ws.run();
      expect(r.code).toBe(0);
      expect(r.out).toContain(`alias pins @opum-ai/context at the verified ${LV}`);
    } finally {
      ws.cleanup();
    }
  });

  test("refuses an alias pinned at any other module version", () => {
    const ws = equalityWorkspace(aliasManifest({ dependencies: { "@opum-ai/context": "7.8.9" } }));
    try {
      const r = ws.run();
      expect(r.code).toBe(2);
      expect(r.out).toContain(`pins @opum-ai/context at 7.8.9, not the verified ${LV}`);
    } finally {
      ws.cleanup();
    }
  });

  test("the version guard accepts 0.x and 1.x rc forms, and refuses anything but the exact shape", () => {
    // This repository releases 0.x today (0.15.1-rc.2); a leading-zero refusal would fail every
    // real release, so the guard is anchored on the shape verify produces instead.
    for (const version of ["0.15.1-rc.2", "1.0.0-rc.1"]) {
      const ws = equalityWorkspace(
        { name: "@opum-ai/lore", version, dependencies: { "@opum-ai/context": version } },
        version,
      );
      try {
        expect(`${version} -> ${ws.run(undefined, version).code}`).toBe(`${version} -> 0`);
      } finally {
        ws.cleanup();
      }
    }
    for (const version of ["", "latest", "1.0.0", "1.0.0-rc.1 x", "1.0.0-rc.1;id"]) {
      const ws = equalityWorkspace(null);
      try {
        const r = ws.run(undefined, version);
        expect(`${version} -> ${r.code}`).toBe(`${version} -> 2`);
        expect(r.out).toContain("no usable launcher version");
      } finally {
        ws.cleanup();
      }
    }
  });

  test("refuses an alias whose own version is not the verified one, and a missing tarball", () => {
    const wrong = equalityWorkspace(aliasManifest({ version: "7.8.9" }));
    try {
      const r = wrong.run();
      expect(r.code).toBe(2);
      expect(r.out).toContain("not the verified");
    } finally {
      wrong.cleanup();
    }
    const missing = equalityWorkspace(null);
    try {
      const r = missing.run();
      expect(r.code).toBe(2);
      expect(r.out).toContain("is missing from the bundle");
    } finally {
      missing.cleanup();
    }
  });

  test("MUTATION: neutralising the pin comparison lets a mismatched alias through", () => {
    const ws = equalityWorkspace(aliasManifest({ dependencies: { "@opum-ai/context": "7.8.9" } }));
    try {
      const script = stageStep("Prove the alias tarball pins").run ?? "";
      const from = 'if [ "$pinned" != "$LAUNCHER_VERSION" ]; then';
      expect(script).toContain(from);
      expect(ws.run().code).toBe(2);
      expect(ws.run(script.replace(from, "if false; then")).code).toBe(0);
    } finally {
      ws.cleanup();
    }
  });

  // ── the re-stage refusal, executed ───────────────────────────────────────────────────────────
  function restageWorkspace(stageJson: string, stageExit = 0, stageErr = "") {
    const root = mkdtempSync(join(tmpdir(), "stage-alias-restage-"));
    const bin = join(root, "bin");
    const temp = join(root, "runner-temp");
    mkdirSync(bin, { recursive: true });
    mkdirSync(temp, { recursive: true });
    writeFileSync(
      join(bin, "npm"),
      `#!/usr/bin/env bash\nprintf '%s\\n' '${NPM_ALWAYS_AUTH_WARNING}' >&2\nif [ "$1" = stage ] && [ "$2" = list ]; then [ -n "$STAGE_ERR" ] && printf '%s\\n' "$STAGE_ERR" >&2; printf '%s' "$STAGE_JSON"; exit "$STAGE_EXIT"; fi\nexit 0\n`,
    );
    chmodSync(join(bin, "npm"), 0o755);
    const run = (script = stageStep("Refuse a version that is already staged").run ?? "") => {
      const result = Bun.spawnSync({
        cmd: ["bash", "-e", "-c", script],
        cwd: root,
        env: {
          ...process.env,
          PATH: `${bin}${delimiter}${process.env.PATH}`,
          RUNNER_TEMP: temp,
          LAUNCHER_VERSION: LV,
          STAGE_JSON: stageJson,
          STAGE_EXIT: String(stageExit),
          STAGE_ERR: stageErr,
        },
      });
      return { code: result.exitCode, out: result.stdout.toString() + result.stderr.toString() };
    };
    return { run, cleanup: () => rmSync(root, { recursive: true, force: true }) };
  }

  test("refuses a version already STAGED, proceeds on an empty list, refuses an unreadable answer", () => {
    const staged = restageWorkspace(`[{"id":"stg_7","version":"${LV}"}]`);
    try {
      const r = staged.run();
      expect(r.code).toBe(2);
      expect(r.out).toContain(`@opum-ai/lore@${LV} is ALREADY STAGED (stage stg_7)`);
      expect(r.out).toContain("approve it, or reject it and start this workflow again; not yet measured by us");
      expect(r.out).toContain("npm stage reject");
      expect(r.out).not.toContain("needs a new X");
    } finally {
      staged.cleanup();
    }
    const empty = restageWorkspace("[]");
    try {
      expect(empty.run().code).toBe(0);
    } finally {
      empty.cleanup();
    }
    for (const shape of ["{}", '{"x":{}}', "null", "5", '["a"]']) {
      const bad = restageWorkspace(shape);
      try {
        const r = bad.run();
        expect(`${shape} -> ${r.code}`).toBe(`${shape} -> 2`);
        expect(r.out).toContain("is not a JSON list");
      } finally {
        bad.cleanup();
      }
    }
    const failed = restageWorkspace("", 1, "npm error code E500");
    try {
      const r = failed.run();
      expect(r.code).toBe(2);
      expect(r.out).toContain("could not read whether @opum-ai/lore@");
      expect(r.out).toContain("npm error code E500");
    } finally {
      failed.cleanup();
    }
  });

  test("MUTATION: neutralising the match branch stages a version that is already staged", () => {
    const ws = restageWorkspace(`[{"id":"stg_7","version":"${LV}"}]`);
    try {
      const script = stageStep("Refuse a version that is already staged").run ?? "";
      expect(script).toContain("match:*)");
      expect(ws.run().code).toBe(2);
      expect(ws.run(script.replace("match:*)", "never:*)")).code).toBe(0);
    } finally {
      ws.cleanup();
    }
  });

  // ── the held-version grammar, executed (measured 2026-12-09) ─────────────────────────────────
  function heldWorkspace(out: string, rc: number, err = "") {
    const root = mkdtempSync(join(tmpdir(), "stage-alias-held-"));
    const bin = join(root, "bin");
    const temp = join(root, "runner-temp");
    mkdirSync(bin, { recursive: true });
    mkdirSync(temp, { recursive: true });
    writeFileSync(
      join(bin, "npm"),
      `#!/usr/bin/env bash\nprintf '%s\\n' '${NPM_ALWAYS_AUTH_WARNING}' >&2\nif [ "$1" = view ]; then [ -n "$VIEW_ERR" ] && printf '%s\\n' "$VIEW_ERR" >&2; printf '%s' "$VIEW_OUT"; exit "$VIEW_RC"; fi\nexit 0\n`,
    );
    chmodSync(join(bin, "npm"), 0o755);
    const run = () => {
      const result = Bun.spawnSync({
        cmd: ["bash", "-e", "-c", stageStep("Refuse a version npm already holds").run ?? ""],
        cwd: root,
        env: {
          ...process.env,
          PATH: `${bin}${delimiter}${process.env.PATH}`,
          RUNNER_TEMP: temp,
          LAUNCHER_VERSION: LV,
          VIEW_OUT: out,
          VIEW_RC: String(rc),
          VIEW_ERR: err,
        },
      });
      return { code: result.exitCode, out: result.stdout.toString() + result.stderr.toString() };
    };
    return { run, cleanup: () => rmSync(root, { recursive: true, force: true }) };
  }

  test("accepts ONLY the two measured absent forms; a version, or any other error, refuses", () => {
    const cases: [string, string, number, string, number][] = [
      ["exit 0 with empty stdout", "", 0, "", 0],
      ["npm's E404", "", 1, "npm error code E404\nnpm error 404 No match found for version", 0],
      ["npm's E404 on stdout", "npm error code E404\nnpm error 404 No match found for version", 1, "", 0],
      ["a held version", LV, 0, "", 2],
      ["a non-404 error", "", 1, "npm error code ETIMEDOUT", 2],
    ];
    for (const [name, out, rc, err, want] of cases) {
      const ws = heldWorkspace(out, rc, err);
      try {
        expect(`${name} -> ${ws.run().code}`).toBe(`${name} -> ${want}`);
      } finally {
        ws.cleanup();
      }
    }
  });

  test("a non-404 npm view error prints the stderr file and refuses", () => {
    const ws = heldWorkspace("", 1, "npm error code ETIMEDOUT");
    try {
      const r = ws.run();
      expect(r.code).toBe(2);
      expect(r.out).toContain("could not tell whether @opum-ai/lore@");
      expect(r.out).toContain("npm error code ETIMEDOUT");
    } finally {
      ws.cleanup();
    }
  });
});
