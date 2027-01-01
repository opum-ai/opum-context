---
# yaml-language-server: $schema=../../.lore/schemas/Reference.schema.json
type: Reference
title: "lore CLI contract (the agent/CI API)"
description: The normative machine-facing contract for the lore CLI — the three output modes and their precedence, the canonical --json envelope, the semantic exit-code table, the --json error envelope, stdout/stderr discipline, NO_COLOR handling, bounded output with truncation hints, and the additive-only versioning policy that downstream agents and CI gates depend on.
tags: [reference, cli, contract, json, exit-codes, agent, ci, versioning]
summary: Defines lore's stable output modes, JSON envelopes, semantic exit codes, stream discipline, and additive versioning.
timestamp: 2026-06-21T00:00:00Z
---

# lore CLI contract (the agent/CI API)

If `opum-context` is not found, use `lore`, the name of the older package, with the same arguments.

A repository from before 1.0.0 keeps these files in `.lore/` until `opum-context migrate` moves them to `.opum/context/`.

This is the **normative** specification of how the `lore` CLI behaves toward
non-human callers: Claude Code (via the generated agent bridge), CI pipelines,
and shell scripts. Where the human-facing command catalog ("what commands exist
and what flags they take") lives in [CLI surface](cli-surface.md), this document
defines the *contract* every command must honor regardless of which command it
is: how output is shaped, how failures are classified, what goes on which stream,
and how the contract is allowed to evolve.

The decision and rationale behind this contract are recorded in
[ADR-0005: CLI contract](../adr/0005-cli-contract.md). lore being CLI-primary
(with the MCP server deferred to v2) is recorded in
[ADR-0004: CLI-first, MCP deferred](../adr/0004-cli-first-skill-bridge-mcp-deferred.md);
when the MCP transport lands it will re-expose these same core functions, so this
contract is the durable surface — see [MCP tools (deferred)](mcp-tools.md).

This contract is **deterministic**: identical explicit inputs against unchanged
repository state produce identical output and the same exit code. There is no
LLM in the core
(see [ADR-0014: core has no LLM dependency](../adr/0014-core-has-no-llm-dependency.md)),
so callers may treat lore as a pure function of repo state plus command inputs.

**Exception: marketplace-plugin detection reads the host, not the repository**
(LCLI-592). `opum-context init --claude`/`--agents`/`--codex` (and the wizard's
equivalent selections) and `opum-context agents --check` or `--force` report the
lore marketplace plugin state, under either id (`opum-context@opum` or `opum-lore@opum`), by running `claude plugin list --json` and `codex plugin list --json`
from `PATH`. The `opum-context` command looks up these two and its other helper programs, such as git, outside the project folder (the git repository, or else the current folder); a project installation starts the Opum Tasks installed beside it. That state depends on which runtimes are installed on this machine,
which plugins they hold at which scope, and whether they answer at all, so
those fields can differ between two machines with byte-identical repositories.
It never moves an exit code. Set `OPUM_CONTEXT_AGENT_PLUGINS=off` to make the output
deterministic again: every runtime then reports `not-detectable` and no runtime
process is started. The module reads `OPUM_CONTEXT_*`, and the legacy `LORE_*` names are honoured
until at least 2027-04-01 (the alias window). If both are set, the new name wins.
Using only a legacy name prints a one-line deprecation notice on stderr, never on
stdout (DEC-317 Q5). This is not the only host read, and the list here is not
exhaustive: `opum-context init`'s `trackerEnvironment` also reports `PATH` state. Which
tracker binary the module runs, and what it refuses with when there is none, is
its own contract: see [Tracker binary contract](tracker-binary-contract.md).

**A second exception, and the one place lore changes the host rather than only
reading it: `opum-context agents --target <runtime> --force` updates that runtime's
installed lore plugin, under whichever id the report chose** (LCLI-593; opum-doc ADR Amendment 5, ruling 27,
with rulings 19, 21, 25 and 26(iii)). It runs `claude plugin update
<the reported id> --scope <deciding scope>`, or `codex plugin marketplace upgrade
opum` then `codex plugin add <the reported id>`, and reports the outcome in
`data.plugin.update` (`ran` or `not-run`), `updateOk` and `updateDetail` — the
field names `quest agents --update-instructions` uses. It runs nothing for a
disabled, not-installed or not-detectable plugin, nothing for a Claude plugin
whose deciding scope cannot be named in a command (and then prints prose, not an
unscoped command, as the remedy), nothing for a Claude plugin whose deciding row
is `managed`, nothing under `--check`, nothing for a call that names no runtime,
and nothing under `OPUM_CONTEXT_AGENT_PLUGINS=off`. A failed update still exits `0`.

**Which id is reported (OCTX-843).** lore recognises both ids, `opum-context@opum` and `opum-lore@opum`, in that order, and reports one row: (1) the first ENABLED id with a row — a disabled rebranded install never masks an enabled legacy one; (2) only when no id is enabled, the first id with any row; (3) when neither is installed, `not-installed` names `opum-context@opum`, the id a fresh install should use. The entry's `id` field names the id chosen, and every command in its `remedy` — install, enable or update — names that same id.

**The Claude row that decides the state is chosen by scope, in the order
managed > local > project > user > synced, then, within one scope, by the
deepest applicable `projectPath`** (LCLI-604; opum-doc ADR Amendment 6, rulings
28 and 29 — ruling 28 supersedes ruling 26(ii) for `managed` only). A `managed`
row is administrator policy: it applies to every project, whatever
`projectPath` it carries, and decides over every other scope; among several
applicable `managed` rows for the plugin, any disabled one makes the state
`disabled`, whatever the list order. It is never
updated — no `--scope managed` command is ever run or printed — so a managed
deciding row reports `update: not-run` and its `remedy` is prose naming the
administrator's managed settings, not a command the user can run.

**Plugin state is reported only under `--check` or `--force`.** A plain
write-mode `opum-context agents`, with or without `--target`, starts no runtime process
and reports no plugin state. When state is reported, **`data.plugin` appears
exactly when `--target` names a runtime, and `data.plugins.<runtime>`
otherwise** — one entry per runtime whose bridge the call covered, so a bare
field's meaning never depends on which runtime happened to be checked first.
The two are never both present.

`docs/log.md` is generated output refreshed from git history by `opum-context sync`.
It renders each documentation commit once, assigning a multi-folder commit to
its deepest common folder. It is intentionally outside `opum-context check`'s drift
gate: a sync's own commit changes the history it records, and check must remain
usable in shallow or read-only checkouts. Consumers that need a current log
should run sync in a checkout with the required history before reading it;
"refreshed" does not mean "added to" — see below.
Date-sensitive `check` rules receive one evaluation date: an explicit
`--as-of YYYY-MM-DD`, or HEAD's recorded committer calendar date when the flag
is omitted. They never read the machine clock. Today the only such rule is OKF
0.2 `stale_after`; `validate` performs date-shape validation but no elapsed-date
evaluation. A malformed/non-calendar `--as-of` is `usage` (exit `2`), while an
unborn HEAD is `not_found` (exit `3`) only when a discovered rule needs a date.

**`docs/log.md` is regenerated, and only entries survive.** A sync rebuilds the
file from exactly two inputs: the commits visible in the checkout's git history,
and the entries still **parseable** in the file already on disk — lines of the
form `- <timestamp> <hash> <subject>` sitting under a `## <folder>` heading.
Nothing else in the file is preserved. Hand-authored prose, a stray hand edit,
an entry line above the first folder heading, the `# Change log` title and blank
lines are all skipped on read and do not appear in the regenerated bytes.
Parseable entries the visible history can no longer account for — after a
history rewrite, a graft, or a shallow or depth-limited checkout — are carried
forward **verbatim** under the folder they were recorded in, so regeneration is
a merge and never a truncation (LCLI-474), and a carried-forward entry
re-renders to the bytes it was read from. Callers should treat the file as owned
by lore: an entry survives, and anything that is not an entry does not.

Skipping unparseable content is deliberate, not a gap. The parse is **total** —
it never throws and never rejects a document — so a malformed or hand-edited
`log.md` degrades to "carry forward the entries still legible in it" instead of
failing the command. That is the failure direction that loses nothing. The
alternative, rejecting the file, would leave a repository unable to run `opum-context
sync` at all because of a file Opum Context itself generated, blocking every other
reconciliation the command performs in order to protect content this contract
never promised to keep. A consumer's validation suite once asserted that
authored prose in `docs/log.md` would survive a sync; the failing test was
reported as a defect in a released fix and investigated across three
repositories before the expectation was found to be outside the contract
(LCLI-484). Assert on entries, not on prose.

---

## 1. Output modes and precedence

Every command renders in exactly **one** of three modes. The mode is resolved
**once, centrally, before any command logic runs**, so a single invocation never
emits a partially-styled or mixed stream.

| Mode | How selected | Audience | Stability |
|---|---|---|---|
| **pretty** (default) | TTY stdout, no `--json`/`--plain` | Humans at a terminal | Cosmetic; may change any release |
| **`--plain`** | `--plain` flag, **or** stdout is not a TTY | Pipelines, `grep`/`awk`, snapshot tests | Diff-stable across patch releases |
| **`--json`** | `--json` flag | Agents, CI, `jq` | Versioned, additive-only contract |

### 1.1 Precedence

```
--json  >  --plain  >  pretty
```

- If `--json` is present, JSON wins — regardless of `--plain`, TTY state, or
  `NO_COLOR`.
- Else if `--plain` is present **or stdout is not a TTY**, plain wins. This
  auto-selection means a piped or captured `lore` call yields stable, ANSI-free
  text *without* the caller having to pass a flag.
- Else pretty.

Because precedence is resolved up front, the rule "stdout parses or stays
silent" (see §4) holds for the whole stream, not just its first line.

### 1.2 pretty

Human-oriented. Color is emitted **only on a TTY** and **only when `NO_COLOR`
is unset** (§6). Tables, alignment, box-drawing, pluralization, and reordering
are all permitted and **may change between releases**. pretty is explicitly
**not a parsing target**; machines must use `--plain` or `--json`.

### 1.3 `--plain`

ANSI-free, deterministic text intended to stay diff-stable across patch
releases. It is the convenience channel for shell pipelines and golden-file
snapshot tests. It is *not* the machine contract: text remains ambiguous (a
title containing a space or a `|` is hard to reparse), which is exactly why
machine callers should prefer `--json`. Substantial reformatting of `--plain`
output is treated as a **contract change**, not a cosmetic one.

### 1.4 `--json`

The machine contract. Every successful payload is the canonical envelope
described in §2, and every failure is the error envelope in §5. In `--json`
mode stdout contains **only** the envelope, so a caller may
`JSON.parse(stdout)` unconditionally on success.

---

## 2. The canonical `--json` success envelope

Every `--json` success response on stdout is a single JSON object:

```json
{
  "schemaVersion": 1,
  "kind": "query.results",
  "data": { },
  "principal": null
}
```

| Field | Type | Meaning |
|---|---|---|
| `schemaVersion` | integer | Version of the envelope contract (§7) for this envelope's `kind`. Bumped only on a breaking change, and scoped to the `kind` it breaks: `1` for every `kind` except those the `opum-context help --json` manifest lists under `kindSchemaVersions` — today `agent.context.export` at `3` and `agent.workflow.projection` at `2` (§5.6). |
| `kind` | string | Names the payload shape so a caller can switch on it without inferring structure. Dotted `command.payload` form. |
| `data` | object \| array | The typed body for that `kind`. Its internal shape is governed per-`kind`. |
| `principal` | `null` | Reserved for a future ratified principal reference. Always `null` today — no command sets it to anything else. It is present on every envelope so its position is stable once it is ratified, but it is **not yet part of the stable contract**: consumers must not depend on its value, and must not treat its mere presence as meaningful beyond "reserved, unset." |

The envelope is emitted on **stdout**, alone, with no leading or trailing prose,
no progress lines, and a single trailing newline. Pretty-printing (indentation)
is permitted; whitespace inside the JSON is not part of the contract.

**Envelope extension keys.** A result may add one or more keys to the envelope
**between `data` and the reserved `principal` slot** — never inside `data`,
never after `principal`, and never one of the four keys above (a result that
tries is refused). An extension describes the **read** rather than the payload,
which is why it is not a `data` field: a caller comparing two answers must still
see it when both payloads are empty. Three extensions exist today:

- `opum-context query --across-refs` emits `coverage`
  `{complete, population, discoveredAt, refsRead[], refsUnreadable[]}` there
  (LCLI-652), at the position agreed byte-for-byte with quest-cli so a consumer
  of both CLIs reads one convention. When something could not be read, the same
  result also carries `warnings` after `coverage`: one string per unreadable
  entry, the text written to stderr (OCTX-970).
- The `--json` result of a command that is not refused as a write carries `bothFolders`
  when both `.lore/` and `.opum/context/` exist — `{count, onlyInOld[]}`: the
  number of files that exist only under `.lore/`, and their
  data-directory-relative paths ("/"-separated, sorted). The answer does not use
  those files, and the one-line stderr warning names them (OCTX-992): the text
  shows at most five names, and `--json` has all. When a folder could not be
  listed, the warning names it and the files known to be only in `.lore/`. That covers the reads and also `init`, `agents`, `cache` and
  `backlog`, but not `help` or `instructions`. `unlisted[]` is added when a
  folder could not be listed, and the list may then be incomplete. Absent when
  both folders do not exist, and absent from results that do not go through the
  envelope (for example `opum-context export`'s JSON lines, which get only the
  stderr warning). Additive under §7.1; the example above is a result that adds
  none, and one that adds none is byte-identical to the pre-§2 envelope.
  When nothing is only in `.lore/`, `bothFolders.links` lists linked folders as
  `{folder, target}` if the two are not separate. `bothFolders.relation` is then
  `same` or `inside` if they are one folder or one lies in the other. A refused
  write carries its own keys in the error object (§5.2).
- `query` and `read` emit `recordProblems` when a page couldn't be read (§4,
  OCTX-993).

