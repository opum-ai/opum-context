import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import * as yaml from "js-yaml";

/**
 * OCTX-891 / DEC-341 / OCTX-952: the ubuntu Test arm's bounded retry loop, exercised as the real
 * bash the workflow step runs. The arm is sliced out of ci.yml's Test step and driven with a
 * stub `node` (the hang guard), a stub preload gate, a stub shard-list script and the REAL
 * classifier; nothing here runs bun or a test.
 *
 * Proven here: the partition lists each test file once and fails closed; a raced file reruns
 * alone (one process per file) and later files still run; up to 2 race retries (3 attempts) on
 * the existing race signals; each retried attempt written to GITHUB_STEP_SUMMARY as a "- " bullet
 * with a stable marker naming its file and signal; a green requires bun's `Ran ... across 1 file`
 * line; the wall backstop (125) is never retried and ends the step red with the file recorded; a
 * real failure exits red on attempt 1; an own error beside EEXIST is not retried; the
 * preload-fatal gate runs before every retry (attempt 2 included); a green after a retry is
 * labelled RETRY-GREEN; the step's 2000s budget clips each attempt's wall and refuses with
 * RETRY-RED reason=budget when under 180s remains; the clip is recomputed at every loop top.
 */

const WORKFLOW_PATH = join(import.meta.dir, "..", ".github", "workflows", "ci.yml");
const REPO_ROOT = join(import.meta.dir, "..");
const SHARDS_SCRIPT = join(REPO_ROOT, "scripts", "ci-ubuntu-shards.sh");
const REAL_CLASSIFIER = join(REPO_ROOT, "scripts", "ci-flake-classify.sh");
const START = 'elif [[ "$LORE_TEST_OS" == "ubuntu-latest" ]]; then';
const END = 'elif [[ "$LORE_TEST_OS" == "macos-15" ]]; then';
const MAC_START = 'elif [[ "$LORE_TEST_OS" == "macos-15" ]]; then';
const MAC_END = 'elif [[ "$LORE_TEST_OS" == "ubuntu-24.04-arm" ]]; then';
const GREEN = "ok\nRan 1 test across 1 file. [0.01s]\n";
const RAN = "Ran 1 test across 1 file. [0.01s]\n";

function armBetween(startMarker: string, endMarker: string, label: string): string {
  const doc = yaml.load(readFileSync(WORKFLOW_PATH, "utf8"), { schema: yaml.JSON_SCHEMA }) as {
    jobs: { check: { steps: Array<{ name?: string; run?: string }> } };
  };
  const script = doc.jobs.check.steps.find((step) => step.name === "Test")?.run ?? "";
  const start = script.indexOf(startMarker);
  const end = script.indexOf(endMarker);
  if (start === -1 || end <= start) throw new Error(`could not slice the ${label} Test arm from ci.yml`);
  return script.slice(start + startMarker.length, end);
}

const ARM = armBetween(START, END, "ubuntu");
const MAC_ARM = armBetween(MAC_START, MAC_END, "macOS");
const describePosix = process.platform === "win32" ? describe.skip : describe;

interface Attempt {
  status: number;
  output: string;
  // Real seconds the stub attempt takes before returning, so SECONDS advances between loop tops
  // (N7 of lore-cli-review-95b). Omit for an instant attempt.
  sleepSeconds?: number;
}

interface ArmResult {
  status: number | null;
  stdout: string;
  stderr: string;
  invocations: string[];
  summary: string[];
}

