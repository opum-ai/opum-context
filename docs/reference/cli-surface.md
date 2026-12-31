---
# yaml-language-server: $schema=../../.lore/schemas/reference.schema.json
type: Reference
title: "CLI surface: the complete lore command catalog"
description: >-
  The authoritative catalog of every lore subcommand — purpose, arguments,
  key flags, output kind, and exit codes — for the CLI that is lore's primary
  interface for humans, Claude Code, Codex, and CI. Covers init, new, validate,
  check, sync, link/unlink, rollup, orphans, graph, path, impact, explorer, query, pack, replace,
  rename, supersede, scaffold, schema, types, agents, instructions, help, and the
  deferred publish/mcp commands.
tags: [reference, cli, commands, flags, exit-codes, agent, ci]
summary: >-
  Command-by-command catalog of the lore CLI — purpose, flags, output, and
  exit codes for every subcommand, plus the global --plain/--json modes that
  apply to all of them.
timestamp: 2026-06-21T00:00:00Z
---

# CLI surface: the complete lore command catalog

If `opum-context` is not found, use `lore`, the name of the older package, with the same arguments.

A repository from before 1.0.0 keeps these files in `.lore/` until `opum-context migrate` moves them to `.opum/context/`.

The **CLI is lore's primary interface** — for humans at a terminal, for Claude
Code and Codex through generated agent bridges, and for CI gates. (The MCP server is
[secondary and deferred to v2](./mcp-tools.md); when it ships it will wrap the
same `core/` functions these commands call.) This page is the command catalog:
what each subcommand does, its arguments and key flags, the shape of its
output, and the exit codes it can return.

This page describes **what each command does**. The cross-cutting rules that
govern **how every command behaves** — the three output modes, the six
semantic exit codes, the stdout/stderr discipline, the `--json` envelope and
error envelope, truncation hints, and the `kind` taxonomy — are specified once
in the [CLI contract](./cli-contract.md) and are not repeated per command here.

The implementation parses this surface with exact-pinned Commander, using the
capability manifest as its declarative command/flag source and a data-driven
handler registry for dispatch. Lore—not Commander—still owns help rendering,
injected streams, JSON/error envelopes, semantic exit codes, TTY/`NO_COLOR`
behavior, and process lifecycle. The parser library does not change the public
surface recorded here.

## Global behavior (applies to every command)

Every command obeys the same contract; read it in full in the
[CLI contract](./cli-contract.md). The essentials:

- **Output modes.** Three tiers with strict precedence `--json` > `--plain` >
  pretty.
  - **pretty** (default) — human view, color on a TTY only (honors `NO_COLOR`).
  - **`--plain`** — ANSI-free stable text; **selected automatically when stdout
    is not a TTY** (pipes, files, CI, subprocess capture).
  - **`--json`** — the canonical envelope `{ schemaVersion, kind, data }` on
    stdout. The `kind` per command is noted below.
- **Channels.** stdout = payload only; stderr = diagnostics (progress,
  warnings, errors). In `--json` mode a success leaves stdout as exactly one
  parseable envelope; a failure leaves stdout empty and writes the
  `{ error_type, message, hint, input }` error envelope to stderr.