### 2.1 The `kind` registry

`kind` is a stable, enumerated string. Each command that supports `--json`
declares one or more `kind` values; the same logical payload always carries the
same `kind`. The machine-readable registry is `opum-context help --json` — the capability
manifest, which enumerates every shipped command's `kind`, flags, and exit codes
from live source. This table mirrors it **exhaustively**: every kind the manifest
declares appears here and every kind here is manifest-declared, with a test
asserting the two sets are equal, so a kind added to one side alone fails the
build. It also carries the two **meta** envelopes emitted by the `--version` /
`--help` flags — not commands, but declared by the manifest's
`globalFlags[].kind` like any other kind. It tracks the
[CLI surface](cli-surface.md):

| `kind` | Emitted by | `data` shape (summary) |
|---|---|---|
| `version` / `help` | `opum-context --version` / `opum-context --help` (global flags) | the version string / the top-level usage text |
| `init.result` | `opum-context init` | created/skipped paths, bundle root, `interactive`/`scaffolds` always, `tracker` after a wizard or explicit choice, and `agents` (Claude), `codex`, and `backlog` only when they ran; `plugins.<runtime>` (the `opum-lore` marketplace plugin state, LCLI-592) only when a Claude or Codex bridge was selected; in `trackerEnvironment`, `package` is empty for jira, because no package is recommended anymore, and an empty value means there is nothing to install |
| `new.result` | `opum-context new` | new concept id, path, applied template/vars |
| `validate.report` | `opum-context validate` | tiered findings (errors/warnings), counts |
| `check.report` | `opum-context check` | bundle-scoped drift/link/anchor/portability findings and counts, plus `opum-context validate`'s own `required-section` and error-tier `frontmatter` findings for every type (LCLI-606) and its error-tier `quote-safety` findings (LCLI-612; same rule names, additive), including informational `skippedOutOfBundleLinkCount` for relative `.md` targets above the selected bundle root, optional informational `readCounts` (per registered type, e.g. Constants: `entries`, `comparableSources`, `notComparableSources`, `references`; LCLI-596), and optional informational `agentProfileCounts` — `{ read, overCapacity, unmeasurable }` over the repository's `.opum/context/agents/*.toml` profiles, present whenever it declares any (LCLI-642). The `agent-profile-capacity` finding is **warning-tier for one release, then an error** (DEC-11; the flip is LCLI-646); a second, independent finding — `agent-profile-pin-capacity` (LCLI-702, DEC-172 (4at)) — is **error-tier from its first release** and fails the gate when a source several profiles name (in `pinned` or `sources`) leaves ANY of those profiles over capacity, naming each; it is computed from the declaration and the bundle, never from a compiled task pack — the measured size reserves the worst-case bundle-wide query section and renders score annotations at full width, so it stands for the largest pack a task can compile, with ADR-0025's recorded residual (the pack header's task line, which grows with the task text) as the one bound outside it (LCLI-662, DEC-98 B) |
| `replace.result` | `opum-context replace` | per-file match/replace counts; skipped managed regions |
| `rename.result` / `supersede.result` | `opum-context rename` / `opum-context supersede` | rewritten inbound links + frontmatter refs (`rename` also: moved back-refs + the `backlog/` commit) |
| `link.result` / `unlink.result` | `opum-context link` / `opum-context unlink` | frontmatter refs incl. `decisions`, task labels + `backlog/` commit |
| `sync.result` | `opum-context sync` | what changed (status rewrites, managed-block diffs, regen) + the `backlog/` commit |
| `tasks.rollup` | `opum-context rollup` | a concept's linked tasks' live configured-tracker status — `{ concept, status?, tasks: [{id,title,status}] }` |
| `orphans.report` | `opum-context orphans` | coupling gaps — `{ orphanTasks[], danglingLinks[] }` (either section omitted under `--tasks-only`/`--docs-only`) |
| `backlog.adoption.preview` / `backlog.adoption.apply` / `backlog.adoption.status` / `backlog.adoption.rollback` | `opum-context backlog adopt <verb>` | the four Backlog-only adoption operations — `preview` a byte-stable plan with source provenance, proposed ids/handles, collisions, fidelity gaps and an approval receipt; `apply` only against that receipt's digest, returning every created id/path; `status` the migration identity, receipt/source evidence, owned artifacts and lifecycle state; `rollback` every removed id/path, or `blocked-incomplete` evidence (see the [adoption contract](../specs/backlog-knowledge-adoption-contract.md)) |
| `schema.result` | `opum-context schema` | schema files written |
| `types.report` | `opum-context types` | the active profile's declared type vocabulary — fields, requiredness, sections |
| `graph.export` | `opum-context graph` | nodes, edges, per-doc/bundle token estimates |
| `path.result` | `opum-context path` | normalized typed scope, selected edge kinds, effective limits, shortest exact edge chains, endpoint and edge provenance, `shown`, `edgeVisits`, `depthBoundReached`, `truncated`, `complete`, `backend` (schema `lore-path-result/1`) |
| `impact.result` | `opum-context impact` | normalized typed root, selected edge kinds, effective limits, direct/transitive impacts, exact evidence chains and provenance, `shown`, `edgeVisits`, `depthBoundReached`, `truncated`, `complete`, `backend` (schema `lore-impact-result/1`) |
| `context.migrated` | `opum-context migrate` | the data-directory migration report — `outcome` (`migrated`, `already-migrated`, `nothing-to-migrate`, or `planned` for a `--dry-run`), `dryRun`, `from`/`to`, `moves`, `rewrites` (each `schema-path` or `instruction-block`), `staged`, `leftovers`, `dirty` and `ignored` (the entries that make a real run refuse; both always present and empty when clean), and `message` |
| `cache.result` | `opum-context cache` | `cleared` or `absent` action and the canonical `.opum/context/cache` path |
| `snapshot.result` | `opum-context snapshot` | retained/unchanged/listed/deleted action, exact snapshot descriptors, count, maximum |
| `changed.result` | `opum-context changed` | normalized filters/bounds, paired fact deltas, shown/total/scanned, truncation, completeness (schema `lore-changed-result/1`) |
| `provenance.result` | `opum-context provenance` | snapshot descriptor, authored fact, complete locator-free provenance (schema `lore-provenance-result/1`) |
| `explorer.artifact` | `opum-context explorer` | artifact/snapshot versions, snapshot key, path, create/update/unchanged action, byte length, SHA-256 digest, graph-health counts |
| `projection.export` | `opum-context export` | the OKF projection records — manifest, concepts, concept edges, tasks, task edges, trailer (JSONL by default; `--json` wraps the same records) |
| `query.results` | `opum-context query` | ranked hits with `total`/`shown`/`truncated` (§3) |
| `context.export` | `opum-context pack` | concept body + neighbor summaries; token budget accounting |
| `read.concept` | `opum-context read` | `id` (`conceptId#anchor` when a section was named), `path`, `type`, `frontmatter`, `body`, `tokenEstimate` |
| `instructions.text` | `opum-context instructions` | guidance body + the full topic index |
| `agents.result` | `opum-context agents` | bridge files written/updated; `target` whenever `--target <runtime>` is named (LCLI-593); under `--check` or `--force` only, the `opum-lore` marketplace plugin state as `plugin` when a target is named, or as `plugins.<runtime>`, one per covered runtime, when none is (LCLI-592) — never both, ADR Amendment 5 ruling 27; on a `--force` run (not `--check`) each plugin entry also carries `update` (`ran`\|`not-run`), `updateOk` when it ran, and `updateDetail` |
| `agent.profiles` / `agent.profile` | `opum-context agent list` / `opum-context agent show` | profile summaries / one normalized profile |
| `agent.context.export` | `opum-context agent context` | a profile-bounded evidence pack (pins, ranked sections, catalog, budget accounting) plus `queryHits` — up to three bundle-wide `opum-context query` hits not already in the pack, as `id`/`title`/`snippet`/`score` (added LCLI-575, additive under §7.1); `queryHitsOmitted`, the count of those hits the token budget cut (always present, `0` when none; §3); `queryHitsSectionOmitted: true` when the budget left no room for the section at all; and `profileMissing: true` when the named profile did not exist and the pack degraded to those hits. Envelope `schemaVersion` `3`: `2` since LCLI-575 for that exit-code remap, raised to `3` by LCLI-680 because `total`/`shown`/`truncated` now count the eligible deck (§5.6). Additive (LCLI-682, DEC-187): `budgets` is present when the profile declares a `[targets]` table — each class the pack composes measured with `measuredBy: "chars/4 estimate"` against its declared target, a class over its target naming the content that required it, plus the 8k authored-bootstrap and 16k task-evidence AC3 ceilings, with `codeMap` and `harnessAndTools` reported not-applicable (`measured: null`, `composed by opum-cli`); `taskEvidence.omittedSections` lists every ranked section the class considered and did not carry, each as `{reference, section?, reason}` in declaration order, where `reason` is `cut-by-task-evidence-cap` (the declared `task_evidence` target refused it and the pack's budget would have admitted it), `cut-by-max-tokens` (the pack's own `max_tokens` refused it and the target would have admitted it), `cut-by-both-ceilings` (both refused it, so neither alone unblocks it) or `scored-zero` (the zero-score filter dropped it before any budget was spent) — kept apart because the remedy differs by cause, so a reader learns which ceiling to raise without opening the profile (LCLI-722 AC4, DEC-194 (11) and (12), additive: `content` keeps its shape and the rendered footer is unchanged); `providerUsage` (`{inputTokens, source}`) is additive, and both are absent when unsupplied (§1, additive only) |
| `agent.workflow.projection` | `opum-context agent project`, `opum-context agent context --contract` | the read-only opum-agent-workflow/v1 projection wrapping the same evidence pack **without** the query-hit fields — no `queryHits`, `queryHitsOmitted` or `queryHitsSectionOmitted` and no query section in its Markdown, so no document outside the profile's catalog can move a pinned `packDigest`. The embedded pack is compiled by the *same* selection code, so it carries LCLI-680's eligible-deck `total`/`shown`/`truncated` change and its bytes are no longer the pre-LCLI-575 ones. The embedded pack also carries the same budget report as `agent.context.export` above — `taskEvidence.omittedSections` included, with its four omission reasons `cut-by-task-evidence-cap`, `cut-by-max-tokens`, `cut-by-both-ceilings` and `scored-zero` — since it is the same class the compiler measures. `schemaVersion` `2` (LCLI-680) |
| `help.manifest` | `opum-context help` | the capability manifest — every command's flags, `kind`, exit codes, plus `kindSchemaVersions`, the per-`kind` `schemaVersion` overrides (§7.1), and (additive, OCTX-1008) `git` — `{settings: "fixed"}`, a capability other programs can recognise without the version number: Context's questions to git run with fixed settings (`migrate`, the `backlog/` commit and the `backlog/` clean check keep the filters and attributes in effect) |
| `scaffold.result` | `opum-context scaffold` | files written (`mkdocs`, `docusaurus`, `obsidian` all shipped — see [CLI surface](cli-surface.md)) |

