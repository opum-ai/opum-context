import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as yaml from "js-yaml";

/**
 * OCTX-891 / DEC-341: the ubuntu Test arm's bounded retry loop, exercised as the real bash the
 * workflow step runs. The arm is sliced out of ci.yml's Test step and driven with a stub `node`
 * (the hang guard), a stub preload gate and a stub classifier; nothing here runs bun or a test.
 *
 * Proven here: up to 2 race retries (3 attempts) on the existing race signals; each retried
 * attempt written to GITHUB_STEP_SUMMARY as a "- " bullet with a stable marker naming its signal;
 * the wall backstop (125) is never retried; a real failure exits red on attempt 1; the
 * preload-fatal gate runs before every retry (attempt 2 included); a green after a retry is
 * labelled RETRY-GREEN; and the step's 2000s budget clips each attempt's wall, refusing with
 * RETRY-RED reason=budget when too little remains (B1 of lore-cli-review-95a).
 */

const WORKFLOW_PATH = join(import.meta.dir, "..", ".github", "workflows", "ci.yml");
const START = 'elif [[ "${{ matrix.os }}" == "ubuntu-latest" ]]; then';
const END = 'elif [[ "${{ matrix.os }}" == "macos-15" ]]; then';

function ubuntuArm(): string {
  const doc = yaml.load(readFileSync(WORKFLOW_PATH, "utf8"), { schema: yaml.JSON_SCHEMA }) as {
    jobs: { check: { steps: Array<{ name?: string; run?: string }> } };
  };
  const script = doc.jobs.check.steps.find((step) => step.name === "Test")?.run ?? "";
  const start = script.indexOf(START);
  const end = script.indexOf(END);
  if (start === -1 || end <= start) throw new Error("could not slice the ubuntu Test arm from ci.yml");
  return script.slice(start + START.length, end);
}

const ARM = ubuntuArm();
const describePosix = process.platform === "win32" ? describe.skip : describe;

interface Attempt {
  status: number;
  output: string;
}

interface ArmResult {
  status: number | null;
  stdout: string;
  stderr: string;
  invocations: string[];
  summary: string[];
}