- **Exit codes.** `0` ok · `2` usage · `3` not-found · `4` denied · `5`
  conflict/exists · `6` validation-or-drift · `7` indeterminate (a gate
  cannot judge from here; ADR-0005's 2026-09-22 amendment). Code `1` is reserved for
  unexpected/uncaught errors. Each command's *typical* non-zero codes are
  listed in its entry; any command can return `2` for a usage error.
- **Non-interactive & idempotent.** No prompts; safe to run in agent loops and
  CI. Re-running a write command with no upstream change produces a
  byte-identical result (see [ADR-0011](../adr/0011-frontmatter-serialization-stability.md)).
- **Help & discovery.** `opum-context --help`, `opum-context <command> --help`, `opum-context --version`.
  `opum-context help --json` emits a machine-readable command manifest (see
  [`help`](#opum-context-help) below).

In the entries below, `[--plain] [--json]` is implied on **every** command and
is not repeated. A concept `<id>` is a bundle path **minus** the `.md` suffix
(e.g. `reference/orders`, not `docs/reference/orders.md`).

---

## Scaffolding

### `opum-context init`

Initialize a lore bundle in the current repo: create the `docs/` OKF bundle
with a root `index.md` (the only file carrying `okf_version`), and create the
`.opum/context/` [state directory](../adr/0013-lore-state-directory.md) (`config.toml`,
`profile.toml`, `.gitignore`, `templates/`, exported JSON `schemas/`). Runs
**idempotently**: every file is created only when absent (an atomic write, so
there is no clobber of a user's edits), so a re-run with no intervening change
creates nothing and still exits `0` with everything reported `skipped`; a run
after a partial delete fills in only the missing pieces.

**On a bare, interactive-terminal invocation, `init` also runs a guided
wizard** that folds the rest of onboarding into this one command — a tracker
backend choice (`quest`, `backlog`, `none`; `jira` only when configured), independently detected Claude
Code and Codex agent bridges, a downstream doc-site scaffold (mkdocs/docusaurus), an
Obsidian vault config, and a backlog `--json`-capability check — instead of
the older `init` → `agents` → external `lore-setup.sh` → manual-Obsidian
sequence ([ADR-0017](../adr/0017-interactive-init-wizard-tty-gated.md); its
tracker step is [ADR-0024](../adr/0024-lore-init-stops-and-instructs-on-tracker-readiness.md)'s
detect-offer-instruct flow).

The wizard is **strictly TTY-gated**: it runs only when **both stdin and
stderr** are interactive terminals (every wizard question is written to
stderr, so a redirected stderr alone is enough to veto it — e.g.
`opum-context init >out 2>/dev/null`, or the shell idiom `cmd >/dev/null 2>&1`),
`--json` was not requested, *and* none of `init`'s own flags was passed.
Whenever stdin or stderr is **not** a TTY (CI, pipes, a subprocess), `--json`
is given, or **any** flag below is given, `init` runs fully
non-interactively with defaults and no prompt can ever block it — the
npm-init pattern. `--allow-no-git` is the single exception: it waives the git
preflight rather than answering a wizard question, so it suppresses only its
own prompt and leaves the wizard reachable. Every wizard question has a 1:1 flag equivalent, so a
script can reach every option the wizard offers with zero prompts — the readiness stops are the
one apparent exception and are not one: they are offered only in the wizard, but a script reaches
the identical stop by naming the backend (`--tracker quest`/`--tracker backlog`, ADR-0024's
N1/N2/N5/N6). But
`--yes`/`--non-interactive` is npm's `-y` ("skip the wizard, run the bare
default"), **not** "answer every question with its own default"; the two
diverge on the agent-bridge question in particular (its wizard default is
yes, but `--yes` installs nothing). A bare `opum-context init` off a TTY with no
flags remains prompt-free (scaffold only, nothing else), but a newly created
bundle now persists `backend = "quest"` under `[tracker]` so its selection is
stable. Existing bundles that omit the tracker setting and contain a real
Backlog.md **project** — a real `backlog/` directory holding a real
`backlog/config.yml`, the file `backlog init` writes — are classified as legacy
Backlog. A directory named `backlog/` without that marker is not a project and
decides nothing. Their first tracker
command fails loud with the exact choices `quest init` followed by `opum-context init
--tracker quest --migrate-backlog`, or `opum-context init --tracker backlog`; Opum Context does
not silently select or dual-write either backend. Migration preflights every
source task and alias conflict through Quest's public preview, records the
reviewed digest before apply, and persists Quest only after the matching public
receipt reaches `applied`. Quest keeps its canonical `T-<positive integer>` IDs
while returning legacy Backlog IDs as stable aliases, so existing Story task
references continue to resolve without a rewrite.
The Lore command path targets Quest's actor-enforcing QCLI-97.8 contract, but
the installed 0.2.2 candidate had not passed that executable gate as of
2026-08-17; delivery remains blocked until actor-free migration writes are
denied and the actorful lifecycle passes against the installed native artifact.
An explicit wizard or `--tracker` choice also writes `backend` under
`[tracker]` in `.opum/context/config.toml`.

**The wizard shows what it found first.** Before asking, `init` reports one line
per offered backend on stderr: whether `quest`
or `backlog` is on PATH and initialized here
(`.opum/tasks/workspace.toml`, or an older repository's `.quest/workspace.toml`; `backlog/config.yml`).
`jira` appears only when configuration selects it; its credential-based
readiness is checked only when selected. The "not installed" line names
the install command, **pinned to lore's own exact version for quest**
(`npm install -g @opum-ai/tasks@<lore's version>`): the pair lock accepts only
that version, so a bare `latest` can install a quest the next command rejects;
missing `jira`: "the `jira` command is not on PATH", no package.

**`opum-context init` detects, offers, and instructs. It never installs a tracker CLI,
never runs another tool's init, and never migrates tracker data on the
operator's behalf** (ADR-0024, DEC-57). Selecting a backend that is not ready
offers to stop there: for a `quest` selection, when the CLI is missing or when
the repository has no Quest workspace. Answering yes prints the exact commands —
install `@opum-ai/quest@<lore's version>`, run `quest init` (dropped when
`.opum/tasks/workspace.toml`, or an older repository's `.quest/workspace.toml`, already exists), then rerun `opum-context init` — and exits
without writing anything: exit `3` for a missing CLI, `6` for a missing
workspace. Answering no returns to the tracker question and detection continues.
Selecting `backlog` when its CLI is missing stops immediately at exit `3`, and
at exit `6` when the CLI is present but the repository has no project — no
install is offered for Backlog. A second selection of the same unready backend
in one run stops with those same instructions rather than asking again, and the
return to the tracker question is bounded at two passes, so no answer can make
it loop. Nothing the stop prints is ever executed by lore.

**The tracker question is always asked, and a Backlog project raises one offer
after it.** A Backlog project removes no choice: `quest`, `backlog`, and
`none` are always offered, `jira` only when already configured.
Once it settles on `quest` or `backlog` with a real Backlog project,
`init` offers to stop and run the migration first: yes prints the
commands below and writes nothing (exit `6`), no proceeds with the chosen backend
and leaves `backlog/` where it is. A deliberate `none` or `jira`
selection is never interrupted; the offer defaults to yes for Quest, no for
Backlog. The commands it hands over carry the actor context Quest requires —
`OPUM_CONTEXT_QUEST_ACTOR=<you> OPUM_CONTEXT_QUEST_ACTOR_KIND=human` (a `delegated-agent` actor
also sets `OPUM_CONTEXT_QUEST_ACCOUNTABLE_HUMAN`; see `opum-context instructions linking`) —
because a Quest write without one is refused.

`--migrate-backlog` and `--keep-backlog-tasks` are the prompt-free equivalents,
and a scripted `--tracker quest` over a real Backlog project fails without one of
them rather than orphaning the tasks in silence. That gate reads the project, not
the configuration: a bundle with `backend = "backlog"` already written reaches
Quest through exactly the same two flags as a zero-config one.

**The migration itself is a flag path.** `--migrate-backlog` runs Quest's own
preview and apply; its id-collision refusal is Quest's, carried through verbatim
(exit `5`), and the message names both possible causes — positional renumbering
(which `--preserve-source-ids --source-family <PREFIX>` avoids) and an id already
claimed by an unrelated record in the destination workspace (which no flag
resolves). Those two flags must be passed together and only with
`--migrate-backlog`. A preserved-ids run that would leave another id family
behind warns on stderr and proceeds — prompting is impossible on this path — and
`migration.excluded` reports exactly which records were left for a later run.
**The wizard never runs a migration** (ADR-0024): its Backlog step offers to stop
with these commands instead.

**After a migration, `backlog/` is kept unless the run says otherwise, and
removal deletes it.** `--remove-backlog` writes a verified ZIP of every file to
`.opum/context/archive/` and then **deletes** `backlog/` from the working tree.
That archive is repository-local, gitignored (its directory carries
`.gitignore`), never committed or published, so it is a convenience copy rather
than the safety net: **git is**, and until the deletion is committed
`git checkout -- backlog/` restores every file. Removal therefore needs
`backlog/` tracked and clean under git's filters and attributes: a filtered or
`eol=crlf` `backlog/` still reads clean, also in a fresh clone; an untracked,
modified or staged file, or a directory git cannot answer for, is reported and
left alone.

A scripted run that passes neither flag keeps `backlog/` — the unchanged
default — and says so on stderr naming both flags, so the outcome is never
silent. `--no-remove-backlog` keeps it without that notice: the choice was
already explicit. `--remove-backlog` over a `backlog/` git cannot prove
recoverable is refused with `denied` (exit `4`); the migration itself still
stands, because the refusal is of the deletion, not of the selection. The
refusal's `input` still carries that migration's receipt — `migrationDigest` and
`migrationApplied` (additive, §7.1) — since stdout is byte-empty on exit `4`.
The refusal is of the deletion alone, so it **keeps** its record of the
migration: make `backlog/` recoverable again (**commit** — which preserves the
bytes a rerun fingerprints, so its digest still matches) and rerun — the rerun
asks Quest's own durable status whether that migration is still applied, reports
`alreadyApplied: true`, applies nothing, and completes the verified archive →
verify → remove. Discarding the changes does **not** work: it alters `backlog/`'s
bytes, so the rerun's divergence check fires before the removal is reached.
(LCLI-699; LCLI-700 keyed idempotence on Quest's durable status rather than the
local record, so a migration that completed with no removal requested is
recognised too. Before LCLI-699 a rerun was not a recovery — the record was
cleared first and the rerun collided on the aliases the first run created.)
Deleting `backlog/` by hand is the remaining recovery, and it forgoes the
verified archive. Both flags
are valid only with `--migrate-backlog` and never with `--adopt-manifest` (whose
coordinated cutover already archives and deletes `backlog/` as a verified phase
of its own).

**Choosing `jira` configures it in the same run.** Jira support ends with Opum
Context 1.1.0; Opum Tasks is the tracker from then on. A jira selection needs a
`[tracker.jira]` table (`createTrackerAdapter` refuses without one),
resolved before persisting. It lists jira-cli's profiles (`jira config
list-profiles`), pre-selecting the default, takes the Jira project key and
validates it live with `jira project get <KEY> --profile <name>`. An unresolved
key fails the run with jira-cli's own sentence, writing nothing. The table records
`profile`, `project`, `issue_type` (from the validated project's own issue types),
`default_labels`, and `status_flow`; no credential reaches
`.opum/context/config.toml`. With no profiles the run exits saying to run
`jira init`; it is interactive and handles credentials, so Lore never runs it.
`--jira-profile <name>` / `--jira-project <KEY>` answer without prompting; both
require `--tracker jira`. Repeating `init --tracker jira` with the same profile
and project keeps the whole `[tracker.jira]` table; a different one writes a new
table. `init --tracker none` beside that table is refused
before writing (exit `6`), naming `.opum/context/config.toml` and the lines from
`[tracker.jira]` to the next table to delete before rerunning.

**The git preflight runs before anything is written.** `init` requires a git
worktree: `opum-context sync` shells `git rev-parse HEAD` and fails outright without a
repository, and `quest init` refuses a non-worktree path. On a TTY the wizard's
first question offers to run `git init`; off a TTY, or when that question is
declined, the run fails with a `validation` error (exit `6`) and the directory
is left byte-for-byte unchanged. `--allow-no-git` waives the requirement for a
docs-only bundle that only `opum-context check` will serve.

Hitting EOF (Ctrl-D) mid-wizard is a `usage` error (exit `2`) with a rendered
diagnostic, never a silent success — see
[ADR-0017](../adr/0017-interactive-init-wizard-tty-gated.md).

**Partial application on an interrupted run.** Every check now precedes the
first write, so a declined git prompt, a rejected flag combination, an EOF
mid-wizard, and a bundle path already blocked by a symlink or a wrong-shaped
entry all leave the directory untouched — `.git` included, since an accepted git
prompt is recorded and executed alongside the scaffold rather than immediately. Past that point the agent bridge
(when requested) is still applied before scaffold targets are pre-flighted, so
a scaffold conflict can leave the bridge already written to disk while the run
exits non-zero. This is safe: every step `init` performs is independently
idempotent, so re-running `opum-context init` (via the wizard or the same flags)
picks up exactly where the interrupted run left off — it detects and skips
whatever already succeeded rather than erroring or duplicating anything.

| | |
|---|---|
| **Args** | none |
| **Key flags** | `--yes` / `--non-interactive` (skip the wizard even on a TTY) · `--tracker <quest\|backlog\|none>` (persist the tracker choice; jira is accepted until 1.1.0; a not-ready backend stops with instructions instead — ADR-0024) · `--migrate-backlog` (valid only with `--tracker quest` over a real Backlog.md project) · `--keep-backlog-tasks` (select Quest and deliberately leave an existing Backlog project in place) · `--preserve-source-ids` / `--source-family <PREFIX>` (valid only with `--migrate-backlog` and only as a pair: keep each task's own Backlog id instead of Quest's positional renumbering, avoiding the alias collision a dotted-subtask flattening can otherwise hit, and name the id family to import — e.g. `LCLI`, when a Backlog holds more than one) · `--remove-backlog` / `--no-remove-backlog` (after a successful `--migrate-backlog`: delete `backlog/` from the working tree behind a verified gitignored archive, or keep it explicitly — neither is valid without `--migrate-backlog`, and neither may be combined with `--adopt-manifest`) · `--claude` (Claude Code bridge; `--agents` alias) · `--codex` (Codex bridge: `AGENTS.md` + `.agents/skills/lore/`) · `--scaffold <target>` (repeatable; `mkdocs`\|`docusaurus`\|`obsidian`) · `--obsidian` (shorthand for `--scaffold obsidian`) · `--check-tracker` / `--no-tracker` (force/skip the selected tracker's capability check; `--check-backlog` / `--no-backlog` are aliases) · `--allow-no-git` (scaffold a docs-only bundle outside a git worktree) · `--install-tracker` / `--no-install-tracker` (**deprecated** — accepted for one release, installs nothing on any path, and prints a deprecation note; the two together are still a usage error, and both are removed in the next release) · `--jira-profile <name>` / `--jira-project <KEY>` (answer the jira configuration questions without prompting; both require `--tracker jira`) · `--skill-source <repo\|plugin>` (persist `[agents].skill_source`; `plugin` opts into the `opum-lore` marketplace plugin owning `.claude/skills/lore/SKILL.md` instead of this repository — see `agents` below) |
| **Output** | `kind: init.result` — created/skipped scaffold paths, plus `interactive`/`scaffolds` always present (`false`/`[]` on the default path); `tracker` is present after a wizard or explicit `--tracker` choice; `migration` reports the applied digest, source fingerprint, mappings, survivors, `excluded`, and task fingerprints after a successful Backlog-to-Quest migration — a rerun that recognises an existing receipt (its current preview digest matches the digest this repository last applied, and Quest's own `migration backlog status` still confirms it applied) reports the same fields plus an additive `alreadyApplied: true` and applies nothing, while a rerun whose preview digest differs refuses with `backlog.diverged-from-migration` (LCLI-699; the digest is option-sensitive, so a changed source and changed migration flags both produce it — LCLI-700); `survivors` is receipt idempotency bookkeeping (the target ids this apply resulted in, whether written this run or already present from an earlier resumed one), not "left behind"; `excluded` is the field that actually means that (LCLI-521): the `{sourceIdentifier, family}` records `--preserve-source-ids` did not import because they belong to a different id family than the one selected for this run (Quest imports one family per run), always present and empty (`[]`) outside preservation mode; `backlogRemoval` answers what then happened to `backlog/` on a plain `--migrate-backlog` run — `removed`, plus `zipRel`/`entryCount` when it was deleted, or `reason` when it was kept; `agents` (Claude), `codex`, and `trackerCheck` are present only when those steps ran; `trackerCheck` names whichever backend was probed and is the only capability field (the deprecated `backlog` field, which could only ever describe a Backlog bundle, was removed in 0.5.0 — LCLI-359); `trackerEnvironment` reports what each backend's CLI and this repository looked like, and `installed` is **deprecated and always absent since 0.12.0** — it named a package the run installed, and `opum-context init` installs nothing any more (ADR-0024); the field is retained for one release rather than removed from the envelope; `plugins` is present only when a Claude or Codex bridge was selected (flag or wizard), keyed by runtime (`plugins.claude`, `plugins.codex`), each the `opum-lore` marketplace plugin state `{runtime, id, state, version?, scope?, reason?, remedy?}` read before any bridge file is written — see `agents` below for the four states, and note `init` only reports it: it never installs, enables or updates the plugin, and the state never changes the exit code (LCLI-592) |
| **Exit** | `0` ok (tracker check is advisory, never changes this) · `2` usage (bad flag or `--scaffold` target, invalid migration flags, `--install-tracker` with `--no-install-tracker`, a missing `--tracker`/`--skill-source` value, a jira flag without `--tracker jira`, a non-interactive `--tracker jira` missing `--jira-profile`/`--jira-project`, or stdin closed mid-wizard) · `3` not found (the `quest` or `backlog` CLI is not on PATH — the wizard readiness stop, and the `--tracker quest`/`--tracker backlog` flag-path stop (N1/N5); jira-cli has no credential profiles, the `jira` binary is missing, or the Jira project key does not resolve) · `4` permission denied, or `--remove-backlog` refused because git cannot prove `backlog/` is recoverable (untracked, modified, or unanswerable) · `5` a non-regular entry (directory/symlink) blocks a scaffold path, a scaffold target collides with a differing hand-edited file, or Quest refuses a `--migrate-backlog` run over an id collision · `6` malformed configuration, unknown tracker backend or skill source, a `--jira-profile` jira-cli does not know, a `--tracker none` selection with `[tracker.jira]` configured, a `--tracker quest` selection over a real Backlog project with neither `--migrate-backlog` nor `--keep-backlog-tasks`, an accepted Backlog-migration offer (which stops with the commands and writes nothing), a `quest`/`backlog` selection missing its repository marker (`.opum/tasks/workspace.toml`, or an older repository's `.quest/workspace.toml`; `backlog/config.yml` — ADR-0024's N2/N6 and the wizard's O2/O5), lossless-migration preflight failure, a `--migrate-backlog` run against Quest with no actor declared (see `opum-context instructions linking`), or outside a git worktree without `--allow-no-git` |

### `opum-context migrate`

Move a repository's legacy `.lore/` data directory to `.opum/context/` (DEC-317
Q3), the one command the legacy-write guard allows: it moves it, rewrites
`$schema` values resolving into it and managed `lore:agents` blocks, never
commits. `$schema` changes: directory, docs concept files (`opum-context new`
modelines) and root instruction files: in `.json` only a double-quoted
`"$schema"` key and value; elsewhere only comment-line modelines;
double-quoted colon keys/values anywhere on a line; TOML `=` only at line
start; unquoted or single-quoted keys at line start, after `- ` or `{`.

It refuses both directories, a symlink at
`.lore/`, `.opum/` or `.opum/context/`, a dirty tree under paths it touches, or a
gitignored rewrite target (git cannot back it up or stage it). In a worktree one
`git update-index` records the rename and rewrites or nothing; HEAD stays
untouched, ignored or untracked old-folder files unstaged. A name differing from
the index only in case or stored-accent form is the same file where git treats it
so (`core.ignorecase`, `core.precomposeunicode` on macOS), keeping that spelling.

`migrate` refuses (exit `5`, nothing written) a `docs/` symlink and a tracked file
whose filter would be lost at its new path. For `docs` it prints a copy command,
says to look at the copy and commit it (`git add docs && git commit -- docs/.`),
then rerun; outside a Git worktree, look at the copy and rerun.
For a filter it names file, filter and `.gitattributes` beside the data
folder, and prints on its own line: `.opum/context/** filter=<name> diff=<name>` only if all
tracked old-folder files have it, else one exact line per affected file at its
new path, one per line, however many.
A symlinked instruction file stays linked; its target is rewritten there and staged if another instruction
file or a page inside `docs/`; outside targets never change.

Started in a subfolder with neither `.lore/` nor `.opum/context/`, `migrate`
checks parents to the repository top.
If the nearest such parent has `.lore/`, it writes nothing and exits `3`, naming
that folder to run in, even with `--dry-run`. Outside git, only the current folder.

Before writing, `migrate` exits `6` naming the git command blocking recording:
an entry under `.lore/`, a docs or instruction rewrite flagged assume-unchanged
or skip-worktree (private edits not staged), a submodule inside `.lore/`, or a sparse checkout without `.opum/context/` (any
sparse checkout on git before 2.41, which cannot say). Afterwards `staged: true`
means the index holds the move and all external rewrites; an ignored `.lore/`
moves untracked. Files or folders ignored under `.lore/` and not ignored under
`.opum/context/` are named, to add to `.gitignore`. Printed commands use double
quotes.

Exit `6`: git did not record the move. If staging failed, or the run was
killed after the rename, the message names the `git add` recording both folders
and the docs or instruction files holding `migrate`'s rewrite; prints only after
the filter check above. It also names omitted or differing moved files and those
to check with `git status`. Once old paths leave the index, a retry says "already
migrated". If git ignores `.opum/context/`, `migrate` names the rule, prints no
command and normally writes nothing: change the rule first.

A failed run restores rewritten files from memory — completed writes only on
exact match, the failed write also on its beginning — removes its created
parent, moving nothing. A run killed before the rename is rerun; in git a file
already holding the rewrite is not rewritten twice. Outside git nothing compares,
so a relative `$schema` in a `.lore/` file pointing outside `.lore/` can gain one
more `..`. A pre-rename legacy skill file is reported, never deleted.

`--dry-run` prints the plan, writes nothing, reports `outcome:
planned`; dirty or gitignored paths are listed, exit `5`.

```
opum-context migrate --dry-run
opum-context migrate
```

| | |
|---|---|
| **Args** | none |
| **Key flags** | `--dry-run` (print the plan and write nothing) |
| **Output** | `kind: context.migrated` — `outcome` (`migrated` · `planned` · `already-migrated` · `nothing-to-migrate`), `dryRun`, `from`/`to`, `moves`, `rewrites` (`schema-path` · `instruction-block`), `staged`, `leftovers`, `dirty`, `ignored`, `message` |
| **Exit** | `0` ok, already migrated, or nothing to migrate · `2` usage · `3` started in a subfolder while a parent in the repository holds `.lore/` (nothing written), or a path vanished before write · `4` a read-only path or filesystem · `5` a refusal (wrote nothing: both directories, a symlink, a changing content filter, a dirty tree, a gitignored rewrite target, a rename conflict, full disk or I/O error) — or a `--dry-run` a real run would refuse · `6` move and rewrites succeeded but git staging failed, the index still lists old-folder paths after a move, git ignores the new folder, or git could not be asked |

### `opum-context new`

Scaffold a new typed concept file with valid OKF frontmatter and the per-type
required sections. The body is rendered from `.opum/context/templates/<type>.md` (a
template with `{{placeholders}}`) when present, else a built-in default for the
type. Writes the file at the conventional path for its type and prints the new
concept id.

```
opum-context new <type> "<title>" [flags]
opum-context new story "Bulk archive completed orders"
opum-context new spec  "Order archival"
opum-context new adr   "Use soft deletes" --tags retention,orders
opum-context new reference "Orders table" --template reference --var owner=payments
```

`<type>` is a built-in type (`Reference`, `Spec`, `ADR`, `Runbook`, `Epic`,
`Story`, the lore-only `Constitution`, `Constants`, `Standard`) or an unknown
one, accepted (OKF tolerance) and scaffolded with the lenient `type`-only shape,
**unless** the active profile sets `[profile] strict_types = true`
(`.opum/context/profile.toml`, LCLI-538), in which case an unrecognized `<type>` is
refused outright — see [ADR-0007's amendment](../adr/0007-validation-and-coherence.md).

| | |
|---|---|
| **Args** | `<type>` `"<title>"` |
| **Key flags** | `--tags a,b` · `--template <name>` (file under `.opum/context/templates/`) · `--var k=v` (repeatable; fills `{{k}}`) · `--summary "<sentence>"` |
| **Output** | `kind: new.result` — `{ id, path, type }` |
| **Exit** | `0` ok · `2` bad type/var syntax · `5` target path already exists · `6` template missing required `{{var}}`, or an unrecognized `<type>` under `strict_types` |

---

## Validation & coherence

These are the two gates. **`validate`** judges each file against OKF and the
type schema; **`check`** judges the bundle's internal consistency (drift,
links, portability). Both default to the whole bundle and both exit `6` on
failure, making them drop-in CI gates. See
[ADR-0007](../adr/0007-validation-and-coherence.md) and the
[validation/conformance reference](./okf-conformance.md).

### `opum-context validate`

Tiered per-file validation:

- **OKF 0.2 §11 / 0.1 §9 conformance floor** — frontmatter parses and `type` is present/non-empty
  → **error** if violated.
- **Per-type frontmatter shape + required sections** — for known types,
  validated against the strict [Zod schema](../adr/0006-schema-types-templates.md)
  (the single source of truth) → **error** if violated.
- **Unknown type / extra keys** — accepted but → **warning** (OKF tolerance;
  custom frontmatter passes through untouched) — **unless** the active profile
  sets `[profile] strict_types = true`, in which case an unknown `type`
  specifically → **error**, independent of `--strict` (LCLI-538; extra keys
  are unaffected by this knob). See
  [ADR-0007's amendment](../adr/0007-validation-and-coherence.md).
- **Frontmatter quote-safety** — values that would serialize ambiguously are
  flagged (see [ADR-0011](../adr/0011-frontmatter-serialization-stability.md)).

| | |
|---|---|
| **Args** | optional `[paths…]` or glob (default: whole bundle) |
| **Key flags** | `--type <T>` (limit to one type) · `--strict` (treat warnings as errors) |
| **Output** | `kind: validate.report` — per-file findings tiered error/warning |
| **Exit** | `0` clean (or warnings only) · `6` any error (or any warning under `--strict`, or an unknown type under `strict_types`) |

### `opum-context check`

The **drift gate** — read-only: it never writes to the working tree, `.opum/context/`, or the docs bundle.
The one thing it may write is its own clone-local coordination state under
`<git-common-dir>/lore/advisory/`, which is not authored state (see
[CLI contract §4.2](cli-contract.md#42-read-only-commands-and-clone-local-coordination-state)). Aggregates:

- **Status reconciliation drift** — recomputes each `Story`/`Spec` status from
  its linked tasks (via `backlog … --json`) and reports any file whose
  authored `status` differs from the computed one (the write side is
  [`sync`](#opum-context-sync)) → **error** in both modes. See [ADR-0009](https://github.com/opum-ai/lore-cli/blob/daab2eb45febe9dec511c9161ff3cccdd8e89b21/docs/adr/0009-story-task-coupling-reconciliation.md).
- **Managed-block drift** — reports any `<!-- lore:tasks -->` region that
  `sync` would change → **warning** by default, **error under `--strict`**
  (DEC-282 item 3, LCLI-793). A tracker write of any kind can stale this
  region, and **the tracker never rewrites an Opum Context block** — only [`sync`](#opum-context-sync)
  writes the managed region (`check` only reads) — so a bare `lore:tasks`
  drift is advisory and gates under `--strict`'s ordinary "warnings fail the
  exit code" meaning. Only drift **confined** to `lore:tasks` softens: every
  other drift rule below — status drift, `index-drift` on a `<!-- lore:index -->`
  block, `schema-drift`, broken links/anchors — stays an **error** in both
  modes, so a report carrying `lore:tasks` drift *plus* any other drift still
  exits `6`.
- **Unknown active-profile type** — a concept's `type` not declared by the
  active profile → **warning** by default (OKF tolerance, matching
  `validate`'s own unknown-type finding) — **unless** the active profile sets
  `[profile] strict_types = true`, in which case → **error**, independent of
  `--strict` (LCLI-538; see [ADR-0007's amendment](../adr/0007-validation-and-coherence.md)).
- **Required sections and fields** (LCLI-606) — for **every** type, every
  error-tier `frontmatter` and `required-section` finding [`validate`](#opum-context-validate)
  reports → **error**, under `validate`'s own rule names and messages: missing
  required sections, a missing `type`, missing or mistyped fields, and invalid
  enum values (e.g. OKF 0.2 lifecycle `status`). Each file is judged exactly as
  `validate` judges it: by its repository-relative path, against the `docs/`
  root's OKF version and profile, even in a scoped `opum-context check <dir>`. OKF 0.3
  judges whole bundles instead; see "OKF 0.3 bundles" below. A stray
  second frontmatter fence is reported once, under `check`'s own
  `double-frontmatter` rule (LCLI-372), not also as `frontmatter`. A file
  without frontmatter is skipped here, as `validate` skips it. Run
  `opum-context validate` to preview these findings. Resource drift, and extra-key and
  summary warnings stay `validate`-only.
- **Frontmatter quote-safety** (LCLI-612) — for **every** type, every
  error-tier `quote-safety` finding [`validate`](#opum-context-validate) reports → **error**,
  under the same rule name and message, judged the same way as the rules above:
  an unquoted YAML-1.1 boolean (`yes`/`no`/`on`/`off`/`y`/`n`), a value starting
  with a YAML indicator character, or a value containing `: `. `validate`'s
  warning-tier `quote-safety` finding (a bare `YYYY-MM-DD` date) is not reported,
  not even under `--strict`. A frontmatter block that is not valid YAML ends the
  file's judgement at the parse error (`complete: false`, exit `6`), so its
  `quote-safety` finding appears only in `validate`. Run `opum-context validate` to
  preview these findings.
- **Bundle-scoped link + heading-anchor validation** — whole-bundle pure-JS
  pass: every `.md` cross-link whose resolved target stays inside the selected
  bundle root must resolve, and every such `#anchor` must hit a real heading.
  Relative links that normalize above the bundle root are explicitly outside
  this gate: they are not resolved, but the report exposes their skipped count
  so a green result cannot be read as repository-wide verification. This is a
  Lore-specific coherence gate, not an OKF 0.2 §11
  conformance rejection; OKF consumers must tolerate broken cross-links.
  **External-URL liveness** is opt-in with `--external` (Bun
  `fetch`, no Rust/lychee runtime dependency; see
  [ADR-0010](../adr/0010-multi-consumer-docs-layer.md)) and is **non-deterministic**,
  so its `external-link` findings are **advisory only — they never change the
  exit code, not even under `--strict`** ([ADR-0007](../adr/0007-validation-and-coherence.md)).
- **Portability lint** (warn-only) — flags non-portable Markdown/link syntax per
  the [portable Markdown rules](./portable-markdown.md): wikilinks/embeds/callouts/
  highlights/`%%`-comments and Obsidian block refs (`^id`); non-portable link
  form (leading-slash, missing `.md`, unencoded, accidental-colon filenames,
  trailing-slash directory links); and MDX hazards (raw `<`/`{` in prose,
  angle-bracket autolinks, raw HTML, leading-underscore and `.mdx` file names).
- **Committed-schema drift** (LCLI-539, LCLI-565) — compares each committed
  `.opum/context/schemas/*.schema.json` with what the active profile generates now.
  Every finding carries a `schemaClass`: `missing` or `stale` (`opum-context schema
  export` writes or rewrites it) and `orphaned` (no type owns it, but its
  `x-lore-generator.profileDigest` stamp is this binary's own, so export may
  prune it), each remedied by `opum-context schema export` AND then committing
  `.opum/context/schemas/` — the drift clears only once the regenerated files are
  committed. All three are rule `schema-drift`, exit `6`. An orphan whose stamp is absent
  or is another profile's is `unattributable`, rule `schema-unattributable`,
  exit `7`: lore cannot tell a removed type from a binary older than the tree,
  so it never advises a prune and points at `git log` instead. See
  [Committed-schema generator stamp](../specs/committed-schema-generator-stamp.md).
- **Date-sensitive lifecycle checks** — currently only OKF 0.2 and 0.3 `stale_after`.
  Every such rule receives one pinned evaluation date: `--as-of YYYY-MM-DD`
  when supplied, otherwise HEAD's recorded committer calendar date. `check`
  never reads the machine clock. If the bundle contains a date-sensitive rule
  and HEAD has no commit, pass `--as-of` or commit the bundle. `--as-of` also
  takes a date-time with a zone (`2026-08-13T12:00:00Z`): an OKF 0.3 bundle
  compares the instant, and older bundles compare its UTC day.

**OKF 0.3 bundles.** A bundle whose root `index.md` declares `okf_version: "0.3"`
differs from the rules above in these points:

- **A broken link only warns.** A link or path whose target is not in the bundle,
  and a heading anchor that is not there, are warnings and exit `0`. A
  `broken-link` warning names the page, the line and the target, and the summary
  prints how many there are. To make CI fail on them, run `opum-context check --strict`.
- **The unit is the bundle.** `opum-context check <dir>` on a folder inside the bundle
  reports exactly what the whole run reports about the files in that folder, with
  the same paths. A folder whose own `index.md` declares a version is a bundle of
  its own.
- **Links to assets and folders are good.** A link to any file or folder that
  exists in the bundle gives no finding, and so does a link that starts with `/`,
  which means the bundle root.
- **A `.md` file without a `type` is not a concept.** It gets one `not-a-concept`
  warning, which never changes the exit code, not even under `--strict`.
- **`index.md` and `log.md` are never concepts**, whatever keys they have. Only
  the root `index.md` may have frontmatter, and the `##` headings of a `log.md`
  must be dates (`YYYY-MM-DD`); a fault there is an error.
- **One page never ends the run.** A page that cannot be read or parsed is an
  error about that page (exit `6`), and every other page is still checked.

| | |
|---|---|
| **Args** | optional `[paths…]` (default: whole bundle) |
| **Key flags** | `--strict` (treat deterministic warnings as failures for the exit code) · `--as-of YYYY-MM-DD` or a date-time with an offset (pin date-sensitive rules; default HEAD commit date) · `--external` (also probe external-URL liveness — advisory, never gates) |
| **Output** | `kind: check.report` — `findings`, `errorCount`, `warningCount`, `fileCount`, `skippedOutOfBundleLinkCount`, `complete`; plus optional `externalFindings` when `--external` ran, and optional `readCounts` when the bundle holds a Constants document (per type: `entries`, `comparableSources`, `notComparableSources`, `references`; LCLI-596). The skipped and read counts are informational and never affect severity counts or exit status. |
| **Exit** | `0` no broken bundle-scoped links/anchors, no status drift and no non-`lore:tasks` drift, and no error-tier `required-section`, `frontmatter` or `quote-safety` finding — a bare `<!-- lore:tasks -->` block drift alone is a **warning** and exits `0` · `2` invalid/non-calendar `--as-of` · `3` a linked task id no longer exists, or a date-sensitive rule needs the absent HEAD commit date · `6` any broken bundle-scoped link/anchor (in an OKF 0.3 bundle only under `--strict`), any status drift, any `lore:tasks` block drift under `--strict`, any `<!-- lore:index -->` block drift (`index-drift`), any `required-section` or error-tier `frontmatter` or `quote-safety` finding (or any deterministic warning under `--strict`, or an unknown type under `strict_types`), or any `missing`/`stale`/`orphaned` committed schema · `7` an `unattributable` committed schema (indeterminate — never auto-repair); a run with both `6`- and `7`-class findings exits `7` and still reports every finding. Skipped out-of-bundle links and external-liveness results never affect the exit. |

---

## Coherence writes

### `opum-context sync`

The **write** counterpart to `check`: for each concept linking Backlog tasks via
`tasks:` it recomputes `status` from each task's live status
(`backlog task view <id> --json` per id), honoring `[reconcile.overrides]` in
`.opum/context/config.toml` (ADR-0009 §3), rewrites changes and regenerates each
`<!-- lore:tasks -->` region from that data. Unless `--no-index`, it regenerates
root/sub-index listings (each concept's `title`, else file name) and
git-history `log.md` pinned to `HEAD`. Edits are
[remark/mdast-based](../adr/0008-managed-block-remark-ast.md) and idempotent:
no upstream change yields a byte-identical file; only changed files are written
atomically, touching **only** managed regions and frontmatter, never authored
prose. Finally, `lore` commits uncommitted `backlog/` files (earlier
`link`/`unlink`/`rename`, or a hand edit) in one `lore`-authored commit
([ADR-0012](../adr/0012-backlog-coexistence-git-ownership.md): sole committer),
whether or not `docs/` changed, never under `--dry-run`.

Before writing, `sync` compares every planned page and its rollback copy with the
bytes read (before-image), also when a waiting run replays a stored plan
(again after collecting copies). A page edited, deleted or created meanwhile is
not overwritten: a normal run writes nothing, records no plan, exits `5`
(`conflict`), names it and says to run `sync` again; a waiting run recomputes.

| | |
|---|---|
| **Args** | optional `[paths…]` — scopes status/managed-block reconciliation (default: every concept); `index.md`/`log.md` regeneration is always whole-bundle |
| **Key flags** | `--dry-run` (report changes, write nothing) · `--no-index` (skip index/log regeneration) · `--fail-on-drop` (refuse **before any write** if regenerating `log.md` would drop unrecognized lines instead of warning; refused with `--no-index`, which regenerates nothing) |
| **Output** | `kind: sync.result` — per-file diff summary of what changed, plus the `backlog/` commit outcome |
| **Exit** | `0` ok (changed or already clean) · `2` `--fail-on-drop` with `--no-index` · `3` linked task id missing · `5` page changed while `sync` computed (nothing written; run `sync` again) · `6` could not reconcile (e.g. Backlog probe failed), commit `backlog/`, `--fail-on-drop` refused a run dropping unrecognized `log.md`, or a page to rewrite isn't UTF-8 text (nothing written; save as UTF-8 in your editor, rerun `sync`) |

---

## Coupling to the configured tracker

Lore routes task reads and writes through the configured Quest, Backlog, or
Jira adapter. Backlog remains **JSON-only** (`backlog task list/view --json`,
`search --json`) and Lore never hand-edits task Markdown or stores unknown
frontmatter. See [ADR-0002](../adr/0002-backlog-integration-json-only.md), the
[backlog JSON schema](./backlog-json-schema.md), and the backend-neutral
[tracker contract](./backlog-cli-contract.md#tracker-adapter-boundary).

### `opum-context backlog adopt`

The `opum-context backlog adopt` command family is a controlled, **Backlog-only**
knowledge-record adoption interface. Its four operations are `preview`,
`apply`, `status`, and `rollback`; it does not claim a generic import system or
migrate tracker tasks between Backlog and Quest. The full versioned contract is
[Backlog knowledge adoption](../specs/backlog-knowledge-adoption-contract.md).

| Operation | Output kind | Contract |
| --- | --- | --- |
| `preview` | `backlog.adoption.preview` | Read-only, byte-stable plan with source provenance, proposed IDs/handles, collisions, fidelity gaps, and an approval receipt. |
| `apply` | `backlog.adoption.apply` | Requires the exact preview receipt digest; creates only approved artifacts and returns every created ID/path. |
| `status` | `backlog.adoption.status` | Reports the migration identity, receipt/source evidence, owned artifacts, and lifecycle state. |
| `rollback` | `backlog.adoption.rollback` | Removes only migration-owned artifacts in reverse order, returning every removed ID/path or `blocked-incomplete` evidence. |

Every operation uses Lore's normal `{ schemaVersion, kind, data }` success
envelope. Callers supply explicit source evidence and never write Lore files,
managed blocks, indexes, or graph state directly.

### `opum-context link`

Add Backlog task ids to a concept's `tasks:` frontmatter (doc → task), and
record each task's back-reference (task → doc) by adding queryable label
`doc:<conceptId>` via `backlog task edit` (display via `--doc`). Idempotent:
re-linking is a no-op. After writing it, `lore` commits the change in one
`lore`-authored commit ([ADR-0012](../adr/0012-backlog-coexistence-git-ownership.md):
sole `backlog/` committer), never left for the next `opum-context sync` to sweep
up; `--no-back-ref` or a no-op link writes and commits nothing to Backlog.

`opum-context link` also links DECISION ids (LCLI-670; DEC-192 (2), (5)): `--decision <id…>` adds
repository-qualified ids to `decisions:` (mirroring `tasks:`), document-side only, and refuses
`--no-back-ref`. A bare `DEC-N` takes `--repo`, else `origin` remote's name, else it refuses.

```
opum-context link stories/bulk-archive-orders task-42 task-57
opum-context link adr/0012-new-decision --decision DEC-192
```

| | |
|---|---|
| **Args** | `<id>` `<taskId…>`, or `<id>` with `--decision <decisionId…>` |
| **Key flags** | `--no-back-ref` (skip the task `doc:` label) · `--decision <id…>` (link decision ids, document-side only) · `--repo <name>` (bare decision id qualifier; overrides remote) |
| **Output** | `kind: link.result` — links added or present plus the `backlog/` commit outcome. Emitted **only on exit `0`**; if a task back-reference edit or `backlog/` commit fails, stdout stays empty and per-task detail moves into the `--json` error `input` on stderr (cli-contract §4/§5) — no partial-success envelope (LCLI-58). On the `--decision` arm the payload carries `decisions` instead and `tasks` is `[]`. |
| **Exit** | `0` ok · `2` usage (bad flag, comma-bearing id) · `3` concept or task id not found · `4` writing into a managed region denied · `5` `<id>` collides ignoring case with another concept, or a page changed mid-run (nothing written; rerun `link`) · `6` task back-reference edit or `backlog/` commit failed (drift), or a page to rewrite isn't UTF-8 text (nothing written; save as UTF-8 in your editor, rerun `link`); on Quest, missing/invalid actor gives `validation` instead (see `opum-context instructions linking`) |

### `opum-context unlink`

Remove task ids from a concept's `tasks:` frontmatter and matching
`doc:<conceptId>` label from each task. Idempotent. Like [`link`](#opum-context-link), it
commits its `backlog/` change in one `lore`-authored commit (ADR-0012), so
`--no-back-ref` or a no-op (already-absent) removal writes and commits nothing.

```
opum-context unlink stories/bulk-archive-orders task-42
```

With `--allow-missing`, `<id>` may not resolve to a live concept — recovery for a
concept moved **outside** `opum-context rename` (`git mv`, IDE refactor), which
would otherwise leave `doc:<id>` permanently un-cleanable (`opum-context link`
only adds; no notion of a previous id to remove). Only the Backlog label/`--doc`
are touched; no concept file updates `tasks:`.

```
opum-context unlink stories/bulk-archive-orders task-42 --allow-missing
```

| | |
|---|---|
| **Args** | `<id>` `<taskId…>` |
| **Key flags** | `--no-back-ref` (leave the `doc:` label on the task) · `--allow-missing` (tolerate `<id>` not resolving to a live concept) |
| **Output** | `kind: unlink.result` — links removed or absent plus the `backlog/` commit outcome. Emitted **only on exit `0`**; if a task back-reference edit or `backlog/` commit fails, stdout stays empty and per-task detail moves into the `--json` error `input` on stderr (cli-contract §4/§5) — no partial-success envelope (LCLI-58). |
| **Exit** | `0` ok · `2` usage (bad flag, comma-bearing id) · `3` concept not found (unless `--allow-missing`) · `5` `<id>` collides ignoring case with a live concept, or a page changed mid-run (nothing written; rerun `unlink`) · `6` task back-reference edit or `backlog/` commit failed (drift), or a page to rewrite isn't UTF-8 text (nothing written; save as UTF-8 in your editor, rerun `unlink`); on Quest, missing/invalid actor gives `validation` instead (see `opum-context instructions linking`) |

### `opum-context rollup`

Show the **live status rollup** for a concept's linked tasks, pulled fresh from
the Backlog JSON adapter (does not write; this is the read-only view that
[`sync`](#opum-context-sync) materializes into the managed block). A `tasks:` id Backlog no
longer knows is dropped from the rollup with a stderr advisory, not an error —
[`orphans`](#opum-context-orphans) is the dedicated dangling-link report.

```
opum-context rollup stories/bulk-archive-orders
```

| | |
|---|---|
| **Args** | `<id>` |
| **Key flags** | `--status <S>` (filter) |
| **Output** | `kind: tasks.rollup` — `{ concept, status?, tasks: [{ id, title, status }] }` (object-wrapped, like every list command) |
| **Exit** | `0` ok · `2` usage (missing `<id>`, unknown/repeated flag) · `3` concept not found, or `backlog` not on PATH · `6` `backlog` present but not `--json`-capable |

### `opum-context orphans`

Bidirectional orphan report: **tasks with no owning doc** (no concept lists
them, no task carries a `doc:` label, and no ancestor in the task's Backlog
parent/subtask chain is owned either (LCLI-261), so a subtask of an
already-linked parent is not reported) and **docs whose linked tasks have
vanished** (a `tasks:` id Backlog no longer knows). The agent/CI signal that
the doc↔task coupling has gaps.

| | |
|---|---|
| **Args** | none |
| **Key flags** | `--tasks-only` · `--docs-only` · `--limit <n>` (caps each requested section independently; default 20) |
| **Output** | `kind: orphans.report` — `{ orphanTasks[], orphanTasksTotal, orphanTasksShown, orphanTasksTruncated, danglingLinks[], danglingLinksTotal, danglingLinksShown, danglingLinksTruncated }` (bounded per §3; each pair of `total`/`shown`/`truncated` fields is present only alongside its own array) |
| **Exit** | `0` ok (report emitted even when non-empty; `orphans` is a report, not a gate) |

---

## Navigability & retrieval

These are deterministic, no-LLM operations (see
[ADR-0014](../adr/0014-core-has-no-llm-dependency.md) and
[ADR-0018](../adr/0018-persistent-local-graph-projection-with-ladybugdb.md)).
`graph`, `path`, `impact`, `changed`, `provenance`, `query`, and `pack` use canonical records from a fully verified,
immutable local LadybugDB generation on supported hosts. Missing, stale, known
incompatible, or corrupt state rebuilds only under the frozen ownership policy;
contention, a newer unsupported format, an unavailable native backend, or a
failed indexed operation selects the reference in-memory implementation before
output. The public envelopes, diagnostics, and ordering do not reveal which
backend was selected. No command accepts Cypher or exposes database paths,
physical identifiers, or native errors.

All seven retrieval commands also accept an explicit `--workspace <manifest>` and a
repeatable `--repository <member-id>` subset selector. `--repository` requires
`--workspace`; Lore never discovers a workspace or member automatically.
Workspace concept IDs are qualified as `<member-id>::<source-id>`, and JSON
results add locator-free workspace scope and per-result provenance. Omitting
`--workspace` preserves the single-repository output exactly. See
[Workspace indexing and retrieval](../specs/workspace-indexing-and-retrieval.md).

### `opum-context graph`

Emit the bundle's cross-link graph (concepts as nodes, OKF cross-links and
frontmatter refs as edges; reserved index/log handled per OKF). Surfaces
per-node and bundle **token estimates** (labeled chars/4 heuristic). Used by
humans for orientation, by consumers for navigation, and by
[`rename`](#opum-context-rename)/[`supersede`](#opum-context-supersede) internally.

| | |
|---|---|
| **Args** | optional `<id>` (subgraph rooted at one concept; normalized like [`rename`](#opum-context-rename), so path/`.md`/`./` forms resolve; workspace mode requires `<member-id>::<source-id>`) |
| **Key flags** | `--dot` (emit Graphviz DOT; mutually exclusive with `--json`) · `--depth <n>` (bound subgraph radius) · `--proof-only` (show only proof-bearing relations) · `--workspace <manifest>` · `--repository <member-id>` (repeatable) |
| **Output** | `kind: graph.export` — nodes, edges, token estimates (or DOT text under `--dot`). A relation edge additionally carries `statement`, `version`, `relationOrdinal` and `versionState`. Workspace JSON adds scope, per-node provenance, and exact explicit workspace links. `data.backend` names the retrieval backend that served the request. Machine JSON is the global `--json` envelope, as for every command. |
| **Exit** | `0` ok · `2` bad usage (`--dot` with `--json`, bad flag/`--depth`) · `3` root `<id>` not found |

`--proof-only` filters the **edges**; the node set and the `--depth` radius are
unchanged. Both halves are deliberate. A claim with no proof relationships stays
in the view because an unsupported claim is precisely what a proof view should
surface — dropping unconnected nodes would hide the concepts most worth looking
at, and would make `tokenEstimate` stop meaning "the budget of what is shown".
The radius is left alone because "two proof hops" is a different question from
"only the proof edges around here"; this flag answers the second.

`versionState` is present on every edge a `relations[]` entry authored, including
when nothing drifted, and takes one of four values: `current`, `stale`,
`unversioned` (the relation recorded no `version`), or `untracked` (the target
declares no `claim_version`). A marker that appeared only on a stale edge could
not distinguish "compared and agreed" from "nothing was comparable". See
[ADR-0021](../adr/0021-typed-authored-relationships-and-claim-state.md).

### `opum-context path`

Find deterministic shortest simple paths across exact authored concept, task,
and explicit workspace relationships. Every endpoint is typed; the command
does not guess whether an id names a concept or task.

| | |
|---|---|
| **Args** | `<from> <to>` |
| **Key flags** | required `--from-kind <concept\|task>` · required `--to-kind <concept\|task>` · required `--direction <outbound\|inbound\|either>` · `--edge <kind>` (repeatable allowlist) · `--proof-only` · `--max-depth <n>` (default 4, max 16) · `--limit <n>` (default 20, max 100) · `--workspace <manifest>` · `--repository <member-id>` (repeatable) |
| **Output** | `kind: path.result`, schema `lore-path-result/1` — normalized typed scope, selected edge kinds, effective limits, shortest exact edge chains, endpoint and edge provenance, `shown`, `edgeVisits`, `depthBoundReached`, `truncated`, `complete`, and `backend` |
| **Exit** | `0` ok (no path is an empty successful result) · `2` bad/missing kind, direction, edge, depth, limit, or scope · `3` typed endpoint not found · `4` source unavailable · `6` malformed/drifting projection |

### `opum-context impact`

Expand one typed endpoint across exact authored relationships. Each affected
endpoint appears once with a canonical shortest evidence chain and is labeled
`direct` at depth 1 or `transitive` thereafter.

| | |
|---|---|
| **Args** | `<id>` |
| **Key flags** | required `--kind <concept\|task>` · required `--direction <outbound\|inbound\|either>` · `--edge <kind>` (repeatable allowlist) · `--proof-only` · `--max-depth <n>` (default 4, max 16) · `--limit <n>` (default 20, max 100) · `--workspace <manifest>` · `--repository <member-id>` (repeatable) |
| **Output** | `kind: impact.result`, schema `lore-impact-result/1` — normalized typed root, selected edge kinds, effective limits, direct/transitive impacts, exact evidence chains and provenance, `shown`, `edgeVisits`, `depthBoundReached`, `truncated`, `complete`, and `backend` |
| **Exit** | `0` ok (no impacts is successful) · `2` bad/missing kind, direction, edge, depth, limit, or scope · `3` typed root not found · `4` source unavailable · `6` malformed/drifting projection |

`--proof-only` is a preset for `--edge`: it selects the proof-bearing relation
kinds — `requires`, `refutes`, `supersedes`, `superseded_by` — and excludes
everything else, including plain markdown `link` edges and `alternative`
relations. The two flags cannot be combined; passing both is a usage error
rather than an intersection, because each expresses a complete answer to "which
edge kinds" and guessing between them is how a filter silently returns less than
either flag alone would have.

Unlike an explicit `--edge`, `--proof-only` is **not** rejected when the bundle
contains none of those kinds. An `--edge` value the snapshot does not contain is
almost always a typo and is reported as one; a preset naming kinds the bundle has
not used yet is the correct, informative answer — a proof-only view of a bundle
with no proof relations is legitimately empty. See
[ADR-0021](../adr/0021-typed-authored-relationships-and-claim-state.md).

### The retrieval backend, reported

`graph`, `query`, `pack`, `path` and `impact` all load through the same
retrieval layer, which prefers a verified indexed generation and falls back to
an in-memory reference load. Their `--json` `data` carries **`backend`** —
`"indexed"` or `"reference"` — naming the one that actually served the request.

It is present on **every** successful response, never only on a degraded one.
That is the whole point rather than a detail: a marker that appeared only when
something went wrong would have an absence ambiguous between "the good case" and
"a version that does not report this". The stderr advisory already has that
problem — the fallback is reached by more than one route and at least one of them
prints nothing — so empty stderr is not evidence that the indexed backend ran.
`backend` is a positive signal and can be asserted on directly.

The two backends are required to produce the same answer, so this is the one
field in these payloads that is expected to differ between them; a parity
comparison should exclude it and assert it separately.

When the indexed backend is not used, the fallback is announced on stderr and
**names its cause**, drawn from a closed set: the platform is unsupported, the
driver could not be loaded, OpenSSL 3 is missing on macOS, the indexed snapshot
disagrees with the exported records, no usable snapshot was available, the
attempt failed before it could start, or the cause was unrecognised. Every route
to the reference backend announces itself — a fallback that reported some routes
and not others would make its own silence read as success. The advisory never
names the storage engine, a path, or a query; the reasons are the CLI's own
vocabulary, not the underlying error's text, so they can be relied on and
asserted against.

Both commands enforce a hard 10,000-edge visit budget in addition to the
requested depth and result limits. Hitting the result or visit budget sets
`truncated: true` and `complete: false`; reaching the requested depth is
reported separately. They preserve duplicate authored edge records, never
traverse dangling targets, infer no relationships, and expose no Cypher or
Ladybug-native identifiers. See [Bounded path and impact](../specs/bounded-path-and-impact.md).

### `opum-context cache`

Clear one checkout's `.opum/context/cache`. Projection generations published before LCLI-718 (DEC-281 (a3))
are sealed read-only (0555), and a mixed-version checkout can still hold one of those
([ADR-0018](../adr/0018-persistent-local-graph-projection-with-ladybugdb.md)), so a plain recursive
delete cannot remove them and `git worktree remove` fails partway. A generation published by (a3) or
later keeps its directory owner-writable and seals only its files, so it needs no clearing. `cache
clear` thaws and deletes
through the lifecycle's own removal path (LCLI-740, DEC-208). It touches only
`<path>/.opum/context/cache`, works on a directory that is no longer a registered worktree, takes no writer
lock, creates nothing, and refuses a symlinked `.opum/context` or `cache`. Generations stay immutable while
they live; this is an explicit owner action, never run implicitly.

It is the first step of worktree removal, so it is idempotent: a directory that is not a lore
checkout, or has no `.opum/context/cache`, exits `0` with action `absent` and names the path it looked at.
A relative `<path>` resolves against the working directory lore was started in.

Success is the postcondition: it exits `0` with `cleared` only once the cache directory itself is
gone (`lstat` returns `ENOENT`). An `ENOENT` ends that walk; the cache is walked again, up to 3
re-walks. With the cache still present after the 3 re-walks it exits `4`, naming `ENOENT` and saying
the cache is still being written, and the caller owns the retry. A stray non-directory
`<path>/.opum/context` means there is no cache: it exits `0` with `absent`, and the reason names
`<path>/.opum/context` as not a directory. A symlinked `<path>/.opum/context` is refused with `4` in every case
(dangling, or pointing at a directory or a file), because the command never follows a symlink. An
`lstat` inside the removal walk, and the check after it, are removal errors and exit `4`. If a clear
fails partway (for example `denied` on a read-only `.opum/context`), generations already thawed to `0700`
stay thawed and partly deleted; fix the permission and rerun it to finish.

| | |
|---|---|
| **Args** | `clear <path>` (the checkout, or its `.opum/context/cache` directly) |
| **Output** | `kind: cache.result` — `cleared` or `absent`, and the canonical cache path |
| **Exit** | `0` ok (including an absent cache) · `2` invalid arguments · `3` path missing, it exists but is not a directory, or any other unclassified errno while resolving it (ELOOP, EIO, ENAMETOOLONG, a race after `realpath`), with the errno named · `4` a symlinked `.opum/context` or `cache`, or a non-directory `cache`, refused; a permission or busy errno (including EACCES on an ancestor), or any errno while removing, with the errno named |

### `opum-context snapshot`

Explicitly retain, list, or delete immutable projection history. Lore never
captures or evicts history implicitly; each repository or workspace scope is
capped at 16 retained snapshots.

| | |
|---|---|
| **Args** | `<retain|list|delete> [snapshot-key]` |
| **Key flags** | `--workspace <manifest>` · `--workspace-id <stable-id>` (list/delete after a manifest is unavailable) · `--all` (delete the entire exact selected scope) |
| **Output** | `kind: snapshot.result` — retained/unchanged/listed/deleted action, exact snapshot descriptors, count, and maximum |
| **Exit** | `0` ok · `2` invalid action/selector combination · `3` snapshot or source missing · `4` read/write denied · `5` retention cap, collision, or symlink conflict · `6` malformed source or retained bytes |

### `opum-context changed`

Compare two retained snapshots from one exact scope. Stable record keys produce
changed rows; changed IDs produce remove/add rows. Duplicate authored edges are
preserved and no rename or relationship is inferred.

| | |
|---|---|
| **Args** | `<from> <to>` (exact snapshot key or unambiguous retained commit) |
| **Key flags** | `--kind <concept|task|edge>` (repeatable) · `--limit <n>` (default 100, max 1,000) · `--workspace <manifest>` · `--repository <member-id>` (repeatable) |
| **Output** | `kind: changed.result`, schema `lore-changed-result/1` — normalized filters/bounds, paired fact deltas, shown/total/scanned, truncation, and completeness |
| **Exit** | `0` ok, including no changes · `2` invalid bounds/filter/scope · `3` snapshot unavailable · `4` denied read · `5` ambiguous commit or cross-scope comparison · `6` malformed retained bytes |

### `opum-context provenance`

Resolve one retained fact to exact immutable repository, commit, export,
record, and source evidence.

| | |
|---|---|
| **Args** | `<id>` |
| **Key flags** | required `--kind <concept|task|edge>` · required `--snapshot <selector>` · `--workspace <manifest>` · `--repository <member-id>` (repeatable scope validation) |
| **Output** | `kind: provenance.result`, schema `lore-provenance-result/1` — snapshot descriptor, authored fact, and complete locator-free provenance |
| **Exit** | `0` found · `2` bad/missing kind or selector · `3` fact/snapshot missing · `4` denied read · `5` ambiguous selector · `6` malformed retained bytes |

### `opum-context explorer`

Build a deterministic, self-contained, read-only HTML explorer from the same
validated projection source used by Lore's persistent local index. The default
artifact is `.opum/context/explorer/index.html`; it embeds canonical
`lore-explorer-snapshot/1` bytes, inline styles, and a semantic browser runtime
under a Content Security Policy whose network and form actions are disabled.
Opening the file requires no server and performs no network request.

The explorer supports title/summary/id/type/status/tag search, record-kind and
status filters, bounded depth focus, selected-record details and provenance,
inbound/outbound relationship highlighting, dangling references, and authored
supersession chains. Initial and focused views retain the frozen contract's
node, edge, and depth bounds. The command never writes under `docs/`,
`backlog/`, or `.git/`; the default Lore-owned artifact updates atomically,
while a differing custom output requires `--force`.

Historical selectors switch to the separate
`lore-explorer-change-snapshot/1` contract. `--snapshot` lists one retained
snapshot; paired `--from`/`--to` renders replay-validated bounded changes with
change/kind/search filters and paired authored values/provenance. Omitting
those selectors preserves the ordinary explorer artifact exactly.

| | |
|---|---|
| **Args** | none |
| **Key flags** | `--out <file>` (repo-relative `.html`; default `.opum/context/explorer/index.html`) · `--force` (replace a differing custom output) · `--snapshot <selector>` or paired `--from <selector> --to <selector>` · `--workspace <manifest>` · `--repository <member-id>` (repeatable) |
| **Output** | `kind: explorer.artifact` — artifact/snapshot versions, snapshot key, path, create/update/unchanged action, byte length, SHA-256 digest, and graph-health counts |
| **Exit** | `0` created, updated, or unchanged · `2` invalid flag/path · `3` source record unavailable · `4` read/write denied · `5` custom-output collision or symlink · `6` malformed bundle/profile/projection |

### `opum-context export`

Emit the complete repository OKF and task snapshot as deterministic, consumer-neutral JSONL for downstream indexes. The export preserves full concept frontmatter/body, authored concept and task edges (including duplicates and dangling targets), stable SHA-256 hashes, bundle identity, and Git provenance; it contains no database-specific labels, identifiers, embeddings, or inferred relationships.

| | |
|---|---|
| **Args** | none |
| **Key flags** | `--schema-version 1.1` (the only supported breaking-contract version) |
| **Output** | JSONL by default: manifest, concepts, concept edges, tasks, task edges, trailer. Global `--json` emits `kind: projection.export` with the same records. |
| **Exit** | `0` ok · `2` bad/unsupported schema or flag · `3` missing bundle/Backlog · `4` denied read · `6` malformed bundle, Backlog drift, or Git failure |

See [OKF projection contract](okf-projection-contract.md).

### `opum-context query`

Deterministic lexical search over the selected bundle graph (BM25-style ranking) with
frontmatter-field filters. **No vectors, RAG, or chunking.** Returns ranked
hits with a `summary`-derived snippet; output is bounded with a truncation hint
(`showing 30 of 120 — narrow with --type story`).

```
opum-context query "soft delete retention"
opum-context query "archive" --type Story --tag orders --status in-progress
```

| | |
|---|---|
| **Args** | `"<text>"` (optional; filters alone are valid) |
| **Key flags** | `--type <T>` · `--tag <t>` (repeatable) · `--status <S>` · `--limit <n>` (default bounded) · `--field k=v` (arbitrary frontmatter filter) · `--workspace <manifest>` · `--repository <member-id>` (repeatable) · `--across-refs [<ref>]` (repeatable) · `--allow-partial` |
| **Output** | `kind: query.results` — ranked `[{ id, type, title, snippet, score }]` with `total`/`shown`/`truncated` and `backend`; workspace JSON adds scope and per-hit provenance |
| **Exit** | `0` ok (zero hits is still `0`) · `2` bad filter syntax · `3` `--across-refs` with no `origin`/`origin/dev` · `6` incomplete `--across-refs` coverage (or a bad ref name) |

A page that can't be read makes `query` exit `6` after the healthy hits and leaves `read` of another page working, both adding `recordProblems` ([CLI contract §4.3](cli-contract.md#43-one-written-exception-query-over-an-unreadable-page-added-in-102)).

### Reading across refs: `opum-context query --across-refs`

A bundle a checkout can see is the bundle that checkout has, so a document added on an open pull
request is invisible until it merges. `--across-refs` answers for the **repository** instead:

```
opum-context query "retention" --across-refs                      # origin/dev + every open PR into dev
opum-context query --type ADR --across-refs=origin/dev --across-refs=refs/pull/42/head
```

Bare, `origin/dev` plus open PRs into `dev` (via `gh`). Named refs: searched as given, resolved **locally**;
no ref fetch, though a partial clone may fetch files it lacks. `--across-refs` cannot combine with
`--workspace`. `export-ignore` pages are not archived or searched, and `coverage` omits them but still counts the ref as read; remove the attribute to search a page.

**Nothing is written.** Other refs are read through a destination-less `git fetch` (objects only — no ref moves) and `git archive`, materialized into a temporary directory and loaded with the same loader. The working tree and index are never touched, and `opum-context sync` — which regenerates a branch's managed blocks from its own records — refuses the flag.

**Every row carries its provenance.** Each hit gains `refProvenance`
`{ref, pullRequest, sha}`: the ref read (`origin/dev`, `refs/pull/<N>/head`, or the name given),
the pull request as `owner/repo#N` (null for a ref that is not a PR head), and the full 40-hex
commit actually read. It is a **separate key from `provenance`**, which in `--workspace` mode holds
a locator-free workspace identity — two unrelated shapes never share a key.

**Each ref is read with its own vocabulary.** A ref's `.opum/context/profile.toml` (or `profile.json`) is
read from that ref, not the working tree, and governs the loader and query — a branch declaring a
type or alias resolves it there. `--type` is therefore ref-local like `score`: the same value can
select different documents on two refs, and the view reports both rather than picking one.

**Conflicts are shown, never merged.** An id on `origin/dev` always emits dev's row; another ref's
copy of that id emits a row only when its file bytes differ from dev's; an id absent from dev emits
one row per ref carrying it. A document edited on two branches therefore appears as several rows
with the same id, and nothing picks a winner. Rows are ordered dev first, then pull requests by
ascending number, and `score` is the engine's **ref-local** BM25 score, not comparable across refs —
so ordering never interleaves by score.

**`coverage` is always reported**, as an envelope key after `data` (§2 of the
[CLI contract](cli-contract.md)): `{complete, population, discoveredAt, refsRead[], refsUnreadable[]}`.
When `refsUnreadable` is not empty, the envelope also carries `warnings`, one per entry; the key is
absent when nothing was unreadable. An empty listing therefore never claims "nothing documented"
when a ref is unreadable. Without `--allow-partial` an incomplete read is a `drift` error at
exit `6`, naming the unreadable refs and carrying coverage in the error's `input`, with
**nothing on stdout**; `--allow-partial` answers at exit `0` with `complete: false` — **except when
nothing was read at all**, which exits `6` whatever the flag says, because an empty listing with an
empty `refsRead` cannot be told from "nothing is documented". With no `gh` on PATH or a non-GitHub
`origin`, the run degrades to `population: "dev-only"` — incomplete coverage, never an uncaught
failure.

### `opum-context pack`

Deterministic, depth-bounded **graph-expansion export** for feeding a concept
and its neighborhood to an agent within a token budget. Emits the target
concept's full body plus **one-line `summary` neighbor compaction** out to a
bounded depth, trimming to `--max-tokens` (labeled chars/4 estimate). Reuses
the same bundle graph and links as [`graph`](#opum-context-graph); **no ranking heuristics**
— purely structural expansion.

```
opum-context pack stories/bulk-archive-orders --max-tokens 4000 --depth 2
```

| | |
|---|---|
| **Args** | `<id>` (workspace mode requires `<member-id>::<source-id>`) |
| **Key flags** | `--max-tokens <n>` (token budget, **enforced as a hard ceiling**; if omitted, no cap is applied — output is bounded only by `--depth`) · `--depth <n>` (neighbor radius, default 1) · `--workspace <manifest>` · `--repository <member-id>` (repeatable) |
| **Output** | `kind: context.export` — target body + neighbor summaries, with `tokenEstimate`/`truncated`/`omitted` and `backend`; workspace JSON adds scope and target/neighbor provenance |
| **Exit** | `0` ok · `2` bad usage (missing `<id>`, unknown/repeated flag, non-integer/out-of-range `--max-tokens`/`--depth`) · `3` `<id>` not found · `6` `--max-tokens` too small to name the target |

**A supplied `--max-tokens` is a ceiling, not a hint.** The emitted pack's
`tokenEstimate` never exceeds it. To stay within it, `opum-context pack` drops
neighbors nearest-first, and then — only if the target still does not fit — the
target's own `body`. Omitting the flag applies no cap at all (LCLI-203), which
is unchanged; what changed is what happens when it *is* supplied, which used to
be an advisory label on an over-budget pack.

**Nothing is dropped silently.** Whenever `--max-tokens` is supplied, `data`
carries `omitted`:

```jsonc
"omitted": { "records": ["specs/archive", "adr/0001-x"], "fields": ["target.body"] }
```

`records` names the dropped neighbors by id, in the order they would have been
included; `fields` names any field the budget removed from the pack. **Both are
present even when nothing was dropped**, as empty arrays — if `omitted` appeared
only on a trimmed pack, its absence would be ambiguous between "nothing was
dropped" and "a version of lore that does not report omission", and a consumer
would have to diff against a full fetch to tell. With no `--max-tokens` the key
is absent entirely, which is a different and unambiguous statement: no projection
was active, so nothing could have been dropped.

A budget too small to hold even the target's *identity* (`id`, `type`, `title`)
is refused with exit `6` naming the required figure, rather than answered with
something unusable. The budget bounds the pack's **content** — the same
`tokenEstimate` it has always reported; the omission accounting sits outside it.

When you need a concept's text rather than a budgeted pack, use
[`read`](#opum-context-read) — a separate operation with no budget at all.

### `opum-context read`

Read **one concept exactly as authored** — its frontmatter mapping and its full
body, verbatim. No assembly, no neighborhood, no ranking, and **no budget flag at
all**: it returns the whole concept unless the caller names one section by anchor,
and no budget flag and no configuration ever returns less than what was named.
`<id>#<slug>` returns exactly the section that heading slug bounds, spelled the way
an `opum-context agent context` startup pack's link already emits it, so a pack link passes
straight through.

```
opum-context read adr/0021-typed-authored-relationships-and-claim-state
opum-context read adr/0021-typed-authored-relationships-and-claim-state#decision
```

| | |
|---|---|
| **Args** | `<id>[#<slug>]` (the id normalized like [`rename`](#opum-context-rename), so path/`.md`/`./` forms resolve; `#<slug>` names a section) |
| **Key flags** | none |
| **Output** | `kind: read.concept` — `id` (`conceptId#anchor` when a section was named), `path`, `type`, `frontmatter`, `body`, `tokenEstimate`. **`--json` and plain** (`--plain`, or any non-TTY stdout) carry the body **verbatim**: plain is one header line, a blank line, then the body, so `opum-context read <id> \| tail -n +3` recovers it byte-for-byte. **Pretty** (a TTY with neither flag) prints the same header and a blank line, then the body **rendered** for the terminal; the frontmatter is never rendered |
| **Exit** | `0` ok · `2` bad usage (missing/extra `<id>`, unknown flag) · `3` `<id>` not found · `6` `#<slug>` names no heading |

Pretty rendering (LCLI-615) covers headings, emphasis, lists and task lists,
block quotes, fenced code, links and GFM tables, word-wrapped to the terminal's
width (80 columns when it reports none). Code blocks never reflow; an over-wide
line is cut and ends in `…`. Links print as `text (url)`. Every escape sequence,
control byte and bidi or invisible format character in the body is removed before
rendering, including ones decoded from a character reference such as `&#x202E;`, so
a document cannot drive the terminal it is read in. `NO_COLOR` removes all ANSI
styling and keeps the layout; there is no flag because `--plain` already is the
opt-out, and pretty output is not a parsing target
([CLI contract §1.2](cli-contract.md#12-pretty)).

**`--plain` is verbatim everywhere, terminal control sequences included.** It adds
no styling of its own, but a document's own escape sequences, control bytes and
bidi characters reach the terminal unchanged, exactly as `cat` would print them.
Only pretty mode neutralises them. This holds even when stdout is a TTY, because
agents also run under ptys and rely on `--plain` for exact reads (opum-agent
ruling, 2026-09-28).

It is a **separate operation** from [`pack`](#opum-context-pack), deliberately: collapsing
fidelity and cheapness onto one code path means one of them loses.

`read` reports no `backend`: an exact read is always a direct filesystem load, so
there is no backend choice to report.

### `opum-context agent`

Discovers committed `.opum/context/agents/*.toml` profiles and compiles deterministic,
task-ranked evidence from each profile's explicit Lore source allowlist. The
singular family is distinct from the plural [`agents`](#opum-context-agents) bridge command:
it does not create, patch, or run native Claude Code or Codex agents.

```text
opum-context agent list
opum-context agent show frontend-dev
opum-context agent context frontend-dev --task "Add accessible dialog focus management"
opum-context agent context frontend-dev --task-file task.txt --max-tokens 6000
echo '{"contract":"opum-agent-workflow","supportedVersions":[1],"requestId":"<32hex>","taskId":"T-1","profileId":"frontend-dev"}' | opum-context agent context frontend-dev --task T-1 --contract opum-agent-workflow/v1 --json
echo '{"contract":"opum-agent-workflow","supportedVersions":[1],"requestId":"<32hex>","taskId":"T-1","profileId":"frontend-dev"}' | opum-context agent context frontend-dev --contract opum-agent-workflow/v1 --json
opum-context agent context orchestration --task "audit the release pipeline" --workspace .opum/context/workspaces/opum-family.json --repository opum-agent --repository lore-cli
```

| Subcommand | Contract |
|---|---|
| `list` | Stable profile summaries; `kind: agent.profiles` |
| `show <name>` | One normalized profile; `kind: agent.profile` |
| `context <name>` | Exactly one of `--task <text>` or `--task-file <repo-relative-path|->`; optional `--max-tokens <n>`, `--provider-input-tokens <n>` (record a manually supplied provider input-token count with source `manual`; LCLI-682), `--out <repo-relative-path>`, `--force`, and `--workspace`/`--repository` (below); with `--contract opum-agent-workflow/v1` the request binding is **always required** (on stdin, or via `--request <repo-relative-path|->`), and an optional `--task <taskId>` is only a consistency check against the binding's `taskId`, never a standalone request (see the binding-seam row below); `kind: agent.context.export` (default) or `agent.workflow.projection` (`--contract`). **Or** `--task-contract <path|->` (LCLI-681), a `TaskContract` supplying the task and seeding its links as pins (a missing mandatory link fails `CONTEXT_REQUIRED_SOURCE_MISSING`) |
| `context <name>` binding seam | With `--contract opum-agent-workflow/v1`, the request binding is read from stdin exactly as the Opum facade sends it — `{contract:"opum-agent-workflow", supportedVersions:[1], requestId:<32hex>, taskId:<string>, profileId:<string>, profileRevision?:<string>}` — and stdout carries machine JSON only: a bare success record (`contract`, `selectedVersion:1`, `requestId`, `taskId`, `profileId`, `profileRevision`, `digestAlgorithm:"sha256"`, `digest:<64hex>`, `contextId`, `issuedAt`, `expiresAt` ≤5 minutes after `issuedAt`, `sourceIds`) on success, or nothing on failure: stdout stays byte-empty and the stable marker (`OPUM_WORKFLOW_LORE_BINDING_ABSENT|ABSENT|STALE|INCOMPATIBLE|MISMATCH`) is written to stderr with exit `1`. `BINDING_ABSENT` means no binding was supplied at all (empty or absent stdin); `ABSENT` means a binding WAS supplied but names a profile that does not exist; `STALE`/`INCOMPATIBLE`/`MISMATCH` are as named. Every failure is fail-closed; no fallback data is invented |

`context` reserves space for metadata and mandatory pins, then ranks complete
heading/top-level-block records from `sources`. Task-file and output paths are
confined to the repository and reject symlink traversal. Outputs write
atomically and require
`--force` to replace different bytes. Common exits are `0` success, `2` usage,
`3` unknown profile (`show`/`project`) or source, `4` denied I/O, `5` output conflict, and `6`
profile/reference validation or mandatory-budget failure.

**Every plain `context` pack is query-augmented (LCLI-575).** Besides its
profile-bounded evidence, a pack carries a `## Bundle-wide query hits` section
(`queryHits` in `--json`): up to three `opum-context query` hits for the task, from the
whole bundle, whose concept the pack does not already quote, each as id, title
and snippet — no bodies, so the profile still governs quoted evidence; use
`opum-context read <id>` to open one. The section is reserved ahead of ranked evidence
and never pushes a pack over its budget, nor raises the mandatory-pin floor: a
budget that compiled before LCLI-575 still compiles. When the budget, not the
corpus, shortens or empties the section, the pack says so: `queryHitsOmitted`
counts the hits the budget cut, and `--plain` prints a `showing N of M` line or
an `_Omitted by budget_` line in place of `_No bundle-wide hit outside this
pack._`. At the floor itself the section is dropped whole,
`queryHitsSectionOmitted: true` is set, and the omission is named on stderr.
With `--workspace --repository`, hits come from the selected members only, as
`opum-context query --workspace` narrows. A `context` call naming a profile that
does not exist no longer exits `3`: it degrades to that section plus a warning
(in the pack and on stderr) and `profileMissing: true`, exit `0`; because that
remaps an exit code, the `agent.context.export` envelope carried
`schemaVersion` `2` (cli-contract §5.6, §7.1); LCLI-680 raised that value to
`3` for the eligible-deck change below, and bumped `agent.workflow.projection`
to `2` too, superseding the `2` and `1` here. The section is for the plain pack
only: `project` and `context --contract` embed a hit-free pack, so no document
outside the profile's catalog can move a pinned digest — but that pack is
compiled by the same selection code, so it carries LCLI-680's eligible-deck
change and is no longer byte-identical to the pre-LCLI-575 ones. The decision
record is opum-doc's ADR "Make lore agent context always query-augmented"
(ODOC-265) and its Amendment 1 (opum-doc `main` a8bb596), grounded in LCLI-573's
measurement that the profile pack alone selected the answer for 8 of 69 real
questions.

**Every pack pins the bundle's built-in Constitution first (LCLI-609).** This
implements opum-doc's ADR "Add Constitution and Constants document types to
lore", R8 as clarified by Amendment 4. When `docs/` holds a built-in
`Constitution`, found by the same discovery `opum-context agents` renders its managed
block from, `context` adds that whole document to the pack. It goes first
among the pinned sources and first in the catalog, with catalog `reason`
`constitution` rather than `pinned`, so a consumer can tell it from a pin the
profile's author wrote. It is added to every profile's pack, to the degraded
pack for an unknown profile (whose warning then says it carries the
Constitution as well), and to the pack `project` and `context --contract`
embed. There it is a catalog entry like any other, so its file is listed in
`inputRevisions` and its reference in `sources`. A `--workspace` pack spans
several bundles and gets no auto-pin. There are two exceptions. A
`Constitution` type the repository's own `.opum/context/profile.toml` declares is not
lore's built-in type and is never auto-pinned (the ADR's R12). A profile that
references the Constitution itself, in `pinned` or `sources`, whole or by
heading, keeps its own reference in its own place and gets no second copy;
this is the profile overlap rule applied to the auto-pin. The auto-pin is
mandatory evidence, so it is never truncated. A Constitution the budget cannot
hold fails exit `6` like any over-budget pin, and the hint names the
Constitution. Narrowing it to a heading in the profile is how a profile takes
control. With no built-in Constitution, every pack, projection and exit code is
byte-identical to what it was before. The new `reason` value is additive under
cli-contract §7.1, as the workspace-only reasons were.

**The pack footer counts the eligible deck, and a zero-score exclusion has its
own reason (LCLI-680).** `total`, `shown` and `truncated` are computed over the
candidates remaining after selection step 4 of the opum-doc task-context contract
(`docs/specs/opum-task-context-and-evidence-contract.md` in opum-doc) — "Exclude
zero-score search candidates unless a mandatory policy or task/graph relation
independently requires them". Once the task's own terms rank the deck, a candidate
that scored zero is excluded from the eligible deck rather than left to soak up
unused capacity; that exclusion happens before any budget is spent, so it is not a
budget cut and never sets `truncated` — a pack that holds every eligible candidate
reports `truncated: false` however many zero-score candidates it excluded. The
exclusion stays visible: the catalog reports a source all of whose candidates were
excluded this way with the reason `omitted-by-relevance`, deliberately distinct
from `omitted-by-budget`, so a zero-relevance exclusion is never reported as a
budget cut. Mandatory anchors are never dropped for scoring zero — a profile's
`pinned` reference is a separate, unranked tier, and the Constitution a profile
ranks in `sources` is kept by the exclusion's own exception. The new `reason`
value is additive under cli-contract §7.1, as the workspace-only reasons were.

**`context --workspace <manifest> --repository <member-id>` (repeatable; LCLI-432) compiles the
same profile-bounded pack across an explicit workspace manifest instead of this repository alone**
— PLAN.md §4.6's cross-repository grounding. A profile's `sources`/`pinned` entries stay
bundle-relative and unqualified (e.g. `specs/lore-design`) so the SAME profile works bare and
cross-repo without a fork: in workspace mode an unqualified reference means "this path, in every
selected `--repository` member," fanned out and qualified as `<member-id>::<source-id>` before it
reaches the compiler. An explicitly qualified reference (`opum-doc::reference/opum-fleet-operating-model`)
opts out of the fan-out and pins exactly that one member — for a record that genuinely lives in a
single repository, not duplicated across the fleet.

`pinned` stays strict and `sources` relaxes: a `pinned` reference missing from any member it
resolves to is a hard failure (exit `6`), exactly like the single-repo contract — a pack must never
silently drop something it promised. A `sources` reference missing from a member that DID load is
reported in the catalog as `missing-in-member` and the pack still compiles. A manifest member that
could not be loaded at all (a dormant fleet member — OPAG-33) is skipped rather than rejecting the
whole compile: it is named once at the top of the pack under a `## Skipped workspace members`
section, and every `sources` reference that would have targeted it is reported `member-skipped` in
the catalog — a pack that says what it could not reach is worth more than one that refuses to
compile over a single unreachable repository. Every resolved item and catalog entry carries the
originating member's provenance (`AgentContextItem.provenance`/`AgentContextCatalogEntry.provenance`
and `.memberId`), and catalog references print as `<member-id>::<source-id>` so a cross-repo pack is
auditable the same way a single-repo one is.

---

## Refactoring

A failed write restores every file already written; a kill between two swaps can leave a mix of old and new files, and `opum-context check` reports it.

### `opum-context replace`

Literal or regex find-replace across a single doc or the whole bundle. **Skips
lore-managed regions** (managed task blocks, generated index listings) so a
refactor can never corrupt machine-owned content. Preview with `--dry-run`.

```
opum-context replace "soft delete" "soft-delete" --in "docs/stories/**"
opum-context replace --regex "v0\.1" "v0.2" --dry-run
```

| | |
|---|---|
| **Args** | `<find>` `<replace>` |
| **Key flags** | `--regex` (treat `<find>` as a regex) · `--in <glob>` (scope; default whole bundle) · `--dry-run` (show matches, write nothing) |
| **Output** | `kind: replace.result` — per-file match/replacement counts |
| **Exit** | `0` ok (including a no-op `--dry-run`) · `2` bad flag, or an invalid/empty/zero-width pattern |

### `opum-context rename`

Graph-aware concept rename: move a concept to a new id/path **and rewrite every
inbound cross-link and frontmatter ref** across the bundle using the link graph,
then update sub-indexes. Links stay
[portable](./portable-markdown.md) (relative, URL-encoded, `.md`-suffixed).

If the renamed concept has `tasks:` entries, every linked task's `doc:<id>`
label and `--doc` path move to the new id/path too (LCLI-24, ADR-0009 §2) — the
file move commits first, then the Backlog-side move, so a Backlog failure never
strands an already-renamed file. That move is then committed in one `lore`-authored
commit (ADR-0012: sole `backlog/` committer). Unlinked concepts and `--dry-run`
never touch Backlog or `git`.

```
opum-context rename stories/bulk-archive-orders stories/order-archival
```

| | |
|---|---|
| **Args** | `<oldId>` `<newId>` |
| **Key flags** | `--dry-run` (report rewrites, move nothing, never attempts the Backlog-side move or commit) |
| **Output** | `kind: rename.result` — moved path, link rewrites, linked task back-reference moves, and `backlog/` commit outcome |
| **Exit** | `0` ok · `3` `<oldId>` not found · `5` `<newId>` exists, or (linked concept only) collides ignoring case with another concept, or a page changed mid-run (nothing written; rerun `rename`) · `6` linked task back-reference move or `backlog/` commit failed (drift), or a page to rewrite isn't UTF-8 text (nothing written; save as UTF-8 in your editor, rerun `rename`) |

`rename.result` also carries `tasksStillNamingOldId`: tasks still naming the old id after the run (all linked tasks when backend is `none`, or tasks whose back-reference move failed).

### `opum-context supersede`

Mark one concept as superseded by another:
set `status` to the superseded value (`deprecated`, or the type's
`superseded_status`) and `superseded_by: <newId>` on the old concept, set
`supersedes: <oldId>` on the new one, and rewrite inbound links to the
successor. Keeps the old file, unlike `rename`.

```
opum-context supersede adr/0007-old-decision adr/0012-new-decision
```

| | |
|---|---|
| **Args** | `<oldId>` `<newId>` |
| **Key flags** | `--rewrite-links` · `--dry-run` |
| **Output** | `kind: supersede.result` — frontmatter changes + any link rewrites |
| **Exit** | `0` ok · `3` either id not found · `5` `<oldId>` already superseded · `6` the legacy `status: superseded` (CHANGELOG has the one-line fix), or the profile's `status` enum has no superseded value and the type no `superseded_status` |

---

## Consumer scaffolding

### `opum-context scaffold`

Generate config for a downstream documentation **consumer**, written
**additively**: a scaffold run only adds files, and never moves, renames,
restructures, or rewrites authored bundle content, so the OKF bundle stays the
single source of truth and remains consumable with or without the scaffold (see
[ADR-0010](../adr/0010-multi-consumer-docs-layer.md) and the
[consumer compatibility reference](./consumer-compatibility.md)).

Additive does **not** mean "outside `docs/`". Two of the three targets add new
files inside the bundle, each because its consumer requires the file to live
there: `mkdocs` writes `docs/tags.md` (Material's `tags` plugin renders the tag
index from a page inside the docs tree) and `obsidian` writes
`docs/.obsidian/app.json` and `docs/.obsidian/.gitignore` (Obsidian scopes a
vault to its root directory). Only `docusaurus` writes entirely outside `docs/`.
Every added file is itself OKF-legal, so a freshly scaffolded bundle still
passes `opum-context validate --strict` and `opum-context check --strict`.

```
opum-context scaffold mkdocs
opum-context scaffold docusaurus
opum-context scaffold obsidian
```

- **`mkdocs`** *(shipped, LCLI-39)* — `mkdocs.yml` pointing at `docs/` plus a
  `docs/tags.md` tag-index page; broken-links set to warn.
- **`docusaurus`** *(shipped, LCLI-40)* — a `website/` directory (`package.json`,
  `docusaurus.config.js`, `sidebars.js`) with `markdown.format: 'detect'`
  (raw `<`/`{` safety) and broken-links → warn.
- **`obsidian`** *(shipped, LCLI-41)* — `.obsidian/` vault config tuned for
  graph/backlinks over the relative-link convention (no wikilinks).

An unrecognized target string (e.g. `hugo`) is a `usage` error (exit `2`). A
bare re-run is idempotent when nothing changed: a planned file already on disk
with byte-identical content is left untouched, so a re-run against an
unmodified scaffold writes nothing and still exits `0`; a `5` conflict names
every planned file whose on-disk bytes actually differ (a user edit) and
points at `--force`; a non-directory entry blocking a planned directory is
the same exit `5`.

Opum Context **detects** non-portable syntax (portability lint, in [`check`](#opum-context-check))
but does **not** guarantee cross-renderer parity — that is the consumer's job.

| | |
|---|---|
| **Args** | `<target>` = `mkdocs` \| `docusaurus` \| `obsidian` |
| **Key flags** | `--force` (overwrite an existing generated config) |
| **Output** | `kind: scaffold.result` — files written (empty when already up to date) |
| **Exit** | `0` ok (already up to date is a no-op) · `2` unknown target · `5` an existing file's bytes differ from what this run would generate (without `--force`), or a non-directory entry blocks a planned directory |

### `opum-context schema`

Export the Zod-derived **Draft-7 JSON Schemas** (one per type) to
`.opum/context/schemas/` for editor autocomplete. These back the
`# yaml-language-server: $schema=…` modeline injected into scaffolded concept
files. Zod is the single source of truth (see
[ADR-0006](../adr/0006-schema-types-templates.md)).

```
opum-context schema export
```

| | |
|---|---|
| **Args** | `export` (subcommand) |
| **Key flags** | `--out <dir>` (default `.opum/context/schemas/`) · `--type <T>` (one type) |
| **Output** | `kind: schema.result` — `files` written, `removed` (orphans whose generator stamp is this binary's own, pruned on a full export to `.opum/context/schemas/`), `keptUnattributable` (orphans with an absent or foreign stamp, never pruned; a stderr warning names each outside `--json`), `count`. Every written file carries `x-lore-generator.profileDigest` (LCLI-565). |
| **Exit** | `0` ok · `4` `--out` not writable |

---

## Agent bridge & discovery

The agent bridge is CLI-generated, not a separate runtime (see
[ADR-0004](../adr/0004-cli-first-skill-bridge-mcp-deferred.md) and the
[agent onboarding runbook](../runbooks/agent-onboarding.md)).

### `opum-context types`

Print the active profile's declared type vocabulary directly: for every declared type, its name and
slug, required body sections, declared template (if any), and full field set — each field's
requiredness, a short shape label (`string`/`list`/`datetime`/`number`/`integer`/`boolean`/`enum`/…),
enum values when it has a closed vocabulary, and whether it's `common` (carried by every declared
type) or specific to this one. Read-only and requires no type name up front — unlike [`opum-context schema
export`](#opum-context-schema), which writes `.opum/context/schemas/*.schema.json` files and requires already knowing a
type to inspect one usefully. Field shapes are read from the same generated Draft-7 JSON Schema
`schema export` writes, so a `types` report and what's on disk under `.opum/context/schemas/` never disagree.

```
opum-context types
opum-context types --type Story
```

| | |
|---|---|
| **Args** | none |
| **Key flags** | `--type <T>` (scope the report to one declared type) |
| **Output** | `kind: types.report` — the profile's declared type vocabulary |
| **Exit** | `0` ok · `2` unknown `--type` |

---

### `opum-context agents`

Generate/refresh the agent bridges: write `.claude/skills/lore/SKILL.md` (how
an agent should drive lore) and a small `CLAUDE.md` nudge. Idempotent —
regenerating with no change is byte-identical.

**The managed nudge also carries the bundle's Constitution core and Constants
pointer** (LCLI-597; opum-doc ADR "Add Constitution and Constants document
types to lore", R8). When `docs/` holds a built-in `Constitution`, the block —
in `CLAUDE.md`, and in `AGENTS.md` where the Codex bridge is selected — gains
one item naming its path and `version`, with each principle's id (`P1. <Name>`)
and that principle's MUST / MUST NOT rules under it, and nothing more: no
rationale, no `Check:` text, no SHOULD or MAY paragraph, no governance text. A
rule is a whole paragraph that says MUST, its wrapped lines joined into one
item, so a condition on a continuation line is never dropped; it ends at the
first line that opens a `Rationale:` or `Check:` label, bold or not, and a
paragraph that opens with one contributes nothing. When `docs/` holds a
built-in `Constants` document, the block gains one line — "before writing or
changing a name, identifier, prefix, URL or pinned value, read `<path>`" —
then one `id = value` line for each `active` entry flagged `hot: true`. The
lines are part of the block's bytes, so editing either document makes
`--check` report the nudge as drift until `opum-context agents` runs again. With
neither document the block is byte-identical to what it was before R8.

The documents are found the way `opum-context check` finds and types them: git-ignored
files under `docs/` are never read, so the block is always computable from a
clean clone, and a `.opum/context/profile.toml` that declares its own `Constitution` or
`Constants` renders nothing (Amendment 3, R12). With two of a type, the first
in sorted path order is rendered. A document lore cannot read or parse is
skipped; a malformed `.opum/context/profile.toml` or `docs/index.md` fails the command,
exit `6`, since without them lore cannot tell which document is which. Document
prose is made inert before it is written. ANSI escapes, control bytes and bidi
or invisible format characters are removed. Then the characters that can open
inline markdown (`` \ ` * _ [ ] < > & ! | ~ ``) are backslash-escaped wherever
they appear, and a leading `#`, `-`, `+`, `=` or ordered-list delimiter is
escaped at the start of a rule, the only place block syntax can begin inside
the block's nested list. So no text in a document can act as markdown in the
block — no HTML or comment, code span, emphasis, link, entity, heading, quote,
list or fence — while ordinary punctuation such as `.`, `,`, `-`, `(`, `)` and
`:` reads as written in the raw file. GitHub's GFM rendering still autolinks a
bare URL or email address in a rule, showing the author's own text. Paths,
versions and `id = value` lines are code spans. `opum-context init --claude` and
`opum-context init --codex` write the same lines.

**`.opum/context/config.toml`'s `[agents].skill_source` (LCLI-443) can opt SKILL.md out of
per-repo generation entirely.** The default, `"repo"`, is this section's behavior
above, unchanged. `"plugin"` means the `opum-lore` marketplace plugin owns the
skill instead: a bare `opum-context agents` then never creates or updates SKILL.md, and
a leftover copy is reported `orphaned` (drift, not silence) — `--check` exits `6`
naming the file and the remedy. `--force` removes an orphaned file only when its
bytes exactly match this command's own generated content, reported as `removed`;
a hand-edited or otherwise differing leftover stays `orphaned` even under
`--force`, the same refusal that already protects a hand-edited file from being
overwritten. `--skill-source` on `init` (above) is how a repository opts in. A
scoped, explicit `opum-context init --claude`/`--agents` request always still
materializes SKILL.md regardless of this setting — the setting governs only what
the bare `opum-context agents` call does. `CLAUDE.md`'s nudge reflects the active source
too: under `"plugin"` its "Skill:" line names the plugin rather than a per-repo
path that must not exist.

**The Codex bridge is covered too, but only where one already exists**
(LCLI-364). When `.agents/skills/lore/SKILL.md` is present, or `AGENTS.md`
carries the `lore:agents` managed block, both are planned and checked exactly
like their Claude counterparts. A repository that never opted into Codex has
neither, so nothing codex-related is reported or created and the run stays at
exit `0`.
A skill an older lore left at `.codex/skills/lore/SKILL.md` (a path Codex does not read) also
arms the Codex half and is reported as `orphaned` drift (exit `6` under `--check`); lore never
deletes it, even with `--force`, so remove it by hand (LCLI-771).

This applies to `opum-context agents`, which means "the bridges are current" — **not**
to `opum-context init --claude`, which is a scoped request for the Claude bridge and
reports only its two files. `opum-context init --codex` owns the other half.

That conditional is the design, not an optimization. Checking unconditionally
would report `created` — drift — for every Claude-only repository, turning the
CI gate into one everybody disables. `opum-context init --codex` is what opts a
repository in; from then on its Codex bridge is held to the same standard as
its Claude one. Either artifact alone arms the check: an `AGENTS.md` block whose
`SKILL.md` was deleted is exactly the drift worth catching, and so is the
reverse.

**`--target claude|codex` scopes the call to one runtime** (LCLI-593; opum-doc
ADR Amendment 5, ruling 27, main `99e8ce5`). It is additive: a call without it
behaves exactly as described above, with every exit code unchanged. With it,
only the named runtime's bridge is planned, written or checked, and it is
planned whether or not its files exist yet — an explicit ask means what it
names, the same way `opum-context init --claude` and `opum-context init --codex` do — while the
other runtime's bridge is left entirely alone. `agents.skill_source` still
governs SKILL.md under `--target claude`, because this is still `opum-context agents`
keeping a bridge current. A runtime other than `claude` or `codex`, or
`--target` given twice, is a usage error (exit `2`).

**`--check` and `--force` also report the lore marketplace plugin, under either of its ids — `opum-context@opum` (the rebranded entry) or `opum-lore@opum` (the pre-rebrand one)**
(LCLI-592) for each runtime whose bridge the call covered: Claude when the Claude
bridge is in scope, Codex when the Codex bridge is, or the one runtime `--target`
named. **A plain write-mode `opum-context agents`, with or without `--target`, reports no
plugin state and starts no runtime process at all** (the orchestrator's ruling B
on LCLI-593). It asks the runtime's own public list command
— `claude plugin list --json` or `codex plugin list --json` — and nothing else,
and reports one of four states: `installed`, `disabled` (installed but switched
off, so its skill does not reach the agent — never reported as `installed`),
`not-installed`, or `not-detectable` (the runtime CLI is missing, exited
non-zero, or answered in a shape lore cannot read — never folded into
`not-installed`). On the Claude side, a row scoped to another project is
ignored, and the deciding row is chosen by scope precedence
(**managed > local > project > user > synced**), then by `projectPath` depth
within a scope, the deeper row deciding (opum-doc ADR Amendment 6, rulings 28
and 29; ruling 28 supersedes ruling 26(ii) for `managed` only). A `managed` row is
set by a Claude Code administrator in the managed settings: it applies to every
project, so its `projectPath`, if it carries one, is never compared, and it
decides over every other scope, a project-matching `local` row included; among
several applicable `managed` rows, any disabled one makes the state `disabled`,
whatever the list order. Each entry is
`{runtime, id, state, version?, scope?, reason?, remedy?, override?}`, the same shape
`quest agents --check` reports for `opum-quest` plus `override` (LCLI-765).

**Which id is reported (OCTX-843).** lore recognises both ids, `opum-context@opum` and `opum-lore@opum`, in that order, and reports one row: (1) the first ENABLED id with a row — a disabled rebranded install never masks an enabled legacy one; (2) only when no id is enabled, the first id with any row; (3) when neither is installed, `not-installed` names `opum-context@opum`, the id a fresh install should use. The entry's `id` field names the id chosen, and every command in its `remedy` — install, enable or update — names that same id.

**A checkout-local override is named, not hidden behind the install scope.**
`claude plugin list --json` reports a `.claude/settings.local.json` or
`.claude/settings.json` that sets `enabledPlugins["<the reported id>"]` (`opum-context@opum` or `opum-lore@opum`) to `false`
as one row at the install scope (`user`) with `enabled: false`, so the row's own
scope is not the one that disables it, and `claude plugin enable <the reported id>
--scope user` fails against it ("already enabled at user scope", measured on
Claude Code 2.1.309). For a disabled, non-managed `user` or `synced` row, `opum-context
agents --check` reads those two files itself (local before project) and, where
one disables the plugin, reports `override: {scope: "local" | "project", file}`,
prints it as a `plugin-claude-override` record in `--plain`, and gives the enable
command for that scope, naming the reported id (measured with `opum-lore@opum`):
`claude plugin enable opum-lore@opum --scope local` flips the effective state and
rewrites that file. `scope` keeps the
install row's value. No file, an enabling one, another plugin's entry or
unparseable JSON leaves the report unchanged.

**A protected file shows what would replace it.** In `--json`, a `protected`
SKILL.md (Claude or Codex) carries `pending`, the exact bytes an `opum-context agents
--force` would write over it, so a reader no longer needs `--force` in a scratch
copy to see them. It is absent on every other action and never printed in
`--plain` or the human view, and it adds no flag (DEC-238 a6).

**What `up-to-date` covers.** A run that reports plugin state also prints
`agents-coverage up-to-date covers the managed block and the skill file only,
not plugin enablement` (`--plain` record; a plain sentence in the human view),
and, where `skill_source = "plugin"`, no per-repo SKILL.md is present and the
Claude plugin is `disabled` or `not-installed`, `agents-skill-reachability no
lore skill is reachable in this checkout`. Neither changes the exit code, which
never depends on plugin enablement: that belongs to the machine (user scope plus a
gitignored settings file), not the repository (DEC-238 a5).

When plugin state is reported, **`data.plugin` appears exactly when `--target`
names a runtime, and `data.plugins.<runtime>` otherwise** (ruling 27). A call
with no `--target` reports `data.plugins.<runtime>` — `plugins.claude`,
`plugins.codex` — one entry per covered runtime, and no bare `data.plugin`, so
that field's meaning never depends on which runtime happened to be checked
first. A `--target` call reports `data.plugin` for the named runtime and no
`data.plugins`. The two are never both present. `data.target` names the runtime
on every `--target` call, a plain write included.

`remedy` is the command to run next — install, enable, or update. Two
exceptions. Where the deciding Claude row is `managed`, installed or disabled
alike, the remedy is exactly `managed by your Claude Code administrator:
<the reported id> is set in the managed settings, which only an administrator can
change` — prose, never a `claude plugin` command and never `--scope managed`,
because the plugin user cannot change a managed setting (ruling 28; the string
is quest-cli's with the plugin id swapped). And, keeping ruling 26(iii) intact:
where the Claude scope that decided the state
cannot be named safely in a command (it is absent, or not a plain token that
starts with a letter or digit, so `--help` or `-x` never becomes `--scope`), the
remedy is prose naming the problem rather than a command, because an unscoped
`claude plugin update` or `enable` would act at Claude's default scope, which
may be a different row. Text a runtime
supplies (`reason`, `version`, `scope`) is reduced to one printable line before
it is reported. `OPUM_CONTEXT_AGENT_PLUGINS=off` skips detection entirely: every runtime
reads `not-detectable` and no `claude` or `codex` process is started. A runtime
that has not answered its list command within 15 seconds is `not-detectable`,
and lore kills its process group rather than waiting on anything it started.

**`--target <runtime> --force` runs that runtime's plugin update** (rulings 19,
21, 25 and 26(iii)) — the one case in which `opum-context agents` changes the machine's
agent install rather than only reading it. Only an `installed` plugin is
updated: Claude with `claude plugin update <the reported id> --scope <scope>`,
naming the scope whose row decided the state; Codex, which has no per-plugin
update, with `codex plugin marketplace upgrade opum` then `codex plugin add
<the reported id>`. **The Codex upgrade refreshes every `opum` plugin installed in
Codex, `opum-quest` included, not only the reported id**, and `updateDetail` says so
by outcome: after a successful upgrade and add, it gives that notice; when the
upgrade succeeded and the add then failed, it says every `opum` plugin was
already refreshed; when the upgrade itself failed or timed out, it gives no
notice, because no refresh can be vouched for. Each update step has its own ten-minute budget, separate from
the listing's 15 seconds (`OPUM_CONTEXT_AGENT_PLUGINS_UPDATE_TIMEOUT_MS` overrides it),
because quest-cli measured the Codex upgrade at over two minutes. On any
`--force` run that is not `--check`, every plugin entry also carries `update`
(`ran` or `not-run`), `updateOk` (present exactly when it ran), and
`updateDetail` (what ran, what failed, or why nothing ran) — the field names
`quest agents --update-instructions` uses (quest-cli QCLI-371, `30a6846`). A failed
update keeps exit `0` and keeps its command as the `remedy`.

Nothing else ever runs. A `disabled` plugin is never enabled: it is reported
with the enable command (ruling 21). A `not-installed` or `not-detectable`
plugin is reported with its remedy and nothing runs, and the repository's own
bridge files are written exactly as they would be without a plugin. An
`installed` Claude plugin whose deciding scope cannot be named is `not-run`
too, with the prose remedy above (ruling 26(iii)). **A `managed` deciding row is
never updated** (ruling 28): `--target claude --force` runs only the list,
reports `scope: managed` and `update: not-run` with `updateDetail` `the deciding
row is managed by your Claude Code administrator, so it is never updated`, and
keeps the managed remedy, whether the row is `installed` or `disabled`: no
detail on a managed row mentions enabling it or an update the user can run
(LCLI-608). `--check` never updates, with
or without `--force`. **A bare `opum-context agents --force` names
no runtime, so it updates none** (ruling 25): each `plugins.<runtime>` entry is
`not-run`, and its `remedy` is the update command to run by hand or through
`opum-context agents --target <runtime> --force` — except where the deciding Claude row
is `managed`, whose `remedy` is the managed prose above and whose
`updateDetail` is the managed detail, installed or disabled, because no call
ever updates it. The plugin report and any update never
change the exit code.

| | |
|---|---|
| **Args** | none |
| **Key flags** | `--force` (overwrite hand-edited generated files, or remove an orphaned SKILL.md that exactly matches the generated content; with `--target`, also update that runtime's installed `opum-lore` plugin) · `--check` (report drift without writing — CI gate for a stale bridge; never updates a plugin) · `--target <claude\|codex>` (scope the bridge and the plugin report to one runtime) |
| **Output** | `kind: agents.result` — each bridge file and what happened to it (`created`/`updated`/`unchanged`/`protected`/`orphaned`/`removed`), so a failing `--check` names the artifact that drifted; `target` on every `--target` call; under `--check` or `--force` only, the `opum-lore` marketplace plugin state as `plugins.<runtime>` without `--target`, or as `plugin` with it, never both; on a `--force` run that is not `--check`, each plugin entry also carries `update`, `updateOk` and `updateDetail` (above) |
| **Exit** | `0` ok, including a failed plugin update · `2` usage (a runtime other than `claude`/`codex`, or `--target` given twice) · `6` `--check` found a bridge out of date (including an orphaned leftover under `skill_source = "plugin"`) |

### `opum-context instructions`

Print lore's own agent-facing usage guidance (the canonical "how to use lore"
text the SKILL embeds), so an agent or human can pull guidance on demand
without opening files. Mirrors the `backlog instructions` idiom.

| | |
|---|---|
| **Args** | optional `<topic>` (`overview` default; also `retrieval`, `linking`, `sync`, `check`, `validation`, `types`, `workspace`, `agents`) |
| **Key flags** | — |
| **Output** | `kind: instructions.text` — the guidance body, plus the full topic index for `--json` callers |
| **Exit** | `0` ok · `2` bad usage (unknown flag/extra argument) · `3` unknown topic |

### `opum-context help`

Standard help for the program or a subcommand. In `--json` mode, `help` emits a
**machine-readable command manifest** — the full set of commands, their args,
flags, output `kind` values, and exit codes — so an agent can discover the CLI
surface programmatically rather than parsing prose.

```
opum-context help                 # top-level help (pretty)
opum-context help new             # help for one command
opum-context help --json          # command manifest (kind: help.manifest)
opum-context <command> --help     # equivalent per-command help
opum-context --version            # version string
```

| | |
|---|---|
| **Args** | optional `<command>` |
| **Key flags** | `--json` (command manifest) |
| **Output** | pretty/plain help text, or `kind: help.manifest` under `--json` |
| **Exit** | `0` ok · `3` unknown command |

---

## Deferred commands

These are part of the designed surface but **not implemented in the initial
milestones**. They are documented so the contract is stable when they land.

### `opum-context publish confluence` — ON HOLD

One-way publish of the bundle to Confluence (Cloud / ADF target). Isolated
adapter with **zero core dependency**; Server/DC is deferred-not-dropped. See
[ADR-0016](../adr/0016-confluence-one-way-publish-deferred.md).

```
opum-context publish confluence [paths…] --space KEY --parent PAGE_ID --dry-run --all --prune
```

| | |
|---|---|
| **Status** | on hold; retained but unscheduled |
| **Args** | optional `[paths…]` (default: changed-only) |
| **Key flags** | `--space <KEY>` · `--parent <PAGE_ID>` · `--all` · `--prune` · `--dry-run` |
| **Output** | `kind: publish.result` — created/updated/skipped pages |
| **Exit** | `0` ok · `4` auth/token denied · `5` remote version conflict |

### `opum-context mcp` — ON HOLD

Start the lore MCP server (stdio transport) exposing the same `core/` functions
as agent-callable tools/resources. Secondary to the CLI. Full design in the
[MCP tools reference](./mcp-tools.md); decision in
[ADR-0004](../adr/0004-cli-first-skill-bridge-mcp-deferred.md), with the current hold and successor sequence controlled by [ADR-0018](../adr/0018-persistent-local-graph-projection-with-ladybugdb.md).

```
opum-context mcp
```

| | |
|---|---|
| **Status** | on hold; retained by LCLI-42 without a scheduled milestone |
| **Args** | none |
| **Key flags** | (transport flags TBD with the server) |
| **Output** | a long-running stdio MCP server (not a one-shot payload) |
| **Exit** | `0` clean shutdown |

---

## Minimum version for writing

`[format] minimum`: [contract §5.7](./cli-contract.md#57-amendment-a-projects-minimum-version-for-writing-2026-12-26).

---

## Related

- [CLI contract](./cli-contract.md) — output modes, exit codes, `--json`
  envelope, error envelope, `kind` taxonomy (the normative rules)
- [Backlog CLI contract](./backlog-cli-contract.md) — how lore drives `backlog`
- [Backlog JSON schema](./backlog-json-schema.md) — the JSON lore parses
- [OKF conformance](./okf-conformance.md) — what `validate` enforces
- [Portable Markdown](./portable-markdown.md) — link rules `check` lints
- [Consumer compatibility](./consumer-compatibility.md) — targets `scaffold` emits
- [MCP tools](./mcp-tools.md) — the deferred `mcp` surface
- [lore design spec](../specs/lore-design.md) — overall design
- [Agent onboarding runbook](../runbooks/agent-onboarding.md) — driving lore as an agent
- [ADR-0005: CLI contract](../adr/0005-cli-contract.md) — the decision behind the contract
- [ADR-0004: CLI-first; SKILL bridge; MCP deferred](../adr/0004-cli-first-skill-bridge-mcp-deferred.md)
- [ADR log](../adr/index.md)