A caller should branch on `kind` and tolerate **unknown** `kind` values
gracefully — new ones may appear under the same `schemaVersion` (§7), mirroring
OKF's own "tolerate unknown types/keys" stance
(see [OKF conformance](okf-conformance.md)).

### 2.2 Relationship to the Backlog.md envelope

lore consumes Backlog.md through the **same** `{schemaVersion,kind,data}`
envelope shape, JSON-only, via the `--json` flag added by the
jeremy-newhouse/Backlog.md fork. That inbound contract is specified in
[Backlog CLI contract](backlog-cli-contract.md) and
[Backlog JSON schema](backlog-json-schema.md); the rationale is in
[ADR-0002: Backlog integration is JSON-only](../adr/0002-backlog-integration-json-only.md).
lore's *outbound* envelope (this document) and the *inbound* Backlog envelope
share a shape on purpose, but are versioned independently.

---

## 3. Bounded output and truncation hints

Read-heavy commands (`query`, `graph`, `orphans`, `pack`, the `check`/
`validate` findings lists) **cap** their output rather than dumping unbounded
text that could exhaust an agent's context window or blow a CI log budget.
Truncation is always **explicit** — a caller is never silently given a partial
result with no signal.

### 3.1 In `--json`

Truncation is expressed as fields on `data`, not as prose:

