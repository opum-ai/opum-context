---
# yaml-language-server: $schema=../../.lore/schemas/reference.schema.json
type: Reference
title: "Tracker binary contract: which tracker binary Opum Context runs, and what it refuses with"
description: The normative contract for how Opum Context finds its tracker CLI — the ordered probe names, presence-not-error selection, the pair lock applied to whichever binary answered, and the tracker-unavailable refusal discriminator that opum-e2e R12/R13 rows assert against.
tags: [reference, tracker, contract, pairing, opum-tasks, quest]
summary: Defines the opum-tasks-then-quest probe order, presence-based selection, the pair lock on the resolved binary, and the tracker.unavailable refusal.
timestamp: 2026-12-11T16:17:58Z
---

# Tracker binary contract: which tracker binary Opum Context runs

This is the **normative** contract for the tracker CLI Opum Context spawns. It exists because two
names can provide it — the `opum-tasks` module and the `quest` alias — and a caller (notably
`opum-e2e`'s R12/R13 rows) needs a stable answer to three questions: which name is looked for
first, which name answered, and what is refused when neither is present. The ruling behind it is
DEC-305 (a3)(iii), which applies DEC-305 (5) only where a cross-module call exists: under pair-lock
ADR clause 3 only Context invokes Tasks, so the pair lock is Context's check and nothing changes in
Opum Tasks.

## The probe order

The tracker binary is the **first name present on `PATH`**, in this order:

1. `opum-tasks` — the Opum Tasks module.
2. `quest` — the alias that serves the alias window, until at least 2027-04-01.

That order is `TRACKER_BINARY_NAMES` in `src/adapters/quest.ts`, and it is the only place it is
written down: the adapter, the Backlog migration adapter, and `lore init`'s tracker detection all
read it.

**Presence decides, once.** Selection is a `PATH` lookup, not a trial spawn. A present-but-failing
`opum-tasks` is never retried as `quest`: a fallback on an ERROR would let a broken newer binary
silently select an older one, and the pair lock would then compare the wrong member and bless it.
The same rule is what makes "which binary answered" answerable by a marker: the marker proves the
probe, not a successful command.

A name counts only when it is found outside the project folder; a project installation of Opum
Context starts the Opum Tasks installed beside it. Otherwise, an `opum-tasks` found only inside it
is not started and `quest` is not used in its place: the command says where it was found, and
`opum-context init` treats the tracker as not installed.

A `PATH` lookup that throws reads as "not present", the same way `lore init`'s detection treats a
broken `PATH`.

## The pair lock

The exact pair version still applies, to **whichever binary answered**: the resolved binary's
`--version` must equal this module's own version, compared on the full string. A mismatch is
refused exactly as before, with `error_type` `validation` and `input.code`
`quest.version-pair-mismatch`. The lock is not re-implemented per name; one probe reads the version
of the one binary the probe selected.

## The tracker-unavailable refusal

When the binary cannot be started (neither name present, or the selected one disappears between the
lookup and the spawn), the module refuses with one stable discriminator, so a caller does not have
to match message text:

| field | value |
| --- | --- |
| `error_type` | `not_found` |
| exit code | `3` |
| `input.code` | `tracker.unavailable` |
| `input.binary` | the name that was attempted (`opum-tasks` when neither was present — the module a new user installs) |
| `input.probed` | `["opum-tasks", "quest"]`, in probe order |

**Nothing is written.** The refusal is raised at the transport, before any tracker command other
than the probe's own `--version` runs, so a tracker-backed write leaves the repository untouched.

**The remedy is ADR 4's published install** (F1): Core first, then the pair-aware add —
`npm i -g @opum-ai/core`, then `opum add tasks` — with `npm i -g @opum-ai/tasks@<this version>` as
the direct fallback. The fallback is pinned rather than bare, because `latest` could install a Tasks
that the pair lock then refuses. This text is a remedy, not a contract: no caller asserts it.

## What `lore init` reports

`lore init`'s environment detection answers the same question without spawning anything:

- `installed` is true when **either** name is on `PATH`.
- `binary` names the first present name; when neither is present it names the module
  (`opum-tasks`), which is what the remedy installs.
- `binaries` carries the ordered names it looked for.
- The readiness marker is still `.quest/workspace.toml`; DEC-305 (11)'s move to `.opum/tasks/`
  belongs to the per-repository migration, not to this contract.

## What the qualification rows assert

`opum-e2e` R12 and R13 are Context-side rows:

- **R12** drives Context's tracker-backed command with Tasks present, and with Tasks absent asserts
  **this refusal** (the `not_found` result carrying `tracker.unavailable`) and that nothing was
  written.
- **R13** asserts which binary answered, by marker: with both names present the marker in
  `opum-tasks` answers and the `quest` marker does not run.

A later Tasks command that invokes Context returns these rows to scope; until then Opum Tasks
records in its own docs that it invokes no Context command.
