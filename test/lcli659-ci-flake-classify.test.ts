/**
 * LCLI-659 / OCTX-952: the Linux epoll race's THIRD presentation, and the classifier that recognises it.
 *
 * The race (LCLI-507) was guarded on two signals -- the `EEXIST ... epoll_ctl` line, or a run
 * killed by the `timeout --kill-after=10s 6m` wrapper (10m since OCTX-844) with exit 124. On 2026-09-30 five
 * consecutive runs of opum-ai/lore-cli#446 failed without either signal: the race hung a few
 * tests, each died at its own per-test budget, and the suite COMPLETED with those as failures.
 * `scripts/ci-flake-classify.sh` is the recognition step for that shape, and these tests drive
 * it as a program -- fabricating logs and reading its exit status -- rather than asserting that
 * ci.yml contains a particular string.
 *
 * The rule the tests pin is the ruling's, not an implementation detail: retryable only when
 * EVERY failing test carries bun 1.3.14's timeout marker at the per-test budget. A duration at or
 * above the budget without that marker is an assertion (or other own) failure, never a hang: one
 * such failure makes the run fatal even when other failures are hangs, because an assertion
 * failure is a product signal a retry must not paper over.
 */

import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SCRIPT = join(import.meta.dir, "..", "scripts", "ci-flake-classify.sh");
const CI_PATH = join(import.meta.dir, "..", ".github", "workflows", "ci.yml");
const BUDGET_MS = 10_000;
const RAN = "Ran 1 test across 1 file. [0.01s]\n";