```json
{
  "schemaVersion": 1,
  "kind": "query.results",
  "data": {
    "total": 120,
    "shown": 30,
    "truncated": true,
    "hint": "narrow with --type story or raise --limit",
    "results": [ ]
  }
}
```

- `total` — full count that matched.
- `shown` — number actually returned.
- `truncated` — boolean; `true` when `shown < total`.
- `hint` — the same actionable narrowing advice the pretty/plain modes print.

### 3.2 In pretty / `--plain`

The same intent is rendered as a trailing line:

```
showing 30 of 120 — narrow with --type story
```

### 3.3 Token estimates

`graph` and `check` surface **token estimates** for individual docs and the
whole bundle so callers can budget context. These are a labeled **estimate**
using the deterministic `chars / 4` heuristic — never presented as an exact
tokenizer count. In `--json` they appear as numeric fields (e.g.
`estimatedTokens`); in pretty/plain they are labeled "(est.)". The
`opum-context pack` budget honored via `--max-tokens` uses the same heuristic, and is
**enforced** against it: a supplied budget is a ceiling the emitted pack never
exceeds, with whatever was dropped named in `omitted`. The heuristic is what is
approximate, not the enforcement (see [CLI surface](cli-surface.md) and
[ADR-0015: lightweight retrieval, no vectors](https://github.com/opum-ai/lore-cli/blob/daab2eb45febe9dec511c9161ff3cccdd8e89b21/docs/adr/0015-lightweight-retrieval-no-vectors.md)).

---

## 4. Stream discipline: stdout = data, stderr = diagnostics

This separation is absolute and is what makes `opum-context … --json | jq` and
`opum-context … > out.json` always safe.

- **stdout carries only the payload** for the resolved mode — the pretty view,
  the plain text, or the `--json` envelope. In `--json` mode stdout is
  *exclusively* the success envelope; on failure stdout is **empty**.
- **stderr carries only diagnostics** — progress, warnings, and error detail
  (including the `--json` error envelope, §5). Diagnostics never appear on
  stdout, so they cannot corrupt a parsed stream.

**Invariant:** *stdout parses or stays silent.* A caller may
`JSON.parse(stdout)` on success and expect empty stdout on failure, using the
exit code (§5.1) and the stderr error envelope to classify what happened.

This applies uniformly, including to multi-item commands (`link`/`unlink`,
whose report names an outcome per task id): a partial per-item failure is
still a command failure, never a special case. If any item's back-reference
edit fails, the command exits `6` (`drift`) with stdout **empty**; the
per-item detail that would otherwise sit in the success envelope's `data`
moves into the standard error envelope's `input` (§5.2) instead — it is never
emitted as a success-shaped envelope on a nonzero exit (LCLI-58).

### 4.1 Warnings do not, by themselves, change the exit code

Warnings (unknown OKF `type`, missing or over-long `summary`, non-portable
link syntax detected by the portability lint) are written to **stderr** and do
**not** alter the exit code — *unless* the command is a defined gate
(`validate`/`check`) for which that condition is specified to fail (then it
contributes to exit `6`; see [validation/coherence reference](okf-conformance.md)
and the gate behavior in [CLI surface](cli-surface.md)). This keeps everyday
commands non-fatal on advisory findings while letting gates enforce them.

### 4.2 Read-only commands and clone-local coordination state

A command documented as **read-only** (`opum-context check` is the one that matters) does not mutate the
working tree, `.opum/context/`, or the docs bundle, and does not change any tracked or authored byte. One
exception is named exactly, ruled by DEC-282 (a17) under ODOC-610 (2026-11-22): **lore's own
coordination state under `<git-common-dir>/lore/advisory/` is not authored state, so a read-only
command may create or update it.** It exists because `opum-context check` and `opum-context sync` take an advisory
lock per git common directory, so concurrent runs from different worktrees of one clone serialize
instead of multiplying `quest` processes, and a waiter whose input tree hash matches a finished
result reuses it (LCLI-792, DEC-282 items 2, (a7) and (a8); shipped in `0.15.1`).

What lives there, by file name (`advisoryLockPath`, `advisoryBreakPath` and `advisoryResultPath` in
`src/core/advisory-lock.ts`):

- `<lockName>.lock` — the lock, with the holder's heartbeat;
- `<lockName>.lock.break` — the file that serialises stale-lock recovery;
- `<resultName>.result.json` — a finished result a waiter may reuse; for `check` that is
  `check.result.json`.

An advisory lock is optional coordination. A regular `<lockName>.lock` that exists but cannot be
read counts as held by an unknown run: it is never judged stale or removed, a waiter still waiting
after 2 s writes one line naming the path and saying to delete it when no other run is active, and
at the 11-minute wait limit the run continues unlocked with one notice. A folder or symbolic link
at that path is not a lock, so the run continues unlocked at once with one notice (DEC-282 (a8)
rule 2). A lock that could not be read and becomes readable again is handled like any other lock.

The exception is scoped exactly, and the ruling states the scope:

- It covers only `<git-common-dir>/lore/advisory/`. Nothing else under `.git` is exempt (refs,
  index, config, objects), and nothing in any worktree.
- The exempt path stays inside the git common directory, is untracked, and is never committed.
- A recorded result can hold `opum-context check` output. It stays local and is never pushed.

A qualification row that asserts a read-only command left the repository untouched must therefore
treat that one directory as outside the comparison, and must still assert every other byte is
unchanged. Before `0.15.1`, `opum-context check` wrote nothing there; a consumer comparing against an older
release will see the directory appear.

### 4.3 One written exception: `query` over an unreadable page (added in 1.0.2)

When `opum-context query` meets a page it can't read, it prints the hits from
the healthy pages (possibly none), **then** exits `6` with the error on stderr
(§5.2), because the healthy hits are complete in themselves and usable, and one
broken page must not take them away: **read the exit code, not only stdout**.
Text output ends `Incomplete: <n> pages can't be read.` (`1 page` for one); the
error's `input` is `{ reason: "record_unreadable", records }`. `read` of another page exits `0`
with one stderr warning per broken page; `read` of the broken page keeps its
error (exit `6`, empty stdout); an unknown id stays exit `3`, the hint naming
the broken files. All else keeps §4, including `query --workspace`,
`query --across-refs` (§5.3), an unreadable root `index.md` and a page refused
by permissions.

`recordProblems` is an envelope key of `query.results` and `read.concept`,
between `data` and `principal` (§2), present only when a page couldn't be read:

```json
"recordProblems": {
  "incomplete": true,
  "unreadable": [
    { "file": "docs/stories/a.md", "id": "stories/a", "field": "tags",
      "value": null, "problem": "expected array, found text" }
  ],
  "newer": []
}
```

`file` is repo-relative, `id` bundle-relative. `field` is the path from the top
of the frontmatter, or `null` when there is none. The content of a field is
never shown: `value` is always `null` and `problem` doesn't repeat it. `problem`
names up to three problems, then `and <n> more`. For YAML that doesn't parse it
is the parser's reason if that is a fixed text, else
`the header isn't valid YAML`, with line and column where known (lines count from
the start of the file); a guard of Opum Context's own (a loop of anchors, an
oversized expansion) has its fixed text too. `incomplete` is `true` for that `query`, `false` for a
successful `read`; `newer` is always `[]`.

---

## 5. Failure model

### 5.1 Semantic exit codes

Every invocation exits with exactly one of these codes. They are a **contract**:
callers branch on them, the same logical failure always maps to the same code
from every command and every output mode, and a code is never reused for an
unrelated condition.

| Code | Name | Meaning |
|---|---|---|
| `0` | success | The command completed and (for gates) found nothing failing. |
| `2` | usage | Unknown flag or command, malformed argument, missing required argument. |
| `3` | not_found | A referenced thing does not exist: concept id, task id, file path, link target. |
| `4` | denied | The operation is refused: e.g. an edit targeting a lore-managed region, or a guarded destructive op without the required confirmation. |
| `5` | conflict | Already-exists / write-race: id collision on `new`, supersede target already superseded, concurrent-write conflict. |
| `6` | `validation` / `drift` | A gate failed: `opum-context validate` non-conformance (`validation`), or `opum-context check` drift / bundle-scoped broken-link / heading-anchor / portability failure, or an error-tier `required-section`, `frontmatter` or `quote-safety` finding that `opum-context validate` also reports (every type since LCLI-606; `quote-safety` since LCLI-612), or a Constants `source-of-truth` or `zero-entries-read` finding (`drift`, LCLI-596), or an `agent-profile-capacity` finding once DEC-11's flip lands — warning-tier until then (LCLI-642; flip held by LCLI-646) — or an `agent-profile-pin-capacity` finding (error-tier from its first release; a source several profiles name with any pinning profile over capacity, LCLI-702, DEC-172 (4at)). Relative `.md` links that resolve above the selected bundle root are counted in `skippedOutOfBundleLinkCount`, not resolved or failed. Two distinct `error_type` strings sharing exit `6` (§5.3). |
| `7` | `indeterminate` | A gate looked and **cannot judge from here**, so it neither passes nor reports a repairable failure. Today: `opum-context check` on a committed `.opum/context/schemas/*.schema.json` no profile type owns whose generator stamp is absent or is not this binary's (`schema-unattributable`); it never advises a prune. When one run has both a `6`-class failure and an indeterminate finding it exits `7`, and the `check.report` still lists every finding with its own class. Added 2026-09-22 (§5.5). |

**Code `1` is intentionally NOT used for any expected, classifiable
condition.** It is reserved to mean "unexpected / uncaught" — a crash or bug.
An agent should treat exit `1` as *report this*, not *handle this*. This lets a
caller distinguish "lore told me my input was wrong" (2/3/4/5/6/7) from "lore
itself broke" (1).

Even an uncaught failure stays on-contract. In `--json` mode it is reported as a
minimal error envelope on stderr — `{ "error_type": "uncaught", "message":
<string> }`, with no `hint`/`input` — so a crash still yields exactly one
parseable diagnostic line and an empty stdout. `uncaught` is the **only**
`error_type` outside the §5.3 table: it is the catch-all for any non-`LoreError`
throw and never collides with a classifiable category.

This taxonomy lets shell- and CI-level branching stay free of JSON parsing:

```sh
if opum-context check --plain; then
  echo "docs coherent"
else
  case $? in
    6) echo "drift or broken links — run opum-context sync" >&2 ;;
    7) echo "lore cannot judge something here — read the report; do not auto-repair" >&2 ;;
    3) echo "a referenced id is missing" >&2 ;;
    *) echo "lore failed unexpectedly" >&2 ;;
  esac
fi
```

The full per-command mapping (e.g. exactly when `supersede` returns `5` vs `6`)
is enumerated in [CLI surface](cli-surface.md). Changing any existing mapping is
a **breaking change** under the versioning policy (§7).

### 5.2 The `--json` error envelope

When a command fails **in `--json` mode**, lore writes a structured error
object to **stderr** (never stdout) and exits with the matching semantic code
from §5.1:

```json
{
  "error_type": "not_found",
  "message": "Concept 'reference/orders' not found in bundle.",
  "hint": "Run `opum-context query --type Reference` to list reference concepts.",
  "input": { "id": "reference/orders" }
}
```

| Field | Type | Meaning |
|---|---|---|
| `error_type` | string | Stable category aligned to the exit-code family (§5.3). |
| `message` | string | Single-line, human-readable summary of the failure. |
| `hint` | string | An actionable next step, written so an agent can often self-correct in one turn. |
| `input` | object | The offending input echoed back, so the caller can diagnose without re-deriving it. |

On a `--json` failure, **stdout stays empty**, preserving the §4 invariant. The
error envelope is *not* wrapped in the success envelope — there is no
`schemaVersion`/`kind`/`data` around it — so a caller never confuses an error
for data: success ⇒ envelope on stdout, exit 0; failure ⇒ error object on
stderr, exit ≠ 0. The one exception is §4.3.

**The both-folders refusal (OCTX-991).** When both `.lore/` and `.opum/context/`
exist, a write is refused with `drift` (exit `6`) and `migrate` with `conflict`
(exit `5`). `input.reason` is `both_folders`. Paths are "/"-separated. These
other keys of `input` are present only when they apply:

- `onlyInOld[]`: what exists only in `.lore/`, relative to the data directory.
- `different[]`: what is in both but is not the same, or could not be read.
- `brokenLinks[]`: files whose place in `.opum/context/` holds a link to
  nothing.
- `incomplete`: `true` when the comparison is not complete. **Missing or empty
  lists then prove nothing.**
- `unlisted[]`: the folders that could not be listed.
- `linksNotFollowed[]`: links in `.lore/`, whose targets were not compared.
- `links[]`: the folders that are themselves links, as `{folder, target}`.
- `relation`: `same` when the two are one folder, `inside` when one lies in the
  other.
- `tied[]`: what ties the two folders together below the top, as `{path, how}`,
  where `how` is `into`, `same` or `unknown`.

`onlyInOld` and `different` are both present, even when empty, whenever the two
folders were compared, and absent when they were not.

### 5.3 `error_type` ↔ exit-code alignment

`error_type` strings correspond to the exit-code families so a caller can use
either signal:

| `error_type` | Exit code |
|---|---|
| `usage` | `2` |
| `not_found` | `3` |
| `denied` | `4` |
| `conflict` | `5` |
| `validation` | `6` |
| `drift` | `6` |
| `indeterminate` | `7` |

`indeterminate` is carried by a gate's own report today (`opum-context check` emits its
`check.report` on stdout and returns `7`, exactly as it returns `6`), not by a
thrown error envelope; the string is reserved in the taxonomy so a future
cannot-judge failure outside a gate (LCLI-548) uses the same spelling.