function runArm(
  attempts: Attempt[],
  options: { startSeconds?: number; files?: string[]; arm?: string } = {},
): ArmResult {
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
rest="\${line#* }"
sleep_s="\${rest%% *}"
outfile="\${rest#* }"
if [ "\${sleep_s}" != "0" ]; then sleep "\${sleep_s}"; fi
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

    const shardFiles = options.files ?? ["test/a.test.ts"];
    writeFileSync(
      join(scripts, "ci-ubuntu-shards.sh"),
      `#!/usr/bin/env bash\n${shardFiles.map((file) => `printf '%s\\n' ${JSON.stringify(file)}`).join("\n")}\n`,
    );
    copyFileSync(REAL_CLASSIFIER, join(scripts, "ci-flake-classify.sh"));

    const sequence: string[] = [];
    attempts.forEach((attempt, index) => {
      const outfile = join(dir, `attempt-${index + 1}.out`);
      writeFileSync(outfile, attempt.output);
      sequence.push(`${attempt.status} ${attempt.sleepSeconds ?? 0} ${outfile}`);
    });
    writeFileSync(join(dir, "sequence.txt"), `${sequence.join("\n")}\n`);

    const summaryPath = join(dir, "summary.md");
    const argvPath = join(dir, "argv.log");
    // bash's SECONDS is assignable, so a budget case can place the step clock where it needs it
    // without waiting; the arm text itself stays byte-identical.
    const arm = options.arm ?? ARM;
    const script = options.startSeconds === undefined ? arm : `SECONDS=${options.startSeconds}\n${arm}`;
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

const guardArgv = (file: string, wall = 600) =>
  `scripts/run-hang-guarded.mjs --silence-seconds 120 --timeout-seconds ${wall} -- bun test --isolate --max-concurrency=1 --timeout=10000 ./${file}`;
const macGuardArgv = (file: string, wall = 600) =>
  `scripts/run-hang-guarded.mjs --silence-seconds 120 --timeout-seconds ${wall} -- bun test --isolate --timeout=10000 ./${file}`;

describePosix("OCTX-891 / DEC-341: the ubuntu Test arm retries a race up to twice", () => {
  test("124 then EEXIST then green: three attempts, two visible RETRY markers and a RETRY-GREEN", () => {
    const r = runArm([
      { status: 124, output: "HUNG\n" },
      { status: 1, output: "error: EEXIST: file already exists, epoll_ctl\n" + RAN },
      { status: 0, output: GREEN },
    ]);
    expect(r.status).toBe(0);
    expect(r.invocations).toEqual([
      guardArgv("test/a.test.ts"),
      guardArgv("test/a.test.ts"),
      guardArgv("test/a.test.ts"),
    ]);
    expect(r.summary).toEqual([
      "- OCTX-891 RETRY attempt=1 file=test/a.test.ts signal=exit-124 exit=124 next_attempt=2 max_attempts=3",
      "- OCTX-891 RETRY attempt=2 file=test/a.test.ts signal=eexist exit=1 next_attempt=3 max_attempts=3",
      "- OCTX-891 RETRY-GREEN attempt=3 file=test/a.test.ts passed after 2 raced attempt(s)",
    ]);
    expect(r.stdout).toContain("OCTX-891 RETRY attempt=1 file=test/a.test.ts signal=exit-124");
    expect(r.stdout).toContain("OCTX-891 RETRY attempt=2 file=test/a.test.ts signal=eexist");
    expect(r.stdout).toContain("OCTX-891 RETRY-GREEN attempt=3 file=test/a.test.ts");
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
      "- OCTX-891 RETRY attempt=1 file=test/a.test.ts signal=exit-124 exit=124 next_attempt=2 max_attempts=3",
      "- OCTX-891 RETRY attempt=2 file=test/a.test.ts signal=exit-124 exit=124 next_attempt=3 max_attempts=3",
      "- OCTX-891 RETRY-RED attempt=3 file=test/a.test.ts signal=exit-124 exit=124 attempts=3",
    ]);
    expect(r.stdout).toContain("OCTX-891 RETRY-RED attempt=3 file=test/a.test.ts signal=exit-124 exit=124 attempts=3");
    expect(r.stdout).toContain("all 3 attempts are spent");
  });

  test("the all-failing-tests-hung classifier is the third race signal and is named in the summary", () => {
    const r = runArm([
      {
        status: 1,
        output: "(fail) stub hung test [10001.00ms]\n  ^ this test timed out after 10000ms.\n" + RAN,
      },
      { status: 0, output: GREEN },
    ]);
    expect(r.status).toBe(0);
    expect(r.invocations).toHaveLength(2);
    expect(r.summary).toEqual([
      "- OCTX-891 RETRY attempt=1 file=test/a.test.ts signal=all-failing-tests-hung exit=1 next_attempt=2 max_attempts=3",
      "- OCTX-891 RETRY-GREEN attempt=2 file=test/a.test.ts passed after 1 raced attempt(s)",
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
      { status: 0, output: GREEN },
    ]);
    expect(r.status).toBe(1);
    expect(r.invocations).toHaveLength(2);
    expect(r.summary).toEqual([
      "- OCTX-891 RETRY attempt=1 file=test/a.test.ts signal=exit-124 exit=124 next_attempt=2 max_attempts=3",
    ]);
    expect(r.stdout).not.toContain("attempt 3/3");
  });

  test("exit 125 (the 600s wall backstop) is never retried, even when EEXIST is in the log", () => {
    const r = runArm([
      { status: 125, output: "error: EEXIST: file already exists, epoll_ctl\n" },
      { status: 0, output: GREEN },
    ]);
    expect(r.status).toBe(1);
    expect(r.invocations).toHaveLength(1);
    expect(r.summary).toEqual([]);
    expect(r.stdout).toContain("600s wall backstop");
  });

  test("the preload-fatal gate refuses before attempt 3 too, even when attempt 2 also looks like the race (exit 124)", () => {
    const r = runArm([
      { status: 124, output: "HUNG\n" },
      { status: 124, output: "error: OCTX870_PRELOAD_FATAL: stub host-state change\n" },
      { status: 0, output: GREEN },
    ]);
    expect(r.status).toBe(1);
    // 2 invocations: the gate refuses the retry that the exit-124 race signal would have allowed
    // (3 without the gate).
    expect(r.invocations).toHaveLength(2);
    expect(r.stdout).toContain("attempt 2's log carries the preload-fatal sentinel");
    expect(r.summary).toEqual([
      "- OCTX-891 RETRY attempt=1 file=test/a.test.ts signal=exit-124 exit=124 next_attempt=2 max_attempts=3",
    ]);
  });

  test("too little step budget left refuses before the attempt and records RETRY-RED reason=budget", () => {
    // 2000s budget, clock starts at 1990s: 10s remains, under the 180s floor.
    const r = runArm([{ status: 0, output: GREEN }], { startSeconds: 1990 });
    expect(r.status).toBe(1);
    expect(r.invocations).toEqual([]);
    expect(r.summary).toHaveLength(1);
    expect(r.summary[0]).toMatch(
      /^- OCTX-891 RETRY-RED attempt=1 file=test\/a\.test\.ts reason=budget waited=\d+s budget=2000s max_attempts=3$/,
    );
    expect(r.stdout).toMatch(
      /::error::OCTX-891 RETRY-RED attempt=1 file=test\/a\.test\.ts reason=budget waited=\d+s budget=2000s max_attempts=3: too little budget remains for attempt 1/,
    );
  });

  test("the remaining step budget clips every attempt's --timeout-seconds below 600", () => {
    // Clock starts at 1500s: ~500s of the 2000s budget remains (above the 180s refusal floor),
    // so each attempt gets ~500s, not the full 600s wall. The second attempt is green, so this
    // is also a clipped retry-green.
    const r = runArm(
      [
        { status: 124, output: "HUNG\n" },
        { status: 0, output: GREEN },
      ],
      { startSeconds: 1500 },
    );
    expect(r.status).toBe(0);
    expect(r.invocations).toHaveLength(2);
    for (const invocation of r.invocations) {
      const wall = /--timeout-seconds (\d+)/.exec(invocation)?.[1];
      expect(wall).toBeDefined();
      expect(Number(wall)).toBeGreaterThanOrEqual(480);
      expect(Number(wall)).toBeLessThanOrEqual(500);
      expect(invocation).toContain("bun test --isolate --max-concurrency=1 --timeout=10000 ./test/a.test.ts");
    }
    expect(r.summary).toEqual([
      "- OCTX-891 RETRY attempt=1 file=test/a.test.ts signal=exit-124 exit=124 next_attempt=2 max_attempts=3",
      "- OCTX-891 RETRY-GREEN attempt=2 file=test/a.test.ts passed after 1 raced attempt(s)",
    ]);
  });

  test("the 180s refusal floor: 179s remaining refuses up front, 180s still runs", () => {
    const refused = runArm([{ status: 0, output: GREEN }], { startSeconds: 1821 });
    expect(refused.status).toBe(1);
    expect(refused.invocations).toEqual([]);
    expect(refused.summary).toHaveLength(1);
    expect(refused.summary[0]).toMatch(
      /^- OCTX-891 RETRY-RED attempt=1 file=test\/a\.test\.ts reason=budget waited=\d+s budget=2000s max_attempts=3$/,
    );

    const allowed = runArm([{ status: 0, output: GREEN }], { startSeconds: 1820 });
    expect(allowed.status).toBe(0);
    expect(allowed.invocations).toHaveLength(1);
    expect(allowed.invocations[0]).toContain("--timeout-seconds 180");
  });

  test("the budget clip is recomputed at every loop top, so a long attempt 1 leaves attempt 2 under the floor", () => {
    // N7 of lore-cli-review-95b. Clock starts at 1819s: attempt 1 gets 181s (allowed, just above
    // the 180s floor). It consumes 3s, so at the loop top attempt 2 sees under 180s remaining and
    // is refused before running. Hoisting the clip above `while true` would freeze attempt 2 at
    // 181s and invoke the guard twice.
    const r = runArm([{ status: 124, output: "HUNG\n", sleepSeconds: 3 }], { startSeconds: 1819 });
    expect(r.status).toBe(1);
    expect(r.invocations).toHaveLength(1);
    const firstWall = Number(/--timeout-seconds (\d+)/.exec(r.invocations[0] ?? "")?.[1]);
    expect(firstWall).toBeGreaterThanOrEqual(180);
    expect(firstWall).toBeLessThanOrEqual(182);
    expect(r.summary).toHaveLength(2);
    expect(r.summary[0]).toBe(
      "- OCTX-891 RETRY attempt=1 file=test/a.test.ts signal=exit-124 exit=124 next_attempt=2 max_attempts=3",
    );
    expect(r.summary[1]).toMatch(
      /^- OCTX-891 RETRY-RED attempt=2 file=test\/a\.test\.ts reason=budget waited=\d+s budget=2000s max_attempts=3$/,
    );
    expect(r.stdout).toMatch(
      /::error::OCTX-891 RETRY-RED attempt=2 file=test\/a\.test\.ts reason=budget waited=\d+s budget=2000s max_attempts=3/,
    );
  }, 15000);

  test("a clipped-wall exit 125 on attempt 1 records RETRY-RED reason=budget even without a retry", () => {
    // B2(a) of lore-cli-review-95b: wall 500s (< 600s) and lore_retried is still 0.
    const r = runArm([{ status: 125, output: "still printing\n" }], { startSeconds: 1500 });
    expect(r.status).toBe(1);
    expect(r.invocations).toHaveLength(1);
    expect(r.summary).toHaveLength(1);
    expect(r.summary[0]).toMatch(
      /^- OCTX-891 RETRY-RED attempt=1 file=test\/a\.test\.ts reason=budget exit=125 wall=\d+s$/,
    );
    const wall = Number(/wall=(\d+)s$/.exec(r.summary[0] ?? "")?.[1]);
    expect(wall).toBeGreaterThanOrEqual(480);
    expect(wall).toBeLessThanOrEqual(500);
    expect(r.stdout).toMatch(
      /::error::OCTX-891 RETRY-RED attempt=1 file=test\/a\.test\.ts reason=budget exit=125 wall=\d+s: attempt 1 was still running after the \d+s clipped wall backstop \(exit 125\)/,
    );
  });

  test("a clipped-wall 125 after a race retry emits a terminal RETRY-RED reason=budget bullet", () => {
    // B2(a) of lore-cli-review-95b: the verdict's clipped-attempt shape. Clock starts at 1500s
    // so attempt 1 and attempt 2 each get ~500s; attempt 2 ends 125.
    const r = runArm(
      [
        { status: 124, output: "HUNG\n" },
        { status: 125, output: "still printing\n" },
      ],
      { startSeconds: 1500 },
    );
    expect(r.status).toBe(1);
    expect(r.invocations).toHaveLength(2);
    expect(r.summary).toHaveLength(2);
    expect(r.summary[0]).toBe(
      "- OCTX-891 RETRY attempt=1 file=test/a.test.ts signal=exit-124 exit=124 next_attempt=2 max_attempts=3",
    );
    expect(r.summary[1]).toMatch(
      /^- OCTX-891 RETRY-RED attempt=2 file=test\/a\.test\.ts reason=budget exit=125 wall=\d+s$/,
    );
    const wall = Number(/wall=(\d+)s$/.exec(r.summary[1] ?? "")?.[1]);
    expect(wall).toBeGreaterThanOrEqual(480);
    expect(wall).toBeLessThanOrEqual(500);
    expect(r.stdout).toMatch(
      /::error::OCTX-891 RETRY-RED attempt=2 file=test\/a\.test\.ts reason=budget exit=125 wall=\d+s:/,
    );
  });

  test("a 125 after a race retry carries RETRY-RED even when the wall is the full 600s", () => {
    // B2(a) of lore-cli-review-95b, the `lore_retried > 0` leg on its own.
    const r = runArm([
      { status: 124, output: "HUNG\n" },
      { status: 125, output: "still printing\n" },
    ]);
    expect(r.status).toBe(1);
    expect(r.invocations).toHaveLength(2);
    expect(r.summary).toEqual([
      "- OCTX-891 RETRY attempt=1 file=test/a.test.ts signal=exit-124 exit=124 next_attempt=2 max_attempts=3",
      "- OCTX-891 RETRY-RED attempt=2 file=test/a.test.ts reason=budget exit=125 wall=600s",
    ]);
    expect(r.stdout).toContain("OCTX-891 RETRY-RED attempt=2 file=test/a.test.ts reason=budget exit=125 wall=600s");
  });

  test("a raced file reruns alone", () => {
    const r = runArm(
      [
        { status: 1, output: "error: EEXIST: file already exists, epoll_ctl\n" + RAN },
        { status: 0, output: GREEN },
        { status: 0, output: GREEN },
      ],
      { files: ["test/a.test.ts", "test/b.test.ts"] },
    );
    expect(r.status).toBe(0);
    expect(r.invocations).toEqual([
      guardArgv("test/a.test.ts"),
      guardArgv("test/a.test.ts"),
      guardArgv("test/b.test.ts"),
    ]);
    expect(r.summary).toEqual([
      "- OCTX-891 RETRY attempt=1 file=test/a.test.ts signal=eexist exit=1 next_attempt=2 max_attempts=3",
      "- OCTX-891 RETRY-GREEN attempt=2 file=test/a.test.ts passed after 1 raced attempt(s)",
    ]);
  });

  test("an own failure beside EEXIST is red and later files still run", () => {
    const r = runArm(
      [
        {
          status: 1,
          output: "error: EEXIST: file already exists, epoll_ctl\n" + "error: timed out waiting for native pid\n" + RAN,
        },
        { status: 0, output: GREEN },
      ],
      { files: ["test/a.test.ts", "test/b.test.ts"] },
    );
    expect(r.status).toBe(1);
    expect(r.invocations).toEqual([guardArgv("test/a.test.ts"), guardArgv("test/b.test.ts")]);
    expect(r.summary).toEqual([]);
    expect(r.stdout).toContain("OCTX-952 NOT-RETRIED file=test/a.test.ts");
    expect(r.stdout).toContain("red test files: test/a.test.ts");
  });

  test("green without a Ran line is red", () => {
    const r = runArm([{ status: 0, output: "ok\n" }]);
    expect(r.status).toBe(1);
    expect(r.invocations).toEqual([guardArgv("test/a.test.ts")]);
    expect(r.summary).toEqual([]);
    expect(r.stdout).toContain("without a 'Ran ... across 1 file' line");
  });

  test("a marked fail followed by a segfault (139) without a Ran line is red and not retried", () => {
    const r = runArm([
      {
        status: 139,
        output: "(fail) stub hung test [10001.00ms]\n  ^ this test timed out after 10000ms.\n",
      },
      { status: 0, output: GREEN },
    ]);
    expect(r.status).toBe(1);
    expect(r.invocations).toHaveLength(1);
    expect(r.summary).toEqual([]);
    expect(r.stdout).toContain("red test files: test/a.test.ts");
  });

  test("process.exit(1) after EEXIST without a Ran line is red and not retried", () => {
    const r = runArm([
      { status: 1, output: "error: EEXIST: file already exists, epoll_ctl\n" },
      { status: 0, output: GREEN },
    ]);
    expect(r.status).toBe(1);
    expect(r.invocations).toHaveLength(1);
    expect(r.summary).toEqual([]);
    expect(r.stdout).toContain("OCTX-952 NOT-RETRIED file=test/a.test.ts");
  });
});

