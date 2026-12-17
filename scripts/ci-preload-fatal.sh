#!/usr/bin/env bash
#
# Refuse a retry when the failed attempt's log carries a preload fatal (OCTX-879).
#
# WHY THIS EXISTS. test/preload-symlink-guard.ts fails the run when the host runtime or the home
# npm tree changed during the test run. That is a HOST-STATE condition: re-running cannot fix it,
# and a retry that goes green hides both the change and the evidence for it. The ubuntu Test arm
# retries on the LCLI-507 epoll race (`error: EEXIST: file already exists, epoll_ctl`, or the
# hang-guard exit 124) and on the LCLI-659 per-test-hang shape, up to twice since DEC-341/OCTX-891.
# NEITHER retry decision requires the ABSENCE of other failures, so a log carrying both a race
# signal and a preload refusal would be retried. The ubuntu arm runs this FIRST before every retry
# and refuses.
#
# IT MATCHES ONE SENTINEL, NOT A LIST OF MESSAGES. Every deliberate fatal the preload throws
# begins with PRELOAD_FATAL_SENTINEL ("OCTX870_PRELOAD_FATAL:"). Measured on the pinned Bun 1.3.14
# (2026-12-11) for all THREE routes -- a load-time preload throw, an afterEach throw and an
# afterAll throw, including the multi-line afterAll the ~/.npm check emits -- Bun prints:
#
#     error: OCTX870_PRELOAD_FATAL: <first line of the message>
#
# at column 0. THIS ANCHOR IS LOAD-BEARING. An earlier version listed message fragments and
# grepped for them anywhere in the log; Bun also prints `(pass) <describe> > <test name> [Xms]` for
# every passing test, and the guard suite's test names QUOTE those messages, so that version
# refused every retry on any attempt that ran the suite (measured in a real ubuntu job log, run
# 48810616853 job 150072871110: `(pass) ... > red: "changed during the test run" ...`). A line
# that starts with `(` -- `(pass)`, `(fail)`, `(skip)` -- can never match `^error: `.
#
# Scope: the ubuntu arm only. Windows and macOS retry only when EVERY failing test hung at the
# per-test budget (scripts/ci-flake-classify.sh) or, on macOS, on the silent-wedge exit 124. A
# preload refusal is neither, so neither arm reaches a retry for one.
#
# Usage: ci-preload-fatal.sh <log-path>
# Exit:  0 = no sentinel (a retry may proceed)
#        1 = the sentinel matched; the first matching line is printed on stdout, alone
#        2 = usage error, an unreadable/unscannable log, or grep failed (the caller fails closed)
set -euo pipefail

if [[ $# -ne 1 ]]; then
  echo "usage: $(basename "$0") <log-path>" >&2
  exit 2
fi

log="$1"

if [[ ! -r "$log" ]]; then
  echo "cannot read log: ${log}" >&2
  exit 2
fi

# Keep in step with PRELOAD_FATAL_SENTINEL in test/preload-symlink-guard.ts; a test pins the two
# together. `-E` so `^` anchors, and the sentinel itself carries no other regex metacharacter.
# No -r on purpose: a directory argument must fail rather than be recursed into.
pattern='^error: OCTX870_PRELOAD_FATAL:'

# grep's status is captured explicitly, never folded into a boolean. 0 = match, 1 = none, and
# ANYTHING ELSE (a directory, an unreadable file, a path that vanished) is an ERROR the caller
# must fail closed on. `grep -q ... || true` would turn a scan error into "no match".
grep_status=0
matched_line=$(grep -m1 -E -- "${pattern}" "${log}") || grep_status=$?
if [[ "${grep_status}" -eq 0 ]]; then
  printf '%s\n' "${matched_line}"
  exit 1
elif [[ "${grep_status}" -eq 1 ]]; then
  exit 0
else
  echo "could not scan ${log} for the preload-fatal sentinel: grep exited ${grep_status}" >&2
  exit 2
fi