`validation` and `drift` both map to exit `6` but are distinguished in
`error_type` (and in the `check.report`/`validate.report` `data`) so an agent
can tell "my frontmatter is malformed" from "my managed block is stale".

An error envelope may carry the data it is about in `input`, so a caller never
has to parse the message to recover the structure. `opum-context query --across-refs`
uses that: an incomplete read is `drift` at exit `6` with the coverage object at
`input.coverage` — the nesting agreed with `quest` in the same cross-CLI pair
(QCLI-417), so one reader serves both — and the unreadable refs named in
`message`, and **nothing on stdout**: the partial answer is not emitted beside
the failure (LCLI-652).

### 5.4 Non-`--json` failures

In pretty and `--plain` modes a failure prints a human-readable diagnostic to
**stderr** and exits with the same semantic code. The structured envelope is a
`--json`-mode feature; the exit code is the contract that holds in all modes.

### 5.5 Amendment: exit `7`, `indeterminate` (2026-09-22)

Recorded as an amendment rather than folded silently into the tables above,
because adding a code is a contract change (§7.2). Exit `7` is the third leg of
a gate's verified / failed / cannot-judge trichotomy. It exists so that
"cannot judge" never collapses into a pass (`0`) or into a repairable failure
(`6`) whose automatic remedy could be destructive: before it, `opum-context check`
advised pruning a committed schema that a binary older than the tree merely did
not recognise, and an unattended hook repairing exit `6` deleted it. The
mechanism is specified in
[Committed-schema generator stamp](../specs/committed-schema-generator-stamp.md);
the rationale is in [ADR-0005](../adr/0005-cli-contract.md)'s 2026-09-22
amendment; the binding decision is opum-doc's
`docs/adr/require-generator-provenance-in-committed-lore-schemas-and-a-third-lore-check-outcome.md`,
and the 7-over-6 precedence is opum-agent's ruling OPAG-373. The
`opum-context help --json` manifest's `exitCodes` taxonomy carries it as
`indeterminate: 7` (nine keys). Callers that branch only on zero versus
non-zero need no change; callers that branch on `6` must not fold `7` into it.