describePosix("OCTX-952: the macOS Test arm runs every listed file and goes red on a failure", () => {
  test("a failing file makes the job red, and the later files still run", () => {
    const r = runArm(
      [
        {
          status: 1,
          output: "(fail) product test [12.00ms]\n" + RAN,
        },
        { status: 0, output: GREEN },
      ],
      { files: ["test/a.test.ts", "test/b.test.ts"], arm: MAC_ARM },
    );
    expect(r.status).toBe(1);
    expect(r.invocations).toEqual([macGuardArgv("test/a.test.ts"), macGuardArgv("test/b.test.ts")]);
    expect(r.summary).toEqual([]);
    expect(r.stdout).toContain("red test files: test/a.test.ts");
  });
});

describePosix("scripts/ci-ubuntu-shards.sh partitions the suite exhaustively (OCTX-952)", () => {
  function git(dir: string, args: string[]): void {
    const result = spawnSync("git", args, { cwd: dir, encoding: "utf8" });
    if (result.status !== 0) {
      throw new Error(`git ${args.join(" ")} exited ${result.status}: ${result.stderr}`);
    }
  }

  function runShards(dir: string): { status: number; stdout: string; stderr: string } {
    const result = spawnSync("bash", [SHARDS_SCRIPT, dir], { encoding: "utf8", cwd: REPO_ROOT });
    return { status: result.status ?? -1, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
  }

  test("the partition lists every test file once", () => {
    const dir = mkdtempSync(join(tmpdir(), "octx952-shards-"));
    try {
      git(dir, ["init", "-q"]);
      for (const file of [
        "test/zeta.test.ts",
        "test/alpha.test.ts",
        "tests/mod.test.tsx",
        "scripts/helper.test.mjs",
        "src/unit.spec.tsx",
        "test/helper.ts",
      ]) {
        mkdirSync(join(dir, dirname(file)), { recursive: true });
        writeFileSync(join(dir, file), "// fixture\n");
      }
      git(dir, ["add", "-A"]);
      const r = runShards(dir);
      expect(r.status).toBe(0);
      const lines = r.stdout.split("\n").filter(Boolean);
      expect(lines).toEqual([
        "scripts/helper.test.mjs",
        "src/unit.spec.tsx",
        "test/alpha.test.ts",
        "test/zeta.test.ts",
      ]);
      expect(new Set(lines).size).toBe(lines.length);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("the partition fails on zero files and on an untracked test file", () => {
    const empty = mkdtempSync(join(tmpdir(), "octx952-shards-zero-"));
    try {
      git(empty, ["init", "-q"]);
      const r = runShards(empty);
      expect(r.status).toBe(1);
      expect(r.stdout).toBe("");
      expect(r.stderr).toContain("no test files found");
    } finally {
      rmSync(empty, { recursive: true, force: true });
    }

    const untracked = mkdtempSync(join(tmpdir(), "octx952-shards-untracked-"));
    try {
      git(untracked, ["init", "-q"]);
      mkdirSync(join(untracked, "test"), { recursive: true });
      writeFileSync(join(untracked, "test", "tracked.test.ts"), "// fixture\n");
      writeFileSync(join(untracked, "test", "untracked.test.ts"), "// fixture\n");
      git(untracked, ["add", "test/tracked.test.ts"]);
      const r = runShards(untracked);
      expect(r.status).toBe(1);
      expect(r.stdout).toBe("");
      expect(r.stderr).toContain("the partition is not the test files on disk");
    } finally {
      rmSync(untracked, { recursive: true, force: true });
    }
  });
});
