/**
 * lcli634-release-window-preflight.test.ts — the release path refuses a malformed
 * REGISTRY_WINDOW_SECONDS or PROVENANCE_WAIT_SECONDS BEFORE its first publish, and in a
 * `publish: false` rehearsal, and scripts/release-provenance.mjs refuses its own `--wait-seconds`
 * by the same grammar rather than parseInt (LCLI-634).
 *
 * WHY THE BLOCKS ARE EXECUTED AND NOT ONLY PARSED. LCLI-630 shipped a guard whose logic was right,
 * whose literal was pinned, and which still could not fail a release before it published: its
 * PLACEMENT was the defect. The same shape is available here in two forms that every static
 * assertion would pass — a step wired into the wrong job's `needs:`, and a helper that is defined
 * and never called. So every `run:` block below is written to a file and run as `bash -e <file>`,
 * which is how GitHub runs a Linux step with no `shell:` key, and every refusal is observed as an
 * exit code and a log line.
 *
 * DEC-331 MOVED ONE OF THE TWO BLOCKS. The staging workflow keeps only the always-run
 * `release-window` job (earliest refusal, on the dispatch that spends the money); the second block
 * now lives in `.github/workflows/release-verify.yml`, because that is where BOTH variables are
 * read after the operator approves the release. It therefore refuses both, rather than only the
 * window: the scope argument that made the staging job's own block window-only (an
 * environment-resolved value exists only in a job that declares one) no longer applies to a
 * workflow that declares no environment at all.
 *
 * WHAT A GREEN HERE IS NOT. bun:test has no GitHub Actions runner. Nothing here proves the runner
 * starts either job, honours `needs:`, or resolves `vars.*` the way this file assumes; the static
 * pins below read the same bytes the runner would, and that is the most a test without a runner can
 * honestly claim. What IS proven is that those bytes refuse the named values, name the variable,
 * escape the value onto one line, and sit ahead of the reads they guard — plus that the grammar
 * they refuse by is the shared one, byte for byte.
 *
 * The value table, the `printf %q` expectations and the one-line rule are the ones
 * test/lcli630-release-window-guard.test.ts already established for the same grammar.
 */

import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import * as yaml from "js-yaml";
import { REGISTRY_WINDOW } from "../scripts/promote-latest.mjs";

const WORKFLOW_PATH = join(import.meta.dir, "..", ".github", "workflows", "release.yml");
const VERIFY_PATH = join(import.meta.dir, "..", ".github", "workflows", "release-verify.yml");
const SCRIPT_PATH = join(import.meta.dir, "..", "scripts", "release-provenance.mjs");

/** Every place this task touched, by the names a reader sees. */
const JOB = "release-window";
const JOB_STEP = "Refuse a malformed REGISTRY_WINDOW_SECONDS or PROVENANCE_WAIT_SECONDS (LCLI-634)";
/** The verify workflow's copy (DEC-331): both variables, before any registry read. */
const VERIFY_STEP = "Refuse a malformed REGISTRY_WINDOW_SECONDS or PROVENANCE_WAIT_SECONDS (LCLI-634)";
/** The variables as strings, so nothing here types them twice with different case. */
const REGISTRY_VAR = "REGISTRY_WINDOW_SECONDS";
const PROVENANCE_VAR = "PROVENANCE_WAIT_SECONDS";

interface Step {
  name?: string;
  if?: string;
  uses?: string;
  env?: Record<string, string>;
  run?: string;
  "continue-on-error"?: boolean;
}
interface Job {
  if?: string;
  needs?: string[] | string;
  environment?: string;
  permissions?: Record<string, string>;
  steps?: Step[];
  "continue-on-error"?: boolean;
}
interface Workflow {
  jobs: Record<string, Job>;
  defaults?: unknown;
}

function loadWorkflow(path: string = WORKFLOW_PATH): Workflow {
  return yaml.load(readFileSync(path, "utf8")) as Workflow;
}