### 5.6 Amendment: `opum-context agent context <unknown profile>` exits `0`, not `3` (2026-09-24)

Recorded as an amendment for the same reason as §5.5: it changes what an
existing invocation exits with, which §7.2 names a contract-level change and
§7.1 lists as "remapping an existing exit code". Before LCLI-575, `opum-context agent
context <name>` naming a profile with no `.opum/context/agents/<name>.toml` was
`not_found`, exit `3`. It now exits `0` with a degraded pack: the bundle-wide
query section only, `profileMissing: true` in `--json`, a `> Warning:` line in
the pack, and the same warning on stderr. Nothing else moves: `agent show` and
`agent project` on an unknown profile still exit `3`, and `agent context
--contract` still fails closed — a missing profile named by the binding yields
`OPUM_WORKFLOW_LORE_ABSENT`, while no binding at all (empty or absent
stdin) yields `OPUM_WORKFLOW_LORE_BINDING_ABSENT` (the split is LCLI-679,
documenting the two markers a bindingless or not-found call emits).

The binding decision is opum-doc's
`docs/adr/make-lore-agent-context-always-query-augmented.md` (ODOC-265, at
opum-doc `main` 9222079), decision 2: "When a profile is missing, the command
degrades to that query section plus a warning, instead of exiting 3."

