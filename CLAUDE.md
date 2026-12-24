
<!-- QUEST WORKFLOW GUIDELINES START -->
<CRITICAL_INSTRUCTION>

## Quest Workflow

This project cut LCLI over from Backlog to Quest as its tracker of record on 2026-09-03
(425 records migrated; digest 1dd84c5eb53d6c76672031e0343dfa4e0f77a5394f8bf0a756bf53c4da3d8640).
`.quest/` is committed and tracked — never gitignore it. `backlog/` no longer exists on disk:
its 297 excluded LORE-family records were all proven non-unique and removed at commit f84f586,
recoverable from git history if ever needed. Do not recreate `backlog/` or write LCLI tasks
there — Quest is the only system of record.

**For every user request in this project, run `quest instructions overview` before answering or taking action.**

Use the overview to decide whether to search, read, create, or update Quest tasks.

Use the detailed guides when needed:
- `quest instructions task-creation` for creating or splitting tasks
- `quest instructions task-execution` for planning and implementation workflow
- `quest instructions task-finalization` for completion and handoff

Use `quest <command> --help` before running unfamiliar commands. Help shows options, fields, and examples.

Do not edit `.quest/tasks/*.json` directly. Use the `quest` CLI so metadata, relationships, and
history stay consistent. Every write needs an explicit actor: `--actor <id> --actor-kind human`
for a human operator, or `--actor-kind delegated-agent --accountable-human <id>` for an agent
session acting on someone's behalf — a missing or wrong `--actor-kind` is rejected, not defaulted.

</CRITICAL_INSTRUCTION>
<!-- QUEST WORKFLOW GUIDELINES END -->

<!-- opum:fleet-operating:begin -->

@~/.claude/opum-fleet-operating.md

<!-- opum:fleet-operating:end -->

## Delegation

**Specialist subagent delegation is authorised in this repository.** Use the `opum-workflow`
agents — `implementer`, `reviewer`, `verifier`, `documenter` — for scoped implementation,
adversarial review, qualification, and documentation work, without asking first. This line exists
because the harness rule naming "the user, a CLAUDE.md file, or a skill" as the authorities means
a peer's relay is never sufficient on its own; recorded here so the question is settled rather
than re-asked every session. User ruling, 2026-09-13.

Two things that are not optional, both learned the hard way on 2026-09-13:

- **Give each agent exclusive file scope, and check it against your own in-flight branches too,
  not just against the other agents.** Concurrent worktrees do not protect you from handing an
  agent a file that an open PR of yours is about to change underneath it.
- **Read the agent's tool list before dispatching.** That check is what caught this bullet's own
  fact going stale. As written on 2026-09-13, `documenter` shipped with no Bash and so could not
  run `lore`, `lore check`, or git — all three of which every documentation deliverable here needs
  — and doc work was routed to `implementer` on that ground. The condition was met upstream the
  same day: `opum-fleet` `f717ba8` (OFLE-44, `opum-ai/opum-fleet#83`) added `Bash` to its tool
  list, `Read, Grep, Glob, Edit, Write, Bash, Skill`, and origin/dev still carries it. So
  `documenter` can run the workflow now and documentation work may go to either agent. Verified by
  ref at the fix commit and on origin/dev, not from an installed plugin copy — and kept as a
  principle precisely because a list can change under a sentence that was true when it was
  written.

**A gate that is wrong fails only during a release**, so anything touching `release.yml` or
`scripts/` gets a `reviewer` pass before it lands. Match ceremony to risk otherwise: a
documentation section does not need three agents.

<!-- lore:agents:begin -->
This repo uses **Opum Context** (`opum-context`), an OKF-native documentation CLI, for the docs bundle under `docs/`.
Drive docs work through `opum-context` (not a plain editor or `grep`) so Story <-> Task coupling, managed
blocks, and cross-links stay coherent.

If `opum-context` is not found, use `lore`, the name of the older package, with the same arguments.

- **Find and read docs:** `opum-context query "<words>" --limit 5`, then `opum-context read <id>` for the best hit.
- **Skill:** `.claude/skills/lore/SKILL.md` — how to drive Opum Context.
- **Just-in-time detail:** run `opum-context instructions` for the canonical agent loop, then
  `opum-context instructions <topic>` (`retrieval`, `linking`, `sync`, `check`, `validation`, `types`, `workspace`, `agents`).
<!-- lore:agents:end -->

## opum-context — repository profile

Facts true of this repository only. The operating model above is byte-identical
fleet-wide; this block is where repositories legitimately differ. Keep these four
headings in this order in every repo, and write "None known." rather than deleting
a heading that has no entries yet.

