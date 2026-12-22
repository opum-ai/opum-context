# lore

> A thin, OKF-native documentation CLI that couples repo-resident docs to
> Backlog.md, Quest, or Jira tasks and serves them to coding agents and
> humans — CLI-first.

`lore` makes your repository's `docs/` tree a first-class, agent-readable
[Open Knowledge Format](https://github.com/GoogleCloudPlatform/knowledge-catalog/tree/main/okf)
bundle, couples that bundle to task-tracker records, and exposes it through a
deterministic, non-interactive CLI. The repository is the single source of
truth — the bundle is plain markdown with YAML frontmatter that renders on
GitHub, in Obsidian, and under MkDocs/Docusaurus, with or without `lore`
installed.

**Tracker backend is a choice, not a dependency.** `opum-context init --tracker
<quest|backlog|jira|none>` selects it; `quest` and `jira` are just as
first-class as the original `backlog` integration below, each with its own
adapter and coupling contract. `opum-context init`'s interactive wizard checks
whichever binary is on `PATH` and offers to migrate an existing Backlog.md
project into Quest (`--migrate-backlog`) when both are present. The rest of
this README documents the original, most-detailed integration —
[Backlog.md](https://github.com/MrLesk/Backlog.md) — as a worked example of
the coupling contract; see `opum-context init --help` for the Quest and Jira flags.

`lore` is **thin** and **zero-config** by design. It does not reimplement
Backlog.md, Confluence, or the documentation consumers it scaffolds for. Its
core is **deterministic with no LLM dependency** — every command is
reproducible, idempotent, and CI/agent-safe (non-interactive by default, stable
semantic exit codes, machine-readable `--json`).

- Built on **Bun + TypeScript** with an exact-pinned **Commander** parser fed by
  Lore's capability manifest; Lore still owns output, errors, and process lifecycle.
- Published on npm as<!--lore-version:published-bullet:begin--> **`@opum-ai/context@1.0.0`** (bin `opum-context`) with six
  exact-pinned platform packages, including Windows ARM64.<!--lore-version:published-bullet:end-->
- The agent bridge is a generated **`.claude/skills/lore/SKILL.md`** plus a tiny
  CLAUDE.md nudge and `opum-context instructions`. An **MCP server is secondary and
  deferred to v2**.

> **Status:<!--lore-version:status:begin--> 1.0.0 released.** Tag `v1.0.0`, the qualified workflow artifacts,
> all seven public `@opum-ai/context*` npm packages with `latest` moved on each,
> and a clean-registry install agree on `1.0.0`.<!--lore-version:status:end-->
> **No `quest` pairing is claimed for this version by its number.** `0.8.0`
> was released as a pair with `quest` 0.9.0 — deliberately NOT the same number;
> whether any lore version and any quest version form a qualified pair is
> measured by `opum-cli-e2e`, not implied by either version string. "The pair"
> means the two CLIs are released and qualified TOGETHER, not that
> they carry matching version strings. Exact-version lockstep was the earlier
> convention and it was retired by decision, not by drift: lore and quest have
> independent change sets, and a matched version string that is not a matched
> contract is worse than an honestly different one, because it invites callers
> to treat the number as a compatibility check. **Detect a capability by
> presence, never by comparing versions** — one version string has already been
> observed naming two different byte-sets. The pair is qualified end to end by
> `opum-cli-e2e`, and that qualification, not the numbering, is what binds them.
>
> **Releases are currently manual, not a single dispatch.** OIDC trusted
> publishing is configured on every package but cannot authenticate: GitHub
> issues immutable-format OIDC subject claims for this repository and npm
> matches the classic form, so `publish: true` fails with `E404` (LCLI-482).
> Every release after `0.6.0` has therefore been published with
> `scripts/publish-release.sh` and, unlike `0.6.0`, **carries no provenance attestation** —
> a manual publish cannot mint one, and provenance requires the CI OIDC path.
> An absent attestation here is expected and is not evidence of tampering. See
> [Lore CLI release truth](docs/reference/lore-cli-release-truth.md).

---

## The Backlog.md integration: lore reads it via JSON

The section below documents `lore`'s original tracker integration in full
technical detail as a worked example; `--tracker quest` and `--tracker jira`
have their own contracts, summarized above and covered in
[docs/reference/](docs/reference/).

`lore` couples docs to tasks by reading Backlog.md's **JSON** output — not by
scraping text and not by importing Backlog.md internals or hand-editing its task
files. It parses a canonical `{schemaVersion, kind, data}` envelope from
`backlog task list --json`, `backlog task view --json`, and `backlog search
--json`. There is **no `--plain` text-parser fallback** — that is a deliberate
decision to keep the coupling robust.

Backlog.md did not originally ship this JSON surface. It merged upstream in
MrLesk/Backlog.md as PR #790 and shipped in the v1.49.0 tagged release
(2026-08-02). `lore` has no package or git dependency on Backlog.md and invokes
the user-installed `backlog` executable (>=1.49.0) on `PATH`. A capability
probe enforces the JSON contract and **fails loud** when the installed binary
cannot provide it.

See the runbook: [Backlog.md `--json` patch](docs/runbooks/backlog-json-patch.md).

Coexistence rules `lore` follows so it never fights Backlog.md:

- Writes go through `backlog task create` / `backlog task edit` — `lore` captures
  the new id from the `Created task <ID>` line and **never** writes
  `backlog/tasks/*.md` directly.
- Back-references live on the task as a queryable label `doc:<conceptId>`
  (Backlog drops unknown frontmatter on edit, so `lore` never stores its own
  metadata on tasks).
- Backlog runs with `auto_commit=false`; `lore` is the **sole committer** of
  `backlog/` (it does the `git add`/`commit` of task files itself), with
  `check_active_branches=false` and `remote_operations=false`.

Full details: [Backlog CLI contract](docs/reference/backlog-cli-contract.md) and
[Backlog JSON schema](docs/reference/backlog-json-schema.md).

---

## Install

The package is `@opum-ai/context` and its command is `opum-context`. The old `lore` command goes on working through the alias package `@opum-ai/lore`:

```bash
# Node / npm
npx @opum-ai/context --help

# Bun
bunx @opum-ai/context --help

# Global npm install
npm install -g @opum-ai/context
```

Using only `npx` or `bunx` leaves the command off `PATH`; with the new package alone,
`npx @opum-ai/context <command>` always works, and a global install makes
`opum-context` available by name. `lore` is only for those who have the older
`@opum-ai/lore` package installed; with `@opum-ai/context` alone, use `opum-context`.

If `opum-tasks` is not found, install it first with
`npm install -g @opum-ai/tasks@1.0.0`. `quest` is only for those who have the older
`@opum-ai/quest` package installed; it takes the same arguments.

Starting with `0.2.0`, the launcher installs only the matching script-free
platform package, so a current install does not require an install-script
approval exception. Qualified macOS/Linux executables embed LadybugDB's native
addon at build time. Windows continues to use the reference backend and
installs no LadybugDB package.

On macOS the addon also needs OpenSSL 3 (`libssl.3.dylib` and `libcrypto.3.dylib`):
run `brew install openssl@3`. Without it, search still works through the slower
in-memory backend, and a warning names the library and this command.

Or add it to a project:

```bash
bun add -d @opum-ai/context   # or: npm i -D @opum-ai/context
```

After a project install, start the command from the project directory with
`npx opum-context <command>` (or `bunx opum-context <command>`); it is on the project's
local command lookup path, not your shell `PATH`.

The npm package is a dual artifact: a Node `.cjs` launcher plus a
per-platform compiled binary delivered as `optionalDependencies` (built with
`bun build --compile`, `-baseline` x64 targets). In `0.2.0`, all JavaScript
libraries became build-only and are not installed transitively with the
launcher. You also need the CLI of the tracker you couple to on `PATH`: Opum
Tasks for the default backend (`npm install -g @opum-ai/tasks@1.0.0`, pinned to the
version Opum Context requires and used by the quickstart below), or a `--json`-capable
Backlog.md (>=1.49.0) — e.g. `npm install -g backlog.md`; see the
[runbook](docs/runbooks/backlog-json-patch.md).

### Private-repository CI

Repositories inside the `opum-ai` organization can run strict Lore gates
from the private source repository through the immutable composite action:

```yaml
- uses: actions/checkout@v6
- uses: opum-ai/opum-context/.github/actions/strict-check@<full-commit-sha>
```

The private composite action installs Bun 1.3.14 and this action revision's
frozen dependencies, installs the published JSON-capable `backlog.md` version
pinned by the Docker E2E harness, then runs `opum-context validate --strict` and
`opum-context check --strict` against the caller workspace. Consumer workflows
must replace the placeholder with the full immutable commit SHA. Private-action
access remains limited to organization repositories.

---

## Quickstart (CLI-first)

Every command is idempotent and emits stable exit codes. All of them are
non-interactive by default — the one exception is `opum-context init`, which runs a
guided wizard on a bare, interactive-terminal invocation (detecting and offering
Claude Code and Codex agent bridges, downstream doc-site scaffolds, and a backlog
capability check); it is strictly TTY-gated, so a non-TTY stdin or stderr,
`--json`, or any of its own flags runs it fully non-interactively too — see
[ADR-0017](docs/adr/0017-interactive-init-wizard-tty-gated.md). Output has
three modes with precedence `--json` > `--plain` > pretty:

- **pretty** — default; color on a TTY, honoring `NO_COLOR`.
- **`--plain`** — ANSI-free, stable text; the automatic mode when stdout is not
  a TTY (pipes, CI, agents).
- **`--json`** — a `{schemaVersion, kind, data}` envelope on stdout; errors go to
  stderr as `{error_type, message, hint, input}`.

<!-- quickstart:start -->
```bash
# 0. Start in a git repository (skip this inside an existing one). `opum-context sync`
#    reads git history, and the default tracker's own `opum-tasks init` refuses a
#    path that is not a worktree.
git init

# 1. Initialize the tracker Opum Context couples to, BEFORE `opum-context init`: this
#    quickstart assumes Opum Tasks, which `opum-context init` selects by default
#    (`[tracker] backend = "quest"` in .opum/context/config.toml; Backlog.md and Jira
#    are the alternatives), and the interactive wizard refuses a Quest backend
#    whose workspace is not initialized yet. Quest writes, including the ones
#    opum-context makes for you, need an explicit actor.
opum-tasks init --name "Orders" --task-id-prefix task --skill-source none
export OPUM_CONTEXT_QUEST_ACTOR=jdoe OPUM_CONTEXT_QUEST_ACTOR_KIND=human
opum-tasks task create "Bulk archive" --actor jdoe --actor-kind human   # -> task-1
opum-tasks task create "Archive UI"   --actor jdoe --actor-kind human   # -> task-2

# 2. Scaffold the OKF bundle (docs/, .opum/context/). On a bare TTY invocation this
#    runs a guided wizard (agent bridge, doc-site scaffolds, tracker check);
#    off a TTY (CI, this snippet) it's exactly this — the bundle only,
#    non-interactively. Add `--allow-no-git` for a docs-only bundle outside a
#    repository.
opum-context init

# 3. Create typed concepts from frontmatter templates.
opum-context new story "Bulk archive completed orders"
opum-context new spec  "Order archival" --summary "How completed orders are archived."
opum-context new adr   "Use soft deletes"

# 4. Couple the story to those tasks (writes frontmatter + a doc:<id> label).
opum-context link stories/bulk-archive-completed-orders task-1 task-2

# 5. Reconcile status and rewrite the managed task block from live JSON.
opum-context sync

# 6. CI gate: report drift / broken links / portability issues (no writes).
opum-context check

# 7. Retrieve: full-text search and deterministic graph-context export.
opum-context query "archive" --type story
opum-context pack stories/bulk-archive-completed-orders --max-tokens 4000
```
<!-- quickstart:end -->

`--plain` is stable, line-oriented text — ideal for pipes and grep:

<!-- quickstart:example -->
```bash
$ opum-context rollup stories/bulk-archive-completed-orders --plain
tasks: stories/bulk-archive-completed-orders — 2 tasks
  task-1  To Do  Bulk archive
  task-2  To Do  Archive UI
```

`--json` is the additive-only machine contract:

<!-- quickstart:example -->
```bash
$ opum-context check --json
{
  "schemaVersion": 1,
  "kind": "check.report",
  "data": {
    "findings": [],
    "errorCount": 0,
    "warningCount": 0,
    "fileCount": 8,
    "skippedOutOfBundleLinkCount": 0,
    "complete": true
  },
  "principal": null
}
```

That is the quickstart repository above, checked clean. A problem appears as an
entry in `findings`, is counted in `errorCount` or `warningCount`, and an error
makes the command exit `6`:

```json
{ "severity": "error", "rule": "broken-link",
  "file": "stories/bulk-archive-completed-orders.md",
  "message": "link \"../nope/missing.md\" points at \"nope/missing.md\", which is not in the bundle" }
```

<!-- quickstart:example-skip -->
```bash
$ opum-context validate --json && echo "conformant"   # exit 6 on validation/drift
```

Semantic exit codes (uniform across commands): `0` ok, `2` usage, `3`
not-found, `4` denied, `5` conflict/exists, `6` validation-or-drift, `7`
indeterminate (a gate cannot judge from here — never auto-repair). See the
[CLI contract](docs/reference/cli-contract.md) for the full output and exit-code
spec, and the [CLI surface](docs/reference/cli-surface.md) for every command and
flag.

### Refactoring and navigation

```bash
opum-context graph --json                     # cross-link graph + token estimates
opum-context graph --dot                      # Graphviz DOT
opum-context export > lore-projection.jsonl   # full consumer-neutral OKF/task projection
opum-context orphans                          # tasks with no owning doc; docs whose tasks vanished
opum-context replace "OldName" "NewName" --in 'reference/**' --dry-run
opum-context rename reference/orders reference/order-lines   # graph-aware: rewrites inbound links
opum-context supersede adr/0004-foo adr/0009-bar             # sets superseded_by/supersedes/status
```

`replace` skips `lore`-managed regions; `rename`/`supersede` use the bundle
graph to rewrite all inbound links and frontmatter refs.

---

## How coding agents use lore

`lore` is CLI-first for humans **and** agents. Its agent bridges are generated,
not bespoke:

- `opum-context agents` emits `.claude/skills/lore/SKILL.md` — a skill that teaches
  Claude Code when and how to drive `opum-context` (always with `--json` for
  structured results).
- `opum-context init --codex` emits `.agents/skills/lore/SKILL.md` (the repository skill path Codex reads); a managed block in
  `AGENTS.md` points Codex at that skill without overwriting repository guidance.
- A tiny managed block in `CLAUDE.md` points Claude Code at its skill.
- `opum-context instructions` prints task-shaped guidance on demand for any agent or
  human.

An agent's typical loop: read `opum-context pack <id> --json` to pull a concept
plus 1-line neighbor summaries within a token budget, do the work, then run
`opum-context sync` and `opum-context check --json` to keep docs coherent — all
deterministic, all without an LLM in `opum-context`'s core.

See [Agent onboarding](docs/runbooks/agent-onboarding.md).

---

## One bundle, many consumers

`docs/` is a valid OKF 0.1 bundle on its own. `lore` reads and writes OKF 0.1,
0.2, and 0.3 bundles when a bundle declares its version; new bundles still start
on OKF 0.2, and no bundle is moved without an explicit edit (see
[Moving a bundle to OKF 0.3](docs/runbooks/move-a-bundle-to-okf-0.3.md)). To
keep it portable across renderers, every cross-link is **relative, URL-encoded,
`.md`-suffixed, with no leading slash and no wikilinks** — the only form that
resolves identically on **GitHub**, in **Obsidian** (graph + backlinks), under
**MkDocs**, and under **Docusaurus**. `lore`'s portability lint warns on
non-portable syntax.

`opum-context scaffold` writes consumer configs **additively, outside `docs/`** so the
bundle stays clean:

```bash
opum-context scaffold mkdocs        # mkdocs.yml
opum-context scaffold docusaurus    # docusaurus.config + markdown.format:'detect'
opum-context scaffold obsidian      # .obsidian/ vault config
```

A **one-way Confluence publish** adapter (Cloud/ADF) is planned as an isolated
module with zero core dependency, but its **implementation is deferred**
(Server/DC is deferred-not-dropped). See
[Consumer compatibility](docs/reference/consumer-compatibility.md) and
[Portable Markdown](docs/reference/portable-markdown.md).

---

## Roadmap

Tracked as Backlog.md milestones, built in order:

| Milestone | Scope |
|---|---|
| **BJP** | Upstream stable JSON for Backlog.md reads (completed in PR #790; tagged-release adoption gates lore 0.1) |
| **M0** | Foundations: repo, runtime pin, build/distribution skeleton |
| **M1** | Core + scaffolding: `init`, `new`, `validate`, concept/frontmatter lib (gray-matter + Zod), bundle walk |
| **M2** | Backlog coupling: `link`, `sync`, `check`, managed block (remark), status reconciliation |
| **M3** | Navigability, search & refactoring: `graph`, `orphans`, `query`, `context`, `replace`, `rename`, `supersede` |
| **M4** | Agent bridge: generated `SKILL.md`, CLAUDE.md nudge, `opum-context instructions` |
| **M5** | Browsable + graph consumers: `opum-context scaffold` for MkDocs/Docusaurus/Obsidian |
| _M6 (deferred)_ | MCP server — same core functions over a deferred transport |
| _M7–M8 (deferred)_ | Confluence: one-way publish, then mirror |

---

## Documentation

The full design lives in this repo's OKF bundle under [`docs/`](docs/index.md):

- [Documentation index](docs/index.md) — the OKF root and reading hub.
- [Architecture](docs/reference/architecture.md) — the deterministic-core /
  thin-transport shape.
- [lore design spec](docs/specs/lore-design.md) — the end-to-end design.
- [CLI surface](docs/reference/cli-surface.md) and
  [CLI contract](docs/reference/cli-contract.md).
- [ADRs](docs/adr/index.md) — the significant, hard-to-reverse decisions.
- [MCP tools (deferred)](docs/reference/mcp-tools.md) — the v2 MCP design.

---

## Contributing

This repository is public (`main` + `dev`; `dev` is the default branch). See
[CONTRIBUTING](CONTRIBUTING.md), the [Code of Conduct](CODE_OF_CONDUCT.md), and
[SECURITY](SECURITY.md).

## License

[MIT](LICENSE) © 2026 Opum AI.