**Settled: the remap bumps `schemaVersion` for `agent.context.export` to `2`.**
The ADR's decision 4 called the whole change additive and reversible; its
**Amendment 1** (ODOC-266, opum-doc `main` a8bb596) corrects that: the exit
`3` → `0` remap is contract-level under §7.2, the §7.1 bump rule applies, and
the bump is for the `agent.context` kind. `queryHits`, `queryHitsOmitted` and
`queryHitsSectionOmitted` stay additive and would not have bumped it on their
own. The bump is scoped to that one `kind` (§7.1): at the time every other
envelope stayed `schemaVersion` `1`, and `opum-context help --json` advertised the
override as `kindSchemaVersions: {"agent.context.export": 2}` (LCLI-680 has since
raised that value to `3` and put `agent.workflow.projection` at `2` — both
below). A caller pinned to `schemaVersion` `1` for `agent.context.export` should
read `profileMissing` where it treated exit `3` as "no such profile", then
accept `2`.

**LCLI-680 raises it again, to `3`.** The pack footer's `total`, `shown` and
`truncated` now count the **eligible deck** — the candidates that remain after
the zero-score exclusion of selection step 4 in opum-doc's task-context
contract — rather than the full declared deck. Their values therefore move for
identical inputs, which §7.1 counts (repurposing an existing field) as
requiring a bump. This is a second, independent bump on the same `kind`, not a
correction of LCLI-575's: the scope is `agent.context.export` alone here, and
the new `omitted-by-relevance` catalog reason stays additive. `opum-context help --json`
now advertises the `agent.context.export` entry at `3` — the
`agent.workflow.projection` bump below makes the map two keys, not this one
alone. A consumer pinned to `schemaVersion` `2` should read the footer as "of
the eligible candidates" before accepting `3`.

