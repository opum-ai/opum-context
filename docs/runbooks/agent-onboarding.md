---
type: Runbook
title: "Agent onboarding: how a coding agent uses lore"
description: The canonical agent loop for working with Opum Context — choose owner-local or explicit workspace scope, find docs with `opum-context query` then `opum-context read`, follow a Story, check live task status with `opum-context rollup`, do the work, `opum-context sync`, then `opum-context check` as the CI gate. Covers how Claude Code and Codex learn Opum Context, the generated skills and nudges, `opum-context instructions`, the `opum-context help --json` capability manifest, the machine contract agents depend on, and the guardrails around local authority and bounded cross-repository retrieval.
tags:
  - runbook
  - agents
  - claude-code
  - onboarding
  - skill
  - cli
  - json
  - exit-codes
  - ci
summary: Defines deterministic owner-local and workspace agent loops, instruction discovery, machine-readable output, provenance, and retrieval guardrails.
timestamp: 2026-06-21T00:00:00Z
---

# Agent onboarding: how a coding agent uses lore

If `opum-context` is not found, use `lore`, the name of the older package, with the same arguments.

A repository from before 1.0.0 keeps these files in `.lore/` until `opum-context migrate` moves them to `.opum/context/`.

This runbook is the operational source of truth for **how a coding agent
(including Claude Code and Codex) discovers and uses lore**. It defines the canonical
agent loop that the generated `.claude/skills/lore/SKILL.md` mirrors and that
`opum-context agents` and `opum-context instructions` teach on demand.

## Choose the graph scope before the loop

Lore has two read scopes, and an agent must choose deliberately:

- **Owner-local:** omit `--workspace`. The current repository's docs, tasks,
  authored links, and repo-local LadybugDB projection are the complete scope.
  Use this for authoring and task work owned by one repository.
- **Workspace:** pass an explicit `--workspace <manifest>` for a question that
  crosses repository boundaries. Lore validates the selected member exports
  and materializes a separate, disposable composite graph. It does not merge
  repositories or make their local databases share storage.

Workspace member IDs namespace local IDs as `<member-id>::<source-id>`.
Repository-local authored links stay inside their owner. Only typed links
authored in the manifest connect members; Lore never infers a relationship
from matching names, paths, remotes, or prose. Repeat `--repository
<member-id>` when only a subset is relevant, and use qualified targets plus
depth, result, edge, and token bounds rather than putting an entire family
graph into the model context.

For the operational decision tree, examples, cache boundary, and provenance
rules, run `opum-context instructions workspace`.

lore is **CLI-primary** for both humans and agents — there is no behavior
reachable only through a non-CLI surface, and the local MCP server is an on-hold transport over the same core (see [ADR-0004: CLI-first; SKILL.md bridge; MCP deferred](../adr/0004-cli-first-skill-bridge-mcp-deferred.md), [ADR-0018](../adr/0018-persistent-local-graph-projection-with-ladybugdb.md), and [MCP tools (on hold)](../reference/mcp-tools.md)). An agent therefore works
with lore exactly the way a CI pipeline or a shell script does: it **shells out**
and reads structured output. Everything an agent relies on — the output modes,
the `{schemaVersion, kind, data}` envelope, the semantic exit codes, the
`{error_type, message, hint, input}` error envelope, and the stdout/stderr
discipline — is the normative [CLI contract](../reference/cli-contract.md); the
command catalog those rules apply to is the [CLI surface](../reference/cli-surface.md).

lore's core is **deterministic and has no LLM dependency**
([ADR-0014: core has no LLM dependency](../adr/0014-core-has-no-llm-dependency.md)),
so an agent may treat lore as a **pure function of repo state plus command
inputs**: the same explicit inputs against unchanged repository state produce
the same output and exit code. Date-sensitive `check` rules use
`--as-of YYYY-MM-DD` when supplied and otherwise HEAD's commit date; they never
read the machine clock. That determinism is what makes the loop below safe to
run unattended.

