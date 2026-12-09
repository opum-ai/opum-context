/**
 * release-verify-workflow.test.ts — `.github/workflows/release-verify.yml`, the post-approval half
 * of a DEC-331 release, and the manifest property that makes `--access public` a belt instead of
 * the only guard.
 *
 * WHY THIS FILE EXISTS SEPARATELY. release-verify.yml's defining property is a NEGATIVE one: it
 * holds no environment, no id-token and no secret, and therefore cannot stage or publish. A
 * negative property is exactly what a later "just add the token here" edit removes, and nothing
 * else in the repository would notice. The rest are the four conditions the leader's verdict put
 * on the fence, each pinned to the step that implements it:
 *
 *   (1) the job rename, and a lookup that fails closed on no match or a non-success conclusion
 *   (2) the artifact's retention, and a refusal that names expiry as the cause
 *   (3) a `verify` job structured so #42's `stage-alias` sibling can be added without touching it
 *   (4) a main-only ref gate, first, so a wrong-ref dispatch fails on its cause
 */

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as yaml from "js-yaml";
import { validateAliasManifest } from "../scripts/lore-alias-package.mjs";

const ROOT = join(import.meta.dir, "..");
const RELEASE_PATH = join(ROOT, ".github", "workflows", "release.yml");
const VERIFY_PATH = join(ROOT, ".github", "workflows", "release-verify.yml");

interface Step {
  id?: string;
  name?: string;
  if?: string;
  uses?: string;
  with?: Record<string, string | boolean>;
  env?: Record<string, string>;
  run?: string;
}
interface Job {
  name?: string;
  needs?: string[] | string;
  environment?: string;
  permissions?: Record<string, string>;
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

describe("release-verify.yml holds no credential and cannot publish (DEC-331 a1(1))", () => {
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

  test("NO job declares an environment, an id-token, or reads any secret", () => {
    const doc = verifyDoc();
    for (const job of Object.values(doc.jobs)) {
      expect(job.environment).toBeUndefined();
      expect(job.permissions?.["id-token"]).toBeUndefined();
      expect(JSON.stringify(job)).not.toContain("secrets.");
    }
    // The raw file, too: a parsable `environment:` key or an `id-token: write` anywhere is the
    // regression, including on a step that some future edit adds.
    // Comments are prose and may name the thing they forbid; the check is on YAML keys, so the
    // lines are stripped of full-line comments first.
    const code = readFileSync(VERIFY_PATH, "utf8")
      .split("\n")
      .filter((line) => !line.trimStart().startsWith("#"))
      .join("\n");
    expect(code).not.toMatch(/^\s*environment:/m);
    expect(code).not.toMatch(/^\s*id-token:\s*write\s*$/m);
    expect(code).not.toContain("secrets.");
  });

  test("the workflow's own permissions are read-only", () => {
    expect(verifyDoc().permissions).toEqual({ contents: "read" });
    expect(verifyDoc().jobs.verify?.permissions).toEqual({ contents: "read", actions: "read" });
  });
});

describe("condition (3): the verify job leaves room for a `stage-alias` sibling (DEC-331 a1(2))", () => {
  test("exactly one job, named `verify`, and it needs nothing", () => {
    // #42 adds `stage-alias` with `needs: verify`. That works only if THIS job's id is `verify`,
    // it has no `needs` of its own to inherit a skip from, and it produces nothing the sibling
    // would have to reach into: the sibling downloads the same artifact and derives the alias
    // tarball itself.
    const doc = verifyDoc();
    expect(Object.keys(doc.jobs)).toEqual(["verify"]);
    expect(doc.jobs.verify?.needs).toBeUndefined();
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
    // Anchored, and exactly what release-provenance.mjs needs: it imports node built-ins only.
    expect(sparse.sort()).toEqual(["/package.json", "/scripts/release-provenance.mjs"]);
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
    expect(run).toContain("if (jobs.length !== 1) die(");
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
    const download = stepNamed("gh run download");
    const run = download.run ?? "";
    expect(download.env?.RETENTION_DAYS).toBe(retentionOfUpload());
    expect(run).toContain("has EXPIRED");
    expect(run).toContain("retention-days");
    // The age comes from the staging run's createdAt, read in the resolution step, not from now().
    expect(download.env?.CREATED_AT).toBe("${{ steps.staging.outputs.created_at }}");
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
    expect(names.indexOf("Resolve the staging run and prove its publish job succeeded (DEC-331 condition (1))")).toBe(
      2,
    );
  });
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