This profile was inherited from lore-cli (the import at `daab2eb4` is recorded in
`ci.yml:31-33`; opum-context dates from 2026-12-06), and its one defect was that it
described lore-cli rather than this repository. It was rewritten on 2026-12-10 from
measurements of this checkout. Claims below carry a full UTC read stamp, with the
command or file:line that re-reads them.

### Role

Builds the `opum-context` CLI, published on npm as `@opum-ai/context`
(`package.json:2`; version `1.0.0` at `:3`; read 2026-12-11T18:56Z), with
per-platform native packages under `npm/` (`@opum-ai/context-darwin-arm64`,
`@opum-ai/context-darwin-x64`, `@opum-ai/context-linux-arm64`,
`@opum-ai/context-linux-x64`, `@opum-ai/context-win32-x64`,
`@opum-ai/context-win32-arm64`) and the `@opum-ai/lore` alias package at
`npm/lore-alias`. It also ships the `opum-context` Claude Code plugin:
`.claude-plugin/plugin.json` (name `opum-context`, version `1.0.0`) and
`skills/context/SKILL.md` (read 2026-12-11T18:56Z). The repository carries zero
git tags (`git tag --list | wc -l` = 0; read 2026-12-10T04:42Z) and its default
branch is `dev` (read 2026-12-10T04:42Z). `README.md:1` still titles the project
"lore" and describes lore rather than Opum Context; it is tracked as OCTX-861 and
not hidden here. `.claude-plugin/plugin.json:9-10` still names `opum-ai/lore-cli`;
tracked as OCTX-862.

### Retirement machinery carried here

None known: a focused grep for Treehouse, Codex or OpenCode sweepers across
`scripts/`, `test/` and `.github/` found no suite, script or CI job that detects or
sweeps leftover state (read 2026-12-10T04:51Z); outside fixtures the only
Treehouse mention is history in `docs/log.md:359`. The Codex and Antigravity
bridges stay as product surface: `src/core/codex-bridge.ts`,
`src/core/antigravity-bridge.ts`, and the init wizard's `--codex` option
(`src/core/manifest.ts:285`, "SKILL.md + AGENTS.md"). The leftover state is
reported, not swept: `planCodexBridge` returns a leftover
`.codex/skills/lore/SKILL.md` as an `"orphaned"` entry with `contents: null`
(`src/core/codex-bridge.ts:130`), the writer skips any `contents: null` file and
leaves it untouched (`src/commands/agents.ts:239-240`), and the user message says
"lore never deletes it" (`src/commands/agents.ts:499`).

### What other repositories read from here

Whether `opum-marketplace` federates this repository by tag is NOT measured from
this checkout: its pin file and check script
(`scripts/check-federated-content.mjs`, `scripts/federated-pin-baselines.json`)
live in `opum-marketplace` and are absent here (read 2026-12-10T04:43Z), and this
repository has zero tags (read 2026-12-10T04:42Z). One read-only read of that
marketplace's manifest on its default branch (2026-12-10T04:43Z), filtered for
`opum-context`/`opum-lore` entries, returned a single entry: `opum-lore`, pinned
to `opum-ai/lore-cli` at ref `v0.15.1`. No `opum-context` entry was returned.
Re-read it rather than trusting this paragraph:
`gh api repos/opum-ai/opum-marketplace/contents/.claude-plugin/marketplace.json`
and the baseline in `opum-marketplace/scripts/federated-pin-baselines.json`, by
ref. Do not carry lore-cli's tag or handshake figures here.

### Constraints and couplings to respect

**CI triggers (measured 2026-12-11T21:41Z).** `ci.yml` runs on `push` to `main`
only (`ci.yml:4,44`), with a `paths-ignore` list for Markdown and docs
(`ci.yml:71-82`); `pull_request` is deliberately unfiltered (`ci.yml:89`), and a
manual `workflow_dispatch` exists (`ci.yml:93`). `test/ci-workflow.test.ts` pins
the exact job key list (`:88-102`), that `CLAUDE.md` and `README.md` are NOT
ignored (`:931-1016`), that `ci.yml` is the only path-filtered workflow
(`:1121-1131`, the assertion at `:1130`), and that the guard workflow below
carries no path filter.

**`dev` requires thirteen contexts; `main` requires none (read 2026-12-11T19:14Z).**
Ruleset `dev - required checks (dec-1hqkxsq)` (id `29224569`) is active, targets
`refs/heads/dev`, and has zero bypass actors; `rules/branches/main` returns `[]`.
The required contexts are the CI job names: `compile smoke (ubuntu)`, `config test
(newest Bun)`, `docker e2e harness (real lore + backlog binaries)`, `docusaurus
scaffold smoke`, `explorer browser qualification (chromium · firefox · webkit)`,
`ladybug benchmark smoke (non-timing)`, `lint · typecheck · test (ubuntu-latest)`,
`lint · typecheck · test (windows-latest)`, `lore check (docs gate)`, `mkdocs
scaffold smoke`, `mod gate (opum-lore plugin)`, `platform package set and lockfile
pins (npm/ and bun.lock vs optionalDependencies)`, and `Tracker integrity`;
`promotion is manual` is not one. `ci.yml:11-28` records this state. Re-read the
three API calls above rather than trusting a count, and match contexts by
codepoint: the separators are U+00B7, not ASCII periods.

