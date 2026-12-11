#!/usr/bin/env bash
#
# Refuse a retry when attempt 1's log carries a preload-fatal signature (OCTX-879).
#
# WHY THIS EXISTS. test/preload-symlink-guard.ts fails the run when the host runtime or the
# home npm tree changed during the test run. That is a HOST-STATE condition: re-running cannot
# fix it, and a retry that goes green hides both the change and the evidence for it. The
# ubuntu Test arm retries once on the LCLI-507 epoll race (`error: EEXIST: file already
# exists, epoll_ctl`, or the bounded-timeout exit 124) and once on the LCLI-659 per-test-hang
# shape. Before this guard a log carrying BOTH a race signal and a preload refusal was
# retried, so the retry could mask a refusal a later attempt did not reproduce. The ubuntu
# arm now runs this FIRST and refuses.
#
# THE SIGNATURES are the exact fragments the preload emits. One entry the task recorded as
# "is newer than the suite-start marker" does not exist in the source; the message actually
# emitted by npmTreeNewerProblems is "changed after the suite-start marker", which is what is
# matched here. Grep the emitting source (test/preload-symlink-guard.ts) before changing this
# list -- a signature that matches nothing would silently protect nothing. The test suite
# pins each entry to the emitting file. The first six are OCTX-879's list; the last two are
# OCTX-881's throw sites, added because the same masking shape reaches them.
#
# Scope: the ubuntu arm only. Windows and macOS retry only when EVERY failing test hung at the
# per-test budget (scripts/ci-flake-classify.sh) or, on macOS, on the silent-wedge exit 124. A
# preload refusal is neither, so neither arm can reach a retry for one. Applying this check to
# windows would also misfire: win32 prints "octx870 preload: host-runtime and ~/.npm checks
# skipped on win32" at load on every run, which the "octx870 preload" signature would read as
# fatal.
#
# Usage: ci-preload-fatal.sh <log-path>
# Exit:  0 = no preload-fatal signature (a retry may proceed)
#        1 = a signature matched; it is printed on stdout, alone, so the caller can name it
#        2 = usage error or unreadable log (the caller must fail closed)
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

# Keep in step with test/preload-symlink-guard.ts. An entry here that the source no longer
# emits protects nothing, which is why the suite asserts each one against the source.
#
# "disappeared during" CONTAINS "appeared during", so the first match in list order would name
# the wrong signature for a disappearance. The loop below therefore reports the LONGEST match
# instead of the first, which is order-independent and names the more specific signature.
signatures=(
  "changed during the test run"
  "appeared during"
  "disappeared during"
  "changed after the suite-start marker"
  "octx870 preload"
  "refusing to create"
  # OCTX-881's two new throw sites: the late 0-match baseline ("vanished mid-run") and the
  # foreign-owned baseline ("refusing to use it"). Added by team-lead ruling 2026-12-11 because
  # the ubuntu retry decision does not require the ABSENCE of other fatals: a log carrying one of
  # these AND the epoll signature, or one of these AND an all-hangs classifier verdict, would
  # otherwise be retried and the refusal hidden.
  "vanished mid-run"
  "refusing to use it"
)

matched=""
for signature in "${signatures[@]}"; do
  if grep -Fq -- "${signature}" "${log}" && [[ ${#signature} -gt ${#matched} ]]; then
    matched="${signature}"
  fi
done

if [[ -n "${matched}" ]]; then
  printf '%s\n' "${matched}"
  exit 1
fi

exit 0
