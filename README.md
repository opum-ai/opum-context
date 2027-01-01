# Opum Context

> A thin, OKF-native documentation CLI that couples repo-resident docs to
> Backlog.md or Opum Tasks and serves them to coding agents and humans — CLI-first.

Opum Context makes your repository's `docs/` tree a first-class, agent-readable
[Open Knowledge Format](https://github.com/GoogleCloudPlatform/knowledge-catalog/tree/main/okf)
bundle, couples that bundle to task-tracker records, and exposes it through a
deterministic, non-interactive CLI. The repository is the single source of
truth — the bundle is plain markdown with YAML frontmatter that renders on
GitHub, in Obsidian, and under MkDocs/Docusaurus, with or without
Opum Context installed.

**Tracker backend is a choice, not a dependency.** `opum-context init --tracker
<quest|backlog|none>` selects it. `quest` is the setting's name for Opum
Tasks. `quest` is just as first-class as the original `backlog` integration below, each with its own
adapter and coupling contract. `opum-context init`'s interactive wizard checks
whichever binary is on `PATH`; in an existing Backlog.md project it can stop and
print the commands that migrate it into Opum Tasks (`--migrate-backlog`). The
wizard itself never migrates. The rest of
this README documents the original, most-detailed integration —
[Backlog.md](https://github.com/MrLesk/Backlog.md) — as a worked example of
the coupling contract; see `opum-context init --help` for the Opum Tasks flags.
Jira remains accepted until 1.1.0: Jira support ends with Opum Context 1.1.0. Opum Tasks is the tracker from then on.

Opum Context is **thin** and **zero-config** by design. It does not reimplement
Backlog.md, Confluence, or the documentation consumers it scaffolds for. Its
core is **deterministic with no LLM dependency** — every command is
reproducible and CI/agent-safe (non-interactive by default, stable
semantic exit codes, machine-readable `--json`).

- Built on **Bun + TypeScript** with an exact-pinned **Commander** parser fed by
  its capability manifest; Opum Context itself owns output, errors, and process lifecycle.
- Published on npm as<!--lore-version:published-bullet:begin--> **`@opum-ai/context@1.0.3`** (bin `opum-context`) with six
  exact-pinned platform packages, including Windows ARM64.<!--lore-version:published-bullet:end-->
- The agent bridge is a generated **`.claude/skills/lore/SKILL.md`** plus a tiny
  CLAUDE.md nudge and `opum-context instructions`. An **MCP server is secondary and
  deferred to v2**.

> **Status:<!--lore-version:status:begin--> 1.0.3 released.** Tag `v1.0.3`, the qualified workflow artifacts,
> all seven public `@opum-ai/context*` npm packages with `latest` moved on each,
> and a clean-registry install agree on `1.0.3`.<!--lore-version:status:end-->

Every package of this release is built and staged by GitHub Actions with npm
provenance. `npm audit signatures`, run in a project that has the package
installed, verifies it. The command also passes when a package has no
attestation, so check that this one and its platform package, which holds the
program, are in the `verified` list of
`npm audit signatures --json --include-attestations`. Use it with the same
version of Opum Tasks; the two are tested together.

---

## The Backlog.md integration: read through JSON

The section below documents Opum Context's original tracker integration in full
technical detail as a worked example; `--tracker quest` has its own contract,
summarized above and covered in
[docs/reference/](docs/reference/).

Opum Context couples docs to tasks by reading Backlog.md's **JSON** output — not by
scraping text and not by importing Backlog.md internals or hand-editing its task
files. It parses a canonical `{schemaVersion, kind, data}` envelope from
`backlog task list --json`, `backlog task view --json`, and `backlog search
--json`. There is **no `--plain` text-parser fallback** — that is a deliberate
decision to keep the coupling robust.

Backlog.md did not originally ship this JSON surface. It merged upstream in
MrLesk/Backlog.md as PR #790 and shipped in the v1.49.0 tagged release
(2026-08-02). Opum Context has no package or git dependency on Backlog.md and
invokes the user-installed `backlog` executable (>=1.49.0) on `PATH`. A capability
probe enforces the JSON contract and **fails loud** when the installed binary
cannot provide it.

See the runbook: [Backlog.md `--json` patch](docs/runbooks/backlog-json-patch.md).

Coexistence rules Opum Context follows so it never fights Backlog.md:

- Writes go through `backlog task create` / `backlog task edit` — Opum Context captures
  the new id from the `Created task <ID>` line and **never** writes
  `backlog/tasks/*.md` directly.
- Back-references live on the task as a queryable label `doc:<conceptId>`
  (Backlog drops unknown frontmatter on edit, so Opum Context never stores its own
  metadata on tasks).
- Backlog runs with `auto_commit=false`; Opum Context is the **sole committer** of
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
`npm install -g @opum-ai/tasks@1.0.3`. `quest` is only for those who have the older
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
Tasks for the default backend (`npm install -g @opum-ai/tasks@1.0.3`, pinned to the
version Opum Context requires and used by the quickstart below), or a `--json`-capable
Backlog.md (>=1.49.0) — e.g. `npm install -g backlog.md`; see the
[runbook](docs/runbooks/backlog-json-patch.md).

---

## Quickstart (CLI-first)

Every command emits stable exit codes; a write that would replace an existing
page stops with exit code 5. All of them are
non-interactive by default — the one exception is `opum-context init`, which runs a
guided wizard on a bare, interactive-terminal invocation (detecting and offering
Claude Code and Codex agent bridges, downstream doc-site scaffolds, and a backlog
capability check); it is strictly TTY-gated, so a non-TTY stdin or stderr,
`--json`, or any of its own flags except `--allow-no-git` runs it fully non-interactively too — see
[ADR-0017](docs/adr/0017-interactive-init-wizard-tty-gated.md). Output has
three modes with precedence `--json` > `--plain` > pretty:

- **pretty** — default; color on a TTY, honoring `NO_COLOR`.
- **`--plain`** — ANSI-free, stable text; the automatic mode when stdout is not
  a TTY (pipes, CI, agents).
- **`--json`** — a `{schemaVersion, kind, data}` envelope on stdout; errors go to
  stderr as `{error_type, message, hint, input, principal}`.

<!-- quickstart:start -->
```bash
# 0. Start in a git repository (skip this inside an existing one). `opum-context sync`
#    reads git history, and the default tracker's own `opum-tasks init` refuses a
#    path that is not a worktree.
git init

# 1. Initialize the tracker Opum Context couples to, BEFORE `opum-context init`: this
#    quickstart assumes Opum Tasks, which `opum-context init` selects by default
#    (`[tracker] backend = "quest"` in .opum/context/config.toml; Backlog.md
#    is the alternative), and the interactive wizard refuses an Opum Tasks backend
#    whose workspace is not initialized yet. Writes to Opum Tasks, including the
#    ones Context makes for you, need an explicit actor.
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

Opum Context does not read `.env` or `bunfig.toml` from the current folder when
Node starts it, which is what npm sets up; set variables in your shell. If Bun
starts it (`bunx --bun`, or `bunx` without Node), Bun itself reads those files
first.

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
opum-context replace "OldName" "NewName" --in 'docs/reference/**' --dry-run
opum-context rename reference/orders reference/order-lines   # graph-aware: rewrites inbound links
opum-context supersede adr/0004-foo adr/0009-bar --rewrite-links   # sets superseded_by/supersedes/status, moves links
```

`replace` skips the regions Opum Context manages; its `--in` pattern starts at the
repository root. `rename` rewrites inbound links and frontmatter refs. `supersede`
moves inbound links to the successor only with `--rewrite-links`.

---

## How coding agents use Opum Context

Opum Context is CLI-first for humans **and** agents. Its agent bridges are generated,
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

`docs/` is a valid OKF bundle on its own. A new bundle declares OKF 0.2. Opum
Context reads and writes OKF 0.1, 0.2 and 0.3 bundles, by the version a bundle
declares, and moves no bundle to another version unless you edit it (see
[Moving a bundle to OKF 0.3](docs/runbooks/move-a-bundle-to-okf-0.3.md)). To
keep it portable across renderers, every cross-link is **relative, URL-encoded,
`.md`-suffixed, with no leading slash and no wikilinks** — the only form that
resolves identically on **GitHub**, in **Obsidian** (graph + backlinks), under
**MkDocs**, and under **Docusaurus**. Opum Context's portability lint warns on
non-portable syntax.

`opum-context scaffold` adds consumer configs and leaves your own pages as they
are; for MkDocs it also adds the page `docs/tags.md`:

```bash
opum-context scaffold mkdocs        # mkdocs.yml
opum-context scaffold docusaurus    # docusaurus.config + markdown.format:'detect'
opum-context scaffold obsidian      # docs/.obsidian/ vault config
```

A **one-way Confluence publish** adapter (Cloud/ADF) is planned as an isolated
module with zero core dependency, but its **implementation is deferred**
(Server/DC is deferred-not-dropped). See
[Consumer compatibility](docs/reference/consumer-compatibility.md) and
[Portable Markdown](docs/reference/portable-markdown.md).

---

## Documentation

The full design lives in this repo's OKF bundle under [`docs/`](docs/index.md):

- [Documentation index](docs/index.md) — the OKF root and reading hub.
- [Architecture](docs/reference/architecture.md) — the deterministic-core /
  thin-transport shape.
- [Design spec](docs/specs/lore-design.md) — the end-to-end design.
- [CLI surface](docs/reference/cli-surface.md) and
  [CLI contract](docs/reference/cli-contract.md).
- [ADRs](docs/adr/index.md) — the significant, hard-to-reverse decisions.
- [MCP tools (deferred)](docs/reference/mcp-tools.md) — the v2 MCP design.

---

## Contributing

[This repository](https://github.com/opum-ai/opum-context) is public (`main` + `dev`; `dev` is the default branch). See
[CONTRIBUTING](CONTRIBUTING.md), the [Code of Conduct](CODE_OF_CONDUCT.md), and
[SECURITY](SECURITY.md).

## License

[MIT](LICENSE) © 2026 Opum AI.
