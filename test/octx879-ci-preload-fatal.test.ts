import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as yaml from "js-yaml";
import { loadHostBaseline, PRELOAD_FATAL_SENTINEL, resolveHostBaselinePath } from "./preload-symlink-guard";

// OCTX-879: the ubuntu Test arm retries once on the LCLI-507 epoll race and once on the LCLI-659
// per-test-hang shape. A preload fatal is a host-state change a retry cannot fix, and a retry that
// goes green would hide both the change and its evidence. The arm asks
// scripts/ci-preload-fatal.sh FIRST and refuses before it can re-run.
//
// THE GATE MATCHES ONE ANCHORED SENTINEL, never message text. An earlier list-of-messages version
// was defeated by Bun's own `(pass) <describe> > <test name> [Xms]` lines: this suite's test names
// quote the messages, so every attempt that ran the suite was refused (measured in ubuntu job
// 150072871110 of run 48810616853). The tests below pin both directions of that: the sentinel on
// an `error:` line refuses, and the same text inside pass/fail/diff lines does not.

const REPO_ROOT = join(import.meta.dir, "..");
const SCRIPT = join(REPO_ROOT, "scripts", "ci-preload-fatal.sh");
const PRELOAD = join(REPO_ROOT, "test", "preload-symlink-guard.ts");
const WORKFLOW = join(REPO_ROOT, ".github", "workflows", "ci.yml");
const SENTINEL = PRELOAD_FATAL_SENTINEL;

function runScript(args: string[], cwd: string = REPO_ROOT) {
  const result = spawnSync("bash", [SCRIPT, ...args], { encoding: "utf8", cwd });
  return { status: result.status ?? -1, stdout: result.stdout.trim(), stderr: result.stderr.trim() };
}