function runArm(attempts: Attempt[], options: { startSeconds?: number } = {}): ArmResult {
  const dir = mkdtempSync(join(tmpdir(), "octx891-arm-"));
  try {
    const bin = join(dir, "bin");
    const scripts = join(dir, "scripts");
    mkdirSync(bin, { recursive: true });
    mkdirSync(scripts, { recursive: true });

    // Stub `node`: records the guarded argv, replays the next scripted attempt's output/status.
    writeFileSync(
      join(bin, "node"),
      `#!/usr/bin/env bash
set -uo pipefail
printf '%s\\n' "$*" >> "$STUB_ARGV_FILE"
n=$(cat "$STUB_COUNT_FILE" 2>/dev/null || echo 0)
n=$((n + 1))
echo "$n" > "$STUB_COUNT_FILE"
line=$(sed -n "\${n}p" "$STUB_SEQUENCE_FILE")
if [ -z "\${line:-}" ]; then line=$(tail -1 "$STUB_SEQUENCE_FILE"); fi
status="\${line%% *}"
outfile="\${line#* }"
cat "$outfile"
exit "$status"
`,
      { mode: 0o755 },
    );

    writeFileSync(
      join(scripts, "ci-preload-fatal.sh"),
      `#!/usr/bin/env bash
if grep -Fq 'OCTX870_PRELOAD_FATAL:' "$1"; then
  printf '%s\\n' 'error: OCTX870_PRELOAD_FATAL: stub host-state change'
  exit 1
fi
exit 0
`,
    );

    writeFileSync(
      join(scripts, "ci-flake-classify.sh"),
      `#!/usr/bin/env bash
if grep -Fq '[10001.00ms]' "$1"; then
  printf '%s\\n' '    (fail) stub hung test [10001.00ms]'
  exit 0
fi
exit 1
`,
    );

    const sequence: string[] = [];
    attempts.forEach((attempt, index) => {
      const outfile = join(dir, `attempt-${index + 1}.out`);
      writeFileSync(outfile, attempt.output);
      sequence.push(`${attempt.status} ${outfile}`);
    });
    writeFileSync(join(dir, "sequence.txt"), `${sequence.join("\n")}\n`);

    const summaryPath = join(dir, "summary.md");
    const argvPath = join(dir, "argv.log");
    // bash's SECONDS is assignable, so a budget case can place the step clock where it needs it
    // without waiting; the arm text itself stays byte-identical.
    const script = options.startSeconds === undefined ? ARM : `SECONDS=${options.startSeconds}\n${ARM}`;
    const result = spawnSync("bash", ["-e", "-o", "pipefail", "-c", script], {
      cwd: dir,
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH ?? ""}`,
        RUNNER_TEMP: dir,
        GITHUB_STEP_SUMMARY: summaryPath,
        STUB_ARGV_FILE: argvPath,
        STUB_COUNT_FILE: join(dir, "count.txt"),
        STUB_SEQUENCE_FILE: join(dir, "sequence.txt"),
      },
    });
    const readOrEmpty = (path: string) => {
      try {
        return readFileSync(path, "utf8");
      } catch {
        return "";
      }
    };
    return {
      status: result.status,
      stdout: result.stdout ?? "",
      stderr: result.stderr ?? "",
      invocations: readOrEmpty(argvPath).split("\n").filter(Boolean),
      summary: readOrEmpty(summaryPath).split("\n").filter(Boolean),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const GUARD_ARGV =
  "scripts/run-hang-guarded.mjs --silence-seconds 120 --timeout-seconds 900 -- bun test --isolate --max-concurrency=1 --timeout=10000";

describePosix("OCTX-891 / DEC-341: the ubuntu Test arm retries a race up to twice", () => {
  test("124 then EEXIST then green: three attempts, two visible RETRY markers and a RETRY-GREEN", () => {
    const r = runArm([
      { status: 124, output: "HUNG\n" },
      { status: 1, output: "error: EEXIST: file already exists, epoll_ctl\n" },
      { status: 0, output: "ok\n" },
    ]);
    expect(r.status).toBe(0);
    expect(r.invocations).toEqual([GUARD_ARGV, GUARD_ARGV, GUARD_ARGV]);
    expect(r.summary).toEqual([
      "- OCTX-891 RETRY attempt=1 signal=exit-124 exit=124 next_attempt=2 max_attempts=3",
      "- OCTX-891 RETRY attempt=2 signal=eexist exit=1 next_attempt=3 max_attempts=3",
      "- OCTX-891 RETRY-GREEN attempt=3 passed after 2 raced attempt(s)",
    ]);
    expect(r.stdout).toContain("OCTX-891 RETRY attempt=1 signal=exit-124");
    expect(r.stdout).toContain("OCTX-891 RETRY attempt=2 signal=eexist");
    expect(r.stdout).toContain("OCTX-891 RETRY-GREEN attempt=3");
  });

  test("three raced attempts exhaust the budget and go red, with the third attempt recorded", () => {
    const r = runArm([
      { status: 124, output: "HUNG\n" },
      { status: 124, output: "HUNG\n" },
      { status: 124, output: "HUNG\n" },
    ]);
    expect(r.status).toBe(1);
    expect(r.invocations).toHaveLength(3);
    expect(r.summary).toEqual([
      "- OCTX-891 RETRY attempt=1 signal=exit-124 exit=124 next_attempt=2 max_attempts=3",
      "- OCTX-891 RETRY attempt=2 signal=exit-124 exit=124 next_attempt=3 max_attempts=3",
      "- OCTX-891 RETRY-RED attempt=3 signal=exit-124 exit=124 attempts=3",
    ]);
    expect(r.stdout).toContain("OCTX-891 RETRY-RED attempt=3 signal=exit-124 exit=124 attempts=3");
    expect(r.stdout).toContain("all 3 attempts are spent");
  });

  test("the all-failing-tests-hung classifier is the third race signal and is named in the summary", () => {
    const r = runArm([
      { status: 1, output: "(fail) stub hung test [10001.00ms]\n" },
      { status: 0, output: "ok\n" },
    ]);
    expect(r.status).toBe(0);
    expect(r.invocations).toHaveLength(2);
    expect(r.summary).toEqual([
      "- OCTX-891 RETRY attempt=1 signal=all-failing-tests-hung exit=1 next_attempt=2 max_attempts=3",
      "- OCTX-891 RETRY-GREEN attempt=2 passed after 1 raced attempt(s)",
    ]);
    expect(r.stdout).toContain("all-failing-tests-hung");
    expect(r.stdout).toContain("ALL hangs at the 10000ms per-test budget");
  });

  test("a real failure (no race signal) is red on attempt 1 and never retried", () => {
    const r = runArm([{ status: 1, output: "FAIL: expected 1 to equal 2\n" }]);
    expect(r.status).toBe(1);
    expect(r.invocations).toHaveLength(1);
    expect(r.summary).toEqual([]);
    expect(r.stdout).not.toContain("OCTX-891 RETRY");
  });

  test("a real failure on attempt 2 goes red rather than being retried to attempt 3", () => {
    const r = runArm([
      { status: 124, output: "HUNG\n" },
      { status: 1, output: "FAIL: expected 1 to equal 2\n" },
      { status: 0, output: "ok\n" },
    ]);
    expect(r.status).toBe(1);
    expect(r.invocations).toHaveLength(2);
    expect(r.summary).toEqual(["- OCTX-891 RETRY attempt=1 signal=exit-124 exit=124 next_attempt=2 max_attempts=3"]);
    expect(r.stdout).not.toContain("attempt 3/3");
  });

  test("exit 125 (the 15-minute wall backstop) is never retried, even when EEXIST is in the log", () => {
    const r = runArm([
      { status: 125, output: "error: EEXIST: file already exists, epoll_ctl\n" },
      { status: 0, output: "ok\n" },
    ]);
    expect(r.status).toBe(125);
    expect(r.invocations).toHaveLength(1);
    expect(r.summary).toEqual([]);
    expect(r.stdout).toContain("900s wall backstop");
  });

  test("the preload-fatal gate refuses before attempt 3 too, even when attempt 2 also looks like the race (exit 124)", () => {
    const r = runArm([
      { status: 124, output: "HUNG\n" },
      { status: 124, output: "error: OCTX870_PRELOAD_FATAL: stub host-state change\n" },
      { status: 0, output: "ok\n" },
    ]);
    expect(r.status).toBe(1);
    // 2 invocations: the gate refuses the retry that the exit-124 race signal would have allowed
    // (3 without the gate).
    expect(r.invocations).toHaveLength(2);
    expect(r.stdout).toContain("attempt 2's log carries the preload-fatal sentinel");
    expect(r.summary).toEqual(["- OCTX-891 RETRY attempt=1 signal=exit-124 exit=124 next_attempt=2 max_attempts=3"]);
  });

  test("too little step budget left refuses before the attempt and records RETRY-RED reason=budget", () => {
    // 2000s budget, clock starts at 1990s: 10s remains, under the 120s silence window.
    const r = runArm([{ status: 0, output: "ok\n" }], { startSeconds: 1990 });
    expect(r.status).toBe(1);
    expect(r.invocations).toEqual([]);
    expect(r.summary).toHaveLength(1);
    expect(r.summary[0]).toMatch(
      /^- OCTX-891 RETRY-RED attempt=1 reason=budget waited=\d+s budget=2000s max_attempts=3$/,
    );
    expect(r.stdout).toMatch(
      /::error::OCTX-891 RETRY-RED attempt=1 reason=budget waited=\d+s budget=2000s max_attempts=3: too little budget remains for attempt 1/,
    );
  });

  test("the remaining step budget clips every attempt's --timeout-seconds below 900", () => {
    // Clock starts at 1700s: ~300s of the 2000s budget remains, so each attempt gets ~300s,
    // not the full 900s wall. The second attempt is green, so this is also a clipped retry-green.
    const r = runArm(
      [
        { status: 124, output: "HUNG\n" },
        { status: 0, output: "ok\n" },
      ],
      { startSeconds: 1700 },
    );
    expect(r.status).toBe(0);
    expect(r.invocations).toHaveLength(2);
    for (const invocation of r.invocations) {
      const wall = /--timeout-seconds (\d+)/.exec(invocation)?.[1];
      expect(wall).toBeDefined();
      expect(Number(wall)).toBeGreaterThanOrEqual(280);
      expect(Number(wall)).toBeLessThanOrEqual(300);
      expect(invocation).toContain("bun test --isolate --max-concurrency=1 --timeout=10000");
    }
    expect(r.summary).toEqual([
      "- OCTX-891 RETRY attempt=1 signal=exit-124 exit=124 next_attempt=2 max_attempts=3",
      "- OCTX-891 RETRY-GREEN attempt=2 passed after 1 raced attempt(s)",
    ]);
  });
});
