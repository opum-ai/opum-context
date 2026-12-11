import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as yaml from "js-yaml";

// OCTX-879: the ubuntu Test arm retries once on the LCLI-507 epoll race. A preload-fatal refusal
// from test/preload-symlink-guard.ts is a host-state change a retry cannot fix, and a retry that
// goes green would hide both the change and its evidence. The arm therefore asks
// scripts/ci-preload-fatal.sh FIRST and refuses before it can re-run.

const REPO_ROOT = join(import.meta.dir, "..");
const SCRIPT = join(REPO_ROOT, "scripts", "ci-preload-fatal.sh");
const PRELOAD = join(REPO_ROOT, "test", "preload-symlink-guard.ts");
const WORKFLOW = join(REPO_ROOT, ".github", "workflows", "ci.yml");

/** The six signatures the task names, with the one correction measured against the source: the
 * task's "is newer than the suite-start marker" does not exist anywhere in
 * test/preload-symlink-guard.ts; npmTreeNewerProblems emits "changed after the suite-start
 * marker". Matching the task's wording literally would protect nothing. The last two are
 * OCTX-881's throw sites, added by team-lead ruling 2026-12-11: the ubuntu retry decision does
 * not require the ABSENCE of other fatals, so a log carrying one of them AND the epoll signature
 * would otherwise be retried. */
const EXPECTED_SIGNATURES = [
  "changed during the test run",
  "appeared during",
  "disappeared during",
  "changed after the suite-start marker",
  "octx870 preload",
  "refusing to create",
  "vanished mid-run",
  "refusing to use it",
];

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

/** Reads the list the script actually uses, so a signature dropped from the script fails a test
 * here rather than silently shrinking what the gate protects. */
function scriptSignatures(): string[] {
  const source = readFileSync(SCRIPT, "utf8");
  const block = source.match(/^signatures=\(\n([\s\S]*?)\n\)/m);
  if (block === null) throw new Error("could not find the signatures array in scripts/ci-preload-fatal.sh");
  return [...block[1]!.matchAll(/^\s*"([^"]+)"$/gm)].map((match) => match[1]!);
}

describe("scripts/ci-preload-fatal.sh refuses a retry on attempt 1's log (OCTX-879)", () => {
  test("the script's signature list is the six the task names plus OCTX-881's two throw sites", () => {
    expect(scriptSignatures()).toEqual(EXPECTED_SIGNATURES);
  });

  test("every signature the script matches is one the preload actually emits", () => {
    // A signature that matches no emitting line protects nothing; this pins the list to the
    // source rather than to a hand-written copy that can drift.
    const source = readFileSync(PRELOAD, "utf8");
    for (const signature of scriptSignatures()) expect(source).toContain(signature);
  });

  for (const signature of EXPECTED_SIGNATURES) {
    test(`red: "${signature}" in the log refuses, naming the matched signature`, () => {
      const { status, stdout } = runOnLog(
        `(fail) a guard test [12.3ms]\nError: /tmp/x ${signature} (mtime 2026-12-11T00:00:00.000Z)\n`,
      );
      expect(status).toBe(1);
      expect(stdout).toBe(signature);
    });
  }

  test("red: the masking case refuses — the race AND a preload fatal in one log", () => {
    const { status, stdout } = runOnLog(
      "error: EEXIST: file already exists, epoll_ctl\n" +
        "Error: /home/runner/.npm/_cacache changed during the test run (mtimeMs moved; mtime 2026-12-11T00:00:00.000Z)\n",
    );
    expect(status).toBe(1);
    expect(stdout).toBe("changed during the test run");
  });

  test("red: the same masking case with OCTX-881's late 0-match throw refuses too", () => {
    // The coupling ruling: the ubuntu retry needs only the epoll signature, so a log carrying
    // that AND the new late-0-match throw would otherwise be retried.
    const { status, stdout } = runOnLog(
      "error: EEXIST: file already exists, epoll_ctl\n" +
        "Error: /tmp/opum-host-baseline-1-0.json vanished mid-run; refusing to re-baseline\n",
    );
    expect(status).toBe(1);
    expect(stdout).toBe("vanished mid-run");
  });

  test("green control: an unrelated assertion failure is NOT refused (the retry decision still runs)", () => {
    const { status, stdout } = runOnLog("(fail) a product test [3.2ms]\nFAIL: expected 1 to equal 2\n");
    expect(status).toBe(0);
    expect(stdout).toBe("");
  });

  test("green: the race's own signatures alone are NOT refused", () => {
    const eexist = runOnLog("error: EEXIST: file already exists, epoll_ctl\n");
    expect(eexist.status).toBe(0);
    // An exit-124 hang leaves no distinctive line; the script only reads text, so silence passes.
    const silent = runOnLog("");
    expect(silent.status).toBe(0);
  });

  test("an unreadable log exits 2, so the caller fails closed rather than retrying", () => {
    const dir = mkdtempSync(join(tmpdir(), "octx879-preload-fatal-missing-"));
    try {
      const { status } = runScript([join(dir, "absent.log")]);
      expect(status).toBe(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a usage error exits 2", () => {
    expect(runScript([]).status).toBe(2);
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

  test("the ubuntu arm runs the signature check on attempt 1's log, before the retry decision", () => {
    const ubuntu = arm("ubuntu-latest", "ubuntu-24.04-arm");
    const check = ubuntu.indexOf('bash scripts/ci-preload-fatal.sh "${lore_bun_log}"');
    expect(check).toBeGreaterThan(-1);
    // Before the LCLI-659/EEXIST retry decision: a match must refuse, not re-run.
    expect(check).toBeLessThan(ubuntu.indexOf("lore_race_retry=false"));
  });

  test("a match, or an unreadable classification, exits the job red and names what it found", () => {
    const ubuntu = arm("ubuntu-latest", "ubuntu-24.04-arm");
    expect(ubuntu).toContain("::error::attempt 1's log carries the preload-fatal signature");
    expect(ubuntu).toContain("Not retrying.");
    // Fail closed on the classifier's own errors (exit 2), not just on a match.
    expect(ubuntu).toContain("failing closed rather than retrying");
  });

  test("the gate is scoped to the ubuntu arm, where the unconditional race retry lives", () => {
    // Windows/macOS retries already require every failing test to be a per-test-budget hang, and
    // win32 prints the "octx870 preload ... skipped" line on every load, so a blanket gate would
    // misfire there.
    expect(arm("windows-latest", "macos-15-intel")).not.toContain("ci-preload-fatal.sh");
    expect(arm("macos-15", "ubuntu-24.04-arm")).not.toContain("ci-preload-fatal.sh");
  });
});
