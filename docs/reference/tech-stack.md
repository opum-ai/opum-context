---
# yaml-language-server: $schema=../../.lore/schemas/reference.schema.json
type: Reference
title: Tech Stack
description: The libraries, runtime, and distribution model behind lore — with pinned versions, rationale, and the dependencies deliberately left out.
tags: [tech-stack, dependencies, runtime, distribution, build]
summary: Lore runs on pinned Bun and TypeScript; M6 schedules Commander and a derived LadybugDB index while vectors and local MCP remain excluded or held.
timestamp: 2026-06-21T00:00:00Z
---

# Tech Stack

This document is the authoritative inventory of lore's dependencies: what we use,
why, at what version, and — just as importantly — what we deliberately refuse to
depend on. It expands [the spec's §4 tech-stack table](../specs/lore-design.md)
and is the reference companion to
[architecture.md](architecture.md) (how the pieces fit), the
[dependency boundary audit](dependency-boundary-audit.md) (what should be
delegated or retained), and
[the runtime/build/distribution ADR](../adr/0001-runtime-build-distribution.md).

Guiding constraints, in priority order:

1. **Thin.** Every dependency must earn its place. We do not reimplement
   Backlog.md, Confluence, or the consumer renderers (MkDocs / Docusaurus /
   Obsidian).
2. **Deterministic core.** The `core/` layer has **no LLM dependency** and no
   network dependency. The same inputs always produce byte-identical outputs so
   agent loops and CI stay clean.
3. **Match Backlog.md.** Where a choice is otherwise a wash, we pick what
   Backlog.md uses (Bun, TypeScript) for a shared mental model and a parallel
   distribution story.
4. **Zero-config.** Defaults work in a fresh repo. No required config file, no
   required services.

---

## 1. Runtime — Bun (pinned)

| | |
|---|---|
| **Package** | [Bun](https://bun.sh) |
| **Pinned version** | declared in `package.json` `packageManager` (with `engines.node` as the Node floor for the launcher) **and** in a repo-root `.bun-version` / `bunfig.toml`; CI installs that exact toolchain |
| **Role** | JS/TS runtime, package manager, test runner, and — critically — the single-file compiler (`bun build --compile`) |

**Rationale.** Backlog.md is a Bun project; matching it gives us a shared mental
model and the same single-binary distribution path. Bun's fast cold start
matters because lore is invoked per-command by agents and CI, not kept resident.
Bun also gives us, in one toolchain and with **no extra dependency**, several
things we would otherwise pull libraries for:

- **`Bun.spawn` / `Bun.spawnSync`** — the subprocess primitive the Backlog.md
  adapter uses to shell out to the `backlog` binary. See
  [backlog-cli-contract.md](backlog-cli-contract.md).
- **Native TOML parsing** — `Bun.TOML.parse` parses the text read from
  `.lore/config.toml`, so configuration needs **no TOML library**
  (see §10).
- **`Bun.file` / fast FS** — bundle walking and reads.
- **`bun test`** — the test runner; no separate Jest/Vitest dependency.

**Why pin.** `bun build --compile` embeds a specific Bun runtime into the
produced binary, and the `--json` contract and managed-block surgery must behave
identically across every developer, CI runner, and shipped artifact. An unpinned
runtime is an undeclared dependency. The pin is enforced in CI before any build.

**Compile targets.** We build with `bun build --compile --target=…` using the
**baseline** x64 variants (e.g. `bun-linux-x64-baseline`,
`bun-windows-x64-baseline`) so the binaries run on older/virtualized CPUs that
lack newer SIMD extensions, plus the arm64 targets (macOS/Linux/Windows). Details and the
full target matrix live in
[ADR 0001](../adr/0001-runtime-build-distribution.md).

**Compile-time caveat: `--outfile` must land on the same filesystem as the
source tree (LCLI-14).** `bun build --compile` writes the binary via a
temp-file-then-rename step; when the temp file and the final `--outfile` path
sit on **different mounted filesystems** (e.g. compiling a checkout on one
volume to an `--outfile` on another), the rename hits `EXDEV`
(cross-device link) and Bun has been observed to swallow that failure —
producing a **0-byte binary with exit code `0`** and no error output at all,
on either stream. This is silent and easy to miss: `--version`/`--help`
against the broken binary also exit `0` with empty stdout, so an exit-code-only
smoke check would pass on a completely non-functional artifact. Verified by
reproduction: compiling this repo's checkout with `--outfile` on the same
volume produces a working, correctly-sized binary every time; targeting a
different mounted volume reproduces the empty-file failure reliably. **Fix:**
always compile to an `--outfile` on the same filesystem as the checkout (a
subdirectory of the repo, or the CI runner's single default filesystem — both
of which the `compile smoke` CI job already does, which is why it doesn't hit
this), and assert the produced binary is non-empty **and** actually runs
(`--version` prints something, not just exit `0`) rather than trusting the
exit code alone — exactly the two checks the `compile smoke` job in `ci.yml`
already makes. [`DEVELOPMENT.md`](../../DEVELOPMENT.md#local-environment-working-copies-on-an-external-volume)
already documented this failure mode from the "cloned onto an external volume"
angle; LCLI-14 confirmed the precise trigger is **crossing any filesystem
boundary** (not that volume specifically) and tightened both notes to match.

**Native-module surface.** Lore's source graph includes exact-pinned
`@ladybugdb/core@0.19.0`, but it is a build dependency rather than a published
launcher dependency. Bun's committed patch replaces LadybugDB's computed
`process.dlopen` path with a statically analyzable
`require("./lbugjs.node")`; this embeds the qualified matching-host addon into
macOS/Linux executables and prevents a relocated binary from retaining the
build checkout's absolute `node_modules` path. Windows builds externalize the
unreachable package import and select the reference backend before native
loading. The remaining source libraries are pure JS/TS and are likewise
build-only. Consequently a global npm install receives only the plain Node
launcher and matching script-free platform package, with no lifecycle script
to approve.

---

## 2. Language — TypeScript

| | |
|---|---|
| **Package** | `typescript` |
| **Role** | All of `src/`; types are the contract surface |
| **Notes** | Run directly by Bun (no separate `tsc` transpile step needed at runtime); `tsc --noEmit` is used in CI for type-checking only |

**Rationale.** Same language as Backlog.md. More importantly, lore's value is in
*contracts* — the [Backlog.md `--json` envelope](backlog-json-schema.md), the
[lore `--json` output envelope](cli-contract.md), the per-type frontmatter
schemas — and TypeScript lets those contracts be expressed as types that are
mechanically checked. Bun executes `.ts` directly, so TypeScript is a
build-/dev-time concern, not a runtime one.

---

## 3. CLI framework — Commander

| | |
|---|---|
| **Package** | `commander` |
| **Version** | **exact `15.0.0`** |
| **License** | MIT |
| **Role** | Argument parsing, subcommand dispatch, help text, the entrypoint in `src/cli.ts` |

**Current state and rationale.** Commander is the shipping parser and router.
The command count and the number of value-bearing/repeatable options justify a
declarative parser before indexed retrieval adds more command wiring. The
existing capability manifest is the declaration source for command names,
positional signatures, global and command flags, aliases, and generated Lore
help; a handler registry binds that surface to thin command adapters.

Commander owns token parsing and subcommand selection; it does not own Lore's
process lifecycle or machine contract. Each invocation creates a local
Commander graph, uses `exitOverride()`, and suppresses Commander output.
Failures are translated to `LoreError` and rendered through Lore's injected
writers and centralized error/output seams. The entrypoint preserves:

- **Output-mode precedence** `--json > --plain > pretty`, with `--plain` forced
  automatically when stdout is non-TTY. Defined in [cli-contract.md](cli-contract.md).
- **Semantic exit codes** (`0` ok, `2` usage, `3` not-found, `4` denied,
  `5` conflict/exists, `6` validation-or-drift, `7` indeterminate), mapped centrally in `errors.ts`
  so no command hand-rolls its own `process.exit`.
- **`NO_COLOR`** honoring and TTY detection for color.

---

## 4. Frontmatter — Lore boundary plus js-yaml

| | |
|---|---|
| **Package** | `js-yaml` (`5.2.2`, exact-pinned) |
| **Role** | Parse and emit YAML inside Lore-owned frontmatter fence and body splitting |

**Rationale.** `src/core/concept.ts` is the single frontmatter boundary. Lore
locates and validates the opening and closing `---` fences, separates the
Markdown body, normalizes accepted BOM and line-ending forms, parses YAML with
`js-yaml` under `JSON_SCHEMA`, validates known shapes with Zod (§7), and emits
the fence directly with a frozen dump configuration. Keeping the split and
serializer policy in one boundary preserves Lore-specific malformed-fence
diagnostics, alias limits, unknown-key handling, canonical order, and the
serialize-parse fixpoint.

`gray-matter` is not a current dependency. It was removed during dependency
security maintenance, and direct `js-yaml` ownership now makes the YAML version
and stability configuration explicit. Historical ADR text records the original
choice; the current implementation amendment is in
[ADR-0011](../adr/0011-frontmatter-serialization-stability.md).

**Quote-safety note.** YAML parsing alone cannot prove lossless author intent. lore's
[`validate`](cli-surface.md) adds a frontmatter **quote-safety** check on top
(catching values that YAML would silently coerce or that break on re-serialize)
because "parses today" is not the same as "round-trips losslessly." See
[okf-conformance.md](okf-conformance.md).

A possible maintained `yaml` plus mdast-frontmatter substitution remains an
investigation, not an approved migration. Its compatibility gate is recorded in
the [dependency boundary audit](dependency-boundary-audit.md).

---

## 5. Markdown AST — mdast-util-from-markdown (parse-only)

| | |
|---|---|
| **Packages** | `mdast-util-from-markdown` and the `@types/mdast` types; for `lore read`'s pretty rendering only, `mdast-util-gfm` + `micromark-extension-gfm` (GFM tables, task lists, strikethrough; LCLI-615) |
| **Role** | A real markdown AST for **locating** managed blocks and links; writes are string-splice, never AST re-serialization |

**Rationale.** Several lore operations are *surgical edits to existing prose* and
must not disturb the author's content. A real AST — not regex over text — is what
makes *locating* the right span safe and idempotent:

- **Managed blocks.** The `<!-- lore:tasks:begin -->` / `:end` region inside a
  Story is regenerated from live Backlog.md data. AST-level location of the HTML
  comment pair guarantees we replace exactly that region and that unchanged input
  yields byte-identical output (clean diffs, safe agent loops).
- **Link discovery for the graph.** [`lore graph`](cli-surface.md) and
  [`lore pack`](cli-surface.md) walk link nodes to build the cross-link graph.
- **Link rewriting.** [`lore rename`](cli-surface.md) and `lore supersede` rewrite
  every inbound link across the bundle; [`lore replace`](cli-surface.md) does
  find/replace while **skipping lore-managed regions** — both need to operate on
  link/text nodes, not raw bytes.

**Parse-only, deliberately.** lore ships **only** the parser
(`mdast-util-from-markdown`, plus the GFM parse extensions `lore read` uses to
render for a terminal, LCLI-615) — not the full `unified`/`remark` pipeline and not
`remark-stringify`/`mdast-util-to-markdown`. Every write is **parse-to-locate,
then string-splice** the original bytes at the located offsets, never
"re-serialize the whole AST." This is a load-bearing choice, not an oversight:
a stringify round-trip risks reflowing or reformatting the author's untouched
prose (width-wrapping, list-marker normalization, escaping differences), which
would break the "unchanged input → byte-identical output" guarantee managed
blocks and link rewrites depend on. See
[ADR-0008](../adr/0008-managed-block-remark-ast.md) (the LCLI-22 amendment
records this shift from an originally-planned `unified().use(remarkParse)`
pipeline to the leaner parser-only shape) and
[ADR-0011](../adr/0011-frontmatter-serialization-stability.md) for the
frontmatter side of the same byte-stability discipline.

The link conventions these tools produce and preserve are specified in
[portable-markdown.md](portable-markdown.md): relative, URL-encoded, `.md`-suffixed,
no leading slash.

---

## 6. Internal link & anchor validation — Lore policy over parsed mdast

| | |
|---|---|
| **Package** | Exact-pinned `github-slugger` `2.0.0` for heading slugs and per-document duplicate state; no `remark-validate-links` dependency |
| **Role** | Validate internal cross-links and heading-anchor targets across the whole bundle for [`lore check`](cli-surface.md) |

**Rationale.** [`lore check`](cli-surface.md) must verify that every internal
link resolves and every `#anchor` matches a real heading, across the whole bundle
in one pass. `core/bundle.ts`'s `walkMdast`/`extractLinkTargets` locate every
link and heading node, and `core/check.ts` cross-references them against the
loaded bundle. Exact-pinned `github-slugger` owns only GitHub-compatible
lowercasing, Unicode/punctuation filtering, space conversion, and duplicate
suffix state; a fresh slugger is created for each document. Lore retains the
mdast text rule (`text` and `inlineCode`, excluding image alt text), target
resolution, finding model, output, and link policy. This avoids the
`remark-validate-links` plugin and the full `unified`/`remark` pipeline §5
deliberately does not ship. No external binary, no network,
internal-by-default. External liveness checking is **opt-in** via `--external`
and is the only mode that touches the network.

This is a deliberate choice over a Rust link checker (e.g. **lychee**): see §10
and [validation & coherence (ADR-0007)](../adr/0007-validation-and-coherence.md).
The cross-document traversal, link policy, and finding model remain Lore-owned.
`LCLI-287` delegates only GitHub-compatible slug and duplicate-anchor state; it
does not adopt a remark pipeline or move link policy into a package. This
focused boundary removes generic Unicode/slug drift while keeping the
deterministic in-process checker.

Keeping the rest in-process over an AST Lore already builds avoids both a Rust
toolchain/native binary and an extra remark-ecosystem dependency.

---

## 7. Validation & schema — Zod (v4)

| | |
|---|---|
| **Package** | `zod` (**v4**) |
| **Role** | Runtime validation compiled from the declarative profile, JSON Schema generation, parsed config shape validation, and reusable boundary validation |

**Rationale.** `.lore/profile.toml` is the source of truth for the type
vocabulary and field grammar. Lore compiles that profile into Zod validators and
derives editor JSON Schemas from the same validators. Zod is therefore the one
runtime shape mechanism, while the profile remains the declarative authority.

- **Strict for known types, lenient for unknown.** Known types
  (`Reference`/`Spec`/`ADR`/`Runbook`/`Epic`/`Story`) get strict per-type schemas
  with required fields and sections. Unknown types get a lenient `type`-only
  schema — this is OKF's tolerance rule (consumers must tolerate unknown
  types/keys), and lore honors it by passing user-defined types and custom
  frontmatter through untouched (warn, never error). The full tiering is in
  [okf-conformance.md](okf-conformance.md).
- **JSON Schema generation.** Zod v4 ships **`z.toJSONSchema()`**, which emits a
  Draft-7 JSON Schema directly from each schema (no `zod-to-json-schema` third-party
  dependency required, unlike Zod v3). lore writes those schemas under
  `.lore/schemas/` and injects a
  `# yaml-language-server: $schema=…` modeline at the top of scaffolded concept
  files so editors (VS Code + the YAML extension, etc.) give frontmatter
  autocomplete and inline validation. See §11.
- **Dates as ISO strings.** `timestamp` and any date field are ISO-8601 strings,
  validated as such — not `Date` objects — so they serialize deterministically.

Why v4 specifically: native `z.toJSONSchema()` removes a dependency and keeps
the schema and emitted JSON Schema in lockstep. The same exact-pinned 4.4.3
dependency now validates the generic parsed-TOML tables, booleans, enums,
string map, and page-id input type. Loose object schemas preserve additive
unknown-key tolerance. Lore still owns defaults and snake-case projection,
recursive secret detection, environment overlay, reserved map keys, page-id
value/precision rules, failure precedence, and credential-safe error mapping.
The schema-to-output story is detailed in [cli-contract.md](cli-contract.md).

---

## 8. Config format — TOML via Bun (no library)

| | |
|---|---|
| **Format** | TOML (`.lore/config.toml`) |
| **Parser** | `Bun.TOML.parse` over the explicitly read configuration text |
| **Shape validator** | Exact-pinned Zod 4.4.3 (§7) |

**Rationale.** lore reads a small config file (`.lore/config.toml`) and Bun parses
TOML from explicitly read text via `Bun.TOML.parse`; no parser package is
added. The already-shipping Zod boundary validates the parsed generic shape.
TOML is human-friendly, comment-friendly, and matches the ecosystem's
expectation for tool config. Secrets (e.g. the deferred Confluence token) are
read from environment variables, never the file, and secret scanning remains
outside the generic schema.

Agent profiles reuse this exact boundary for `.lore/agents/*.toml`: Bun parses
the file and Zod validates its strict profile shape. The feature adds no TOML
parser, agent SDK, tokenizer, embedding, or model dependency.

---

## M6: LadybugDB — `@ladybugdb/core`

| | |
|---|---|
| **Package** | Exact-pinned `@ladybugdb/core@0.19.0` |
| **Status** | **Shipping dependency; deterministic projection lifecycle and indexed command routing complete.** |
| **Runtime/storage** | Ladybug `0.19.0` / storage version `43` under pinned Bun 1.3.14 |
| **Role** | Rebuildable persistent local property-graph and lexical projection for `graph`, `query`, and `context` |

**Rationale.** Repeated retrieval, future interactive exploration, and larger
bundles need a persistent index with measurable warm-query and scale behavior.
LadybugDB is derived local state built only from deterministic export schema
`1.0`; Git-tracked OKF and Backlog records remain authoritative. The completed
`LCLI-283.1.2` lifecycle provides lossless content-addressed source snapshots,
transactional isolated builds, immutable publication, read-only verification,
and safe rebuild/recovery. `LCLI-283.1.3` routes the three read commands through
that projection while the retained in-memory path passes the same deterministic
conformance fixtures and remains the fallback.

`LCLI-283.1.5` compared stable 0.18.3 and 0.19.0 with the former 0.18.2
baseline, then selected 0.19.0. The storage-43 runtime can read a storage-42
database, but Lore includes package and storage versions in its fingerprint and
therefore replaces the derived generation instead of migrating it in place.

The native addon is lazy-loaded. Windows selects the reference path before the
loader: the published x64 addon was unsafe under the former Bun 1.2.23 pin, and
LadybugDB 0.19.0 publishes no Windows ARM64 addon. Both Windows x64 and ARM64
package qualifications therefore prove `reference-fallback-only`; Darwin and
Linux retain the native index. No embeddings, vector retrieval, inferred edges, raw public
Cypher, or hidden user-global database are introduced. Native packaging,
memory, disk, benchmark, and scale thresholds remain M6 release gates. See
[ADR-0018](../adr/0018-persistent-local-graph-projection-with-ladybugdb.md) and
the [local graph roadmap](../specs/local-graph-platform-roadmap.md).

---

## 9. MCP SDK — @modelcontextprotocol/sdk (ON HOLD)

| | |
|---|---|
| **Package** | `@modelcontextprotocol/sdk` |
| **Status** | **On hold and unscheduled.** Not shipped. |
| **Role (when built)** | A stdio MCP transport exposing the *same* `core/` functions the CLI calls |

**Rationale.** The **CLI is primary** for both humans and Claude Code. The MCP
server is a secondary, on-hold *transport* over the identical core functions —
it adds no new behavior, only a different call path. The SDK is **not a runtime
dependency** and enters the dependency set only after an explicit roadmap
reactivation following M6–M8. The intended tool/resource surface is documented now (so
the core API is designed transport-agnostic) in
[mcp-tools.md](mcp-tools.md). Until then, the agent bridge is the generated
`.claude/skills/lore/SKILL.md`, a small CLAUDE.md nudge, and `lore instructions`
— no SDK required. See [agent-onboarding.md](../runbooks/agent-onboarding.md).

---

## 10. Deliberately NOT dependencies

These omissions are design decisions, not gaps. Each removes weight, attack
surface, or a determinism/portability hazard.

| Not used | What we'd "gain" | Why we refuse it |
|---|---|---|
| **Embedding/vector retrieval, RAG, or chunk-store dependency** | semantic retrieval | Lore retains deterministic lexical ranking and authored graph expansion. M6 adds a LadybugDB property-graph and lexical index, not embeddings or a vector index; no model loads or network calls enter retrieval, and indexed output must conform to the reference implementation. Agent profiles reuse the mdast parser to partition selected Markdown at heading and top-level block boundaries in memory; they add no overlap chunk store, embedding model, or ranking service. |
| **Rust link checker at runtime** (e.g. **lychee**) | fast external link checks | We use a pure-JS, hand-rolled validator (§6) on the AST we already have — no `remark-validate-links` dependency either. No Rust toolchain, no native binary to ship per platform, no subprocess. External liveness stays opt-in (`--external`). See [ADR-0007](../adr/0007-validation-and-coherence.md). |
| **A TOML parsing library** (`@iarna/toml`, `smol-toml`, etc.) | TOML parsing | Bun parses TOML natively (§8). Adding a library would duplicate a runtime capability. |
| **An LLM / model SDK in `core/`** | "smart" summaries, ranking, link suggestions | The **core is deterministic by mandate**. No network, no model, no nondeterminism. The `summary` field is author-written; the chars/4 token figure is an explicitly *labeled estimate*, not a model call. Any future LLM use lives outside `core/` and is never on the validate/check/sync path. |
| **A separate test runner / bundler / transpiler** (Jest, Vitest, esbuild, webpack, tsup) | tests, build | Bun provides `bun test` and `bun build --compile`. `tsc` is used for type-checking only. |
| **A second YAML/frontmatter abstraction** | convenience fence splitting or comment-preserving syntax trees | Exact-pinned `js-yaml` plus the Lore-owned boundary (§4) is the shipping implementation. A `yaml`/mdast-frontmatter alternative must first pass the investigation gate; quote-safety and byte stability remain Lore policy. |
| **A Confluence SDK** | publish to Confluence | The (deferred) Confluence adapter uses plain `fetch` against the REST API in an isolated module with **zero core dependency**. |
| **An interactive prompt library** (Inquirer, prompts) | richer wizards | Commands remain non-interactive by default. The opt-in TTY-gated `lore init` wizard uses a small `readline/promises` adapter; add a package only if the interaction surface grows enough to justify its dependency and compiled-binary cost. |

---

## 11. Editor experience — JSON Schema + yaml-language-server modeline

This is not a runtime dependency; it is how authoring feels in an editor, and it
falls out of the Zod-as-source-of-truth decision (§7) for free.

1. Each Zod per-type schema is exported to a Draft-7 JSON Schema via
   `z.toJSONSchema()` and written under `.lore/schemas/<type>.schema.json`.
2. `lore new` (and the templates under `.lore/templates/<type>.md`) inject a
   modeline as the first line *inside* the frontmatter fence, because lore reads
   a file as a concept only when `---` is at byte 0 (ADR-0006, amended LCLI-603).
   Commands that rewrite a document keep it (LCLI-601):

   ```
   ---
   # yaml-language-server: $schema=../../.lore/schemas/story.schema.json
   type: Story
   ---
   ```

3. The [YAML Language Server](https://github.com/redhat-developer/yaml-language-server)
   (bundled with the VS Code YAML extension and available in other editors) reads
   that modeline and provides **frontmatter autocomplete, hover docs, and inline
   validation** against the exact same schema lore validates with on the CLI.

The result: the editor and `lore validate` agree by construction, because both
derive from the one Zod definition. Producer-defined types and custom keys still
pass through (OKF tolerance), so the modeline aids known types without
constraining authors.

---

## 12. Distribution

lore ships as a **dual-artifact** npm package; the mechanism and rationale are
specified in [ADR 0001](../adr/0001-runtime-build-distribution.md) and summarized
here.

| | |
|---|---|
| **npm package** | `@opum-ai/lore` |
| **`bin`** | `lore` |
| **License** | MIT — Opum AI, 2026 |
| **Repo** | `github.com/opum-ai/lore-cli` (public; branches `main` + `dev`, `dev` default) |

**Build.** `bun build --compile` produces a self-contained native binary per
platform (baseline x64 + arm64 targets — see §1).

**Dual-artifact npm layout.**

- A small **Node `.cjs` launcher** is the package's `bin` entry. It runs under
  plain Node (so `npx @opum-ai/lore` works without Bun installed) and
  execs the correct platform binary.
- **Per-platform binaries** are published as **`optionalDependencies`**. npm
  installs only the one matching the host's OS/arch; the launcher locates and
  execs it.

This mirrors Backlog.md's own distribution shape and lets the same codebase be
consumed three ways: `npx`/`bunx` for ad-hoc use, an installed `lore` binary for
day-to-day, and a pinned binary release for CI.

**Status (LCLI-9/LCLI-297).** The build/package mechanics — the per-platform
compile matrix, `bin/lore.cjs`, six `npm/<platform>/` package templates, and a
`workflow_dispatch`-only pipeline (`.github/workflows/release.yml`) that
proves the `npx` resolution chain end-to-end — are implemented. Release
`0.1.0` qualified and published the original five-platform matrix; Windows
ARM64 was added afterward and must receive matching-host qualification in the
next release run. The `npm publish` step is gated on an explicit `publish:
true` input, with job-scoped `id-token: write` and OIDC trusted publishing; it
requires npm Trusted Publisher configuration for every package before it can
succeed — see
[release-publishing.md](../runbooks/release-publishing.md).

**The Backlog executable boundary.** lore requires a `--json`-capable
Backlog.md and invokes the user-installed `backlog` executable on `PATH`; it
does not declare a package or git dependency on Backlog.md. PR #790 is merged
upstream, and development/E2E currently compile `MrLesk/Backlog.md` at that
merge commit while lore waits for a containing release tag. The capability
probe enforces the executable contract. The historical fork work and upstream
adoption are described in
[backlog-json-patch.md](../runbooks/backlog-json-patch.md) and
[ADR 0002 on the Backlog.md integration](../adr/0002-backlog-integration-json-only.md).

---

## 13. Dependency summary

| Concern | Dependency | Version pin | v1? |
|---|---|---|---|
| Runtime / build / spawn / TOML / test | Bun | **pinned** (`.bun-version`) | yes |
| Language | TypeScript | dev-/typecheck-only | yes |
| CLI parsing | Commander (§3); Lore owns lifecycle, errors, and output | exact `15.0.0` | yes |
| Frontmatter parse/serialize | Lore fence boundary + `js-yaml` | exact `5.2.2` | yes |
| Markdown AST surgery & links | `mdast-util-from-markdown` (mdast), parse-only | exact `2.0.3` | yes |
| Terminal markdown rendering (`lore read`, pretty only) | `mdast-util-gfm` + `micromark-extension-gfm` over the same parser; Lore-owned mdast-to-ANSI renderer (`LCLI-615`) | exact `3.1.0` / `3.0.0` | yes |
| Internal link validation | Lore-owned over parsed mdast; slug and per-document duplicate primitive via `github-slugger` (`LCLI-287`) | exact `2.0.0` | yes |
| Terminal display width | `string-width`; Lore retains field sanitization, padding, and row/output policy (`LCLI-285`) | exact `8.2.2` | yes |
| SSRF address parsing and CIDR match | `ipaddr.js`; Lore retains explicit block policy, DNS, redirect, timeout, fail-closed, and error behavior (`LCLI-286`) | exact `2.4.0` | yes |
| Schema + JSON Schema emit | Zod **v4** | exact `4.4.3` | yes |
| Config parse and shape | Bun native TOML parsing + Zod generic shape; Lore retains security, defaults/projection, page-id precision, and error policy (`LCLI-288`) | pinned Bun + exact Zod `4.4.3` | yes |
| Local graph and lexical projection | `@ladybugdb/core` | `0.19.0` | **shipping M6 dependency; indexed routing complete** |
| MCP transport | @modelcontextprotocol/sdk | — | **on hold** |
| Confluence publish | *(plain `fetch`)* | — | **on hold** |

For how these dependencies are wired together at runtime, see
[architecture.md](architecture.md). For the build/distribution decision in full,
see [ADR 0001](../adr/0001-runtime-build-distribution.md).
