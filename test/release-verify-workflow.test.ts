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
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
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
    expect(
      names.indexOf(
        "Resolve the staging run, prove it is this repository's release run, and its publish job succeeded (DEC-331 condition (1))",
      ),
    ).toBe(2);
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