/** Runs the classifier over a fabricated log and returns its exit status and stdout. */
function classify(
  logContents: string,
  budget = BUDGET_MS,
  mode: "default" | "race" = "default",
  status = 1,
): { status: number; stdout: string } {
  const dir = mkdtempSync(join(tmpdir(), "lcli-659-classify-"));
  try {
    const logPath = join(dir, "lore-bun-test.log");
    writeFileSync(logPath, logContents);
    const args = [SCRIPT, logPath, String(budget), mode, String(status)];
    const result = spawnSync("bash", args, { encoding: "utf8" });
    if (result.error) throw result.error;
    return { status: result.status ?? -1, stdout: result.stdout };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function fixture(name: string): string {
  return readFileSync(join(import.meta.dir, "fixtures", "OCTX-952", name), "utf8");
}

// Bun 1.3.14 prints the timeout marker on the line directly after the (fail) line.
const hang = (name: string, ms = 10_000.17) =>
  `(fail) ${name} [${ms}ms]\n  ^ this test timed out after ${BUDGET_MS}ms.\n`;
const assertion = (name: string, ms = 12.34) => `(fail) ${name} [${ms}ms]\n`;

describe("LCLI-659 CI flake classifier", () => {
  test("retryable when EVERY failure hung at the per-test budget, and it names them", () => {
    const result = classify(hang("A4 registry read-back") + hang("shell-guard as a PreToolUse hook", 10_000.22) + RAN);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("A4 registry read-back");
    expect(result.stdout).toContain("shell-guard as a PreToolUse hook");
  });

  test("FATAL on an assertion failure alone -- a product signal is never retried", () => {
    const result = classify(assertion("a product test > a real assertion") + RAN);
    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
  });

  test("FATAL when a hang is mixed with an assertion failure, even though a hang is present", () => {
    // The case the ruling singles out: one bad assertion makes the whole run fatal rather than
    // letting the hang alongside it carry the run into a retry.
    const result = classify(hang("hanging test > never returns") + assertion("product test > a real assertion") + RAN);
    expect(result.status).toBe(1);
  });

  test("FATAL when the run failed but the log records no failing test at all", () => {
    // A non-zero status with nothing to classify must not be treated as a hang: the classifier
    // is what authorises a retry, and "no evidence" is not evidence of the race.
    const result = classify("(pass) everything is fine [1.00ms]\n" + RAN);
    expect(result.status).toBe(1);
  });

  test("a test that finishes just UNDER the budget is a failure, not a hang", () => {
    expect(classify(assertion("slow but finished", 9_999) + RAN).status).toBe(1);
    expect(classify(hang("exactly at the budget", 10_000) + RAN).status).toBe(0);
  });

  test("a duration-looking bracket in a test's NAME is not the recorded duration", () => {
    // Review F1. The parse must take the LAST bracket: a genuine assertion failure whose name
    // contains a bracket at or above the budget would otherwise be scored as a hang -- the wrong
    // direction, since it is exactly the failure this rule exists to keep fatal. The mutant that
    // reads the first bracket again reddens this case and nothing else.
    const result = classify(assertion("reads the [10000ms] budget marker") + RAN);
    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
  });

  test("a duration-LESS failing line stays fatal even when its name carries a bracket", () => {
    // The residual the review measured on the looser anchor: with only the name's bracket present
    // (a truncated or abnormal line), the end-anchor still parsed it as a duration and scored a
    // hang. Anchoring to the bracket plus trailing whitespace only makes that line unparseable,
    // and an unparseable failure is fatal rather than retryable.
    const result = classify("(fail) reads the [10000ms] budget marker\n" + RAN);
    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
  });

  test("trailing whitespace after the duration does not change the verdict", () => {
    // The stricter anchor must not turn an ordinary trailing space or tab into a parse failure:
    // that would flip a real hang from retryable to fatal, the other direction.
    expect(classify(hang("space after", 10_000.17).replace("\n", " \n") + RAN).status).toBe(0);
    expect(classify(hang("tab after", 10_000.17).replace("\n", "\t\n") + RAN).status).toBe(0);
  });

  test("a CRLF log takes the same path, so a carriage return is not a missed retry", () => {
    // Review F2: the tolerance was correct but unpinned, and an end-anchored mutant that ignores
    // the trailing CR flips this from retryable to fatal with every other case still green.
    const result = classify((hang("one") + hang("two") + RAN).replace(/\n/g, "\r\n"));
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("one");
    expect(result.stdout).toContain("two");
  });

  test("each hung test is NAMED once, though bun prints every failure twice", () => {
    // Bun reports a failure inline and again in its summary. The counts stay as they are -- the
    // equality the verdict rests on is scale-invariant -- but the list a human reads should not
    // repeat itself.
    const twice = hang("duplicated failure");
    const result = classify(twice + twice + RAN);
    expect(result.status).toBe(0);
    expect(result.stdout.split("\n").filter((line) => line.includes("duplicated failure")).length).toBe(1);
  });

  test("it refuses a missing log or a non-numeric budget rather than guessing", () => {
    const dir = mkdtempSync(join(tmpdir(), "lcli-659-usage-"));
    try {
      const missing = spawnSync("bash", [SCRIPT, join(dir, "nope.log"), String(BUDGET_MS)], { encoding: "utf8" });
      expect(missing.status).toBe(2);
      const logPath = join(dir, "log");
      writeFileSync(logPath, hang("x"));
      const badBudget = spawnSync("bash", [SCRIPT, logPath, "ten"], { encoding: "utf8" });
      expect(badBudget.status).toBe(2);
      const badMode = spawnSync("bash", [SCRIPT, logPath, String(BUDGET_MS), "bogus"], { encoding: "utf8" });
      expect(badMode.status).toBe(2);
      const badStatus = spawnSync("bash", [SCRIPT, logPath, String(BUDGET_MS), "race", "nope"], {
        encoding: "utf8",
      });
      expect(badStatus.status).toBe(2);
      const tooMany = spawnSync("bash", [SCRIPT, logPath, String(BUDGET_MS), "race", "1", "extra"], {
        encoding: "utf8",
      });
      expect(tooMany.status).toBe(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("the real 2026-09-30 failing run classifies as retryable", () => {
    // The five red attempts' logs consisted solely of failures at the per-test budget; this is
    // that shape transcribed from the run (with bun's marker line), so a future narrowing of the
    // classifier has to face the evidence that motivated it.
    const real =
      hang("A4 registry read-back > the checker unable to read its input: NOT-CONFIRMED, 'nothing was verified'") +
      hang(
        "release.yml's publish step stages seven of eight tarballs (LCLI-621) > positive control: six platforms at X",
        10_002.4,
      ) +
      hang("shell-guard as a PreToolUse hook > exits 2 with the rule on stderr for a refused Bash command", 10_000.22) +
      RAN;
    expect(classify(real).status).toBe(0);
  });

  test("OCTX-952: job 156394407725's 15116ms assertion is fatal", () => {
    // Transcribed from the job log (the supplied log records [15116.27ms]); the assertion block
    // carries no bun timeout marker, so it is a product failure at any duration, never a hang.
    const real = fixture("assertion-15116ms.txt") + RAN;
    const normal = classify(real);
    expect(normal.status).toBe(1);
    expect(normal.stdout).toBe("");
    const race = classify(real, BUDGET_MS, "race");
    expect(race.status).toBe(1);
    expect(race.stdout).toBe("");
  });

  test("OCTX-952: a 60000.12ms failure without the marker is fatal", () => {
    const result = classify(assertion("an assertion that ran long", 60_000.12) + RAN);
    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
  });

  test("OCTX-952: a marker plus an error line is fatal", () => {
    const result = classify(hang("a hung test") + "error: expect(received).toBe(expected)\n" + RAN);
    expect(result.status).toBe(1);
  });

  test("OCTX-952: the real bun 1.3.14 timeout is retryable, also as CRLF", () => {
    const real = fixture("timeout.txt") + RAN;
    const result = classify(real);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("scripts/promote-latest.mjs: the clean case (LCLI-621)");
    expect(result.stdout).toContain("--promote records every prior latest first");
    expect(result.stdout).toContain("--dry-run reads everything");
    expect(classify(real, BUDGET_MS, "race").status).toBe(0);
    const crlf = real.replace(/\n/g, "\r\n");
    const crlfResult = classify(crlf);
    expect(crlfResult.status).toBe(0);
    expect(crlfResult.stdout).toContain("scripts/promote-latest.mjs: the clean case (LCLI-621)");
  });

  test("OCTX-952: race mode accepts EEXIST and its cascade only", () => {
    const real = fixture("eexist.txt") + RAN;
    const normal = classify(real);
    expect(normal.status).toBe(1);
    expect(normal.stdout).toBe("");
    const race = classify(real, BUDGET_MS, "race");
    expect(race.status).toBe(0);
  });

  test("OCTX-952: race mode refuses EEXIST beside an own error", () => {
    const real = fixture("eexist-own-error.txt") + RAN;
    expect(classify(real).status).toBe(1);
    const race = classify(real, BUDGET_MS, "race");
    expect(race.status).toBe(1);
  });

  test("OCTX-952: a named error between tests is fatal in race mode even beside EEXIST", () => {
    const input =
      "error: EEXIST: file already exists, epoll_ctl\n" +
      "# Unhandled error between tests\n" +
      "TypeError: x is not a function\n" +
      RAN;
    expect(classify(input, BUDGET_MS, "race").status).toBe(1);
    expect(classify(input).status).toBe(1);
  });

  test("OCTX-952: a marked timeout followed by a header and a LoreError is fatal in default mode", () => {
    const input =
      hang("a hung test") +
      "# Unhandled error between tests\n" +
      "-------------------------------\n" +
      "LoreError: product failure between tests\n" +
      "-------------------------------\n" +
      RAN;
    expect(classify(input).status).toBe(1);
  });

  test("OCTX-952: every header needs an accepted race line in race mode, and default mode allows none", () => {
    const matched =
      "# Unhandled error between tests\n" +
      "-------------------------------\n" +
      "error: EEXIST: file already exists, epoll_ctl\n" +
      "-------------------------------\n" +
      RAN;
    expect(classify(matched, BUDGET_MS, "race").status).toBe(0);
    expect(classify(matched).status).toBe(1);

    const hangWithHeader = hang("a hung test") + "# Unhandled error between tests\n" + RAN;
    expect(classify(hangWithHeader).status).toBe(1);

    const unmatched =
      "# Unhandled error between tests\n" +
      "-------------------------------\n" +
      "no error line in this block\n" +
      "-------------------------------\n" +
      RAN;
    expect(classify(unmatched, BUDGET_MS, "race").status).toBe(1);
  });

  test("OCTX-952: a marked fail followed by a segfault (139) without a Ran line is fatal", () => {
    const crashed = hang("a hung test");
    expect(classify(crashed, BUDGET_MS, "default", 139).status).toBe(1);
    expect(classify(crashed + RAN, BUDGET_MS, "default", 1).status).toBe(0);
  });

  test("OCTX-952: process.exit(1) after EEXIST without a Ran line is never retried", () => {
    const earlyExit = "error: EEXIST: file already exists, epoll_ctl\n";
    expect(classify(earlyExit, BUDGET_MS, "race", 1).status).toBe(1);
    expect(classify(earlyExit + RAN, BUDGET_MS, "race", 1).status).toBe(0);
  });

  test("OCTX-952: exit 124 is the one status that needs no Ran line", () => {
    expect(classify("error: EEXIST: file already exists, epoll_ctl\n", BUDGET_MS, "race", 124).status).toBe(0);
  });

  test("OCTX-952: a crash status after the Ran line is never retried, in either mode", () => {
    const hung = "(fail) t [10001.00ms]\n  ^ this test timed out after 10000ms.\n" + RAN;
    expect(classify(hung, BUDGET_MS, "default", 139).status).toBe(1);
    const raced = "# Unhandled error between tests\nerror: EEXIST: file already exists, epoll_ctl\n" + RAN;
    expect(classify(raced, BUDGET_MS, "race", 139).status).toBe(1);
    for (const status of [2, 125, 134, 137]) {
      expect(classify(hung, BUDGET_MS, "default", status).status).toBe(1);
      expect(classify(raced, BUDGET_MS, "race", status).status).toBe(1);
    }
  });

  test("OCTX-952: a Windows crash code is never retried", () => {
    // 0xC0000005, an access violation, as a shell reports it unsigned.
    expect(classify(hang("a hung test") + RAN, BUDGET_MS, "default", 3_221_225_477).status).toBe(1);
  });

  test("OCTX-952: status 1 and 124 still retry the real fixtures", () => {
    for (const status of [1, 124]) {
      expect(classify(fixture("timeout.txt") + RAN, BUDGET_MS, "default", status).status).toBe(0);
      expect(classify(fixture("eexist.txt") + RAN, BUDGET_MS, "race", status).status).toBe(0);
    }
  });

  test("OCTX-952: an omitted or empty exit status is never retried", () => {
    const dir = mkdtempSync(join(tmpdir(), "lcli-659-status-"));
    try {
      const logPath = join(dir, "log");
      writeFileSync(logPath, hang("x") + RAN);
      const args = [SCRIPT, logPath, String(BUDGET_MS), "default"];
      expect(spawnSync("bash", args, { encoding: "utf8" }).status).toBe(1);
      expect(spawnSync("bash", [...args, ""], { encoding: "utf8" }).status).toBe(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("OCTX-952: a crash line of bun itself is fatal even with status 1 or 124", () => {
    for (const line of ["panic(main thread): unreachable\n", "Segmentation fault at address 0x0\n"]) {
      for (const status of [1, 124]) {
        expect(classify(hang("a hung test") + line + RAN, BUDGET_MS, "default", status).status).toBe(1);
        expect(classify(fixture("eexist.txt") + line + RAN, BUDGET_MS, "race", status).status).toBe(1);
      }
    }
  });

  test("OCTX-952: a race line printed after a block has closed does not match that header", () => {
    const late =
      "# Unhandled error between tests\n" +
      "-------------------------------\n" +
      "no error line in this block\n" +
      "-------------------------------\n" +
      "error: EEXIST: file already exists, epoll_ctl\n" +
      RAN;
    expect(classify(late, BUDGET_MS, "race").status).toBe(1);
  });

  test("ci.yml actually calls the classifier, with the same budget it runs the suite with", () => {
    const testScript = readFileSync(CI_PATH, "utf8");
    // Assembled rather than written as one literal, the idiom this repository already uses for
    // shell substitutions in assertions (see ci-workflow.test.ts's retry-condition checks).
    // The trailing redirect is what makes this the UBUNTU leg's call and not the
    // windows leg's: LCLI-516 added an identical classifier call with no redirect,
    // so the redirect is what keeps this assertion failing if the ubuntu call is
    // removed while the windows one stays.
    expect(testScript).toContain(
      'bash scripts/ci-flake-classify.sh "$' +
        '{lore_bun_log}" "$' +
        '{lore_per_test_ms}" default "$' +
        '{lore_bun_status}" > "$' +
        '{lore_hung_log}"',
    );
    expect(testScript).toContain("lore_per_test_ms=10000");
    // DEC-341 / OCTX-891: ONE guarded invocation runs in a bounded loop of three attempts (up to
    // two retries) under a 2000s step budget; a test that hangs every time must still fail the
    // job, the 10m wrapper is gone (the hang guard's 120s silence + wall replace it), and each
    // attempt's wall is min(600, the remaining budget) (B1 of lore-cli-review-95a).
    expect(testScript).toContain("lore_job_budget_s=2000");
    expect(testScript).toContain(
      'node scripts/run-hang-guarded.mjs --silence-seconds 120 --timeout-seconds "$' +
        '{lore_wall_s}" -- bun test --isolate --max-concurrency=1 --timeout="$' +
        '{lore_per_test_ms}"',
    );
    expect(testScript).toContain("lore_max_attempts=3");
    expect(testScript).toContain("while true; do");
    expect(testScript).not.toContain("timeout --kill-after=10s 10m bun test");
    // A retry-green must be legible as one, in the log, rather than looking like a clean run.
    expect(testScript).toContain("RETRY-GREEN");
  });
});
