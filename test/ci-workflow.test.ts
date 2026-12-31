import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as yaml from "js-yaml";
import { VERSION } from "../src/meta.ts";

const WORKFLOWS_DIR = join(import.meta.dir, "..", ".github", "workflows");
const ACTIONS_DIR = join(import.meta.dir, "..", ".github", "actions");
const WORKFLOW_PATH = join(WORKFLOWS_DIR, "ci.yml");
const GUARD_WORKFLOW_PATH = join(WORKFLOWS_DIR, "main-fast-forward-guard.yml");
const RAN = "Ran 1 test across 1 file. [0.01s]\n";

interface WorkflowJob {
  env?: Record<string, string>;
  if?: string;
  /** Present only when a job declares a dependency; the docs gate (LCLI-504) asserts it is absent. */
  needs?: string | string[];
  "continue-on-error"?: boolean | string;
  "timeout-minutes"?: number | string;
  steps?: Array<{
    name?: string;
    if?: string;
    run?: string;
    /** A step that calls a composite action, e.g. `./.github/actions/setup-quest` (DEC-55). */
    uses?: string;
    with?: Record<string, unknown>;
    env?: Record<string, string>;
    "timeout-minutes"?: number | string;
    "continue-on-error"?: boolean;
  }>;
  strategy?: {
    matrix?: {
      os?: string;
    };
  };
}

interface WorkflowDoc {
  on: {
    push?: {
      branches?: string[];
      "paths-ignore"?: string[];
    };
    pull_request?: unknown;
    workflow_dispatch?: {
      inputs?: {
        ladybug_exact_hosts_only?: {
          description?: string;
          default?: boolean;
          type?: string;
        };
      };
    };
  };
  /** Workflow-level env, where DEC-55's pinned quest-cli ref lives. */
  env?: Record<string, string>;
  jobs: Record<string, WorkflowJob>;
}

/** The composite action DEC-55 put the Quest CLI resolution into. */
const SETUP_QUEST_PATH = join(import.meta.dir, "..", ".github", "actions", "setup-quest", "action.yml");

function loadWorkflow(path: string = WORKFLOW_PATH): WorkflowDoc {
  return yaml.load(readFileSync(path, "utf8"), { schema: yaml.JSON_SCHEMA }) as WorkflowDoc;
}

/** An inline quest install, flagged or not: DEC-240 added --ignore-scripts, which the old literal pin no longer matched. */
const INLINE_QUEST_INSTALL = /npm install(\s+-\S+)*\s+"?@opum-ai\/quest@/;

describe("ci.yml exact-host LadybugDB qualification", () => {
  test("the narrow manual mode is explicit and defaults off", () => {
    const input = loadWorkflow().on.workflow_dispatch?.inputs?.ladybug_exact_hosts_only;
    expect(input).toEqual({
      description: "Run only LadybugDB qualification on Darwin x64 and Linux arm64",
      type: "boolean",
      default: false,
    });
  });

  test("the narrow mode selects only Darwin x64 and Linux arm64 without changing normal matrices", () => {
    const matrix = loadWorkflow().jobs.check?.strategy?.matrix?.os ?? "";
    expect(matrix).toContain("inputs.ladybug_exact_hosts_only == true");
    expect(matrix).toContain('["macos-15-intel","ubuntu-24.04-arm"]');
    expect(matrix).toContain('["ubuntu-latest","windows-latest"]');
    expect(matrix).toContain('["ubuntu-latest","windows-latest","macos-15"]');
  });

  test("the narrow mode skips every unrelated CI job", () => {
    const jobs = loadWorkflow().jobs;
    expect(Object.keys(jobs)).toEqual([
      "check",
      "tracker",
      "docs-gate",
      "package-set",
      "promotion-is-manual",
      "config-test-newest-bun",
      "ladybug-benchmark-smoke",
      "build",
      "explorer-browser-qualification",
      "scaffold-mkdocs",
      "scaffold-docusaurus",
      "docker-e2e",
      "mod-gate",
    ]);

    // promotion-is-manual (LCLI-458) is a pull_request-scoped promotion guardrail, not
    // Ladybug-related — it never runs under workflow_dispatch at all (any variant, narrow or not),
    // by virtue of its OWN if: condition, not this shared guard. Its push-side sibling, main is
    // fast-forward of dev, now lives in its own workflow (LCLI-605).
    const skippedUnderNarrowMode = new Set(["check", "promotion-is-manual"]);
    const exactHostSkipGuard = "github.event_name != 'workflow_dispatch' || inputs.ladybug_exact_hosts_only != true";
    for (const [name, job] of Object.entries(jobs)) {
      if (skippedUnderNarrowMode.has(name)) continue;
      expect(job.if).toBe(exactHostSkipGuard);
    }
  });

  test("the two promotion guardrails (LCLI-458) never run under any workflow_dispatch, narrow mode or not", () => {
    const jobs = loadWorkflow().jobs;
    expect(jobs["promotion-is-manual"]?.if).toBe("github.event_name == 'pull_request' && github.base_ref == 'main'");
    // The push-side guardrail's workflow has no workflow_dispatch trigger at all (LCLI-605).
    expect(Object.keys(loadWorkflow(GUARD_WORKFLOW_PATH).on)).toEqual(["push"]);
  });

  test("the explorer qualification installs and runs all pinned Playwright engines from a repo-local cache", () => {
    const job = loadWorkflow().jobs["explorer-browser-qualification"];
    // The committed workflow still stages Playwright under `.lore/cache/ms-playwright`; this
    // asserts the file as it ships, so the legacy path is deliberate (editing .github is out of scope).
    expect(job?.env?.PLAYWRIGHT_BROWSERS_PATH).toBe(".lore/cache/ms-playwright");
    // LCLI-753: the install is two steps. System deps run unwrapped (apt is root-owned, so a
    // runner-user kill would orphan it and hold the dpkg lock), with apt-native retries and a
    // native step timeout; the engines run bounded, one retry, red on failure.
    const deps = job?.steps?.find((step) => step.name === "Install browser system deps");
    expect(deps?.run).toContain('Acquire::Retries "3"');
    expect(deps?.run).toContain('Acquire::http::Timeout "60"');
    expect(deps?.run).toContain('Acquire::https::Timeout "60"');
    expect(deps?.run).toContain("sudo tee /etc/apt/apt.conf.d/80-retries");
    expect(deps?.run).toContain("bunx playwright install-deps chromium firefox webkit");
    expect(deps?.run).not.toContain("run-bounded");
    expect(deps?.run).not.toContain("kill");
    expect(deps?.["timeout-minutes"]).toBe(20);
    const install = job?.steps?.find((step) => step.name === "Install pinned browser engines");
    expect(install?.run).toBe(
      "node scripts/run-bounded.mjs --timeout-seconds 120 --attempts 2 -- bunx playwright install chromium firefox webkit",
    );
    expect(install?.run).not.toContain("--with-deps");
    expect(install?.["timeout-minutes"]).toBe(6);
    const names = job?.steps?.map((step) => step.name);
    expect(names?.indexOf("Install browser system deps")).toBeLessThan(
      names?.indexOf("Install pinned browser engines") ?? -1,
    );
    // A bound that is swallowed is not a bound: no `continue-on-error` on either step, and no
    // `|| true` anywhere in what they run.
    for (const step of [deps, install]) {
      expect(step?.["continue-on-error"]).toBeUndefined();
      expect(step?.run).not.toContain("|| true");
    }
    expect(job?.steps?.find((step) => step.name === "Qualify the static explorer")?.run).toBe("bun run test:browser");
  });

  test("platform-specific concurrency and timeouts stay explicitly bounded", () => {
    const testStep = loadWorkflow().jobs.check?.steps?.find((step) => step.name === "Test");
    const testScript = testStep?.run ?? "";
    // OCTX-952: the run text is longer than GitHub's 21,000-character expression cap, so the
    // matrix OS reaches the shell through env and the run text holds no expression at all.
    expect(testStep?.env?.LORE_TEST_OS).toBe("${{ matrix.os }}");
    expect(testScript).not.toContain("${{");
    // The windows leg's per-test budget is a single value used by the run AND by
    // the LCLI-516 classifier (scripts/ci-flake-classify.sh), so the two cannot
    // drift apart -- the same coupling LCLI-659 established for the ubuntu leg.
    expect(testScript).toContain("lore_per_test_ms=60000");
    expect(testScript).toContain('bun test --isolate --max-concurrency=4 --timeout="$' + '{lore_per_test_ms}"');
    expect(testScript).toContain('"macos-15-intel"');
    expect(testScript).toContain("bun test --isolate --timeout=40000");
    expect(testScript).toContain('== "ubuntu-latest"');
    expect(testScript).toContain('== "ubuntu-24.04-arm"');
    expect(testScript).toContain("bun test --isolate --max-concurrency=1 --timeout=10000");
    // The ubuntu leg's budget is a single value used by the run AND by the LCLI-659 classifier,
    // so the two cannot drift apart; the guard and the bound are both still asserted.
    expect(testScript).toContain("lore_per_test_ms=10000");
    // DEC-341 / OCTX-891: the silent hang is caught by the hang guard (~2.5m), and each attempt's
    // wall backstop is min(600, the remaining 2000s step budget) so three attempts cannot outrun
    // the job; exit 125 is never retried, and up to two race retries give three attempts.
    expect(testScript).toContain("lore_job_budget_s=2000");
    expect(testScript).toContain("lore_wall_s=$(( lore_job_budget_s - SECONDS ))");
    expect(testScript).toContain(
      'node scripts/run-hang-guarded.mjs --silence-seconds 120 --timeout-seconds "$' +
        '{lore_wall_s}" -- bun test --isolate --max-concurrency=1 --timeout="$' +
        '{lore_per_test_ms}"',
    );
    expect(testScript).toContain("lore_max_attempts=3");
    expect(testScript).toContain("reason=budget");
    expect(testScript).toContain('if [[ "${lore_bun_status}" -eq 125 ]]; then');
    // B2 / N7 of lore-cli-review-95b: under 180s remaining refuses up front; a 125 from a clipped
    // wall or after a retry carries the RETRY-RED reason=budget marker and summary bullet.
    expect(testScript).toContain('if [[ "${lore_wall_s}" -lt 180 ]]; then');
    expect(testScript).toContain('if [[ "${lore_retried}" -gt 0 || "${lore_wall_s}" -lt 600 ]]; then');
    expect(testScript).toContain(
      'echo "::error::OCTX-891 RETRY-RED attempt=${lore_attempt} file=${lore_file} reason=budget exit=125 wall=${lore_wall_s}s',
    );
    expect(testScript).toContain(
      'echo "- OCTX-891 RETRY-RED attempt=${lore_attempt} file=${lore_file} reason=budget exit=125 wall=${lore_wall_s}s" >> "${GITHUB_STEP_SUMMARY}"',
    );
    // N4 (lore-cli-review-95a): the summary is a markdown bullet list and the log lines carry the
    // same stable RETRY-RED / RETRY-GREEN markers as the summary.
    expect(testScript).toContain('echo "- OCTX-891 RETRY attempt=');
    expect(testScript).toContain('echo "::error::OCTX-891 RETRY-RED attempt=');
    expect(testScript).toContain("::warning::OCTX-891 RETRY-GREEN attempt=");
    // DEC-341 / OCTX-891 / OCTX-952 (N3): ubuntu-latest's timeout is 35m, and macos-15's is 35m
    // now that its per-file arm carries a 1700s budget; windows-latest's is 35m because its Test
    // step has a limit of 30m of its own. Every other leg keeps 25m.
    expect(loadWorkflow().jobs.check?.["timeout-minutes"]).toBe(
      "${{ (matrix.os == 'ubuntu-latest' || matrix.os == 'macos-15' || matrix.os == 'windows-latest') && 35 || 25 }}",
    );
    const testSteps = loadWorkflow().jobs.check?.steps?.filter((step) => step.name === "Test") ?? [];
    expect(testSteps.map((step) => step["timeout-minutes"])).toEqual([
      "${{ matrix.os == 'windows-latest' && 30 || 35 }}",
    ]);
    expect(testScript).toContain("error: EEXIST: file already exists, epoll_ctl");
    expect(testScript).toContain("lore_bun_status=$" + "{PIPESTATUS[0]}");
    expect(testScript).toContain('exit "$' + '{lore_bun_status}"');
    expect(testScript).toContain("else\n  bun test --isolate --timeout=10000");
  });

  test("the macOS Test arm is bounded by the hang guard, retries only hangs, and labels a retried green (LCLI-760, DEC-236)", () => {
    const testScript = loadWorkflow().jobs.check?.steps?.find((step) => step.name === "Test")?.run ?? "";
    const start = testScript.indexOf('== "macos-15"');
    const end = testScript.indexOf('== "ubuntu-24.04-arm"');
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const arm = testScript.slice(start, end);
    // The bound: both runs go through the guard, and neither is a bare `bun test`.
    const guarded = arm.match(
      /node scripts\/run-hang-guarded\.mjs [^\n]*-- bun test --isolate --timeout="\$\{lore_per_test_ms\}" "\.\/\$\{lore_file\}"/g,
    );
    expect(guarded).toHaveLength(1);
    expect(arm).toContain("lore_silence_s=120");
    expect(arm).toContain("lore_job_budget_s=1700");
    expect(arm).toContain('bash scripts/ci-ubuntu-shards.sh > "${lore_list}"');
    expect(arm).toContain("lore_per_test_ms=10000");
    expect(arm.split("\n").filter((line) => /^\s*bun test /.test(line))).toEqual([]);
    // Hung-only retry: 124 (silent) and the LCLI-659 classifier retry; 125 and any other
    // failure do not. Real failures are collected as red files and fail the step.
    expect(arm).toContain('"$' + '{lore_bun_status}" -eq 124');
    expect(arm).toContain('"$' + '{lore_bun_status}" -ne 125');
    expect(arm).toContain('scripts/ci-flake-classify.sh "$' + '{lore_bun_log}" "$' + '{lore_per_test_ms}"');
    expect(arm).toContain('lore_red+=("$' + '{lore_file}")');
    // The retry is labelled with the exact token the "note every RETRY-GREEN on main" duty greps for.
    expect(arm).toContain("::warning::RETRY-GREEN:");
    // A bound that is swallowed is not a bound.
    expect(arm).not.toContain("|| true");
    expect(loadWorkflow().jobs.check?.["continue-on-error"]).toBeUndefined();
    expect(
      loadWorkflow().jobs.check?.steps?.find((step) => step.name === "Test")?.["continue-on-error"],
    ).toBeUndefined();
  });

  test("the Bun-epoll retry (LCLI-507) triggers on the bounded-timeout exit as well as the EEXIST string", () => {
    // The same race can present as a quick EEXIST error (the original guard) OR
    // as a full hang killed by the `timeout --kill-after=10s 10m` wrapper with
    // exit 124 — job 104458113048 on PR #107 hit exactly that and the grep-only
    // guard missed it. This asserts the source contains the widened condition;
    // "ci.yml ubuntu Bun-epoll retry trigger (LCLI-507)" below exercises it.
    const testScript = loadWorkflow().jobs.check?.steps?.find((step) => step.name === "Test")?.run ?? "";
    expect(testScript).toContain(
      'if grep -Fq "error: EEXIST: file already exists, epoll_ctl" "$' +
        '{lore_bun_log}" || [[ "$' +
        '{lore_bun_status}" -eq 124 ]]; then',
    );
  });
});

