#!/usr/bin/env bash
#
# Classify a `bun test` log for the known Linux epoll registration race (LCLI-507), so the
# ubuntu CI step can decide whether a failed run is that race or a product-test failure.
#
# WHY THIS EXISTS. The race has a THIRD presentation that the original guard (LCLI-507, which
# fires on `error: EEXIST: file already exists, epoll_ctl` or exit 124) does not cover: it hangs
# a handful of tests, each dies at its own per-test budget, the suite then COMPLETES with those
# as failures, and the exit code is neither 124 nor accompanied by the EEXIST line -- so the
# guard stayed blind and the job failed on its first and only run. Measured on 2026-09-30 across
# five failed attempts on opum-ai/lore-cli#446, whose logs consist SOLELY of
# `(fail) <name> [10000.xxms]` lines with no assertion-duration failure among them.
#
# THE RULE, and it is deliberately about the WHOLE RUN rather than about finding one bad line: a
# run is retryable only when it failed AND every failing test is a marker-confirmed timeout at or
# above the per-test budget (OCTX-952, DEC-317 (a62)). A test killed by bun's own per-test timer
# is reported as `(fail) <name> [<ms>ms]` followed directly by `  ^ this test timed out after
# <N>ms.`; an assertion failure prints an `error:` block and no marker. A duration at or above the
# budget alone is NOT a hang (job 156394407725's 15116ms assertion was scored as one), so the
# marker is required as well as the budget check. Any other `error:` line makes the run fatal,
# because an assertion failure is a product signal that a retry must not paper over.
#
# Every `# Unhandled error between tests` header is a failure of its own: in `race` mode each such
# block must contain an accepted race line, and in default mode no header is allowed at all. A
# named error line (`TypeError:`, `LoreError:`, or any `...Error:`) is counted as an own error.
# Such a block ends at its closing line of dashes, so a race line printed later does not match it.
# Only an exit status of 1 (ordinary failure) or 124 (hang guard) can be retried, in every mode and
# on every system; any other status, or none, is a crash or an unknown outcome. A line holding
# `panic(` or `Segmentation fault` shows a crash of bun itself and is fatal whatever the status.
# Unless the exit status is 124 (the hang guard killed the run before bun could print its
# summary), the log must also contain bun's `Ran ... tests across ... files.` line: a crash or an
# early process.exit(1) must never be retried.
#
# Usage: ci-flake-classify.sh <log-path> <per-test-timeout-ms> [default|race] [exit-status]
# Exit:  0 = retryable (every failure is a marker-confirmed hang; hung tests are printed to stdout)
#        1 = fatal     (at least one failure is not a hang, the log records no failures, the exit
#                       status is not 1 or 124 or was omitted, or the log shows a crash)
#        2 = usage error
set -euo pipefail

if [[ $# -lt 2 || $# -gt 4 ]]; then
  echo "usage: $(basename "$0") <log-path> <per-test-timeout-ms> [default|race] [exit-status]" >&2
  exit 2
fi

log="$1"
budget="$2"
mode="${3:-default}"
status="${4:-}"

if [[ "$mode" != "default" && "$mode" != "race" ]]; then
  echo "mode must be 'default' or 'race' when supplied, got: ${mode}" >&2
  exit 2
fi

if [[ $# -eq 4 && ! "$status" =~ ^[0-9]+$ ]]; then
  echo "exit status must be an integer number, got: ${status}" >&2
  exit 2
fi

if [[ ! -r "$log" ]]; then
  echo "cannot read log: ${log}" >&2
  exit 2
fi

if ! [[ "$budget" =~ ^[0-9]+$ ]]; then
  echo "per-test budget must be an integer number of milliseconds, got: ${budget}" >&2
  exit 2
fi

# Bun reports a failure as:  (fail) <name> [123.45ms]
# A test killed by its own budget is reported at (or a hair above) that budget -- the timeout
# fires first and the duration is measured after -- and the NEXT line is its timeout marker.
# Anything below the budget finished on its own, which means the assertion failed rather than the
# runtime hanging. THE LAST BRACKET, not the first, and that is a correctness requirement rather
# than a style choice: a test's NAME may itself contain a duration-looking bracket, and reading
# the first one would score a genuine assertion failure as a hang -- the wrong direction, since
# it is exactly the failure the rule exists to keep fatal. Anchoring to the end of the line,
# allowing only trailing whitespace after the bracket, is what selects the recorded duration bun
# appends last; the per-line CR strip at the top makes a CRLF log take the same path.
# In `race` mode (used only for the EEXIST/exit-124 branch) the two measured race cascade lines
# -- EEXIST itself and bun's "Cannot call X() after the test run has completed" -- are not counted
# as own errors; every other error: line is. Each `# Unhandled error between tests` header opens a
# block that must contain an accepted race line in race mode; default mode allows no header. The
# block ends at its second line of dashes, as bun prints it. A named error line is an own failure in
# every mode. A crash line of bun, or an exit status other than 1 and 124, is fatal. Finally,
# unless the exit status is 124, bun's
# `Ran ... tests across ... files.` line must be present so a crash or early exit is not retried.
# No apostrophes in these comments -- this program is inside a single-quoted shell string.
awk -v budget="$budget" -v mode="$mode" -v status="$status" '
  function finish_block() {
    if (in_block) {
      if (mode == "race" && !block_matched) unmatched++
      in_block = 0
    }
  }
  { sub(/\r$/, "") }
  /panic\(|Segmentation fault/ { crashed++ }
  waiting {
    waiting = 0
    if ($0 ~ /^  \^ this test timed out after [0-9]+ms\.[ \t]*$/) { hung++; if (!seen[line]++) print line }
  }
  /^\(fail\) / {
    failures++
    if (match($0, /\[[0-9]+(\.[0-9]+)?ms\][ \t]*$/)) {
      # Strip the ms] suffix explicitly rather than leaning on awk numeric-prefix conversion:
      # RLENGTH includes the trailing run, so a subtraction would have to know its length, and a
      # silent parse failure here would score a hang. No apostrophes in these comments -- this
      # program is inside a single-quoted shell string, where one would end it.
      token = substr($0, RSTART + 1, RLENGTH)
      sub(/ms\].*$/, "", token)
      if (token + 0 >= budget) { waiting = 1; line = $0 }
    }
  }
  /^# Unhandled error between tests[ \t]*$/ {
    finish_block()
    headers++
    in_block = 1
    block_matched = 0
    dashes = 0
    next
  }
  in_block && /^-------------------------------[ \t]*$/ {
    if (++dashes == 2) finish_block()
    next
  }
  /^Ran [0-9]+ tests? across [0-9]+ files?\./ { ran++; next }
  /^error: / {
    race = ($0 == "error: EEXIST: file already exists, epoll_ctl" || $0 ~ /^error: Cannot call [A-Za-z]+\(\) after the test run has completed$/)
    if (mode == "race" && race) {
      if (in_block) block_matched = 1
    } else {
      own++
    }
    next
  }
  /^(Error|[A-Za-z_$][A-Za-z0-9_$]*Error):/ { own++; next }
  END {
    finish_block()
    if (status != "1" && status != "124") exit 1
    if (crashed > 0) exit 1
    if (status != "124" && ran == 0) exit 1
    if (own > 0 || hung != failures) exit 1
    if (mode != "race" && (failures == 0 || headers > 0)) exit 1
    if (mode == "race" && unmatched > 0) exit 1
    exit 0
  }
' "$log"
