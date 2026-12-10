/**
 * release-promote-workflow.test.ts — `.github/workflows/release-promote.yml`, the credential-free
 * gate in front of DEC-331's promotion (OCTX-838 / OCTX-864).
 *
 * The gate's defining property is NEGATIVE: no environment, no id-token, no npm credential, no
 * checkout. That is exactly what a later "just add the token here" edit removes, so the surface is
 * pinned to one step and one secret. Every refusal is proved BOTH WAYS against a stub `gh` (a
 * positive control plus the negative case), and then the CHECK is mutated -- neutralised, so the
 * same failing fixture passes -- which shows the clause, not something else in the step, refuses.
 */

import { describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import * as yaml from "js-yaml";

const ROOT = join(import.meta.dir, "..");
const FILE = join(ROOT, ".github/workflows/release-promote.yml");
const REPO = "opum-ai/opum-context";
const SHA = "0123456789abcdef0123456789abcdef01234567";
const VERSION = "0.15.1";
const RC = "4";
const LAUNCHER = `${VERSION}-rc.${RC}`;
const ALIAS_SHA = "a".repeat(64);
const STEP = {
  ref: "Refuse any ref but main",
  inputs: "Refuse malformed inputs",
  run: "Resolve the release run and prove it is this repository's dispatched main run",
  version: "Prove the version at the proven sha, read through the API (no checkout)",
  receipt: "Read the opum-e2e receipt and require the alias substitution",
};

interface Step {
  name?: string;
  run?: string;
  uses?: string;
}
interface Workflow {
  on: {
    workflow_dispatch?: {
      inputs?: Record<string, { type?: string; required?: boolean; options?: string[] }>;
    };
  };
  permissions?: Record<string, string>;
  jobs: Record<
    string,
    { environment?: string; permissions?: Record<string, string>; outputs?: Record<string, string>; steps?: Step[] }
  >;
}

const raw = () => readFileSync(FILE, "utf8");
const doc = () => yaml.load(raw(), { schema: yaml.JSON_SCHEMA }) as Workflow;
const steps = () => doc().jobs.gate?.steps ?? [];
const stepRun = (name: string) => {
  const found = steps().find((step) => step.name === name);
  if (!found?.run) throw new Error(`no runnable step ${name}`);
  return found.run;
};

const aliasBlock = (over: Record<string, unknown> = {}) => ({
  verdict: "MATCH",
  finalTarball: { filename: `opum-ai-lore-${VERSION}.tgz`, sha256: ALIAS_SHA },
  mismatches: [],
  ...over,
});
const receipt = (over: Record<string, unknown> = {}) => ({
  kind: "opum.qualification-receipt.v1",
  schemaVersion: 1,
  product: "lore",
  version: VERSION,
  commit: SHA,
  releaseRunId: 123456,
  launcherVersion: LAUNCHER,
  verdict: "QUALIFIED",
  aliasSubstitution: aliasBlock(),
  ...over,
});

interface Fixtures {
  run?: unknown;
  runFails?: boolean;
  jobs?: Record<string, unknown>[] | string;
  jobsFails?: boolean;
  compare?: string;
  compareFails?: boolean;
  pkg?: unknown;
  pkgFails?: boolean;
  receipt?: unknown;
  receiptFails?: boolean;
}

function workspace(fixtures: Fixtures = {}) {
  const root = mkdtempSync(join(tmpdir(), "promote-"));
  const bin = join(root, "bin");
  mkdirSync(bin);
  const put = (name: string, value: unknown) =>
    writeFileSync(join(root, name), typeof value === "string" ? value : JSON.stringify(value));
  put(
    "run.json",
    fixtures.run ?? {
      path: ".github/workflows/release.yml",
      event: "workflow_dispatch",
      head_branch: "main",
      head_repository: { full_name: REPO },
      conclusion: "success",
      head_sha: SHA,
    },
  );
  put("pkg.json", fixtures.pkg ?? { version: VERSION });
  const jobsValue = fixtures.jobs ?? [{ name: "publish (npm stage, DEC-331)", conclusion: "success" }];
  put(
    "jobs.ndjson",
    typeof jobsValue === "string" ? jobsValue : `${jobsValue.map((job) => JSON.stringify(job)).join("\n")}\n`,
  );
  // Not `receipt.json`: the step redirects its own gh read into that name.
  put("fixture-receipt.json", fixtures.receipt ?? receipt());
  const log = join(root, "gh.log");
  writeFileSync(log, "");
  writeFileSync(
    join(bin, "gh"),
    `#!/usr/bin/env bash
printf '%s\n' "$*" >> "${log}"
[ "$1" = api ] || exit 1
shift
url=""
while [ $# -gt 0 ]; do case "$1" in --jq|-H) shift 2 ;; --paginate) shift ;; *) url="$1"; shift ;; esac; done
case "$url" in
  */actions/runs/*/jobs) [ "\${JOBS_FAILS:-0}" = 1 ] && { echo "gh: no jobs" >&2; exit 1; }; cat "${join(root, "jobs.ndjson")}" ;;
  */actions/runs/*) [ "\${RUN_FAILS:-0}" = 1 ] && { echo "gh: no run" >&2; exit 1; }; cat "${join(root, "run.json")}" ;;
  */compare/*) [ "\${COMPARE_FAILS:-0}" = 1 ] && { echo "gh: no compare" >&2; exit 1; }; printf '%s\n' "\${COMPARE_STATUS:-ahead}" ;;
  */contents/package.json?ref=*) [ "\${PKG_FAILS:-0}" = 1 ] && { echo "gh: 404" >&2; exit 1; }; cat "${join(root, "pkg.json")}" ;;
  */contents/receipts/lore/*) [ "\${RECEIPT_FAILS:-0}" = 1 ] && { echo "gh: 404" >&2; exit 1; }; cat "${join(root, "fixture-receipt.json")}" ;;
  *) exit 1 ;;
esac
`,
  );
  chmodSync(join(bin, "gh"), 0o755);
  const output = join(root, "out.txt");
  writeFileSync(output, "");
  const invokeScript = (script: string, env: Record<string, string>) => {
    const result = Bun.spawnSync({
      cmd: ["bash", "-e", "-c", script],
      cwd: root,
      env: {
        ...process.env,
        PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
        GITHUB_OUTPUT: output,
        RUN_FAILS: fixtures.runFails ? "1" : "0",
        JOBS_FAILS: fixtures.jobsFails ? "1" : "0",
        COMPARE_FAILS: fixtures.compareFails ? "1" : "0",
        COMPARE_STATUS: fixtures.compare ?? "ahead",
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

describe("shape and credential surface (DEC-331 a1(1), a3)", () => {
  test("one gate job, credential-free, with one secret in one step and no checkout", () => {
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
    expect(Object.keys(workflow.jobs)).toEqual(["gate"]);
    const gate = workflow.jobs.gate ?? {};
    expect(gate.environment).toBeUndefined();
    expect(gate.permissions).toEqual({ contents: "read", actions: "read" });
    expect(steps().filter((step) => step.uses !== undefined)).toHaveLength(0);
    expect(steps()[0]?.name).toBe(STEP.ref);
    expect(raw().match(/secrets\.[A-Za-z0-9_]+/g)).toEqual(["secrets.E2E_RECEIPT_READ_TOKEN"]);
    expect(
      steps()
        .filter((step) => JSON.stringify(step).includes("secrets."))
        .map((step) => step.name),
    ).toEqual([STEP.receipt]);
    expect(raw()).not.toMatch(/secrets\.GITHUB_TOKEN|NPM_STAGE_TOKEN/);
    expect(gate.outputs?.sha).toContain("steps.staging.outputs.sha");
    expect(gate.outputs?.version).toContain("steps.version.outputs.version");
    expect(gate.outputs?.launcher_version).toContain("steps.version.outputs.launcher_version");
    expect(gate.outputs?.alias_sha256).toContain("steps.receipt.outputs.alias_sha256");
  });
});

const runEnv = () => ({ RUN_ID: "123456", REPOSITORY: REPO, GH_TOKEN: "stub" });
const goodRun = {
  path: ".github/workflows/release.yml",
  event: "workflow_dispatch",
  head_branch: "main",
  head_repository: { full_name: REPO },
  conclusion: "success",
  head_sha: SHA,
};

describe("the executable refusals, proved both ways", () => {
  test("ref and input gates: main and valid values pass; anything else exits 2 before any API read", () => {
    const cases: [string, Record<string, string>, number, string][] = [
      [STEP.ref, { REF: "refs/heads/main" }, 0, ""],
      [STEP.inputs, { PHASE: "promote", VERSION, RUN_ID: "123456", LAUNCHER_RC: RC }, 0, ""],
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

  test("which-run proof: every clause refuses, and a mutation shows each clause is what refuses", () => {
    const ok = workspace();
    try {
      const r = ok.invoke(STEP.run, runEnv());
      expect(r.code).toBe(0);
      expect(r.output).toContain(`sha=${SHA}`);
      expect(r.calls).toContain(`compare/${SHA}...main`);
      expect(r.calls).toContain("/jobs");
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
      expect(r.code).toBe(0);
      expect(r.output).toContain(`sha=${SHA}`);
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
      [{ jobs: "not-ndjson" }, "was not readable NDJSON"],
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
          { name: "publish (npm stage, DEC-331)", conclusion: "success" },
          { name: "publish (npm stage, DEC-331)", conclusion: "success" },
        ],
        "not exactly one",
      ],
      [[{ name: "publish (npm stage, DEC-331)", conclusion: "failure" }], "concluded"],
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
      ['if (run.conclusion !== "success") die(', { run: { ...goodRun, conclusion: "failure" } }],
      [
        'if (typeof headRepository !== "string" || headRepository.toLowerCase() !== String(process.env.REPOSITORY).toLowerCase()) die(',
        { run: { ...goodRun, head_repository: { full_name: "attacker/x" } } },
      ],
      [
        "if (named.length !== 1) die(",
        {
          jobs: [
            { name: "publish (npm stage, DEC-331)", conclusion: "success" },
            { name: "publish (npm stage, DEC-331)", conclusion: "success" },
          ],
        },
      ],
      [
        'if (conclusion !== "success") die(',
        { jobs: [{ name: "publish (npm stage, DEC-331)", conclusion: "failure" }] },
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
  }, 60_000);

  test("version proof: X and X-rc.N from package.json at the proven sha; a bad version or unreadable file refuses", () => {
    const env = () => ({ REPOSITORY: REPO, SHA, VERSION, LAUNCHER_RC: RC, GH_TOKEN: "stub" });
    const ok = workspace();
    try {
      const r = ok.invoke(STEP.version, env());
      expect(r.code).toBe(0);
      expect(r.output).toContain(`version=${VERSION}`);
      expect(r.output).toContain(`launcher_version=${LAUNCHER}`);
      expect(r.calls).toContain(`contents/package.json?ref=${SHA}`);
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

  test("receipt gate: bound to the proven run, and aliasSubstitution must MATCH the alias X tarball", () => {
    const env = () => ({ RUN_ID: "123456", SHA, VERSION, LAUNCHER_VERSION: LAUNCHER, GH_TOKEN: "token" });
    const ok = workspace();
    try {
      const r = ok.invoke(STEP.receipt, env());
      expect(r.code).toBe(0);
      expect(r.calls).toContain(`receipts/lore/${VERSION}.json`);
      expect(r.out).toContain("alias substitution: MATCH");
      expect(r.output.split("\n").find((line) => line.startsWith("alias_sha256="))).toBe(`alias_sha256=${ALIAS_SHA}`);
    } finally {
      ok.cleanup();
    }
    const stringRun = workspace({ receipt: receipt({ releaseRunId: "123456" }) });
    try {
      const r = stringRun.invoke(STEP.receipt, env());
      expect(r.code).toBe(0);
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
    const refusals: [Record<string, unknown>, string][] = [
      [{ kind: "x" }, "kind is"],
      [{ schemaVersion: 2 }, "schemaVersion"],
      [{ product: "quest" }, "product is"],
      [{ version: "9.9.9" }, "receipt version"],
      [{ commit: "f".repeat(40) }, "receipt commit"],
      [{ releaseRunId: 9 }, "releaseRunId"],
      [{ releaseRunId: "654321" }, "releaseRunId"],
      [{ releaseRunId: "0123456" }, "releaseRunId"],
      [{ launcherVersion: `${VERSION}-rc.3` }, "launcherVersion"],
      [
        {
          verdict: "NOT QUALIFIED",
          override: { by: "operator", reason: "flake", task: "OCTX-1", adr: "docs/adr/x.md@abc" },
        },
        'not "QUALIFIED"',
      ],
      [{ aliasSubstitution: undefined }, "no aliasSubstitution"],
      [{ aliasSubstitution: aliasBlock({ verdict: "MISMATCH" }) }, 'not "MATCH"'],
      [{ aliasSubstitution: aliasBlock({ mismatches: [{ path: "x" }] }) }, "lists 1 mismatch"],
      [{ aliasSubstitution: aliasBlock({ mismatches: undefined }) }, "not an array"],
      [{ aliasSubstitution: aliasBlock({ mismatches: "no" }) }, "not an array"],
      [{ aliasSubstitution: aliasBlock({ finalTarball: "no" }) }, "not {filename, sha256}"],
      [
        {
          aliasSubstitution: aliasBlock({
            finalTarball: { filename: `opum-ai-context-${VERSION}.tgz`, sha256: "a".repeat(64) },
          }),
        },
        "not the basename",
      ],
      [
        { aliasSubstitution: aliasBlock({ finalTarball: { filename: `opum-ai-lore-${VERSION}.tgz`, sha256: "abc" } }) },
        "not a 64-hex",
      ],
    ];
    for (const [over, message] of refusals) {
      const ws = workspace({ receipt: receipt(over) });
      try {
        const r = ws.invoke(STEP.receipt, env());
        expect(r.code).toBe(2);
        expect(r.out).toContain(message);
      } finally {
        ws.cleanup();
      }
    }
    const mutations: [string, Record<string, unknown>][] = [
      ["if (ridText === null || ridText !== process.env.RUN_ID) die(", { releaseRunId: "0123456" }],
      ['if (doc.verdict !== "QUALIFIED") die(', { verdict: "NOT QUALIFIED" }],
      ['if (alias.verdict !== "MATCH") die(', { aliasSubstitution: aliasBlock({ verdict: "MISMATCH" }) }],
      [
        "if (final.filename !== expected) die(",
        { aliasSubstitution: aliasBlock({ finalTarball: { filename: "wrong.tgz", sha256: ALIAS_SHA } }) },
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