---

## 0. Bootstrapping a brand-new repo

Everything below assumes a bundle already exists. Bringing lore into a repo
that has none is **one command**: `opum-context init`. On a real (interactive)
terminal it detects installed Claude Code and Codex executables, then offers each
available agent as an independent bridge choice. It also offers a tracker
choice (Quest, Backlog.md, or Jira; a new bundle defaults to Quest), a
capability check of the tracker it selects, a downstream doc-site scaffold
(mkdocs/docusaurus), and an Obsidian vault config. This replaces the older
`init` → `agents` → external `lore-setup.sh` → manual-Obsidian sequence
([ADR-0017](../adr/0017-interactive-init-wizard-tty-gated.md)).

```sh
opum-context init                                       # interactive wizard on a TTY
opum-context init --yes                                 # skip the wizard, bare scaffold only
opum-context init --claude --codex --scaffold mkdocs    # explicit agents, zero prompts
```

The wizard is **strictly TTY-gated** — this is the one place lore is
interactive at all, and it never compromises the rest of the CLI's
non-interactive contract (§3 below): whenever stdin or stderr is not a TTY
(CI, a pipe, this repo's own docker e2e harness), `--json` is passed, or any
flag is passed, `init` runs fully non-interactively with defaults and no
prompt can block it. Every wizard agent choice has a 1:1 flag equivalent (`--claude` and `--codex`; legacy
`--agents` remains an alias for `--claude`), so an agent scripting a fresh
repo never needs the wizard at all — pass the flags for the consumers you want
and `opum-context init` finishes with zero prompts, exactly as every other Opum Context command
does. See [CLI surface: `opum-context init`](../reference/cli-surface.md#opum-context-init) for the
full flag reference. Both bridges are idempotent: Lore refreshes only its managed block in
`CLAUDE.md` or `AGENTS.md`, while a differing whole-file skill is treated as a
hand edit and left protected.

---

## 1. The canonical agent loop

This is the owner-local authoring loop after the scope decision above. SKILL.md is generated to mirror it, `opum-context instructions`
explains each step on demand, and CI runs its final gate. Follow it in order.

```
opum-context query → opum-context read 1. find the doc you need: query, then read the best hit
   │
   ▼
a Story concept        2. follow a link to the Story you'll work on
   │
   ▼
opum-context rollup <story>     3. pull LIVE task status from the configured tracker
   │
   ▼
do the work            4. write code; edit docs OUTSIDE managed regions
   │
   ▼
opum-context sync              5. reconcile status + rewrite managed blocks + regen index
   │
   ▼
opum-context check             6. CI gate — exit 6 on drift (`lore:tasks` block drift: warning, error under `--strict`)/broken-link/anchor/portability, 7 if it cannot judge
```

Starting from scratch instead of an existing Story? `opum-context new Story "<title>"`
scaffolds the doc — including an empty `<!-- lore:tasks:begin -->` /
`<!-- lore:tasks:end -->` managed block — so it drops straight into step 2 with
no hand-authored markup.

Each step in detail:

### Step 1 — Find the doc: `opum-context query`, then `opum-context read`

Search before you browse. Do not start by reading
[docs/index.md](../index.md) or grepping `docs/`:

```sh
opum-context query "<a few words from the question>" --limit 5
opum-context read <id>
```

`opum-context query` searches every concept's title, summary and body and prints each
hit's id, type, title and a snippet; narrow it with `--type`, `--tag`,
`--status` or `--field k=v`. `opum-context read <id>` returns the best hit exactly as
authored. Read the next hit if the first does not answer the question. Reach
for `opum-context pack <id> --max-tokens <n>` only when you need the surrounding
concepts; `--max-tokens` is a hard ceiling. A query and one read usually cost a
few KB, where browsing the index and grepping `docs/` usually costs tens to
hundreds of KB. `opum-context instructions retrieval` carries the full recipe.

For a single document covering the whole design, `opum-context read specs/lore-design`
returns the [lore design spec](../specs/lore-design.md).

### Step 2 — Follow a Story

A `Story` concept is a unit of deliverable behavior and is the unit of work an
agent acts on. Its frontmatter `tasks:` list is **the source of the coupling**
to the configured tracker — those are the task IDs the Story owns (see
[ADR-0009: Story ↔ Task coupling & reconciliation](https://github.com/opum-ai/lore-cli/blob/daab2eb45febe9dec511c9161ff3cccdd8e89b21/docs/adr/0009-story-task-coupling-reconciliation.md)).
Read the Story's narrative (Context, Acceptance criteria) for *what* and *why*;
get the *live* state from the next step rather than trusting any status text in
the body.

### Step 3 — `opum-context rollup <story>` (live status)

```sh
opum-context rollup stories/bulk-archive-orders --json
```

`opum-context rollup` returns the **live** task rollup for a Story through the configured
tracker adapter. It probes that tracker, then reads each linked task through
the tracker's own CLI:

- **Quest** (the default for a new bundle, and this repository's backend):
  `quest task view <id> --json`, after a version-floor and
  `quest manifest --json` probe.
- **Backlog.md:** `backlog task view <id> --json`. This is the JSON-only
  integration in [ADR-0002](../adr/0002-backlog-integration-json-only.md),
  specified in the [Backlog CLI contract](../reference/backlog-cli-contract.md)
  and [Backlog JSON schema](../reference/backlog-json-schema.md).
- **Jira:** `jira issue get <id>` through `jira-cli`.

A bundle with a Backlog.md project but no explicit `tracker.backend` fails
with a `validation` error until you choose a backend. Each backend reports its
own statuses ([ADR-0022](../adr/0022-tracker-status-flow-is-backend-polymorphic-not-backlog-config.md)).
The `--json`
payload carries `kind: "tasks.rollup"`; branch on it and read each task's id,
title, and status. This is your authoritative view of what is To Do / In
Progress / Done — never re-derive task state from the Story markdown, which is
only refreshed when `opum-context sync` runs.

Use this status to decide what to do next: pick an open task, or, if you need a
new one, create it through the configured tracker and then couple it to the
Story with `opum-context link` so the frontmatter `tasks:` list and the task's
`doc:<conceptId>` label both reflect the relationship. What happens next
depends on the backend:

- **Quest:** set `OPUM_CONTEXT_QUEST_ACTOR` and `OPUM_CONTEXT_QUEST_ACTOR_KIND` (`human` or
  `delegated-agent`) before `opum-context link` or `opum-context unlink`, plus
  `OPUM_CONTEXT_QUEST_ACCOUNTABLE_HUMAN` for a `delegated-agent`. Without them the
  command fails closed with exit `6`. Quest writes its own records under
  `.opum/tasks/`, and lore commits nothing. Commit the resulting changes with the
  rest of your work. An older repository that still has `.quest/` refuses the
  write (exit `6`) until `opum-tasks migrate` moves it to `.opum/tasks/`.
- **Jira:** Jira keeps its own storage, and lore commits nothing.
- **Backlog.md:** lore is the **sole committer** of `backlog/`. Let lore
  commit task-file changes rather than staging them yourself (see
  [ADR-0012: Backlog coexistence & git ownership](../adr/0012-backlog-coexistence-git-ownership.md)).

### Step 4 — Do the work

Implement the behavior. When you touch docs:

- **Author prose only OUTSIDE lore-managed regions.** The block between
  `<!-- lore:tasks:begin -->` and `<!-- lore:tasks:end -->` is regenerated by
  Opum Context; hand edits inside it are overwritten on the next `opum-context sync`, and a write
  that targets a managed region is **refused** with exit `4` (denied). Everything
  outside the markers is yours.
- **Use the right tool for refactors.** Find-and-replace across docs goes through
  `opum-context replace` (it skips managed regions); renaming or superseding a concept
  goes through `opum-context rename` / `opum-context supersede` so all inbound links and
  frontmatter refs are rewritten via the bundle graph. Do not hand-edit links
  that lore can rewrite for you.
- **Keep links portable.** Cross-links must be relative, URL-encoded,
  `.md`-suffixed, with no leading slash and no wikilinks (see
  [Portable Markdown](../reference/portable-markdown.md)). `opum-context check`'s
  portability lint will warn on non-portable syntax.

### Step 5 — `opum-context sync`

```sh
opum-context sync --json
```

`opum-context sync` is the **write** step that makes the bundle coherent: it recomputes
each Story's `status` from its tasks (the reconciliation rules in
[ADR-0009](https://github.com/opum-ai/lore-cli/blob/daab2eb45febe9dec511c9161ff3cccdd8e89b21/docs/adr/0009-story-task-coupling-reconciliation.md)), rewrites the
`<!-- lore:tasks -->` managed blocks from live tracker data — including filling
in, for the first time, the empty block `opum-context new Story` scaffolds by default —
and regenerates the index/log. It is **idempotent**: with no upstream change it produces
byte-identical output, so running it in a loop yields clean, empty diffs. The
`--json` payload is `kind: "sync.result"` and reports exactly what changed
(status rewrites, managed-block diffs, regenerated files).

### Step 6 — `opum-context check` (the CI gate)

```sh
opum-context check          # plain auto-selected when non-TTY (e.g. in CI)
```

`opum-context check` is **read-only** and is the gate. It reports drift (a Story whose
written status no longer matches its tasks is an **error**; a stale
`lore:tasks` managed block is a **warning** by default, gated only under
`--strict`, because a tracker write stales it and only `opum-context sync` can rewrite
it — DEC-282 item 3), broken internal links, missing heading anchors, and
portability-lint findings, and it surfaces per-doc/bundle token **estimates**.
On any failing condition it exits **`6`** (`error_type` `drift`); the fix is to
run `opum-context sync` and commit. A run whose only drift is a stale `lore:tasks`
block exits **`0`** and offers the same fix. When it
finds a committed schema it cannot attribute it exits **`7`** instead, which is
never fixed by a sync or an export. Because
`check` writes nothing, it is safe to run in CI on every merge — and because the
core is deterministic, a green `check` locally means a green `check` in CI for
the same HEAD and explicit inputs. Pin `--as-of YYYY-MM-DD` when a workflow
needs a date independent of HEAD.

A typical agent or CI branch:

```sh
if opum-context check --plain; then
  echo "docs coherent"
else
  case $? in
    6) opum-context sync && echo "synced — re-run check and commit" >&2 ;;
    3) echo "a referenced id/link target is missing" >&2 ;;
    *) echo "lore failed unexpectedly — report this" >&2 ;;
  esac
fi
```

---

## 2. How Claude Code learns lore

An agent does not need lore documentation resident in its context. lore exposes
itself through **four lazily-loaded surfaces**, each costing near-zero idle
tokens until needed. The rationale and the rejection of an always-on MCP server
(its ~15k–20k idle-token-per-turn tax) are in
[ADR-0004](../adr/0004-cli-first-skill-bridge-mcp-deferred.md).

### 2.1 The generated `.claude/skills/lore/SKILL.md`

The **primary bridge**. lore generates a Skill at
`.claude/skills/lore/SKILL.md` that teaches the agent which `opum-context` commands
exist, when to use each, the `--json` contract, and the semantic exit codes. It
mirrors the canonical loop in §1. Two properties matter:

- **It is generated, not hand-maintained**, from the command definitions, so it
  stays in lockstep with the [CLI surface](../reference/cli-surface.md).
  `opum-context check` gates SKILL.md drift, so a stale bridge is caught rather than silently
  shipped.
- **It is loaded lazily and progressively** — costing roughly tens of idle
  tokens, not the per-turn schema injection an MCP server would impose.

Regenerate it whenever the CLI surface changes (and let `opum-context check` flag it if
you forget).

### 2.2 The tiny CLAUDE.md nudge

A **deliberately small** addition to the project's `CLAUDE.md` points the agent
at the Opum Context skill and at `opum-context instructions`. It carries no substantive guidance
itself — that would pay an always-loaded token cost on every turn for content
most turns don't need. Its only job is discoverability: "lore exists, here is the
skill, here is where to pull just-in-time detail." AGENTS.md fan-out via a
CLAUDE.md `@import` shim is **deferred** to a later milestone so a single source
of agent guidance can later serve other agent runtimes without drift-prone
duplicate files.

### 2.3 `opum-context instructions`

```sh
opum-context instructions                 # overview
opum-context instructions <topic>         # task-scoped guidance on demand
```

`opum-context instructions` prints task-scoped guidance on demand, mirroring the
Backlog.md `backlog instructions <topic>` pattern it was modelled on; Quest's
`quest instructions <topic>` follows the same shape.
This is the **just-in-time** channel: instead of carrying full lore guidance
resident, an agent pulls exactly the topic it needs (e.g. the sync/check loop,
linking tasks, the managed-block rules, or multi-repository workspace retrieval)
for the current step.

### 2.4 `opum-context help --json` — the capability manifest

```sh
opum-context help --json
```

For programmatic discovery, `opum-context help --json` returns a machine-readable
**capability manifest**: the commands available in *this* installed version,
their flags, and their `kind`/exit-code mappings, all inside the canonical
`{schemaVersion, kind, data}` envelope. An agent (or a generator) can read this
to discover the surface without scraping human-formatted `--help` text, and to
confirm a command exists before invoking it. Combined with the capability probe
lore runs against the configured tracker, an agent can verify its whole
toolchain is capable before starting work. The Quest and Backlog.md adapters
fail loud below a minimum version
([ADR-0020](../adr/0020-tracker-version-gates-are-minimum-floors.md)); for
Backlog.md that is the minimum `--json` version in the
[Backlog CLI contract](../reference/backlog-cli-contract.md).

### 2.5 Opt in to a task-scoped Lore profile

When the repository defines `.opum/context/agents/<name>.toml`, an existing native
agent can add one small adapter instruction:

> Opum Context profile: `frontend-dev`. Before working, run `opum-context agent context
> frontend-dev --task "<assigned task>"` and ground decisions in the returned
> source IDs.

The profile supplies bounded documentation context only. Native Claude Code
and Codex files continue to own behavior, tools, models, permissions, and
execution. Lore does not generate or patch native subagents or select profiles
automatically. Use `opum-context agent list` to discover available profiles and the
[agent profile runbook](agent-profile-operation.md) to define one.

---

## 3. The contract agents rely on

Agents do not parse pretty output. They use the two machine channels defined in
the [CLI contract](../reference/cli-contract.md). Internalize these four rules:

### 3.1 Always pass `--json` (or rely on `--plain` auto-selection)

Output mode precedence is `--json > --plain > pretty`. Pass `--json` to get the
canonical success envelope:

```json
{ "schemaVersion": 1, "kind": "tasks.rollup", "data": { } }
```

Branch on `kind`, read `data`, and **tolerate unknown `kind` values and unknown
fields** — the envelope is additive-only and new kinds/fields can appear under
the same `schemaVersion` (the OKF "tolerate the unknown" stance, see
[OKF conformance](../reference/okf-conformance.md)). When stdout is not a TTY
(CI, captured pipes), lore auto-selects `--plain` even without the flag, so a
captured call is never accidentally colorized.

### 3.2 stdout = data, stderr = diagnostics

This separation is absolute: **stdout parses or stays silent.** On success the
`--json` envelope is the *only* thing on stdout; on failure stdout is **empty**
and the error goes to stderr. So `opum-context … --json | jq` and `opum-context … > out.json`
are always safe. Never read diagnostics or progress from stdout. This holds
uniformly even for a multi-item command like `link`/`unlink`: a partial
per-task back-reference failure still exits `6` with empty stdout, and the
per-task detail moves into the error envelope's `input` on stderr instead.

### 3.3 Branch on the semantic exit code

| Code | Name | Agent action |
|---|---|---|
| `0` | success | proceed |
| `2` | usage | fix the command/flags/args, retry |
| `3` | not_found | a concept/task/link target is missing — create or correct it |
| `4` | denied | you targeted a managed region or a guarded op — back off |
| `5` | conflict | id collision / already-exists / write-race — reconcile, then retry |
| `6` | `validation` / `drift` | run `opum-context sync` (drift) or fix the flagged non-conformance (validation), then re-run the gate |
| `7` | `indeterminate` | Opum Context cannot judge something from here (today: an unattributable committed schema). Do **not** run `opum-context schema export` or `opum-context sync` as a fix; read `git log` on the named file and on the profile, and decide by hand |

Exit **`1` is reserved for an uncaught bug** — treat it as *report this*, not
*handle this*. The exit code carries the same meaning in every mode, so
shell/CI branching needs no JSON parsing.

### 3.4 Self-correct from the `--json` error envelope

On a `--json` failure, stderr carries:

```json
{
  "error_type": "denied",
  "message": "Refusing to edit a lore-managed region in stories/bulk-archive-orders.",
  "hint": "Edit outside the <!-- lore:tasks --> markers, or run `opum-context sync` to regenerate it.",
  "input": { "id": "stories/bulk-archive-orders" }
}
```

The `hint` is written so an agent can usually self-correct **in one turn**, and
`input` echoes the offending input so you can diagnose without re-deriving it.
The error object is **not** wrapped in the success envelope, so it is never
confused for data.

---

## 4. Guardrails

These are hard boundaries. They keep agent loops safe, deterministic, and
non-destructive.

- **lore never auto-authors prose.** The core has no LLM
  ([ADR-0014](../adr/0014-core-has-no-llm-dependency.md)). lore scaffolds
  structure (frontmatter, headings, managed blocks, index/log) and *rewrites
  managed regions and links*, but it never invents narrative content. Writing the
  Context, Acceptance criteria, and design prose is the **agent's** job (or a
  human's); Opum Context only keeps the mechanical parts coherent. Do not expect
  `opum-context new` or `opum-context sync` to fill in meaning.

- **CLI is primary; do not reach around it.** Drive the tracker only through
  its own CLI. On Quest, never hand-edit `.opum/tasks/` JSON (`.quest/` in an
  older repository). On Backlog.md, use
  only the CLI/`--json` boundary, never importing internals or hand-editing
  `backlog/tasks/*.md` (Backlog drops unknown frontmatter on edit, so lore
  metadata never lives on tasks — see
  [ADR-0002](../adr/0002-backlog-integration-json-only.md) and
  [ADR-0012](../adr/0012-backlog-coexistence-git-ownership.md)). There is no
  hidden non-CLI surface to use; the on-hold MCP server, if explicitly reactivated, will
  drive the same core functions ([MCP tools](../reference/mcp-tools.md)).

- **Respect managed regions.** Never write inside `<!-- lore:tasks:begin -->` …
  `<!-- lore:tasks:end -->`; those edits are overwritten and a targeted write is
  denied (exit `4`). Use `opum-context sync` to refresh them.

- **On Backlog.md, let lore own `backlog/` commits.** lore is the sole
  committer of the `backlog/` tree; don't `git add`/commit task files yourself
  ([ADR-0012](../adr/0012-backlog-coexistence-git-ownership.md)). On Quest and
  Jira, lore commits nothing, and tracker changes land with your own commit.

- **Treat `opum-context check` as the gate.** Don't consider work done until `opum-context check`
  exits `0`. If it exits `6`, run `opum-context sync`, commit the result, and re-run. If
  it exits `7`, stop: read `git log` on the file it names and decide by hand.
  Because lore is deterministic, a clean local `check` is a clean CI `check`
  for the same HEAD and explicit inputs. Date-sensitive rules default to HEAD's
  commit date; pass `--as-of YYYY-MM-DD` to pin another date.

- **Keep output bounded.** Read-heavy commands cap output and tell you so via
  `total`/`shown`/`truncated`/`hint` (or a "showing N of M" line). Honor the
  hint (e.g. `--type story`, raise `--limit`, or use `opum-context pack <id>
  --max-tokens`) instead of trying to widen output past your context budget.

---

## 5. Quick reference

| You want to… | Command | Notes |
|---|---|---|
| Find a doc | `opum-context query "<words>" --limit 5`, then `opum-context read <id>` | search before browsing; don't start from docs/index.md or grep `docs/` |
| See a Story's live tasks | `opum-context rollup <story> --json` | `kind: tasks.rollup`; reads each task through the configured tracker's CLI (Quest by default) |
| Couple a task to a Story | `opum-context link <story> <task-id>` | sets frontmatter + `doc:` label; Opum Context commits only on Backlog.md; Quest needs `OPUM_CONTEXT_QUEST_ACTOR*` set |
| Make the bundle coherent | `opum-context sync --json` | recompute status, rewrite managed blocks, regen index |
| Gate the bundle | `opum-context check` | read-only; exit `6` on drift (`lore:tasks` block drift: warning, error under `--strict`)/broken-link/anchor/portability, `7` when it cannot judge a committed schema |
| Pull guidance on demand | `opum-context instructions [<topic>]` | just-in-time, mirrors `backlog instructions` |
| Discover the surface | `opum-context help --json` | capability manifest in the canonical envelope |
| Refactor across docs | `opum-context replace` / `opum-context rename` / `opum-context supersede` | graph-aware; skips managed regions |
| Get bounded context for an id | `opum-context pack <id> --max-tokens N` | body + 1-line neighbor summaries, never above N; `omitted` names what was dropped |
| Read one concept exactly, no budget | `opum-context read <id>` | the concept verbatim — use this when you need to quote it |
| Get task-scoped context for a role | `opum-context agent context <profile> --task "<text>"` | deterministic evidence from a committed profile allowlist |

---

## Related

- [CLI contract](../reference/cli-contract.md) — the normative `--json`,
  exit-code, error-envelope, and stream-discipline rules this loop relies on.
- [CLI surface](../reference/cli-surface.md) — every command, its flags, and per-command `kind`/exit mappings.
- [ADR-0004: CLI-first; SKILL.md bridge; MCP deferred](../adr/0004-cli-first-skill-bridge-mcp-deferred.md) — why the bridge is a skill, not a server.
- [ADR-0014: core has no LLM dependency](../adr/0014-core-has-no-llm-dependency.md) — why lore never auto-authors prose.
- [ADR-0009: Story ↔ Task coupling & reconciliation](https://github.com/opum-ai/lore-cli/blob/daab2eb45febe9dec511c9161ff3cccdd8e89b21/docs/adr/0009-story-task-coupling-reconciliation.md) — the `tasks:` coupling and status rules behind `opum-context rollup`/`sync`.
- [ADR-0012: Backlog coexistence & git ownership](../adr/0012-backlog-coexistence-git-ownership.md) — lore as the sole committer of `backlog/` on the Backlog.md backend.
- [Backlog CLI contract](../reference/backlog-cli-contract.md) — the inbound Backlog.md `--json` contract `opum-context rollup` drives on the Backlog.md backend.
- [MCP tools (deferred)](../reference/mcp-tools.md) — the v2 transport that will re-expose these same core functions.
- [lore design](../specs/lore-design.md) — the overall design this loop serves.