**LCLI-680 also bumps `agent.workflow.projection` to `2`.** The projection
embeds an evidence pack compiled by the *same* selection code, so `total`,
`shown`, `selectedCount`, `topScore` and `reason` move inside that embedded pack
for identical inputs — the same §7.1 meaning change as the context kind, in a
second `kind` that carries its own copy of the moved fields. opum-doc DEC-163
amendment (4) (opum-ai/opum-doc#750) ruled that the projection is a consumer
contract and **rejected** exempting it, so it is bumped rather than left at `1`.
`opum-context help --json` now advertises
`kindSchemaVersions: {"agent.context.export": 3, "agent.workflow.projection": 2}`.
This is the *envelope* version: the embedded pack stays hit-free, so it still
lists every input that can move a pinned `packDigest`.

The same amendment narrows where the query section appears: **only the plain
`opum-context agent context` pack carries it.** The opum-agent-workflow/v1 projection
(`agent project`, `agent context --contract`) stays hit-free, because its
`inputRevisions` lists only the profile's catalog sources while the section
ranks the whole bundle — so a hit would let a document `inputRevisions` never
names change a pinned `packDigest`. Every input that can move its `packDigest`
therefore remains listed; but it is **not** byte-identical to the pre-LCLI-575
pack — the same selection code applies LCLI-680's eligible-deck change inside it
(the reason for the bump to `2` above), where the query-hit narrowing alone
would have left it byte-equal. Extending hits to workflow packs is a separate,
undecided design question.

### 5.7 Amendment: a project's minimum version for writing (2026-12-26)

A write by a version older than the project's `[format] minimum` ends with exit
`6`, `error_type` `drift`, and `input` keys `reason` (`minimum_version`),
`file`, `minimum` and `version`. `minimum` is `null` when the setting can't be
read. This comes before the data-folder refusals (§5.2).

Add by hand to `.opum/context/config.toml` (the old folder's `config.toml` in a
project that has not moved):

```toml
[format]
minimum = "1.3.0"
```

- A full version, in semver order: `1.3.0-rc.1` is older than `1.3.0`, and build
  data after `+` is ignored.
- **Holds back 1.0.2 and later only, not 1.0.1 and 0.15.1.**
- Opum Context never writes it.
- Older versions refuse to write (`init`, `migrate` and `backlog adopt` too;
  `agents` and `cache clear` stay allowed). Reads and `--dry-run` work.
- A value that is not a full version stops writing. A `format` that is not a
  table is your own key.
- Warnings go to stderr. A failed `--json` run has its error object only; `check
  --json` with findings has none, so a warning stands alone.

When the file can't be read:

| The file | Writing | `query` and `read` |
|---|---|---|
| is missing | as usual | as usual |
| can't be opened (no rights, a folder of that name) | goes on, one warning | answer, one warning |
| can't be read as TOML, and shows a minimum | refused | answer, one warning |
| can't be read as TOML otherwise | goes on, one warning | answer, one warning |

A sign of a minimum: a `[format]` header outside multi-line texts (also without
its closing bracket), or
`format.minimum` or `format = {` before the first header. The header also counts
right after a `name =` without a value. Commands that need the settings, such as
`sync`, fail.

---

## 6. Color and `NO_COLOR`

- Color is emitted **only** in pretty mode, **only on a TTY**, and **only when
  the `NO_COLOR` environment variable is unset**. Setting `NO_COLOR` to any
  value (including empty) suppresses all ANSI sequences even on a TTY.
- `--plain` and `--json` are **always** ANSI-free regardless of `NO_COLOR`.
- Color is purely cosmetic and **never load-bearing**: no status, severity, or
  result is conveyed by color alone, so a non-color or piped consumer loses no
  information. For example, `opum-context agents --check` renders a protected bridge
  file as `out of date (protected; needs --force)` in pretty output and
  `out-of-date-protected` in `--plain`; its yellow color is redundant.

---

## 7. Versioning policy

### 7.1 The `--json` shape is additive-only

The `--json` envelope is a **public, additive-only versioned contract**:

- **Permitted without bumping `schemaVersion`:** adding new fields to `data`;
  adding new `kind` values; adding new `error_type` strings. Consumers MUST
  ignore unknown fields and tolerate unknown `kind`/`error_type` values.
- **Requires a `schemaVersion` bump (breaking):** renaming, removing, or
  repurposing an existing field; changing a field's type; changing the meaning
  of an existing `kind`; remapping an existing exit code or `error_type`.
- **A bump is scoped to the `kind` it breaks.** The envelope carries its own
  kind's version; a `kind` with no override carries the base version (`1`).
  The overrides are listed in the `opum-context help --json` manifest as
  `kindSchemaVersions`: `agent.context.export` at `3` (LCLI-575 set `2`;
  LCLI-680 raised it to `3`, §5.6) and `agent.workflow.projection` at `2`
  (LCLI-680, §5.6), so a consumer of every other `kind` is untouched by a break
  it never reads.

This lets downstream consumers pin a `schemaVersion` and rely on stability
while lore evolves payloads safely.

### 7.2 What else counts as a contract change

Beyond the JSON shape, the following are also contract-level (breaking) changes,
not cosmetic ones:

- Reassigning any **semantic exit code** in §5.1.
- Substantially reformatting **`--plain`** output (pipelines may parse it).
- Changing **stream discipline** (§4) — e.g. moving any diagnostic onto stdout.
- Changing **precedence** (§1.1) or **`NO_COLOR`** behavior (§6).

pretty-mode formatting is explicitly excluded — it may change at any release.

### 7.3 Discipline

These guarantees are only as good as their enforcement. Every command routes
output through the central mode resolver and maps failures to the correct
semantic code and `error_type`; ad-hoc `console.log`/`process.exit(1)` is
forbidden and enforced in review and tests. The `kind` registry,
`schemaVersion`, and exit-code mapping each carry their own tests and changelog
discipline.

---

## 8. Quick reference

| Concern | Rule |
|---|---|
| Mode precedence | `--json` > `--plain` > pretty; plain auto-selected on non-TTY |
| Success payload | `{ schemaVersion, kind, data, principal }` on stdout, exit `0` (`principal` reserved, always `null`; §2) |
| Failure (`--json`) | `{ error_type, message, hint, input }` on **stderr**, stdout empty, exit ≠ 0 (exception: §4.3) |
| Streams | stdout = data only; stderr = diagnostics only |
| Exit codes | 0 ok · 2 usage · 3 not-found · 4 denied · 5 conflict · 6 validation/drift · 7 indeterminate · (1 = uncaught bug) |
| Truncation | `total`/`shown`/`truncated`/`hint` in JSON; "showing N of M" line otherwise |
| Token counts | labeled estimate, `chars/4` heuristic, never exact |
| Color | pretty + TTY + `NO_COLOR` unset only; never load-bearing |
| Versioning | `--json` additive-only; existing fields/codes never repurposed without a `schemaVersion` bump, scoped per `kind` (`kindSchemaVersions`) |

---

## Related

- [ADR-0005: CLI contract](../adr/0005-cli-contract.md) — the decision and rationale.
- [ADR-0004: CLI-first, MCP deferred](../adr/0004-cli-first-skill-bridge-mcp-deferred.md)
- [CLI surface](cli-surface.md) — the command catalog and per-command `kind`/exit mappings.
- [Backlog CLI contract](backlog-cli-contract.md) — the inbound Backlog.md `--json` contract lore consumes.
- [Backlog JSON schema](backlog-json-schema.md) — the parsed Backlog envelope shapes.
- [OKF conformance](okf-conformance.md) — tolerance rules the JSON contract mirrors.
- [MCP tools (deferred)](mcp-tools.md) — the v2 transport that re-exposes these same core functions.
- [lore design](../specs/lore-design.md) — the overall design this contract serves.