/** The one step with this name in this job. Two would make every assertion below ambiguous. */
function step(job: string, name: string, path: string = WORKFLOW_PATH): Step {
  const matches = (loadWorkflow(path).jobs[job]?.steps ?? []).filter((s) => s.name === name);
  expect(matches).toHaveLength(1);
  return matches[0] as Step;
}

const jobStep = () => step(JOB, JOB_STEP);
const verifyStep = () => step("verify", VERIFY_STEP, VERIFY_PATH);

/** A refusal line's fixed prefix: the variable name, then the grammar, then the escaped value. */
const refusalPrefix = (name: string) =>
  `::error::${name} must be a whole number of seconds (0 to 999999999, no leading zero); got `;

describe("release.yml: the new refusal is wired where it can act (LCLI-634)", () => {
  test("the release-window job runs on every dispatch, publish:false rehearsals included", () => {
    const doc = loadWorkflow();
    const job = doc.jobs[JOB];
    expect(job).toBeDefined();
    // No `if:` at all, so a rehearsal runs it. The version-parity job above is the precedent.
    expect(job?.if).toBeUndefined();
    // And nothing about it may depend on the publish job, which a rehearsal skips.
    expect([job?.needs ?? []].flat()).not.toContain("publish");
  });

  test("the staging plan cannot start without it, and the credential job needs the plan", () => {
    const doc = loadWorkflow();
    // The credential job runs no repository code under DEC-331 (a7), so the release-window job
    // gates stage-plan, which the credential job needs.
    expect([doc.jobs["stage-plan"]?.needs ?? []].flat()).toContain(JOB);
    expect([doc.jobs.publish?.needs ?? []].flat()).toContain("stage-plan");
  });

  test("the job is NOT tied to an environment, so a rehearsal cannot wait on a reviewer", () => {
    // A job sees an environment-resolved variable only by declaring `environment:`, and that
    // declaration puts the job behind the environment's required reviewer (measured 2026-09-28).
    // Declaring one here would make every publish:false rehearsal wait for a human before a check
    // could run. Under DEC-331 the scope checked here is exactly the scope both readers see:
    // release-verify.yml declares no environment either, which is the next assertion.
    expect(loadWorkflow().jobs[JOB]?.environment).toBeUndefined();
    // The staging job DOES declare the npm-release environment (DEC-331, LCLI-268): it holds that
    // environment's stage-only token, and the environment's protection rules are what constrain it.
    expect(loadWorkflow().jobs.publish?.environment).toBe("npm-release");
    // The verify workflow: every job is environment-free EXCEPT stage-alias (OCTX-837), which is
    // the one job there that stages, holds the token and needs id-token. The scope checked above
    // is exactly the scope both window readers see, because neither of them is stage-alias.
    const verifyJobs = Object.entries(loadWorkflow(VERIFY_PATH).jobs);
    expect(verifyJobs.map(([id]) => id)).toEqual(["verify", "stage-alias"]);
    for (const [id, job] of verifyJobs) {
      if (id === "stage-alias") {
        expect(job.environment).toBe("npm-release");
        expect(job.permissions?.["id-token"]).toBe("write");
      } else {
        expect(job.environment).toBeUndefined();
      }
    }
  });

  test("the verify workflow's own refusal runs before the registry is read (DEC-331)", () => {
    const steps = loadWorkflow(VERIFY_PATH).jobs.verify?.steps ?? [];
    const refuseIndex = steps.findIndex((s) => s.name === VERIFY_STEP);
    expect(refuseIndex).toBeGreaterThan(-1);
    // Before the wait and before the provenance check, which are the two readers.
    for (const later of ["npm view", "release-provenance.mjs --post"]) {
      const index = steps.findIndex((s) => (s.run ?? "").includes(later));
      expect(index).toBeGreaterThan(refuseIndex);
    }
    // After the ref gate, which is the one step allowed ahead of it: a wrong-ref dispatch must fail
    // on its cause, not on a variable of some other kind.
    expect(steps[0]?.name).toBe("Refuse any ref but main (DEC-331 a1(4))");
  });

  test("both checks read the same expression as the steps that consume the values", () => {
    // A check is only worth its green if it refuses the value the READER would use. Compared
    // expression to expression, so a reader's default moving (say 1800 -> 900) without the check
    // moving fails here rather than silently checking a different number.
    const verify = loadWorkflow(VERIFY_PATH).jobs.verify?.steps ?? [];
    const waitEnv = verify.find(
      (s) => s.name === "Verify the registry serves what this release staged (LCLI-460)",
    )?.env;
    const provenanceEnv = verify.find((s) => (s.run ?? "").includes("release-provenance.mjs --post"))?.env;
    // biome-ignore lint/suspicious/noTemplateCurlyInString: literal GitHub Actions expression syntax from release.yml.
    const registryExpr = "${{ vars.REGISTRY_WINDOW_SECONDS || 1800 }}";
    // biome-ignore lint/suspicious/noTemplateCurlyInString: literal GitHub Actions expression syntax from release.yml.
    const provenanceExpr = "${{ vars.PROVENANCE_WAIT_SECONDS || 180 }}";
    expect(waitEnv?.[REGISTRY_VAR]).toBe(registryExpr);
    expect(provenanceEnv?.[PROVENANCE_VAR]).toBe(provenanceExpr);
    expect(jobStep().env?.[REGISTRY_VAR]).toBe(registryExpr);
    expect(jobStep().env?.[PROVENANCE_VAR]).toBe(provenanceExpr);
    expect(verifyStep().env?.[REGISTRY_VAR]).toBe(registryExpr);
    expect(verifyStep().env?.[PROVENANCE_VAR]).toBe(provenanceExpr);
  });

  test("each refusal names the reader, and the verify block refuses BOTH variables", () => {
    // The always-run job CALLS its refusal for both variables: a helper that is defined and never
    // called refuses nothing, which is the LCLI-630 shape in its second form. Matched as a call.
    const run = jobStep().run ?? "";
    for (const name of [REGISTRY_VAR, PROVENANCE_VAR]) {
      expect(run).toContain(`refuse_unless_whole_seconds ${name} "$${name}"`);
    }
    // DEC-331: the verify workflow reads both, so it refuses both. The staging job's own block is
    // gone (its only reader was the visibility wait, which moved).
    const verifyRun = verifyStep().run ?? "";
    for (const name of [REGISTRY_VAR, PROVENANCE_VAR]) {
      expect(verifyRun).toContain(`refuse_unless_whole_seconds ${name} "$${name}"`);
    }
    expect(readFileSync(WORKFLOW_PATH, "utf8")).not.toContain("Refuse a malformed window before the first publish");
  });

  test("one grammar: every window_re literal in both workflows is REGISTRY_WINDOW's source", () => {
    for (const path of [WORKFLOW_PATH, VERIFY_PATH]) {
      const text = readFileSync(path, "utf8");
      // Indented in the file (a block scalar), unindented once parsed, so the scan allows leading
      // whitespace and the per-block assertions below use the parsed text and do not.
      const literals = [...text.matchAll(/^[ \t]*window_re='([^']*)'[ \t]*$/gm)].map((m) => m[1]);
      // Positive control: the always-run job (one) and the verify workflow (two -- its refusal and
      // the moved wait's own defence in depth). A pattern that stopped matching passes vacuously.
      expect(literals.length).toBeGreaterThanOrEqual(path === WORKFLOW_PATH ? 1 : 2);
      for (const literal of literals) expect(literal).toBe(REGISTRY_WINDOW.source);
      for (const block of [...(path === WORKFLOW_PATH ? [jobStep().run ?? ""] : [verifyStep().run ?? ""])]) {
        expect([...block.matchAll(/^window_re='([^']*)'$/gm)].map((m) => m[1])).toEqual([REGISTRY_WINDOW.source]);
      }
    }
  });

  test("nothing can neuter either refusal: no continue-on-error, no step-level if", () => {
    // LCLI-634 review finding 1. A gate that runs but cannot stop anything is not a gate:
    // `continue-on-error` at either level converts it into a log message -- the job reports
    // failure, GitHub treats it as success for `needs:` purposes, and publish runs anyway
    // (the same mechanism test/release-workflow.test.ts:281 pins for other gates). A step-level
    // `if:` is the quieter version of the same thing: the step simply does not run.
    for (const [path, job, name] of [
      [WORKFLOW_PATH, JOB, JOB_STEP],
      [VERIFY_PATH, "verify", VERIFY_STEP],
    ] as const) {
      const doc = loadWorkflow(path);
      expect(doc.jobs[job]?.["continue-on-error"]).toBeUndefined();
      const target = (doc.jobs[job]?.steps ?? []).find((s) => s.name === name);
      expect(target?.if).toBeUndefined();
      expect(target?.["continue-on-error"]).toBeUndefined();
    }
  });

  test("the LCLI-630 refusal nearest the reads is still there (defence in depth)", () => {
    const verify = loadWorkflow(VERIFY_PATH).jobs.verify?.steps ?? [];
    const wait = verify.find((s) => s.name === "Verify the registry serves what this release staged (LCLI-460)");
    expect(wait).toBeDefined();
    expect(wait?.run ?? "").toContain(`if ! [[ $${REGISTRY_VAR} =~ $window_re ]]; then`);
  });
});

// The real blocks, run. `npm` is a stub on PATH that logs its argv, so "no publish was attempted"
// is a recorded fact rather than an assumption; a positive control below proves it records.
const describeOnPosix = process.platform === "win32" ? describe.skip : describe;

interface RunResult {
  code: number;
  out: string;
  npm: string[];
  ran: boolean;
}

/** Run a `run:` block as `bash -e <file>`, with the env GitHub would hand it. */
function runBlock(run: string, env: Record<string, string>): RunResult {
  const root = mkdtempSync(join(tmpdir(), "lcli634-"));
  try {
    const bin = join(root, "bin");
    mkdirSync(bin);
    const npmLog = join(root, "npm.log");
    writeFileSync(npmLog, "");
    writeFileSync(join(bin, "npm"), `#!/usr/bin/env bash\necho "$*" >> "${npmLog}"\n`);
    chmodSync(join(bin, "npm"), 0o755);
    const script = join(root, "step.sh");
    writeFileSync(script, run);
    const marker = join(root, "MARKER-RAN");
    const result = Bun.spawnSync({
      cmd: ["bash", "-e", script],
      cwd: root,
      env: {
        ...process.env,
        PATH: `${bin}${delimiter}${process.env.PATH}`,
        ...Object.fromEntries(Object.entries(env).map(([k, v]) => [k, v.replace("MARKER", marker)])),
      },
      timeout: 20_000,
    });
    return {
      code: result.exitCode,
      out: result.stdout.toString() + result.stderr.toString(),
      npm: readFileSync(npmLog, "utf8").split("\n").filter(Boolean),
      ran: existsSync(marker),
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

/**
 * [value as set, how `printf %q` shows it after the workflow-command escape of `%`].
 *
 * The four the task names first (30m, 08, 1e3, abc), then the boundaries and the annotation
 * hazards: `-5` and a ten-digit value are outside the grammar, and an interior LF, CR or `%0A`
 * would end the `::error::` line and print the rest of the value as a second workflow command.
 */
const MALFORMED: [string, string][] = [
  ["30m", "30m"],
  ["08", "08"],
  ["1e3", "1e3"],
  ["abc", "abc"],
  ["", "''"],
  ["-5", "-5"],
  [" 3", "\\ 3"],
  ["1234567890", "1234567890"],
  ["5\n", "$'5\\n'"],
  ["a\rb", "$'a\\rb'"],
  ["5%0A::warning::x", "5%250A::warning::x"],
];

/** Values the grammar accepts, at its boundaries and in between. */
const WELL_FORMED = ["0", "1", "180", "1800", "999999999"];

describeOnPosix("release.yml's pre-publish window refusal, executed (LCLI-634)", () => {
  test("CONTROL: the stub npm records an invocation, so 'no publish happened' is evidence", () => {
    const r = runBlock("npm view @opum-ai/context version\n", {});
    expect(r.code).toBe(0);
    expect(r.npm).toEqual(["view @opum-ai/context version"]);
  });

  describe(`the always-run job refuses both variables (${JOB})`, () => {
    for (const name of [REGISTRY_VAR, PROVENANCE_VAR]) {
      for (const [value, shown] of MALFORMED) {
        test(`${JSON.stringify(value)} as ${name} is refused, named and shown escaped`, () => {
          const env = { [REGISTRY_VAR]: "1800", [PROVENANCE_VAR]: "180", [name]: value };
          const r = runBlock(jobStep().run ?? "", env);
          expect(r.code).toBe(2);
          // One line: the runner reads the log line by line, so a second line is a second command.
          const lines = r.out.split(/\r\n|\r|\n/).filter(Boolean);
          expect(lines).toHaveLength(1);
          expect(lines[0]).toStartWith(refusalPrefix(name));
          expect(lines[0]).toContain(`got ${shown}.`);
          expect(r.ran).toBe(false);
          expect(r.npm).toEqual([]);
        });
      }
    }

    test("a value bash arithmetic would evaluate never reaches one", () => {
      // Unguarded, a value like this is an expression whose subscript runs a command -- in the
      // family of blocks that hold id-token: write. Neither block evaluates the value at all.
      const r = runBlock(jobStep().run ?? "", {
        [REGISTRY_VAR]: "x[$(touch MARKER)]",
        [PROVENANCE_VAR]: "180",
      });
      expect(r.code).toBe(2);
      expect(r.out).toStartWith(refusalPrefix(REGISTRY_VAR));
      expect(r.ran).toBe(false);
    });

    test("when BOTH are malformed the window is named first, and only it is reported", () => {
      const r = runBlock(jobStep().run ?? "", { [REGISTRY_VAR]: "30m", [PROVENANCE_VAR]: "abc" });
      expect(r.code).toBe(2);
      const lines = r.out.split(/\r\n|\r|\n/).filter(Boolean);
      expect(lines).toHaveLength(1);
      expect(lines[0]).toStartWith(refusalPrefix(REGISTRY_VAR));
    });

    for (const value of WELL_FORMED) {
      test(`${value} as either variable is accepted, and the step does nothing`, () => {
        for (const name of [REGISTRY_VAR, PROVENANCE_VAR]) {
          const env = { [REGISTRY_VAR]: "1800", [PROVENANCE_VAR]: "180", [name]: value };
          const r = runBlock(jobStep().run ?? "", env);
          expect(r.code).toBe(0);
          expect(r.out).toBe("");
          expect(r.npm).toEqual([]);
        }
      });
    }
  });

  describe("the verify workflow's own refusal (DEC-331)", () => {
    for (const name of [REGISTRY_VAR, PROVENANCE_VAR]) {
      for (const [value, shown] of MALFORMED) {
        test(`${JSON.stringify(value)} as ${name} is refused before anything is read`, () => {
          const env = { [REGISTRY_VAR]: "1800", [PROVENANCE_VAR]: "180", [name]: value };
          const r = runBlock(verifyStep().run ?? "", env);
          expect(r.code).toBe(2);
          const lines = r.out.split(/\r\n|\r|\n/).filter(Boolean);
          expect(lines).toHaveLength(1);
          expect(lines[0]).toStartWith(refusalPrefix(name));
          expect(lines[0]).toContain(`got ${shown}.`);
          expect(r.npm).toEqual([]);
          expect(r.ran).toBe(false);
        });
      }
    }

    for (const value of WELL_FORMED) {
      test(`${value} as either variable is accepted, and the step refuses nothing`, () => {
        for (const name of [REGISTRY_VAR, PROVENANCE_VAR]) {
          const env = { [REGISTRY_VAR]: "1800", [PROVENANCE_VAR]: "180", [name]: value };
          const r = runBlock(verifyStep().run ?? "", env);
          expect(r.code).toBe(0);
          expect(r.out).toBe("");
          expect(r.npm).toEqual([]);
        }
      });
    }
  });
});

// ── scripts/release-provenance.mjs: the fifth reader, by the same grammar (LCLI-634) ─────────────
//
// The script cannot be imported here: its last statement is `await main()`, so importing it would
// run the gate against the real registry inside the test process. It is therefore read as text for
// the pin and spawned as a command for the refusals -- the arrangement test/publish-release-script
// .test.ts already uses for the same reason.
describe("scripts/release-provenance.mjs: --wait-seconds uses the grammar, not parseInt (LCLI-634)", () => {
  test("one grammar: the script's WAIT_SECONDS_GRAMMAR is REGISTRY_WINDOW's source, byte for byte", () => {
    const source = readFileSync(SCRIPT_PATH, "utf8");
    const literals = [...source.matchAll(/^const WAIT_SECONDS_GRAMMAR = \/([^/]*)\/;$/gm)].map((m) => m[1]);
    expect(literals).toEqual([REGISTRY_WINDOW.source]);
  });

  test("the grammar, not parseInt: a prefix is no longer read as a value", () => {
    // The four the task names. Under parseInt each of the first three was a DIFFERENT silent
    // window (30, 8 and 1), and only `abc` threw -- from the job that runs after the publish.
    const source = readFileSync(SCRIPT_PATH, "utf8");
    expect(source).not.toContain("options.waitSeconds = Number.parseInt(");
  });

  async function runScript(args: string[]): Promise<{ code: number; out: string }> {
    const proc = Bun.spawn(["node", SCRIPT_PATH, ...args], {
      env: { ...process.env, GITHUB_STEP_SUMMARY: "" },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [out, err, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { code, out: out + err };
  }

  /** `renderRefusedValue` is JSON.stringify, so the refusals quote the value they rejected. */
  for (const value of ["30m", "08", "1e3", "abc", "180\n", "1e3::error::forged"]) {
    test(`--wait-seconds ${JSON.stringify(value)} is refused before any request, and shown escaped`, async () => {
      const r = await runScript(["--post", "--launcher-rc", "1", "--wait-seconds", value]);
      expect(r.code).toBe(2);
      const lines = r.out.split(/\r\n|\r|\n/).filter(Boolean);
      // The refusal, then the usage line. Nothing was fetched: no report line, no annotation.
      expect(lines).toHaveLength(2);
      expect(lines[0]).toContain(
        `--wait-seconds must be a whole number of seconds (0 to 999999999, no leading zero); got ${JSON.stringify(value)}`,
      );
      expect(lines[1]).toStartWith("usage: node scripts/release-provenance.mjs");
      // The forged text stays INSIDE the refusal line, JSON-escaped, so no line the runner reads
      // begins as the command the value tried to become.
      expect(lines.some((line) => line.startsWith("::error::forged"))).toBe(false);
    });
  }

  test("CONTROL: a value the grammar accepts is parsed, and the next argument's error is reached", async () => {
    // Acceptance is also proven end to end by the existing suite: test/release-provenance.test.ts
    // runs the real gate with --wait-seconds 30 and 1 against its stub registry and exits 0. This
    // run stays offline and only shows the argument was ACCEPTED: the error names --limit, so
    // parseArgs moved past --wait-seconds instead of refusing it.
    const r = await runScript(["--post", "--launcher-rc", "1", "--wait-seconds", "180", "--limit", "0"]);
    expect(r.code).toBe(2);
    expect(r.out).toContain("--limit needs a positive integer");
    expect(r.out).not.toContain("--wait-seconds must be");
  });
});