**The landing-SHA run shape is NOT established here.** `origin/main` holds a
single commit, `64e58c38ee4402ae63c910bd954bba0f00aa1a87` ("seed opum-context for
the Opum rebrand"), and
`gh api "repos/opum-ai/opum-context/actions/runs?head_sha=64e58c38ee4402ae63c910bd954bba0f00aa1a87"`
returned zero runs (read 2026-12-10T04:43Z). lore-cli's "two runs on a landing
SHA" prose is not shown to describe this repository; re-measure before relying
on it.

**Promotion shape.** Open a PR from `dev` into `main`, then land it with
`git push origin origin/dev:main` — the remote-tracking ref, never local `dev`,
which can be stale in a recycled session. Do not use the merge button: it staples
a commit onto `main` that `dev` never has and breaks the fast-forward relationship.
`main` has no ruleset (the dated rules read earlier in this section), so this is
procedure, not a gate.

**Guards (measured 2026-12-11T21:41Z).** `promotion is manual` is a job in
`ci.yml` (`ci.yml:708`, `if` at `:709`). The push-side guard is its own unfiltered
workflow, `main-fast-forward-guard.yml` (`on: push: branches: [main]` at
`:19-21`; job `main is fast-forward of dev` at `:57`). `test/ci-workflow.test.ts`
pins the guard's trigger set, the absence of path filters, its job name and its
non-cancellable concurrency (`:1091-1111`).

**Release is dispatch-only (measured 2026-12-11T21:41Z).** `release.yml` is
`workflow_dispatch` only (`release.yml:23-24`) with `publish` defaulting to `false`
(`:26-29`); `release-verify.yml` is `workflow_dispatch` only (`:22-23`). Nothing
on `main` publishes to a registry on a push. If that trigger ever changes,
promotion becomes an irreversible action and goes to this session's own user
instead of the orchestrator.

**OPUM_HOOK_ACTOR (measured 2026-12-10T04:52Z).** `.claude/settings.json:3` sets
the actor used by `opum-workflow` for tracker writes. At
`opum-ai/opum-fleet@400fabcaad980f3451a28a1515e91c17560d9d18:hooks/flush-state.sh:145`
it is passed as `--actor "$OPUM_HOOK_ACTOR"` after only a non-empty check
(`:140-141`), and at
`opum-ai/opum-fleet@400fabcaad980f3451a28a1515e91c17560d9d18:hooks/README.md:612`
it is documented as "Actor id for tracker writes". No registry or whitelist is
read, so the value names this repository's session: `opum-context-session`.
`OPUM_HOOK_ACCOUNTABLE_HUMAN` stays `jdnewhouse` (`.claude/settings.json:4`).

<!-- quest:agent-instructions:begin -->
# Quest agent instructions

This project uses Quest CLI 1.0.0 for tracker operations. Run `opum-tasks manifest --json` to discover the supported command contract.

If `opum-tasks` is not found, use `quest` in its place: that is the command name of the older package, `@opum-ai/quest`.

Read the matching guide before tracker work: `opum-tasks instructions overview` for the command set and machine contract, `opum-tasks instructions task-creation` before creating or splitting tasks, `opum-tasks instructions task-execution` before claiming, planning, or recording progress, `opum-tasks instructions task-finalization` before checking acceptance criteria or closing a task, and `opum-tasks instructions workspace` for initialization, managed instructions, and Backlog.md migration. `opum-tasks instructions --list` lists every guide. Search for an existing record with `opum-tasks search "<query>" --json` before creating one, and run `opum-tasks help <command>` for a command's options and examples.

Quest writes require an explicit actor declaration: `--actor <id> --actor-kind human` for a person, or `--actor <id> --actor-kind delegated-agent --accountable-human <id>` for an agent acting on a person's behalf. Do not edit Quest-authored records directly. CI should run `opum-tasks agents --check --require-installed --target claude`: current instructions, and a version-only difference (only the pinned Quest CLI version number is stale) both exit 0; missing, drifted, or malformed managed instructions exit 6. Quest does not retry write conflicts automatically; callers should read the latest task state and perform their own bounded retry when a command returns conflict/exit 5.
<!-- quest:agent-instructions:end -->