function runOnLog(contents: string) {
  const dir = mkdtempSync(join(tmpdir(), "octx879-preload-fatal-"));
  try {
    const logPath = join(dir, "lore-bun-test.log");
    writeFileSync(logPath, contents);
    return runScript([logPath]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** The three shapes Bun 1.3.14 prints for a thrown preload error, measured 2026-12-11 (see the
 * comments on PRELOAD_FATAL_SENTINEL and in scripts/ci-preload-fatal.sh). */
const LOAD_TIME = [
  "a.test.ts:",
  '1 | throw new Error("OCTX870_PRELOAD_FATAL: could not read /tmp/x to find this run\'s host baseline");',
  "error: OCTX870_PRELOAD_FATAL: could not read /tmp/x to find this run's host baseline",
  "      at /repo/test/preload-symlink-guard.ts:1:11",
  "-------------------------------",
  " 0 pass",
  " 1 fail",
].join("\n");

const AFTER_EACH = [
  '1 | afterEach(() => { throw new Error("OCTX870_PRELOAD_FATAL: probe afterEach"); });',
  "error: OCTX870_PRELOAD_FATAL: probe afterEach",
  "      at <anonymous> (/repo/test/preload-symlink-guard.ts:3:59)",
  "(fail) probe [0.13ms]",
].join("\n");

const AFTER_ALL_MULTI_LINE = [
  "error: OCTX870_PRELOAD_FATAL: /home/runner/.npm changed during the test run",
  "/home/runner/.npm/_cacache changed after the suite-start marker",
  "(fail) (unnamed) [0.08ms]",
].join("\n");

/** A realistic log from a run that RAN this guard suite and failed for an UNRELATED reason. Every
 * line below is a shape Bun actually prints; the first three are the measured pass lines from
 * ubuntu job 150072871110. The gate must pass this log (exit 0). */
const REALISTIC_PASS_WITH_FAILURE = [
  '(pass) scripts/ci-preload-fatal.sh refuses a retry on attempt 1 (OCTX-879) > red: "changed during the test run" in the log refuses [11.63ms]',
  '(pass) scripts/ci-preload-fatal.sh refuses a retry on attempt 1 (OCTX-879) > red: "octx870 preload" in the log refuses [9.84ms]',
  '(pass) scripts/ci-preload-fatal.sh refuses a retry on attempt 1 (OCTX-879) > the late 0-match "vanished mid-run" case refuses [9.85ms]',
  "(fail) a product test that names error: OCTX870_PRELOAD_FATAL: probe [60001.2ms]",
  "(skip) a skipped test [0.01ms]",
  "FAIL: expected 1 to equal 2",
  'Expected: "OCTX870_PRELOAD_FATAL: probe"',
  'Received: "something else"',
].join("\n");

describe("scripts/ci-preload-fatal.sh refuses a retry on the preload sentinel (OCTX-879)", () => {
  test("red: a load-time preload throw (the measured `error:` line) refuses, naming the line", () => {
    const { status, stdout } = runOnLog(LOAD_TIME);
    expect(status).toBe(1);
    expect(stdout).toBe("error: OCTX870_PRELOAD_FATAL: could not read /tmp/x to find this run's host baseline");
  });

  test("red: an afterEach preload throw refuses", () => {
    const { status, stdout } = runOnLog(AFTER_EACH);
    expect(status).toBe(1);
    expect(stdout).toBe("error: OCTX870_PRELOAD_FATAL: probe afterEach");
  });

  test("red: an afterAll preload throw refuses, including the multi-line message", () => {
    const { status, stdout } = runOnLog(AFTER_ALL_MULTI_LINE);
    expect(status).toBe(1);
    expect(stdout).toBe("error: OCTX870_PRELOAD_FATAL: /home/runner/.npm changed during the test run");
  });

  test("green control: a log that RAN this suite and failed for another reason is NOT refused", () => {
    // The defect this replaces: the old list matched these pass lines and switched the retry off.
    const { status, stdout } = runOnLog(REALISTIC_PASS_WITH_FAILURE);
    expect(status).toBe(0);
    expect(stdout).toBe("");
  });

  test("green: a clean pass is not refused", () => {
    const { status } = runOnLog(
      '(pass) scripts/ci-preload-fatal.sh refuses a retry on attempt 1 (OCTX-879) > red: "changed during the test run" [11.63ms]\n 19 pass\n',
    );
    expect(status).toBe(0);
  });

  test("green: the sentinel MID-LINE (an assertion diff) is not refused; only `^error: ` matches", () => {
    const { status } = runOnLog('Expected: "OCTX870_PRELOAD_FATAL: probe"\n');
    expect(status).toBe(0);
  });

  test("a matching line is reported ONCE, even when several carry the sentinel", () => {
    const { status, stdout } = runOnLog("error: OCTX870_PRELOAD_FATAL: first\nerror: OCTX870_PRELOAD_FATAL: second\n");
    expect(status).toBe(1);
    expect(stdout).toBe("error: OCTX870_PRELOAD_FATAL: first");
  });
});

describe("scripts/ci-preload-fatal.sh fails closed on a scan error (review item 3)", () => {
  test("an unreadable log path exits 2", () => {
    const dir = mkdtempSync(join(tmpdir(), "octx879-preload-fatal-missing-"));
    try {
      expect(runScript([join(dir, "absent.log")]).status).toBe(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a DIRECTORY passed as the log exits 2, not 1 and not 0", () => {
    const dir = mkdtempSync(join(tmpdir(), "octx879-preload-fatal-dir-"));
    try {
      const { status, stderr } = runScript([dir]);
      expect(status).toBe(2);
      expect(stderr).toContain("could not scan");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "an unreadable file is caught by the pre-flight and exits 2",
    () => {
      const dir = mkdtempSync(join(tmpdir(), "octx879-preload-fatal-mode-"));
      try {
        const logPath = join(dir, "lore-bun-test.log");
        writeFileSync(logPath, "nothing here\n");
        chmodSync(logPath, 0o000);
        const { status, stderr } = runScript([logPath]);
        expect(status).toBe(2);
        expect(stderr).toContain("cannot read log");
      } finally {
        chmodSync(join(dir, "lore-bun-test.log"), 0o600);
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  test("a usage error exits 2", () => {
    expect(runScript([]).status).toBe(2);
  });
});

describe("the sentinel is one contract between the preload and the gate", () => {
  test("the script's anchor is the preload's exported sentinel", () => {
    const source = readFileSync(SCRIPT, "utf8");
    expect(source).toContain(`pattern='^error: ${SENTINEL}'`);
  });

  test("every deliberate fatal in the preload is built by preloadFatal, so it carries the sentinel", () => {
    // A bare `throw new Error(` would print an `error:` line the gate could never match. The one
    // internal, immediately-caught validation error is a TypeError on purpose.
    const source = readFileSync(PRELOAD, "utf8");
    expect(source).not.toContain("throw new Error(");
    const count = source.split("throw preloadFatal(").length - 1;
    expect(count).toBeGreaterThanOrEqual(20);
    expect(source).toContain("export const PRELOAD_FATAL_SENTINEL");
  });

  test("a real fatal thrown by the preload starts with the sentinel", () => {
    const dir = mkdtempSync(join(tmpdir(), "octx879-fatal-sentinel-"));
    try {
      const stub = join(dir, "node");
      writeFileSync(stub, "stub", { flag: "wx" });
      let message = "";
      try {
        loadHostBaseline([stub], join(dir, "baseline.json"));
      } catch (error) {
        message = (error as Error).message;
      }
      expect(message.startsWith(SENTINEL)).toBe(true);
      // The OCTX-881 late 0-match throw is the same contract.
      let late = "";
      try {
        resolveHostBaselinePath(4242, 1_710_000_000_000, 60_001, dir);
      } catch (error) {
        late = (error as Error).message;
      }
      expect(late.startsWith(SENTINEL)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

interface WorkflowDoc {
  jobs: {
    check?: {
      steps?: Array<{ name?: string; run?: string }>;
    };
  };
}

describe("ci.yml's ubuntu arm refuses before it re-runs (OCTX-879)", () => {
  function loadWorkflow(): WorkflowDoc {
    return yaml.load(readFileSync(WORKFLOW, "utf8"), { schema: yaml.JSON_SCHEMA }) as WorkflowDoc;
  }

  function testScript(): string {
    return loadWorkflow().jobs.check?.steps?.find((step) => step.name === "Test")?.run ?? "";
  }

  function arm(name: string, next: string): string {
    const script = testScript();
    const start = script.indexOf(`== "${name}"`);
    const end = script.indexOf(`== "${next}"`);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    return script.slice(start, end);
  }

  /** The gate block as ci.yml runs it, from the first assignment to the closing `fi`. The YAML
   * block is dedented by the parser, so take the indentation from the assignment line itself. */
  function gateBlock(): string {
    const script = testScript();
    const start = script.indexOf("lore_preload_status=0");
    expect(start).toBeGreaterThan(-1);
    const lineStart = script.lastIndexOf("\n", start) + 1;
    const indent = script.slice(lineStart, start);
    const endMarker = `\n${indent}fi\n`;
    const end = script.indexOf(endMarker, start);
    expect(end).toBeGreaterThan(start);
    return script.slice(start, end + `\n${indent}fi`.length);
  }

  test("the ubuntu arm runs the gate on attempt 1's log, before the retry decision", () => {
    const ubuntu = arm("ubuntu-latest", "ubuntu-24.04-arm");
    const check = ubuntu.indexOf('bash scripts/ci-preload-fatal.sh "${lore_bun_log}"');
    expect(check).toBeGreaterThan(-1);
    expect(check).toBeLessThan(ubuntu.indexOf("lore_race_retry=false"));
  });

  test("the gate is scoped to the ubuntu arm, where the unconditional race retry lives", () => {
    expect(arm("windows-latest", "macos-15-intel")).not.toContain("ci-preload-fatal.sh");
    expect(arm("macos-15", "ubuntu-24.04-arm")).not.toContain("ci-preload-fatal.sh");
  });

  // Review item 5c: run the REAL extracted snippet against a stub classifier. Present-and-ordered
  // string checks cannot see a `-ne 0` -> `-eq 2` mutation; this can.
  function runGate(stubExit: number): { status: number; stdout: string } {
    const dir = mkdtempSync(join(tmpdir(), "octx879-gate-"));
    try {
      mkdirSync(join(dir, "scripts"));
      writeFileSync(
        join(dir, "scripts", "ci-preload-fatal.sh"),
        `#!/usr/bin/env bash\nprintf '%s\\n' "stub matched line"\nexit ${stubExit}\n`,
      );
      const logPath = join(dir, "lore-bun-test.log");
      writeFileSync(logPath, "");
      const script = [
        // GitHub runs the step under `bash -e`; mirror that so the branch semantics are the real
        // ones and a fall-through failure cannot be masked by the harness.
        "set -e",
        `lore_bun_log=${JSON.stringify(logPath)}`,
        "lore_bun_status=1",
        gateBlock(),
        "echo GATE_PASSED",
      ].join("\n");
      const result = spawnSync("bash", ["-c", script], { cwd: dir, encoding: "utf8" });
      return { status: result.status ?? -1, stdout: result.stdout };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  test("stub exit 0 lets the retry decision run", () => {
    const { status, stdout } = runGate(0);
    expect(status).toBe(0);
    expect(stdout).toContain("GATE_PASSED");
  });

  test("stub exit 1 refuses, names the matched line, and does not reach the retry decision", () => {
    const { status, stdout } = runGate(1);
    expect(status).toBe(1);
    expect(stdout).toContain("carries the preload-fatal sentinel");
    expect(stdout).toContain("stub matched line");
    expect(stdout).not.toContain("GATE_PASSED");
  });

  for (const stubExit of [2, 127]) {
    test(`stub exit ${stubExit} fails CLOSED: refused, not read as "no match"`, () => {
      const { status, stdout } = runGate(stubExit);
      expect(status).toBe(1);
      expect(stdout).toContain("failing closed rather than retrying");
      expect(stdout).not.toContain("GATE_PASSED");
    });
  }
});