test("the OpenSSL-missing check runs only on the macos-15 leg, after Test (OCTX-956)", () => {
  const check = loadWorkflow().jobs.check;
  const steps = check?.steps ?? [];
  const testIndex = steps.findIndex((step) => step.name === "Test");
  const opensslIndex = steps.findIndex(
    (step) => step.name === "Compiled program without openssl@3 warns and falls back (OCTX-956)",
  );
  expect(testIndex).toBeGreaterThan(-1);
  expect(opensslIndex).toBe(testIndex + 1);
  const step = steps[opensslIndex];
  expect(step?.if).toBe("${{ !cancelled() && matrix.os == 'macos-15' }}");
  expect(step?.["timeout-minutes"]).toBe(5);
  const matrix = check?.strategy?.matrix?.os ?? "";
  const pullRequest = matrix.match(/github\.event_name == 'pull_request' && '([^']*)'/u)?.[1];
  expect(pullRequest).toBe('["ubuntu-latest","windows-latest"]');
  expect(pullRequest).not.toContain("macos");
});

describe("ci.yml ubuntu Bun-epoll retry trigger (LCLI-507)", () => {
  // Extracts the actual retry condition from ci.yml's ubuntu Test step, rather
  // than a hand-copied approximation of it, so this test tracks the real guard
  // and fails loudly if a future edit narrows it back to a single signal.
  function extractRetryCondition(): string {
    const testScript = loadWorkflow().jobs.check?.steps?.find((step) => step.name === "Test")?.run ?? "";
    const match = testScript.match(/if (grep -Fq "error: EEXIST:[^\n]*?); then\n/);
    const condition = match?.[1];
    if (!condition) {
      throw new Error("could not find the ubuntu Bun-epoll retry condition in ci.yml's Test step");
    }
    return condition;
  }

  // Runs the extracted condition in a real bash subshell against a fabricated
  // log file and exit status, exactly the two inputs the condition reads in
  // ci.yml, and reports whether the retry branch fired. This is a behavioral
  // check of the guard's logic, not a second string match.
  function retryFires(logContents: string, exitStatus: number): boolean {
    const dir = mkdtempSync(join(tmpdir(), "lcli-507-retry-"));
    try {
      const logPath = join(dir, "lore-bun-test.log");
      writeFileSync(logPath, logContents);
      const condition = extractRetryCondition();
      const script = `
        lore_bun_log="${logPath}"
        lore_bun_status=${exitStatus}
        if ${condition}; then
          echo RETRY
        else
          echo NO_RETRY
        fi
      `;
      const result = spawnSync("bash", ["-c", script], { encoding: "utf8" });
      if (result.status !== 0) {
        throw new Error(`retry-condition harness exited ${result.status}: ${result.stderr}`);
      }
      return result.stdout.trim() === "RETRY";
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  test("retries on the EEXIST string, as before", () => {
    expect(retryFires("error: EEXIST: file already exists, epoll_ctl\n", 1)).toBe(true);
  });

  test("retries on exit 124 (the bounded-timeout hang) even with no EEXIST in the log", () => {
    expect(retryFires("", 124)).toBe(true);
  });

  test("retries when both signals are present", () => {
    expect(retryFires("error: EEXIST: file already exists, epoll_ctl\n", 124)).toBe(true);
  });

  test("does not retry a genuine product-test failure — neither signal present", () => {
    expect(retryFires("FAIL: expected 1 to equal 2\n", 1)).toBe(false);
  });
});

describe("ci.yml windows per-test-hang retry (LCLI-516)", () => {
  // The windows REQUIRED context (lint · typecheck · test (windows-latest)) had
  // no retry at all until LCLI-516: a test killed by bun's own per-test budget
  // (the process still completing normally) failed the job outright. The guard
  // added there is the SAME classifier LCLI-659 gave the ubuntu leg --
  // scripts/ci-flake-classify.sh, retry once only when EVERY failing test hung
  // at the budget. These exercise the real extracted condition against the real
  // script, so the evidence is behavioural rather than a string match.
  const REPO_ROOT = join(import.meta.dir, "..");

  function windowsRetryCondition(): string {
    const testScript = loadWorkflow().jobs.check?.steps?.find((step) => step.name === "Test")?.run ?? "";
    // Anchored to a line-leading `if`, so the ubuntu leg's `elif` classifier call
    // (which redirects to the hung log) is never the one extracted.
    const match = testScript.match(/^\s*if (bash scripts\/ci-flake-classify\.sh[^\n]*?); then\n/m);
    const condition = match?.[1];
    if (!condition) {
      throw new Error("could not find the windows per-test-hang retry condition in ci.yml's Test step");
    }
    return condition;
  }

  // Runs the extracted condition in a real bash subshell against a fabricated
  // bun log, using the REAL classifier script (ci.yml invokes it by relative
  // path, so cwd is the repo root). Reports whether the retry branch fired.
  function winRetryFires(logContents: string, status = 1): boolean {
    const dir = mkdtempSync(join(tmpdir(), "lcli-516-retry-"));
    try {
      const logPath = join(dir, "lore-bun-test.log");
      writeFileSync(logPath, logContents);
      const condition = windowsRetryCondition();
      const script = `
        lore_bun_log="${logPath}"
        lore_per_test_ms=60000
        lore_bun_status=${status}
        if ${condition}; then
          echo RETRY
        else
          echo NO_RETRY
        fi
      `;
      const result = spawnSync("bash", ["-c", script], { encoding: "utf8", cwd: REPO_ROOT });
      if (result.status !== 0) {
        throw new Error(`windows retry-condition harness exited ${result.status}: ${result.stderr}`);
      }
      // The classifier PRINTS the hung test lines to stdout before returning a
      // verdict (the ubuntu leg redirects that to its hung log; the windows leg
      // lets it reach the console), so the verdict is the LAST line, not the
      // whole capture.
      return result.stdout.trim().split("\n").pop() === "RETRY";
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  test("the windows guard is a bounded single retry, not an unbounded loop", () => {
    const testScript = loadWorkflow().jobs.check?.steps?.find((step) => step.name === "Test")?.run ?? "";
    const winCmd = 'bun test --isolate --max-concurrency=4 --timeout="$' + '{lore_per_test_ms}"';
    // Attempt 1 (piped to the log) and attempt 2 (the retry) -- exactly two.
    expect(testScript.split(winCmd).length - 1).toBe(2);
    // The `if ...; then` framing (no redirect) is specific to the windows leg:
    // the ubuntu leg's identical classifier call is `elif ... > "${lore_hung_log}"`.
    expect(testScript).toContain(
      'if bash scripts/ci-flake-classify.sh "$' +
        '{lore_bun_log}" "$' +
        '{lore_per_test_ms}" default "$' +
        '{lore_bun_status}"; then',
    );
  });

  test("retries when EVERY failing test hung at the 60000ms budget", () => {
    expect(winRetryFires("(fail) a wizard test [60001.2ms]\n  ^ this test timed out after 60000ms.\n" + RAN)).toBe(
      true,
    );
  });

  test("retries a multi-test all-hang run, as the ubuntu arm does", () => {
    expect(
      winRetryFires(
        "(fail) wizard one [60000.5ms]\n  ^ this test timed out after 60000ms.\n" +
          "(fail) wizard two [60002.0ms]\n  ^ this test timed out after 60000ms.\n" +
          RAN,
      ),
    ).toBe(true);
  });

  test("stays FATAL on a sub-budget assertion failure", () => {
    expect(winRetryFires("(fail) a real assertion [12.3ms]\n" + RAN)).toBe(false);
  });

  test("stays FATAL on a mix of a hang and an assertion failure", () => {
    expect(
      winRetryFires(
        "(fail) a hang [60000.9ms]\n  ^ this test timed out after 60000ms.\n(fail) an assertion [8.1ms]\n" + RAN,
      ),
    ).toBe(false);
  });

  test("stays FATAL on a log that records no failures at all", () => {
    expect(winRetryFires("3056 pass, 0 fail\n" + RAN)).toBe(false);
  });

  test("stays FATAL on a marked hang with no Ran line (a crash, exit 139)", () => {
    expect(winRetryFires("(fail) a wizard test [60001.2ms]\n  ^ this test timed out after 60000ms.\n", 139)).toBe(
      false,
    );
  });
});

describe("ci.yml docs gate (LCLI-504)", () => {
  test("a job actually runs `lore check`, and runs it from source", () => {
    // The fleet rule is "`lore check` exiting 0 is the definition of done for a docs
    // change". Before LCLI-504 no job in this workflow ran it at all, so the rule gated
    // nothing and `lore check` had been exiting 6 on dev unnoticed. This asserts the job
    // cannot be silently gutted back to that state. LCLI-661 routed the invocation through
    // scripts/ci-quiet-gate.sh (findings quote document text, and the runner parses a
    // step's output as workflow commands); the assertion still pins that the gate really
    // runs `bun run lore check` from source, now behind the guard.
    const job = loadWorkflow().jobs["docs-gate"];
    expect(job?.steps?.find((step) => step.name === "lore check")?.run).toBe(
      "scripts/ci-quiet-gate.sh bun run lore check",
    );
  });

  test("the docs gate installs the Quest CLI, which `lore check` cannot run without", () => {
    // Not a convenience: this repository's tracker backend is quest, so reconciliation
    // shells out to the quest binary. With it off PATH, `lore check` exits 3. A job that
    // dropped this step would fail for a reason that has nothing to do with the docs.
    //
    // DEC-55 moved the resolution into .github/actions/setup-quest, so this asserts the
    // CALL (with the derived version and, while LCLI-775's pin stands, the pinned source ref) and the action file
    // itself carries the npm-then-source behaviour, asserted below.
    const job = loadWorkflow().jobs["docs-gate"];
    const steps = job?.steps ?? [];
    const setup = steps.find((step) => step.uses === "./.github/actions/setup-quest");
    expect(setup).toBeDefined();
    expect(setup?.with?.version).toBe("${{ steps.quest.outputs.version }}");
    // LCLI-775: while quest 0.15.1 is off npm the call carries the pinned source ref.
    expect(setup?.with?.["source-ref"]).toBe("${{ env.QUEST_SOURCE_REF }}");
    // Derived from CLAUDE.md's managed block rather than pinned a second time here —
    // the same rule the tracker job states, and the reason the two must stay in step.
    // DEC-240 item 3: the read lives in scripts/read-declared-quest-version.sh (inside the managed
    // block's markers, exact X.Y.Z), which test/ci-hardening.test.ts exercises both ways.
    expect(steps.some((step) => (step.run ?? "").includes("scripts/read-declared-quest-version.sh"))).toBe(true);
  });

  test("compile smoke runs the README quickstart against the binary it just built", () => {
    // LCLI-571: the quickstart ships in the npm tarball and sat broken through three
    // releases because nothing ran it. The script needs the quest binary, so assert both.
    const steps = loadWorkflow().jobs["build"]?.steps ?? [];
    expect(steps.some((step) => step.run === "scripts/readme-quickstart.sh dist/opum-context")).toBe(true);
    expect(steps.some((step) => step.uses === "./.github/actions/setup-quest")).toBe(true);
  });

  test("the clean-install proof stands in compile smoke (ubuntu) without continue-on-error or a condition", () => {
    const job = loadWorkflow().jobs["build"] as (WorkflowJob & { name?: string }) | undefined;
    expect(job?.name).toBe("compile smoke (ubuntu)");
    const steps = job?.steps ?? [];
    const proof = steps.find((step) => step.name === "Clean-install proof of the command names (OCTX-958)");
    expect(proof).toBeDefined();
    expect(proof?.run).toContain("bash scripts/new-name-install-proof.sh --packed-dir");
    expect(proof?.if).toBeUndefined();
    expect(proof?.["continue-on-error"]).toBeUndefined();
  });

  test("README quickstart stops without a real opum-tasks and has no quest fallback", () => {
    const script = readFileSync(join(import.meta.dir, "..", "scripts", "readme-quickstart.sh"), "utf8");
    expect(script).toContain("command -v opum-tasks");
    expect(script).not.toContain("tasks_bin=$(command -v quest)");
  });

  test("every quest-consuming required job resolves quest the same way (DEC-55)", () => {
    // Tracker integrity, the docs gate and compile smoke all drive the quest binary.
    // The resolution lives in one action so the three cannot drift; a fourth job that
    // installs quest inline would bypass the source fallback and red the window again.
    const jobs = loadWorkflow().jobs;
    for (const jobId of ["tracker", "docs-gate", "build"]) {
      expect(jobs[jobId]?.steps?.some((step) => step.uses === "./.github/actions/setup-quest")).toBe(true);
    }
    // The pin is only as good as its pattern: it must see the hardened shape and the old one, and not a pinned reader.
    expect(INLINE_QUEST_INSTALL.test('npm install -g --ignore-scripts "@opum-ai/quest@$V"')).toBe(true);
    expect(INLINE_QUEST_INSTALL.test('npm install -g "@opum-ai/quest@$V"')).toBe(true);
    expect(INLINE_QUEST_INSTALL.test("scripts/read-declared-quest-version.sh")).toBe(false);
    const inline = Object.entries(jobs).flatMap(([id, job]) =>
      (job.steps ?? []).filter((step) => INLINE_QUEST_INSTALL.test(step.run ?? "")).map(() => id),
    );
    expect(inline).toEqual([]);
  });

  /**
   * The action's OWN structure, parsed rather than grepped.
   *
   * An earlier revision of these tests did `readFileSync(action).toContain(...)` on
   * five substrings, and an adversarial review measured ELEVEN of fourteen mutations
   * surviving it — including the fallback disarmed outright (the npm step's failing
   * branch replaced by `exit 1`), both `if:` lines deleted, the mismatch guard's
   * `exit 1` dropped, and the shim written into a directory that is never appended to
   * `GITHUB_PATH`. The window this action covers is the one nobody watches, which is
   * exactly why the wiring, not the vocabulary, is what has to be pinned here.
   */
  const SETUP_QUEST_FALLBACK_IF = "steps.npm.outputs.method == 'source'";

  interface ActionStep {
    id?: string;
    if?: string;
    run?: string;
    uses?: string;
    env?: Record<string, string>;
    "continue-on-error"?: boolean;
  }

  function loadSetupQuest(): {
    inputs: Record<string, { required?: boolean; default?: string } | undefined>;
    runs: { steps: ActionStep[] };
  } {
    return yaml.load(readFileSync(SETUP_QUEST_PATH, "utf8"), { schema: yaml.JSON_SCHEMA }) as {
      inputs: Record<string, { required?: boolean; default?: string } | undefined>;
      runs: { steps: ActionStep[] };
    };
  }

  test("setup-quest requires only the version, keeps source-ref as an optional escape hatch, and reaches the build only from the failed install", () => {
    const action = loadSetupQuest();
    expect(Object.keys(action.inputs).sort()).toEqual(["source-ref", "version"]);
    expect(action.inputs.version?.required).toBe(true);
    // LCLI-750: the input stays so a future interim crossing can opt in, but it is no longer
    // required and defaults to empty, so a caller that passes nothing gets the published binary.
    expect(action.inputs["source-ref"]?.required).toBe(false);
    expect(action.inputs["source-ref"]?.default).toBe("");

    const steps = action.runs.steps;
    expect(steps).toHaveLength(4);
    const npm = steps[0];
    expect(npm?.id).toBe("npm");
    // Today's exact install, unchanged.
    // DEC-240: the same install, now without lifecycle scripts and with the input reached through env:.
    expect(npm?.run).toContain('npm install -g --ignore-scripts "@opum-ai/quest@${VERSION}"');
    // The fallback is entered by the FAILED INSTALL, not by aborting the job, and a
    // plain `toContain` cannot tell those two apart: it passes for a branch that is
    // present but unreachable (measured — an `else` turned into `elif true` left the
    // line in place and every assertion green). So this pins the SHAPE: one
    // if/then/else/fi whose failing branch is the one that records `method=source`.
    expect(npm?.run).toMatch(
      /if npm install -g --ignore-scripts "@opum-ai\/quest@\$\{VERSION\}"; then[\s\S]*?method=npm[\s\S]*?else[\s\S]*?method=source[\s\S]*?fi/,
    );
    // After the install, the only aborts are OCTX-958's two `@opum-ai/tasks` guards, each reached
    // only once a quest install SUCCEEDED; a failed quest install never aborts the job.
    const installAt = (npm?.run ?? "").indexOf("if npm install");
    expect(installAt).toBeGreaterThan(-1);
    const tasksGuard = /npm install -g --ignore-scripts "@opum-ai\/tasks@[^"]+" \|\| \{[\s\S]*?exit 1\s*\}/g;
    const afterInstall = (npm?.run ?? "").slice(installAt);
    expect(afterInstall.match(tasksGuard)).toHaveLength(2);
    expect(afterInstall.replace(tasksGuard, "")).not.toContain("exit 1");
  });

  test("DEC-317 (a43): the newest-published substitution is Windows-only; an empty source-ref no longer gates it", () => {
    const npmRun = loadSetupQuest().runs.steps[0]?.run ?? "";
    expect(npmRun).toContain('if [ "$RUNNER_OS" = "Windows" ]; then');
    // The (a36)(3) empty-source-ref half is gone (a43): a Linux/macOS caller with no source-ref
    // must fail early in the build step, never silently substitute an older quest.
    expect(npmRun).not.toContain('[ -z "$SOURCE_REF" ]');
    const gate = npmRun.indexOf('if [ "$RUNNER_OS" = "Windows" ]; then');
    expect(gate).toBeGreaterThan(-1);
    expect(npmRun.indexOf("newest published quest")).toBeGreaterThan(gate);
  });

  test("the npm step writers and the assertion step env are wired by name (METHOD and SUBSTITUTED pinned)", () => {
    const steps = loadSetupQuest().runs.steps;
    const npmRun = steps[0]?.run ?? "";
    expect(npmRun).toContain('echo "method=npm-substituted" >> "$GITHUB_OUTPUT"');
    expect(npmRun).toContain('echo "substituted=$latest" >> "$GITHUB_OUTPUT"');
    expect(steps[3]?.env).toEqual({
      METHOD: "${{ steps.npm.outputs.method }}",
      DECLARED: "${{ inputs.version }}",
      SUBSTITUTED: "${{ steps.npm.outputs.substituted }}",
    });
  });

  test("exactly the two build steps are gated on the fallback, the assertion is unconditional, and none can be neutralised", () => {
    const steps = loadSetupQuest().runs.steps;
    const gated = steps.slice(1, 3);
    expect(gated.map((step) => step.if)).toEqual([SETUP_QUEST_FALLBACK_IF, SETUP_QUEST_FALLBACK_IF]);
    // ...in that order: the toolchain, then the clone-and-build.
    expect(gated[0]?.uses).toBe("oven-sh/setup-bun@0c5077e51419868618aeaa5fe8019c62421857d6");
    expect(gated[1]?.uses).toBeUndefined();
    // LCLI-750: the version assertion now runs on EVERY path. It used to be gated on the
    // source fallback, which would leave the npm path (the only one left in steady state)
    // unchecked; an `if:` here reintroduces that.
    expect(steps[3]?.if).toBeUndefined();
    // A `continue-on-error` anywhere in this action would let a broken fallback pass
    // while the gates ran against no quest at all.
    expect(steps.every((step) => step["continue-on-error"] === undefined)).toBe(true);
  });

  test("the build step puts the quest and opum-tasks shims it writes onto PATH, and installs frozen", () => {
    const run = loadSetupQuest().runs.steps[2]?.run ?? "";
    expect(run).toContain(
      'git clone --quiet --filter=blob:none --no-checkout https://github.com/opum-ai/opum-tasks.git "$dest"',
    );
    expect(run).toContain('cat-file -e "$QUEST_SOURCE_REF^{commit}"');
    expect(run).toContain("sparse-checkout set src package.json bun.lock tsconfig.json");
    expect(run).toContain('checkout --quiet "$QUEST_SOURCE_REF"');
    // The `.bun-version` pin matters: opum-tasks' lockfile was written by that runtime.
    expect(run).toContain("bun install --frozen-lockfile");
    // ONE directory, captured once and used for both the write and the PATH entry.
    // A shim written to a directory that is not the one appended to `GITHUB_PATH`
    // leaves every gate running without a quest, and reads as a lore defect.
    expect(run).toContain('bin="$RUNNER_TEMP/quest-bin"');
    expect(run).toContain('> "$bin/quest"');
    expect(run).toContain('chmod +x "$bin/quest"');
    // OCTX-958: the README check needs the real `opum-tasks` command, taken from the
    // checkout's package.json bin map declaring it — never assumed because `quest` exists.
    expect(run).toContain('bin["opum-tasks"]');
    expect(run).toContain('> "$bin/opum-tasks"');
    expect(run).toContain('chmod +x "$bin/opum-tasks"');
    expect(run).toContain('echo "$bin" >> "$GITHUB_PATH"');
    // The one runner whose lookup cannot resolve that shim must be refused there,
    // and only there — a wider guard would refuse a runner the shim works on.
    expect(run).toContain('if [ "$RUNNER_OS" = "Windows" ]');
  });

  test("the build step refuses to run with no source-ref instead of failing obscurely", () => {
    const run = loadSetupQuest().runs.steps[2]?.run ?? "";
    expect(run).toMatch(/if \[ -z "\$QUEST_SOURCE_REF" \]; then[\s\S]*?exit 1[\s\S]*?fi/);
    // ...and the check precedes the clone, so an empty ref never reaches git.
    expect(run.indexOf('[ -z "$QUEST_SOURCE_REF" ]')).toBeLessThan(run.indexOf("git clone"));
  });

  test("the assertion step refuses an install that does not report the expected version, and can fail the job", () => {
    const run = loadSetupQuest().runs.steps[3]?.run ?? "";
    expect(run).toContain('reported="$(quest --version)"');
    expect(run).toContain('expected="$DECLARED"');
    // OCTX-773 / DEC-317 (a36)(3): the newest-published substitution is accepted ONLY
    // against the version the npm step recorded, and only for METHOD=npm-substituted.
    expect(run).toMatch(/if \[ "\$METHOD" = "npm-substituted" \]; then[\s\S]*?expected="\$SUBSTITUTED"[\s\S]*?fi/);
    // Shape again, not vocabulary: the exit must live INSIDE the mismatch branch.
    // Without it the guard prints its refusal and passes, and three required contexts
    // run against the wrong peer while every log line looks right — and a bare
    // `toContain("exit 1")` would pass for an exit anywhere else in the step.
    expect(run).toMatch(/if \[ "\$reported" != "\$expected" \]; then[\s\S]*?exit 1[\s\S]*?fi/);
    // The success line claims provenance, so the step has to have resolved it.
    expect(run).toContain("command -v quest");
  });

  test("ci.yml pins one quest-cli source ref, it is a full commit SHA, and each caller is bound to its job (LCLI-775, LCLI-784)", () => {
    // The pin exists only while the paired quest version is not on npm; LCLI-781 removes it.
    // release.yml carries its own, below. A pin that is
    // not a full 40-hex commit is a branch or an abbreviation, and the action's cat-file
    // check would only reject it at run time, inside a release window.
    const doc = loadWorkflow();
    expect(doc.env?.QUEST_SOURCE_REF).toMatch(/^[0-9a-f]{40}$/);
    // The parsed tree names the callers by job; the text read catches a definition at any
    // indent (a job-level or step-level override of the pin would sit deeper than two spaces).
    const text = readFileSync(WORKFLOW_PATH, "utf8");
    expect(Object.keys(doc.env ?? {})).toEqual(["QUEST_SOURCE_REF"]);
    expect([...text.matchAll(/QUEST_SOURCE_REF\s*:/g)]).toHaveLength(1);
    const callers = Object.entries(doc.jobs).flatMap(([id, job]) =>
      (job.steps ?? [])
        .filter((step) => step.uses === "./.github/actions/setup-quest")
        .map((step) => ({ id, job, step })),
    );
    // Exactly the three quest-consuming jobs call it, once each, and each passes the pin.
    expect(callers.map((c) => c.id).sort()).toEqual(["build", "docs-gate", "tracker"]);
    for (const { job, step } of callers) {
      expect(step.with?.["source-ref"]).toBe("${{ env.QUEST_SOURCE_REF }}");
      expect(job.env?.QUEST_SOURCE_REF).toBeUndefined();
      expect(step.env?.QUEST_SOURCE_REF).toBeUndefined();
    }
    // release.yml carries its OWN single pin for the release-gate probe (LCLI-784, asserted in
    // test/release-workflow.test.ts); a dispatch runs that file from its own tree, so the two
    // files cannot share one value and are not required to name the same commit.
    const release = readFileSync(join(WORKFLOWS_DIR, "release.yml"), "utf8");
    expect([...release.matchAll(/QUEST_SOURCE_REF\s*:/g)]).toHaveLength(1);
  });

  test("the docs gate never depends on another job, so a required context cannot go absent", () => {
    // A `needs:` would make this context SKIP when its dependency fails, and a skipped
    // context is absent rather than green — which blocks dev until an admin notices.
    // Same trap as an `if:` that evaluates false, reached through a dependency instead.
    expect(loadWorkflow().jobs["docs-gate"]?.needs).toBeUndefined();
  });
});

/**
 * LCLI-714, from the blocking finding in opum-doc's DEC-182 review of opum-ai/opum-context#620.
 *
 * `setup-quest` now runs from release.yml's probe matrix, which includes two WINDOWS runners,
 * and its source fallback refuses Windows BY DESIGN. Before a version is promoted, its exact
 * launcher is not on npm — quest stages `X-rc.N` under `release-candidate` — so the npm step must
 * be able to install the staged candidate or the probe can never go green on Windows, while the
 * promotion it waits for cannot happen until lore is staged. These execute the action's real
 * `run:` block under bash against a stub `npm`, rather than reading its text, because both of the
 * behaviours that matter are decisions the script makes at runtime.
 *
 * POSIX-ONLY, for the reason version-parity.test.ts records: the stub is an extensionless bash
 * script, and on Windows a bare-name `npm` lookup walks PATH for `npm.exe`/`npm.cmd` and cannot
 * resolve it. The decision the script makes is platform-independent — the same `shell: bash`
 * block runs on every runner — so the Windows-specific half (the fallback's refusal) is covered
 * structurally by the assertion-step test above.
 */
const describePosixSetupQuest = process.platform === "win32" ? describe.skip : describe;

describePosixSetupQuest("setup-quest installs the staged release candidate (LCLI-714)", () => {
  interface StubBehaviour {
    /** The version `npm install -g "@opum-ai/quest@<only this one>"` accepts; omit for none. */
    exactAvailable?: string;
    /** What `npm view @opum-ai/quest@release-candidate version` prints; omit to fail the read. */
    staged?: string;
    /** Whether `npm install -g "@opum-ai/quest@release-candidate"` succeeds. */
    stagedInstallable?: boolean;
    /** What `npm view @opum-ai/quest version` (the newest published) prints; omit to fail the read. */
    published?: string;
    /** Whether `npm install -g "@opum-ai/quest@<published>"` succeeds. */
    publishedInstallable?: boolean;
    /** The version the published install spec resolves to when `published` carries extra lines. */
    publishedInstallableVersion?: string;
    /** Fail the FIRST install call only (a transient npm failure), then behave normally. */
    exactTransientFail?: boolean;
    /** The RUNNER_OS the step sees; defaults to Linux (the ci.yml legs and the probe's ubuntu arm). */
    runnerOs?: string;
    /** The source-ref input; defaults to a SHA. Pass "" for a caller with no source build. */
    sourceRef?: string;
    /** Fail every `@opum-ai/tasks` install, as if that package were not published. */
    tasksMissing?: boolean;
  }

  interface Outcome {
    status: number | null;
    method: string;
    /** The substituted version the npm step recorded ("" unless method is npm-substituted). */
    substituted: string;
    installs: string[];
    log: string;
  }

  /** The npm step's script. Its inputs arrive through env: (DEC-240 item 4), set by runNpmStep. */
  function npmStepScript(): string {
    const action = yaml.load(readFileSync(SETUP_QUEST_PATH, "utf8"), { schema: yaml.JSON_SCHEMA }) as {
      runs: { steps: Array<{ id?: string; run?: string }> };
    };
    const run = action.runs.steps.find((step) => step.id === "npm")?.run;
    if (run === undefined) throw new Error("setup-quest's npm step has no run block");
    return run;
  }

  function runNpmStep(declared: string, behaviour: StubBehaviour): Outcome {
    const dir = mkdtempSync(join(tmpdir(), "lore-setup-quest-"));
    try {
      const bin = join(dir, "bin");
      mkdirSync(bin);
      const logPath = join(dir, "npm.log");
      const outputPath = join(dir, "github-output");
      writeFileSync(outputPath, "");
      // `install -g <spec>` is argv[1..3]; `view <spec> version` is argv[1..3] too.
      writeFileSync(
        join(bin, "npm"),
        [
          "#!/usr/bin/env bash",
          'printf "%s\\n" "$*" >> "$NPM_LOG"',
          'if [ "$1" = "install" ]; then',
          '  count="$(cat "$NPM_INSTALL_COUNT" 2>/dev/null || echo 0)"',
          "  count=$((count + 1))",
          '  echo "$count" > "$NPM_INSTALL_COUNT"',
          '  if [ "$EXACT_TRANSIENT_FAIL" = "1" ] && [ "$count" = "1" ]; then echo "npm error network timeout" >&2; exit 1; fi',
          // The spec is the LAST argument: `install -g --ignore-scripts <spec>` (DEC-240 item 1).
          '  last="${!#}"',
          '  if [ "$TASKS_MISSING" != "1" ]; then',
          '    if [ -n "$EXACT_AVAILABLE" ] && [ "$last" = "@opum-ai/tasks@$EXACT_AVAILABLE" ]; then exit 0; fi',
          '    if [ "$STAGED_INSTALLABLE" = "1" ] && [ "$last" = "@opum-ai/tasks@$STAGED" ]; then exit 0; fi',
          "  fi",
          '  if [ -n "$EXACT_AVAILABLE" ] && [ "$last" = "@opum-ai/quest@$EXACT_AVAILABLE" ]; then exit 0; fi',
          '  if [ "$STAGED_INSTALLABLE" = "1" ] && [ "$last" = "@opum-ai/quest@$STAGED" ]; then exit 0; fi',
          '  if [ "$PUBLISHED_INSTALLABLE" = "1" ] && [ "$last" = "@opum-ai/quest@$PUBLISHED_INSTALLABLE_VERSION" ]; then exit 0; fi',
          '  echo "npm error code E404 no such version" >&2',
          "  exit 1",
          "fi",
          'if [ "$1" = "view" ]; then',
          '  case "$*" in',
          '    *"@release-candidate version")',
          '      if [ -n "$STAGED" ]; then printf "%s\\n" "$STAGED"; exit 0; fi',
          '      echo "npm error code E404 no such dist-tag" >&2',
          "      exit 1",
          "      ;;",
          '    *"@opum-ai/quest version")',
          '      if [ -n "$PUBLISHED" ]; then printf "%s\\n" "$PUBLISHED"; exit 0; fi',
          '      echo "npm error code E404 no such package" >&2',
          "      exit 1",
          "      ;;",
          "  esac",
          '  echo "npm error code E404 no such field" >&2',
          "  exit 1",
          "fi",
          "exit 1",
          "",
        ].join("\n"),
        { mode: 0o755 },
      );

      const result = spawnSync("bash", ["-c", npmStepScript()], {
        encoding: "utf8",
        env: {
          ...process.env,
          VERSION: declared,
          SOURCE_REF: behaviour.sourceRef ?? "0123456789abcdef0123456789abcdef01234567",
          PATH: `${bin}:${process.env.PATH ?? ""}`,
          GITHUB_OUTPUT: outputPath,
          NPM_LOG: logPath,
          EXACT_AVAILABLE: behaviour.exactAvailable ?? "",
          STAGED: behaviour.staged ?? "",
          STAGED_INSTALLABLE: behaviour.stagedInstallable === true ? "1" : "",
          PUBLISHED: behaviour.published ?? "",
          PUBLISHED_INSTALLABLE: behaviour.publishedInstallable === true ? "1" : "",
          PUBLISHED_INSTALLABLE_VERSION: behaviour.publishedInstallableVersion ?? behaviour.published ?? "",
          EXACT_TRANSIENT_FAIL: behaviour.exactTransientFail ? "1" : "",
          NPM_INSTALL_COUNT: join(dir, "install-count"),
          TASKS_MISSING: behaviour.tasksMissing ? "1" : "",
          RUNNER_OS: behaviour.runnerOs ?? "Linux",
          RUNNER_TEMP: dir,
        },
      });
      const log = readFileSync(logPath, "utf8");
      const output = readFileSync(outputPath, "utf8");
      const field = (name: string) =>
        output
          .split("\n")
          .find((line) => line.startsWith(`${name}=`))
          ?.slice(name.length + 1) ?? "";
      return {
        status: result.status,
        method: field("method"),
        substituted: field("substituted"),
        installs: log
          .split("\n")
          .filter((line) => line.startsWith("install "))
          .map((line) => line.slice("install -g --ignore-scripts ".length)),
        log: `${result.stdout ?? ""}${result.stderr ?? ""}`,
      };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  test("the exact declared version still wins when npm has it", () => {
    const outcome = runNpmStep("0.14.1", { exactAvailable: "0.14.1" });
    expect(outcome.method).toBe("npm");
    expect(outcome.substituted).toBe("");
    expect(outcome.installs).toEqual(["@opum-ai/quest@0.14.1", "@opum-ai/tasks@0.14.1"]);
    expect(outcome.log).not.toContain("newest published");
  });

  test("an npm path that cannot install the matching @opum-ai/tasks fails the step (OCTX-958)", () => {
    for (const behaviour of [{ exactAvailable: "0.14.1" }, { staged: "0.14.1-rc.1", stagedInstallable: true }]) {
      const outcome = runNpmStep("0.14.1", { ...behaviour, tasksMissing: true });
      expect(outcome.status).toBe(1);
      expect(outcome.method).toBe("");
      expect(outcome.log).toContain("could not install @opum-ai/tasks@0.14.1");
    }
  });

  test("a declared version with only its rc staged installs the staged launcher", () => {
    // The release window this exists for: quest has staged 0.14.1-rc.1 and published no 0.14.1.
    // The install names the EXACT version the tag read returned, never the tag itself: naming
    // the tag twice would resolve it twice, and it can move between the read and the install
    // (opum-doc, DEC-182 delta on #620).
    const outcome = runNpmStep("0.14.1", { staged: "0.14.1-rc.1", stagedInstallable: true });
    expect(outcome.method).toBe("npm");
    expect(outcome.installs).toEqual([
      "@opum-ai/quest@0.14.1",
      "@opum-ai/quest@0.14.1-rc.1",
      "@opum-ai/tasks@0.14.1-rc.1",
    ]);
    expect(outcome.installs).not.toContain("@opum-ai/quest@release-candidate");
  });

  test("an rc of a DIFFERENT base is refused, and the job falls back to the source build", () => {
    // The anti-float half: a release-candidate left over from the previous release names a
    // different base, so installing it would run the gates against the wrong peer.
    const outcome = runNpmStep("0.14.1", { staged: "0.13.0-rc.1", stagedInstallable: true });
    expect(outcome.method).toBe("source");
    expect(outcome.installs).toEqual(["@opum-ai/quest@0.14.1"]);
    expect(outcome.installs).not.toContain("@opum-ai/quest@0.13.0-rc.1");
  });

  test("an unreadable release-candidate falls back to the source build and says what it read", () => {
    const outcome = runNpmStep("0.14.1", {});
    expect(outcome.method).toBe("source");
    // The read is reported, including its stderr: silence is what routes the job to the
    // source build, so a failed read must not be indistinguishable from an absent candidate.
    expect(outcome.log).toContain("npm view @opum-ai/quest@release-candidate version => '<none>'");
    expect(outcome.log).toContain("E404");
  });

  // -------------------------------------------------------------------------
  // DEC-317 (a36)(3) / OCTX-773, narrowed by DEC-317 (a43): the newest PUBLISHED quest
  // substitution, ON WINDOWS ONLY.
  //
  // When the declared version is on neither npm nor a matching staged candidate AND the runner
  // is Windows (the source build cannot run there), setup-quest installs the newest published
  // quest (an exact X.Y.Z `latest`) and logs the substitution. Every other runner — with or
  // without a source-ref — never substitutes: the Linux callers keep the exact declared version
  // from the source build (lore's pair lock, LCLI-650), and a no-source-ref caller fails early.
  // -------------------------------------------------------------------------

  test("both arms: the declared version present on npm installs exactly and substitutes nothing", () => {
    const outcome = runNpmStep("1.0.0", {
      exactAvailable: "1.0.0",
      published: "0.15.1",
      publishedInstallable: true,
    });
    expect(outcome.method).toBe("npm");
    expect(outcome.substituted).toBe("");
    expect(outcome.installs).toEqual(["@opum-ai/quest@1.0.0", "@opum-ai/tasks@1.0.0"]);
    expect(outcome.log).not.toContain("newest published");
  });

  test("both arms: on Windows, an absent declared version with no matching rc installs the newest PUBLISHED quest and logs the substitution", () => {
    const outcome = runNpmStep("1.0.0", {
      runnerOs: "Windows",
      // A release-candidate left over from the previous release names another base.
      staged: "0.15.1-rc.1",
      stagedInstallable: true,
      published: "0.15.1",
      publishedInstallable: true,
    });
    expect(outcome.method).toBe("npm-substituted");
    expect(outcome.substituted).toBe("0.15.1");
    expect(outcome.installs).toEqual(["@opum-ai/quest@1.0.0", "@opum-ai/quest@0.15.1"]);
    expect(outcome.log).toContain("npm view @opum-ai/quest version => '0.15.1'");
    expect(outcome.log).toContain("newest published quest 0.15.1");
    expect(outcome.log).toContain("DEC-317 (a36)(3)");
    expect(outcome.log).toContain("managed CLAUDE.md block is untouched");
    expect(outcome.installs).not.toContain("@opum-ai/quest@0.15.1-rc.1");
  });

  test("on Linux with no source-ref, an absent declared version does NOT substitute (DEC-317 (a43)) and falls through to the source step", () => {
    const outcome = runNpmStep("1.0.0", {
      sourceRef: "",
      published: "0.15.1",
      publishedInstallable: true,
    });
    expect(outcome.method).toBe("source");
    expect(outcome.substituted).toBe("");
    expect(outcome.installs).toEqual(["@opum-ai/quest@1.0.0"]);
    expect(outcome.log).not.toContain("newest published quest");
  });

  test("on Windows with an empty source-ref, the newest-published substitution still runs (a43 narrowed the gate; it does not gate on source-ref)", () => {
    const outcome = runNpmStep("1.0.0", {
      runnerOs: "Windows",
      sourceRef: "",
      published: "0.15.1",
      publishedInstallable: true,
    });
    expect(outcome.method).toBe("npm-substituted");
    expect(outcome.substituted).toBe("0.15.1");
    expect(outcome.installs).toEqual(["@opum-ai/quest@1.0.0", "@opum-ai/quest@0.15.1"]);
  });

  test("the latest != VERSION guard: on Windows, latest equal to the declared version is not substituted", () => {
    // The exact install fails transiently, then npm latest is the declared version itself: the
    // substitution guard must not reinstall it as a "substitution" (Opus N5(a) safe edge).
    const outcome = runNpmStep("1.0.0", {
      runnerOs: "Windows",
      sourceRef: "",
      published: "1.0.0",
      publishedInstallable: true,
      exactTransientFail: true,
    });
    expect(outcome.method).toBe("source");
    expect(outcome.substituted).toBe("");
    expect(outcome.installs).toEqual(["@opum-ai/quest@1.0.0"]);
    expect(outcome.log).not.toContain("newest published quest");
  });

  test("a prerelease latest is NOT substituted (exact X.Y.Z only) and falls through fail closed", () => {
    const outcome = runNpmStep("1.0.0", {
      runnerOs: "Windows",
      published: "1.0.0-rc.1",
      publishedInstallable: true,
    });
    expect(outcome.method).toBe("source");
    expect(outcome.substituted).toBe("");
    expect(outcome.installs).toEqual(["@opum-ai/quest@1.0.0"]);
    expect(outcome.log).toContain("npm view @opum-ai/quest version => '<none>'");
  });

  test("the newest-published read takes the first version line (head) and tolerates an npm warning line", () => {
    const warning = runNpmStep("1.0.0", {
      runnerOs: "Windows",
      published: "npm warn something\n0.15.1",
      publishedInstallable: true,
      publishedInstallableVersion: "0.15.1",
    });
    expect(warning.method).toBe("npm-substituted");
    expect(warning.substituted).toBe("0.15.1");

    const multi = runNpmStep("1.0.0", {
      runnerOs: "Windows",
      published: "0.15.1\n0.14.0",
      publishedInstallable: true,
      publishedInstallableVersion: "0.15.1",
    });
    expect(multi.method).toBe("npm-substituted");
    expect(multi.substituted).toBe("0.15.1");
  });

  test("on Linux with a source-ref, the source build is preferred over the newest-published substitution", () => {
    // The pair-lock protection: docs-gate, compile smoke and tracker run lore 1.0.0, which
    // refuses any quest other than 1.0.0 (quest.version-pair-mismatch). They must keep
    // getting the declared version from the source build, never a substituted 0.15.1.
    const outcome = runNpmStep("1.0.0", {
      published: "0.15.1",
      publishedInstallable: true,
    });
    expect(outcome.method).toBe("source");
    expect(outcome.substituted).toBe("");
    expect(outcome.installs).toEqual(["@opum-ai/quest@1.0.0"]);
    expect(outcome.log).not.toContain("newest published quest");
  });

  test("a matching staged release candidate still wins over the newest-published substitution on Windows", () => {
    const outcome = runNpmStep("1.0.0", {
      runnerOs: "Windows",
      staged: "1.0.0-rc.1",
      stagedInstallable: true,
      published: "0.15.1",
      publishedInstallable: true,
    });
    expect(outcome.method).toBe("npm");
    expect(outcome.substituted).toBe("");
    expect(outcome.installs).toEqual([
      "@opum-ai/quest@1.0.0",
      "@opum-ai/quest@1.0.0-rc.1",
      "@opum-ai/tasks@1.0.0-rc.1",
    ]);
    expect(outcome.log).not.toContain("newest published quest");
  });

  test("an unreadable or uninstallable newest published quest falls through to the source step, fail closed", () => {
    const unreadable = runNpmStep("1.0.0", { runnerOs: "Windows" });
    expect(unreadable.method).toBe("source");
    expect(unreadable.substituted).toBe("");
    expect(unreadable.log).toContain("npm view @opum-ai/quest version => '<none>'");
    expect(unreadable.log).toContain("E404");
    expect(unreadable.installs).toEqual(["@opum-ai/quest@1.0.0"]);

    const uninstallable = runNpmStep("1.0.0", {
      runnerOs: "Windows",
      published: "0.15.1",
      publishedInstallable: false,
    });
    expect(uninstallable.method).toBe("source");
    expect(uninstallable.substituted).toBe("");
    expect(uninstallable.installs).toEqual(["@opum-ai/quest@1.0.0", "@opum-ai/quest@0.15.1"]);

    const notAVersion = runNpmStep("1.0.0", {
      runnerOs: "Windows",
      published: "not-a-version",
      publishedInstallable: true,
    });
    expect(notAVersion.method).toBe("source");
    expect(notAVersion.substituted).toBe("");
    expect(notAVersion.log).toContain("npm view @opum-ai/quest version => '<none>'");
  });

  // The assertion step, executed as bash against a stub `quest` that reports a version.
  function runAssertionStep(
    declared: string,
    behaviour: { reported: string; method: string; substituted?: string; tasksReported?: string },
  ): { status: number | null; out: string } {
    const action = yaml.load(readFileSync(SETUP_QUEST_PATH, "utf8"), { schema: yaml.JSON_SCHEMA }) as {
      runs: { steps: Array<{ run?: string }> };
    };
    const run = action.runs.steps[3]?.run;
    if (run === undefined) throw new Error("setup-quest's assertion step has no run block");
    const dir = mkdtempSync(join(tmpdir(), "lore-setup-quest-assert-"));
    try {
      const bin = join(dir, "bin");
      mkdirSync(bin);
      writeFileSync(join(bin, "quest"), "#!/usr/bin/env bash\nprintf '%s\\n' \"$REPORTED\"\n", { mode: 0o755 });
      // An empty TASKS_REPORTED stands for an `opum-tasks` that cannot run.
      writeFileSync(
        join(bin, "opum-tasks"),
        '#!/usr/bin/env bash\n[ -n "$TASKS_REPORTED" ] || exit 127\nprintf \'%s\\n\' "$TASKS_REPORTED"\n',
        { mode: 0o755 },
      );
      const result = spawnSync("bash", ["-c", run], {
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: `${bin}:${process.env.PATH ?? ""}`,
          METHOD: behaviour.method,
          DECLARED: declared,
          SUBSTITUTED: behaviour.substituted ?? "",
          REPORTED: behaviour.reported,
          TASKS_REPORTED: behaviour.tasksReported ?? behaviour.reported,
        },
      });
      return { status: result.status, out: `${result.stdout ?? ""}${result.stderr ?? ""}` };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  test("the assertion accepts the declared version on the exact npm path and refuses a mismatch", () => {
    const ok = runAssertionStep("1.0.0", { reported: "1.0.0", method: "npm" });
    expect(ok.status).toBe(0);
    expect(ok.out).toContain("quest --version => 1.0.0");
    expect(ok.out).not.toContain("newest published quest");

    const bad = runAssertionStep("1.0.0", { reported: "0.15.1", method: "npm" });
    expect(bad.status).toBe(1);
    expect(bad.out).toContain("::error::the quest installed by method 'npm' reports '0.15.1'");
  });

  test("the assertion checks opum-tasks on the npm and source paths, and not on the substitution (OCTX-958)", () => {
    for (const method of ["npm", "source"]) {
      const ok = runAssertionStep("1.0.0", { reported: "1.0.0", method });
      expect(ok.status).toBe(0);
      expect(ok.out).toContain("opum-tasks --version => 1.0.0");

      const wrong = runAssertionStep("1.0.0", { reported: "1.0.0", tasksReported: "0.15.1", method });
      expect(wrong.status).toBe(1);
      expect(wrong.out).toContain(`opum-tasks installed by method '${method}' reports '0.15.1'`);

      const broken = runAssertionStep("1.0.0", { reported: "1.0.0", tasksReported: "", method });
      expect(broken.status).toBe(1);
      expect(broken.out).toContain("`opum-tasks --version` failed");
    }
    const substituted = runAssertionStep("1.0.0", {
      reported: "0.15.1",
      tasksReported: "",
      method: "npm-substituted",
      substituted: "0.15.1",
    });
    expect(substituted.status).toBe(0);
  });

  test("the assertion accepts the recorded newest-published substitution and logs it", () => {
    const ok = runAssertionStep("1.0.0", {
      reported: "0.15.1",
      method: "npm-substituted",
      substituted: "0.15.1",
    });
    expect(ok.status).toBe(0);
    expect(ok.out).toContain("newest published quest 0.15.1 instead");
    expect(ok.out).toContain("DEC-317 (a36)(3)");
    expect(ok.out).toContain("managed CLAUDE.md block is untouched");
    expect(ok.out).toContain("quest --version => 0.15.1");
  });

  test("the assertion refuses a substituted install that does not report the recorded substitution, or a missing record", () => {
    const wrongBinary = runAssertionStep("1.0.0", {
      reported: "0.15.0",
      method: "npm-substituted",
      substituted: "0.15.1",
    });
    expect(wrongBinary.status).toBe(1);
    expect(wrongBinary.out).toContain("reports '0.15.0'");

    const noRecord = runAssertionStep("1.0.0", {
      reported: "0.15.1",
      method: "npm-substituted",
      substituted: "",
    });
    expect(noRecord.status).toBe(1);
    expect(noRecord.out).toContain("wrote no substituted version");
  });

  test("a non-substituted method carrying SUBSTITUTED set is still held to the declared version", () => {
    // The substitution is accepted ONLY for METHOD=npm-substituted: a stray substituted record
    // beside method=npm or method=source must not relax the declared-version check.
    for (const method of ["npm", "source"]) {
      const r = runAssertionStep("1.0.0", { reported: "0.15.1", method, substituted: "0.15.1" });
      expect(r.status).toBe(1);
      expect(r.out).toContain(`reports '0.15.1'`);
      expect(r.out).toContain("expected version is '1.0.0'");
    }
  });

  // OCTX-958: the source build must provide the real `opum-tasks` command from the
  // checkout's package.json `bin` map, not a second name linked to the `quest` shim.
  function sourceStepScript(): string {
    const action = yaml.load(readFileSync(SETUP_QUEST_PATH, "utf8"), { schema: yaml.JSON_SCHEMA }) as {
      runs: { steps: Array<{ if?: string; run?: string }> };
    };
    const run = action.runs.steps.find(
      (step) => step.if === "steps.npm.outputs.method == 'source'" && typeof step.run === "string",
    )?.run;
    if (run === undefined) throw new Error("setup-quest's source build step has no run block");
    return run;
  }

  function runSourceStep(
    packageJson: string,
    targetInCommit = "bin/opum-tasks.cjs",
  ): {
    status: number | null;
    out: string;
    shims: Record<string, string>;
    /** What running the written `opum-tasks` shim printed ("" when none was written). */
    ran: string;
    githubPath: string;
  } {
    const dir = mkdtempSync(join(tmpdir(), "lore-setup-quest-source-"));
    try {
      const bin = join(dir, "stubs");
      mkdirSync(bin);
      const fixture = join(dir, "package.json");
      writeFileSync(fixture, packageJson);
      const githubPath = join(dir, "github-path");
      writeFileSync(githubPath, "");
      writeFileSync(
        join(bin, "git"),
        [
          "#!/usr/bin/env bash",
          'if [ "$1" = "clone" ]; then',
          '  last="${!#}"',
          '  mkdir -p "$last/src/cli" "$last/bin"',
          '  cp "$FIXTURE_PACKAGE_JSON" "$last/package.json"',
          "  printf '%s\\n' 'console.log(`source-main ${process.argv.slice(2).join(\" \")}`)' > \"$last/src/cli/main.ts\"",
          "  printf '%s\\n' 'process.exit(9)' > \"$last/bin/opum-tasks.cjs\"",
          "fi",
          // `git -C <dest> cat-file -e <ref>:<path>` succeeds only for the one committed target.
          'last="${!#}"',
          'if [ "$3" = "cat-file" ] && [[ "$last" == *:* ]]; then',
          '  [ "$last" = "$QUEST_SOURCE_REF:$TARGET_IN_COMMIT" ]; exit $?',
          "fi",
          "exit 0",
          "",
        ].join("\n"),
        { mode: 0o755 },
      );
      // `bun install` is a no-op; every other bun call (the `bun -e` bin-map read)
      // goes to the real bun running this test.
      writeFileSync(
        join(bin, "bun"),
        [
          "#!/usr/bin/env bash",
          'if [ "$1" = "install" ]; then exit 0; fi',
          `exec ${JSON.stringify(process.execPath)} "$@"`,
          "",
        ].join("\n"),
        { mode: 0o755 },
      );
      const result = spawnSync("bash", ["-c", sourceStepScript()], {
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: `${bin}:${process.env.PATH ?? ""}`,
          QUEST_SOURCE_REF: "0123456789abcdef0123456789abcdef01234567",
          DECLARED: "1.0.0",
          RUNNER_OS: "Linux",
          RUNNER_TEMP: dir,
          GITHUB_PATH: githubPath,
          FIXTURE_PACKAGE_JSON: fixture,
          TARGET_IN_COMMIT: targetInCommit,
        },
      });
      const shimDir = join(dir, "quest-bin");
      const shims: Record<string, string> = {};
      if (existsSync(shimDir)) {
        for (const name of readdirSync(shimDir)) {
          shims[name] = readFileSync(join(shimDir, name), "utf8");
        }
      }
      const ran =
        shims["opum-tasks"] === undefined
          ? ""
          : (spawnSync(join(shimDir, "opum-tasks"), ["--version"], {
              encoding: "utf8",
              env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ""}` },
            }).stdout ?? "");
      return {
        status: result.status,
        out: `${result.stdout ?? ""}${result.stderr ?? ""}`,
        shims,
        ran,
        githubPath: readFileSync(githubPath, "utf8"),
      };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  /** The `bin` map of the pinned opum-tasks package.json. */
  const PINNED_SHAPE = (entry: string) =>
    JSON.stringify({ name: "@opum-ai/tasks", version: "1.0.0", bin: { "opum-tasks": entry } });

  test("the source build provides an opum-tasks that runs the source entry, and says the launcher was not run", () => {
    const outcome = runSourceStep(PINNED_SHAPE("./bin/opum-tasks.cjs"));
    expect(outcome.status).toBe(0);
    expect(Object.keys(outcome.shims).sort()).toEqual(["opum-tasks", "quest"]);
    expect(outcome.ran).toBe("source-main --version\n");
    expect(outcome.out).toContain("'./bin/opum-tasks.cjs' exists in that commit but was NOT run");
    expect(outcome.githubPath.trim().endsWith("quest-bin")).toBe(true);
  });

  test("the source build refuses a declared opum-tasks target that the pinned commit does not hold", () => {
    const outcome = runSourceStep(PINNED_SHAPE("./bin/opum-tasks.cjs"), "bin/other.cjs");
    expect(outcome.status).toBe(1);
    expect(outcome.out).toContain("does not exist in the pinned commit");
    expect(outcome.shims["opum-tasks"]).toBeUndefined();
  });

  test("the source build refuses a bin value that is not a plain relative path", () => {
    for (const entry of ["bin/$(id).cjs", "bin/`id`.cjs", 'bin/".cjs', "/bin/x.cjs", "../x.cjs"]) {
      // The target "exists", so only the path check can refuse it.
      const outcome = runSourceStep(PINNED_SHAPE(entry), entry);
      expect(outcome.status).toBe(1);
      expect(outcome.out).toContain("not a plain relative path");
      expect(outcome.shims["opum-tasks"]).toBeUndefined();
    }
  });

  test("the source build refuses when the checkout's bin map does not declare opum-tasks", () => {
    for (const packageJson of [
      JSON.stringify({ name: "@opum-ai/tasks", version: "1.0.0", bin: { quest: "src/cli/main.ts" } }),
      JSON.stringify({ name: "@opum-ai/tasks", version: "1.0.0", bin: "src/cli/main.ts" }),
      JSON.stringify({ name: "@opum-ai/tasks", version: "1.0.0" }),
    ]) {
      const outcome = runSourceStep(packageJson);
      expect(outcome.status).toBe(1);
      expect(outcome.out).toContain("does not declare `opum-tasks` in its package.json bin map");
      expect(outcome.shims["opum-tasks"]).toBeUndefined();
    }
  });
});

const describePosixQuickstart = process.platform === "win32" ? describe.skip : describe;
describePosixQuickstart("README quickstart script (OCTX-958)", () => {
  test("stops with an install instruction when only quest is on PATH", () => {
    const scriptPath = join(import.meta.dir, "..", "scripts", "readme-quickstart.sh");
    const dir = mkdtempSync(join(tmpdir(), "octx958-quickstart-"));
    try {
      writeFileSync(join(dir, "opum-context"), "#!/usr/bin/env bash\nexit 0\n", { mode: 0o755 });
      writeFileSync(join(dir, "quest"), "#!/usr/bin/env bash\nexit 0\n", { mode: 0o755 });
      const result = spawnSync("bash", [scriptPath, join(dir, "opum-context")], {
        encoding: "utf8",
        env: { ...process.env, PATH: `${dir}:/usr/bin:/bin` },
      });
      expect(result.status).toBe(2);
      expect(result.stderr).toContain("opum-tasks is not on PATH");
      expect(result.stderr).toContain("only quest");
      expect(result.stderr).toContain(`npm install -g @opum-ai/tasks@${VERSION}`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("tracker and docs reads stay out of the workflow-command parser (LCLI-661)", () => {
  // The defect, measured 2026-09-30 on this repository: the tracker job ran
  // `quest task list --json` bare, the runner parses a step's stdout as workflow commands,
  // and a record quoting a CI log line — "##[error]Process completed with exit code 1."
  // lives in .quest/completed/LCLI-507.json — forged a real failure annotation on the job
  // while it was green (check-run 110060733763). The read is now redirected and counted,
  // and the sibling quest/lore steps in these two jobs run through
  // scripts/ci-quiet-gate.sh, which replays captured output inside ::stop-commands:: markers.

  function stepRun(jobId: string, stepName: string): string {
    return loadWorkflow().jobs[jobId]?.steps?.find((step) => step.name === stepName)?.run ?? "";
  }

  test("the tracker read is redirected to a file, not streamed", () => {
    const run = stepRun("tracker", "Tracker reads cleanly");
    expect(run).toContain('quest task list --json >"${out}"');
    // The old shape — the command standing alone as the whole step — is the defect itself.
    expect(run).not.toMatch(/^\s*quest task list --json\s*$/m);
  });

  test("the tracker read reports how much it read and fails on zero", () => {
    const run = stepRun("tracker", "Tracker reads cleanly");
    expect(run).toContain("jq -er");
    expect(run).toContain('"${count}" -eq 0');
    expect(run).toContain("read ${count} task record(s)");
  });

  test("a failed tracker read replays the tracker's own error text inside stop-commands", () => {
    const run = stepRun("tracker", "Tracker reads cleanly");
    expect(run).toContain("::stop-commands::");
    expect(run).toContain('exit "${status}"');
  });

  test("every quest/lore step in every workflow is guarded or explicitly redirected", () => {
    // A tripwire over every job of every workflow, not just the two jobs this change
    // touched: a future bare `quest`/`lore` read anywhere reintroduces the forgery. It is a
    // tripwire and not a proof — `env FOO=1 quest …` or an `if quest …` would evade it —
    // which is why the behavioural tests below and review carry the real weight.
    const runsQuestOrLore = /(^|&&|;|\|)\s*(quest|lore|bunx lore|bun run lore)\b/;
    const offenders: string[] = [];
    for (const file of ["ci.yml", "main-fast-forward-guard.yml", "release.yml"]) {
      const workflow = loadWorkflow(join(WORKFLOWS_DIR, file));
      for (const [jobId, job] of Object.entries(workflow.jobs ?? {})) {
        for (const step of job?.steps ?? []) {
          const unguarded = (step.run ?? "")
            .split("\n")
            .map((line) => line.trim())
            .filter((line) => runsQuestOrLore.test(line))
            // The guard invocation itself is the sanctioned wrapper.
            .filter((line) => !line.startsWith("scripts/ci-quiet-gate.sh "))
            // The tracker read is the one deliberate exception, and only as the WHOLE line:
            // matching the command as a substring would discard the rest of a line carrying
            // a second, bare command behind the redirect (review F4, measured).
            .filter(
              (line) => !/^quest task list --json >"\$\{out\}" 2>"\$\{out\}\.stderr" \|\| status=\$\?$/.test(line),
            );
          if (unguarded.length > 0) {
            offenders.push(`${file}/${jobId}/${step.name}: ${unguarded.join("; ")}`);
          }
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  test("the sibling steps run through scripts/ci-quiet-gate.sh", () => {
    expect(stepRun("tracker", "Managed instructions are current")).toBe(
      "scripts/ci-quiet-gate.sh quest agents --check --require-installed --target claude",
    );
    expect(stepRun("docs-gate", "lore agents --check (bridge currency)")).toBe(
      "scripts/ci-quiet-gate.sh bun run lore agents --check",
    );
  });
});

describe("scripts/ci-quiet-gate.sh (LCLI-661)", () => {
  const SCRIPT = join(import.meta.dir, "..", "scripts", "ci-quiet-gate.sh");

  test("replays forged workflow commands between stop markers, and keeps the child's exit status", () => {
    const result = spawnSync(
      "bash",
      [
        SCRIPT,
        "bash",
        "-c",
        'echo "##[error]forged annotation"; echo "::warning::forged too"; echo to-stderr >&2; exit 3',
      ],
      { encoding: "utf8" },
    );
    expect(result.status).toBe(3);
    const token = result.stdout.match(/::stop-commands::([0-9a-f]{32})/)?.[1];
    expect(token).toBeDefined();
    const open = result.stdout.indexOf(`::stop-commands::${token}`);
    const close = result.stdout.indexOf(`::${token}::`);
    expect(close).toBeGreaterThan(open);
    for (const forged of ["##[error]forged annotation", "::warning::forged too", "to-stderr"]) {
      const at = result.stdout.indexOf(forged);
      expect(at).toBeGreaterThan(open);
      expect(at).toBeLessThan(close);
    }
    // The guard's own failure line is outside the block and is its own text, not the child's.
    expect(result.stdout).toContain("::error::bash exited 3");
  });

  test("a clean run keeps status 0, keeps the output inside the markers, and raises no error annotation", () => {
    const result = spawnSync("bash", [SCRIPT, "bash", "-c", "echo all-clear"], { encoding: "utf8" });
    expect(result.status).toBe(0);
    const token = result.stdout.match(/::stop-commands::([0-9a-f]{32})/)?.[1];
    expect(token).toBeDefined();
    const open = result.stdout.indexOf(`::stop-commands::${token}`);
    const close = result.stdout.indexOf(`::${token}::`);
    const at = result.stdout.indexOf("all-clear");
    expect(at).toBeGreaterThan(open);
    expect(at).toBeLessThan(close);
    // A guard that raised a failure annotation on a clean run would be this change's own
    // defect class wearing the guard's name (review F5: measured, unpinned before this).
    expect(result.stdout).not.toContain("::error::");
  });

  test("a child whose output does not end in a newline still leaves the resume marker on its own line", () => {
    // Review F2, measured byte-level: with a bare `cat`, a stream not ending in a newline
    // glues to the marker (`no-trailing-newline::<token>::`), the runner never sees the
    // resume command, and the stop block stays open for the rest of the step — swallowing
    // any later annotation the step raises.
    const result = spawnSync("bash", [SCRIPT, "bash", "-c", 'printf "no-trailing-newline"'], { encoding: "utf8" });
    expect(result.status).toBe(0);
    const token = result.stdout.match(/::stop-commands::([0-9a-f]{32})/)?.[1];
    expect(token).toBeDefined();
    expect(result.stdout.split("\n")).toContain(`::${token}::`);
  });

  test("two runs use different resume tokens", () => {
    const a = spawnSync("bash", [SCRIPT, "true"], { encoding: "utf8" });
    const b = spawnSync("bash", [SCRIPT, "true"], { encoding: "utf8" });
    const tokenOf = (stdout: string) => stdout.match(/::stop-commands::([0-9a-f]{32})/)?.[1];
    expect(tokenOf(a.stdout)).toBeDefined();
    expect(tokenOf(a.stdout)).not.toBe(tokenOf(b.stdout));
  });

  test("is a usage error when handed no command", () => {
    const result = spawnSync("bash", [SCRIPT], { encoding: "utf8" });
    expect(result.status).toBe(2);
  });
});

describe("scripts a workflow invokes by path are committed executable (LCLI-661 review F1)", () => {
  // The guard was committed 100644 while every routed step invoked it by path, so CI failed
  // with "Permission denied" (exit 126) in three required contexts — while every local gate
  // stayed green, because the tests spawn `bash <script>` (which needs no exec bit) and
  // shellcheck, biome and tsc all read text. The bit is read from the GIT INDEX, not the
  // working file: the working file's mode is not what a fresh checkout materialises.
  function directlyInvokedScripts(): string[] {
    const found = new Set<string>();
    for (const file of ["ci.yml", "main-fast-forward-guard.yml", "release.yml"]) {
      const workflow = loadWorkflow(join(WORKFLOWS_DIR, file));
      for (const job of Object.values(workflow.jobs ?? {})) {
        for (const step of job?.steps ?? []) {
          for (const line of (step.run ?? "").split("\n")) {
            const match = line.trim().match(/^(?:\.\/)?(scripts\/[\w-]+\.sh)(?:\s|$)/);
            const script = match?.[1];
            if (script) found.add(script);
          }
        }
      }
    }
    return [...found].sort();
  }

  test("the walk finds the direct invocations it exists to check (positive control)", () => {
    // Without this, a walk that matched nothing would pass the suite and gate nothing.
    expect(directlyInvokedScripts()).toContain("scripts/ci-quiet-gate.sh");
  });

  test("each directly-invoked script is mode 100755 in the git index", () => {
    const repoRoot = join(import.meta.dir, "..");
    for (const script of directlyInvokedScripts()) {
      const result = spawnSync("git", ["ls-files", "-s", "--", script], { cwd: repoRoot, encoding: "utf8" });
      expect({ script, mode: result.stdout.trim().split(/\s+/)[0] }).toEqual({ script, mode: "100755" });
    }
  });
});

describe("ci.yml push paths-ignore keeps CLAUDE.md and README.md in scope (LCLI-602)", () => {
  /**
   * GitHub's path-filter semantics, from the "Filter pattern cheat sheet" in the workflow-syntax
   * reference: patterns match the WHOLE path from the repository root, `*` matches zero or more
   * characters but never `/`, and `**` matches zero or more of any character. The cheat sheet's
   * own examples fix the one subtle case — `docs/**\/*.md` matches `docs/README.md` and
   * `**\/README.md` matches `README.md` — so a `**` followed by `/` also matches ZERO directories.
   *
   * Only the subset this workflow's push filter uses is implemented. Anything else (`?`, `+`, `[]`,
   * a leading `!`) throws instead of guessing, so a future pattern that needs those semantics fails
   * this suite loudly rather than being scored by a matcher that does not implement it.
   */
  function githubPathPattern(pattern: string): RegExp {
    if (/[?+[\]]/.test(pattern) || pattern.startsWith("!")) {
      throw new Error(`pattern ${JSON.stringify(pattern)} uses filter syntax this matcher does not implement`);
    }
    let source = "";
    for (let i = 0; i < pattern.length; ) {
      if (pattern.startsWith("**/", i)) {
        source += "(?:.*/)?";
        i += 3;
      } else if (pattern.startsWith("**", i)) {
        source += ".*";
        i += 2;
      } else if (pattern[i] === "*") {
        source += "[^/]*";
        i += 1;
      } else {
        source += (pattern[i] as string).replace(/[.^$|(){}\\/]/g, "\\$&");
        i += 1;
      }
    }
    return new RegExp(`^${source}$`);
  }

  function ignoredBy(patterns: readonly string[], path: string): boolean {
    return patterns.some((pattern) => githubPathPattern(pattern).test(path));
  }

  function pushPathsIgnore(): string[] {
    const patterns = loadWorkflow().on.push?.["paths-ignore"];
    if (!patterns) throw new Error("ci.yml's push trigger has no paths-ignore list");
    return patterns;
  }

  // The list this task replaced, kept as the "before" half of the measurement so the suite
  // states what changed and not only what is true now.
  const BEFORE = ["**/*.md", "docs/**", "backlog/**", ".claude/**"];

  test("the matcher reproduces the cheat sheet's own documented examples (positive control)", () => {
    // Every row is taken from GitHub's cheat sheet. If the matcher disagreed with any of them,
    // the assertions below would be measuring a different glob dialect from GitHub's.
    const documented: Array<[string, string, boolean]> = [
      ["*", "README.md", true],
      ["*", "docs/README.md", false],
      ["*.js", "app.js", true],
      ["*.js", "src/app.js", false],
      ["**.js", "index.js", true],
      ["**.js", "src/js/app.js", true],
      ["docs/*", "docs/README.md", true],
      ["docs/*", "docs/mona/octocat.txt", false],
      ["docs/**", "docs/mona/octocat.txt", true],
      ["docs/**/*.md", "docs/README.md", true],
      ["docs/**/*.md", "docs/a/markdown/file.md", true],
      ["**/docs/**", "space/docs/plan/space.doc", true],
      ["**/README.md", "README.md", true],
      ["**/README.md", "js/README.md", true],
      ["**/*-post.md", "my-post.md", true],
      ["**/*-post.md", "path/their-post.md", true],
      ["**/migrate-*.sql", "db/sept/migrate-v1.sql", true],
    ];
    for (const [pattern, path, expected] of documented) {
      expect([pattern, path, githubPathPattern(pattern).test(path)]).toEqual([pattern, path, expected]);
    }
  });

  test("a push touching only CLAUDE.md or README.md is not filtered out", () => {
    const patterns = pushPathsIgnore();
    // Tracker integrity, the docs gate and compile smoke all read CLAUDE.md's declared Quest
    // version; compile smoke runs README.md's quickstart.
    expect(ignoredBy(patterns, "CLAUDE.md")).toBe(false);
    expect(ignoredBy(patterns, "README.md")).toBe(false);
    // The defect this replaces, measured with the same matcher: both used to be ignored.
    expect(ignoredBy(BEFORE, "CLAUDE.md")).toBe(true);
    expect(ignoredBy(BEFORE, "README.md")).toBe(true);
  });

  test("every other path the old filter ignored is still ignored", () => {
    const patterns = pushPathsIgnore();
    for (const path of [
      "docs/x.md",
      "docs/reference/cli-contract.md",
      "docs/assets/diagram.svg",
      "backlog/tasks/task-1.md",
      ".claude/settings.json",
      "skills/context/SKILL.md",
      "test/fixtures/nested/page.md",
      "CHANGELOG.md",
      "CODE_OF_CONDUCT.md",
      "CONTRIBUTING.md",
      "DEVELOPMENT.md",
      "ECK-ALIGNMENT.md",
      "SECURITY.md",
      "lore-spec.md",
    ]) {
      expect([path, ignoredBy(BEFORE, path)]).toEqual([path, true]);
      expect([path, ignoredBy(patterns, path)]).toEqual([path, true]);
    }
    // Code was never ignored and still is not.
    for (const path of ["src/cli.ts", "package.json", "scripts/readme-quickstart.sh", "test/ci-workflow.test.ts"]) {
      expect([path, ignoredBy(patterns, path)]).toEqual([path, false]);
    }
  });

  test("the push filter's pattern list is exactly the reviewed one", () => {
    // Pinned whole, so a widened list is a visible diff here. Root Markdown is listed by name: a
    // NEW root .md is deliberately not ignored until someone adds it, which errs toward running CI
    // rather than toward skipping it. `docs/**` stays: OPAG-444 ruled it cost control (LCLI-605).
    expect(pushPathsIgnore()).toEqual([
      "*/**/*.md",
      "CHANGELOG.md",
      "CODE_OF_CONDUCT.md",
      "CONTRIBUTING.md",
      "DEVELOPMENT.md",
      "ECK-ALIGNMENT.md",
      "SECURITY.md",
      "lore-spec.md",
      "docs/**",
      "backlog/**",
      ".claude/**",
    ]);
    expect(loadWorkflow().on.push?.branches).toEqual(["main"]);
  });

  test("the pull_request trigger stays unfiltered", () => {
    // A path-filtered PR run leaves required contexts pending forever (see ci.yml's comment).
    // Under JSON_SCHEMA a bare `pull_request:` key loads as "", not null; either way it carries
    // no filter keys, which is the property that matters.
    const trigger = loadWorkflow().on.pull_request;
    const keys = trigger !== null && typeof trigger === "object" ? Object.keys(trigger) : [];
    expect(keys.filter((key) => key.startsWith("paths") || key.startsWith("branches"))).toEqual([]);
  });
});

describe("the main fast-forward guard has its own unfiltered workflow (LCLI-605)", () => {
  // opum-doc's ADR "Keep push path filters off main-guard, release, publish and federation jobs":
  // a path filter applies to a WHOLE workflow, so a job that runs only on the push to main must
  // live where no filter can reach it. In ci.yml, a Markdown-only push to main skipped it.

  /** Every trigger's path-filter keys, across every event the workflow declares. */
  function pathFilterKeys(doc: WorkflowDoc): string[] {
    return Object.entries(doc.on).flatMap(([event, trigger]) =>
      trigger !== null && typeof trigger === "object"
        ? Object.keys(trigger)
            .filter((key) => key === "paths" || key === "paths-ignore")
            .map((key) => `${event}.${key}`)
        : [],
    );
  }

  test("the guard workflow carries no path filter and fires on push to main, and nothing else", () => {
    const guard = loadWorkflow(GUARD_WORKFLOW_PATH);
    expect(pathFilterKeys(guard)).toEqual([]);
    expect(Object.keys(guard.on)).toEqual(["push"]);
    expect(Object.keys(guard.on.push ?? {})).toEqual(["branches"]);
    expect(guard.on.push?.branches).toEqual(["main"]);
  });

  test("the job keeps its key and its exact rendered name, with no condition that could skip it", () => {
    const job = loadWorkflow(GUARD_WORKFLOW_PATH).jobs["main-is-fast-forward-of-dev"] as WorkflowJob & {
      name?: string;
    };
    expect(job?.name).toBe("main is fast-forward of dev");
    expect(job?.if).toBeUndefined();
    expect(job?.needs).toBeUndefined();
    // A guard that cannot fail the run, or that a later push can cancel, guards nothing.
    expect((job as { "continue-on-error"?: unknown })["continue-on-error"]).toBeUndefined();
    const concurrency = (loadWorkflow(GUARD_WORKFLOW_PATH) as { concurrency?: Record<string, unknown> }).concurrency;
    expect(concurrency?.["cancel-in-progress"]).toBe(false);
    expect(String(concurrency?.group)).toContain("github.run_id");
  });

  test("ci.yml no longer carries the guard, while its own push filter still ignores docs and skills Markdown", () => {
    const ci = loadWorkflow();
    expect(Object.keys(ci.jobs)).not.toContain("main-is-fast-forward-of-dev");
    // skills/ holds Markdown only, which `*/**/*.md` already covers; docs/** is listed outright.
    expect(ci.on.push?.["paths-ignore"]).toContain("docs/**");
    expect(ci.on.push?.["paths-ignore"]).toContain("*/**/*.md");
  });

  test("ci.yml is the only path-filtered workflow, so a new filtered one is a visible diff (audit)", () => {
    // Audited 2026-09-26: release.yml is workflow_dispatch only and upstream-backlog-watch.yml is
    // schedule + workflow_dispatch, neither filtered. A new workflow with a path filter has to be
    // added here, which is the moment to ask whether it holds a push-only, release, publish or
    // federation job.
    const filtered = readdirSync(WORKFLOWS_DIR)
      .filter((file) => file.endsWith(".yml") || file.endsWith(".yaml"))
      .sort()
      .filter((file) => pathFilterKeys(loadWorkflow(join(WORKFLOWS_DIR, file))).length > 0);
    expect(filtered).toEqual(["ci.yml"]);
  });
});

describe("the test preload's CI detection has one unambiguous source (OCTX-870)", () => {
  // This checks one thing only: no workflow sets `env.CI` at the workflow, job or step level. It is
  // not a complete CI policy, and does not need to be — GITHUB_ACTIONS === "true" is the decisive
  // signal the preload reads, so the runner's own `CI` is left at its default.
  test("no workflow sets a CI env key at any level", () => {
    const files = readdirSync(WORKFLOWS_DIR).filter((file) => file.endsWith(".yml") || file.endsWith(".yaml"));
    // Positive control: an empty sweep would pass vacuously.
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      const doc = yaml.load(readFileSync(join(WORKFLOWS_DIR, file), "utf8"), { schema: yaml.JSON_SCHEMA }) as any;
      expect(doc, file).toBeTruthy();
      expect(doc.env?.CI, `${file}: workflow env sets CI`).toBeUndefined();
      for (const [jobId, job] of Object.entries<any>(doc.jobs ?? {})) {
        expect(job?.env?.CI, `${file}: job ${jobId} env sets CI`).toBeUndefined();
        for (const [index, step] of (job?.steps ?? []).entries()) {
          expect(step?.env?.CI, `${file}: job ${jobId} step ${index} env sets CI`).toBeUndefined();
        }
      }
    }
  });
});

describe("workflow and action run texts stay below GitHub's expression length limit (OCTX-952)", () => {
  const EXPRESSION = /\$\{\{/u;
  const MAX_EXPRESSION_RUN_TEXT = 20_000;
  const MINIMUM_RUN_TEXTS = 147;

  function yamlFilePaths(dir: string): string[] {
    const found: string[] = [];
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        found.push(...yamlFilePaths(path));
      } else if (/\.ya?ml$/u.test(entry.name)) {
        found.push(path);
      }
    }
    return found.sort();
  }

  function runTextsIn(value: unknown, found: string[]): void {
    if (Array.isArray(value)) {
      for (const item of value) runTextsIn(item, found);
      return;
    }
    if (value === null || typeof value !== "object") return;
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      if (key === "run" && typeof child === "string") {
        found.push(child);
      } else {
        runTextsIn(child, found);
      }
    }
  }

  test("every expression-bearing run text is at most 20,000 characters, and the sweep reads at least the minimum", () => {
    const files = [...yamlFilePaths(WORKFLOWS_DIR), ...yamlFilePaths(ACTIONS_DIR)].sort();
    expect(files.length).toBeGreaterThan(0);
    const runs: Array<{ file: string; run: string }> = [];
    for (const file of files) {
      const doc = yaml.load(readFileSync(file, "utf8"), { schema: yaml.JSON_SCHEMA });
      const found: string[] = [];
      runTextsIn(doc, found);
      for (const run of found) runs.push({ file, run });
    }
    // Positive control: this test must fail rather than pass vacuously if the sweep reads too few.
    expect(runs.length).toBeGreaterThanOrEqual(MINIMUM_RUN_TEXTS);
    const offenders = runs
      .filter(({ run }) => EXPRESSION.test(run))
      .filter(({ run }) => run.length > MAX_EXPRESSION_RUN_TEXT)
      .map(({ file, run }) => `${file}: expression-bearing run text is ${run.length} characters`);
    expect(offenders).toEqual([]);
  });
});
