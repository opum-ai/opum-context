---
# yaml-language-server: $schema=../../.lore/schemas/reference.schema.json
type: Reference
title: OKF conformance
description: How lore consumes and produces OKF 0.2 and 0.1, separates the OKF conformance floor from stricter Lore gates, and classifies every 0.2 field family.
tags: [okf, conformance, frontmatter, links, producer-profile, validation]
summary: Maps OKF 0.2 and 0.1 conformance to Lore's validation tiers, producer profile, and stricter documentation-coherence gates.
timestamp: 2026-06-21T00:00:00Z
---

# OKF conformance

Lore consumes and produces [Google Open Knowledge Format (OKF)](https://github.com/GoogleCloudPlatform/knowledge-catalog/tree/main/okf)
bundles under `docs/`. The bundle remains `cat`-readable, GitHub-renderable,
and usable by an OKF consumer without Lore installed.

This page distinguishes three contracts that must not be conflated:

1. the permissive OKF conformance floor;
2. Lore's stricter producer-profile validation; and
3. Lore's repository-specific coherence and portability gates.

An exit `6` from a Lore-specific gate does not, by itself, mean the input is
non-conformant OKF.

## Version negotiation

The built-in producer profile targets **OKF 0.2**. A new bundle created by
`lore init` therefore carries `okf_version: "0.2"` on its root `index.md`.
A custom profile may target `0.1` or `0.2`; any other producer target fails
because Lore cannot promise emission semantics it does not implement.

Consumption is negotiated independently:

- a declared `0.1` or `0.2` bundle uses that version's semantics;
- a missing declaration is classified as `legacy-missing` and uses `0.1`
  semantics without rewriting the bundle;
- a present non-string or empty declaration is malformed;
- an unknown future string is retained and consumed best-effort with current
  `0.2` semantics plus a warning, following OKF 0.2 §12.

Reads, validation, checks, and ordinary writes never migrate `0.1` content as
a side effect. This repository's own `docs/index.md` is still explicitly
`0.1`, so the current checked-in bundle continues to use the legacy position
until an explicit migration is requested.

Whether a bundle is consumed as 0.1 or 0.2, an omitted mapping value (`key:` with no value) reads
as `null`, and every valid YAML list layout is accepted (indented, unindented, or with a comment or
blank line before the items).

## The two conformance floors

OKF 0.2 defines conformance in **§11**. A bundle is conformant when every
non-reserved Markdown file has parseable YAML frontmatter with a non-empty
`type`, and each reserved `index.md` or `log.md` follows its reserved structure
when present. The other constraints are soft guidance for consumers.

In particular, §11 says a consumer must not reject a bundle because of:

- missing optional frontmatter fields;
- an unknown `type`;
- unknown additional frontmatter keys;
- broken cross-links; or
- missing `index.md` files.

OKF 0.1 expresses the same permissive posture in **§9**. Its floor is also
parseable frontmatter plus a non-empty `type`, with unknown types, extension
keys, and dangling links tolerated. The principal section-number mappings used
by Lore are:

| Concern | OKF 0.1 | OKF 0.2 |
|---|---:|---:|
| Concept frontmatter | §3 | §4 |
| Cross-links and paths | §5 | §6 |
| Index files | §7 | §8 |
| Log files | §8 | §9 |
| Conformance | §9 | §11 |
| Version declaration and negotiation | §4 | §12 |

## Lore's validation tiers

[`lore validate`](./cli-surface.md) is a tiered producer validator. It reports
the OKF floor and Lore's own profile policy in one command, but keeps their
meaning distinct:

| Tier | Finding | Default effect | Contract owner |
|---|---|---|---|
| 1 | Unparseable frontmatter or missing/empty `type` | Error, exit `6` | OKF 0.2 §11 / 0.1 §9 |
| 2 | A known Lore-profile type has malformed fields or lacks required body sections | Error, exit `6` | Lore producer profile |
| 3 | Unknown `type`, extra key on a known type, missing/long `summary`, or a legacy field | Warning; exit `0` unless `--strict`, or unless the finding is an unknown `type` and the profile sets `strict_types` | Lore advisory layered inside OKF tolerance |
| Cross-cutting | Quote-safety or stale computed `resource` | Error or warning by rule | Lore portability/profile policy |

Tier 2 does not narrow what a general OKF consumer must accept. It states what
Lore is willing to emit or certify as one of its known profile types. Unknown
types retain the OKF `type`-only floor, and unknown keys remain preserved.

`--strict` promotes warnings for repository policy. That promotion is a Lore CI
choice, not a retroactive claim that OKF rejects the document.

`.lore/profile.toml`'s `[profile] strict_types = true` (LCLI-538) is the same kind of Lore CI
choice, scoped narrower and applied unconditionally: it promotes *only* the unknown-`type` Tier-3
finding, on every `lore new`/`lore check`/`lore validate` run, whether or not `--strict` is also
passed — the two compose rather than one subsuming the other. Off by default. Like `--strict`, it
is a repository's own stricter-than-OKF policy, never a claim that OKF itself rejects an unknown
`type` — see [ADR-0007's amendment](../adr/0007-validation-and-coherence.md).

## OKF 0.2 field-family audit

The runtime validator and editor schemas share the same field definitions.
Every 0.2 family has an explicit classification; none falls through to the
generic unknown-key warning merely because an active custom profile omitted it.

| Field or family | Lore classification when present | Additional `lore check` behavior |
|---|---|---|
| `type` | OKF-floor error when missing, empty, or non-string | Unknown values are advisory, never a default error |
| `title`, `description`, `resource`, `tags` | Optional common fields; profile shape applies when declared | `resource` may receive a Lore resource-drift warning |
| `generated.by`, `generated.at` | Recognized 0.2 family; malformed actor/time is a Lore producer-profile error | None |
| `sources[]`, shared or per-source `usage_window` | Recognized 0.2 provenance family; malformed nested values are Lore producer-profile errors | Missing internal `.md` targets produce warning-tier `broken-source`; URLs and scope descriptions are not graph edges |
| `verified` | Recognized as one event or a list; malformed actors/times are Lore producer-profile errors | None; Lore does not authenticate the actor |
| `status` | Recognized lifecycle value: `draft`, `stable`, or `deprecated` | None; absence means stable under OKF |
| `stale_after` | Recognized absolute date; malformed values are a Lore producer-profile error | Elapsed dates produce warning-tier `stale-after`, evaluated from `check --as-of YYYY-MM-DD` or HEAD's commit date, never the machine clock |
| `runtime`, `parameters`, `computation`, `executor`, `attester` | Recognized for a known `Attested Computation`; `runtime` is required by the Lore profile and malformed contracts are errors | A missing local `computation` asset produces warning-tier `broken-computation`; Lore never opens or executes it |
| `lore_task_status` | Recognized Lore extension for linked-task progress under 0.2 | Status drift and `index.md` drift are Lore coherence errors; `lore:tasks` block drift is a warning that gates only under `--strict` (DEC-282 item 3) |
| legacy `timestamp` | Preserved with an advisory under 0.2 | Never converted implicitly |

Unknown nested producer extensions are preserved by the loose object schemas.
Under `0.1`, the new 0.2 families retain their prior extension treatment and do
not acquire 0.2 graph or lifecycle semantics.

## Provenance, trust, lifecycle, and computation behavior

### Generated provenance

Under 0.2, `lore new` and `lore init` emit `generated.by` as
`lore/<package-version>` and `generated.at` as an ISO-8601 string, following the
actor convention in §7. Under 0.1, Lore continues to emit and accept the legacy
`timestamp` field. No ordinary read or write converts between them.

### Sources

Under 0.2, every `sources` entry requires a non-empty `resource` and may carry
`id`, `title`, `author`, `usage_count`, `last_modified`, and a per-entry
`usage_window`. A sibling `usage_window` supplies the shared window. A source
that resolves to a concept becomes a provenance edge; external URLs and
free-form scope descriptions do not. Existing body-level `# Citations` sections
are preserved.

### Trust, lifecycle, and task progress

OKF lifecycle and Lore delivery progress are separate:

| Concern | OKF 0.1 | OKF 0.2 |
|---|---|---|
| Knowledge lifecycle | `status`: `draft`, `stable`, or `deprecated` on ADRs | `status`: `draft`, `stable`, or `deprecated`; absent means stable |
| Linked-task progress | `status`: `todo`, `in-progress`, or `done` | `lore_task_status`: `todo`, `in-progress`, or `done` |
| Superseded concept | `status: deprecated`, else `superseded_status`, plus `superseded_by` | same |

`verified` accepts one event or a list. Lore validates the actor convention and
time but does not authenticate identity or certify that review occurred.
`stale_after` is advisory freshness state: `lore check` warns on or after that
date without changing lifecycle or task progress. The comparison uses one
pinned date for the entire run: `--as-of YYYY-MM-DD` when supplied, otherwise
HEAD's recorded committer calendar date. `check` never reads the machine clock;
an unborn HEAD requires an explicit pin only when a date-sensitive rule is
present. `validate` checks the field's calendar-date shape but does not evaluate
whether it has elapsed. See
[ADR-0019](../adr/0019-separate-okf-lifecycle-from-lore-task-progress.md).

### Typed relationships and claim state

Lore reserves a further family on every type, described in full by
[ADR-0021](../adr/0021-typed-authored-relationships-and-claim-state.md). These are
Lore producer extensions, not OKF fields: an OKF consumer that ignores them
loses precision and never loses conformance.

| Field | Shape | Meaning |
|---|---|---|
| `relations` | list of mappings, each `kind` + `target` with optional `statement`/`version` | A typed authored relationship to another concept |
| `claim_outcome` | `open`, `supported`, `refuted`, `withdrawn` | What this document's claim currently amounts to |
| `claim_evidence_level` | `none`, `assertion`, `argument`, `empirical`, `checked` (weakest to strongest) | How strongly the claim is evidenced |
| `claim_version` | opaque scalar | An author-declared marker meaning "the statement itself changed" |

`kind` is one of `requires`, `alternative`, `refutes`, `supersedes`,
`superseded_by`. The last two are the existing reserved coupling fields under a
second, more precise spelling; both spellings produce the same edge, so a reader
walking the graph never has to know which was used.

The claim family is a **third axis**, beside the two ADR-0019 already separated.
Lore never derives any of these from `status`, from `lore_task_status`, or from
each other, and never writes them itself — a `stable` document may hold an `open`
claim, and a delivered task says nothing about whether the claim it delivered is
`supported`. The vocabulary says `supported` rather than `proved` and `checked`
rather than `verified` on purpose: Lore validates the syntax of a record and
never the truth of one.

One tolerance rule governs the whole family: **structural shape is an error;
vocabulary membership is a warning.** A `relations` that is not a list, an entry
that is not a mapping, or an entry missing `kind` or `target` fails validation
like any other malformed known field. An unrecognised *value* loads, produces no
edge, and is reported by `lore check`. That asymmetry keeps a bundle readable by
an older Lore than the one that wrote it, which a closed enum enforced at parse
time would not.

### Attested Computation

OKF 0.2 §10 adds `Attested Computation` and the `# Computation` convention.
Lore validates and represents its contract, can inventory a file-backed
computation path, and may warn when that path is missing. Lore does not execute,
import, bind, evaluate, or attest computation assets. Under 0.1 the type remains
an unknown, tolerated extension rather than a built-in profile type.

## Lore-specific gates beyond §11

[`lore check`](./cli-surface.md) is a repository coherence gate, not a second
OKF conformance validator. It checks links and anchors, Story/task
reconciliation, managed blocks, portability, provenance paths, computation
paths, staleness, and — for a repository that declares `.lore/agents/*.toml`
profiles — whether each profile's declared sources can fit its `max_tokens`
budget (`agent-profile-capacity`, LCLI-642; a warning for one release, then an
error per DEC-11). It also fails — as an error in its own right, independent of
DEC-11's held flip — when a source several profiles name leaves **any** of those
profiles over capacity (`agent-profile-pin-capacity`, LCLI-702, DEC-172 (4at)):
growing a shared source costs every pinning profile, so a change must move every
pinning profile's budget, not only the one it edited. It also fails on `lore validate`'s error-tier
`frontmatter` and `required-section` findings for every type (LCLI-606):
missing required sections, a missing `type`, missing or mistyped fields, and
invalid enum values, under `validate`'s own rule names. It fails on
`validate`'s error-tier `quote-safety` findings too (LCLI-612): an unquoted
YAML-1.1 boolean, a leading YAML indicator character, or a value containing
`: `. A bare date stays a `validate`-only warning. Those are `validate`'s
judgement of each file, made with the same repository-relative path and the
`docs/` root's OKF version and profile, not a second one, because `lore check`
exiting 0 is the gate a repository actually runs.

The most important distinction is broken links. OKF 0.2 §6 and §11 require a
consumer to tolerate them, so Lore loads dangling edges without failing. The
separate `lore check` command nevertheless emits an error-tier `broken-link`
finding because this repository chooses to keep its own authored graph
coherent. That is a **Lore-specific quality gate**, not an OKF conformance
rejection. The same distinction applies to broken anchors, task drift, managed
block drift, and the relative-link portability policy.

Three warn-tier rules cover the ADR-0021 family. `broken-relation` reports a
`relations[].target` that resolves to no concept, matching how `broken-source`
treats a provenance resource. `unknown-relation-kind` is where the relation
vocabulary is enforced at all, since membership is deliberately not a parse
failure. `relation-version-drift` names a dependent whose recorded `version` no
longer matches its target's `claim_version`.

Two rules cover the lore-only `Constitution` type (LCLI-595), which is declared
on every OKF version because it is a Lore producer type in no OKF spec, unlike
`Attested Computation`. `type-shape` is a Constitution failing its own rules: a
malformed `version` or date, a principle without its `P<n>. <Name>` heading,
uppercase RFC 2119/8174 keyword, `Rationale:` or `Check:`, an Amendment log
whose top row disagrees with the frontmatter, or an unresolved placeholder. It
is error-tier, apart from one warning when the always-loaded Principles section
runs past 150 lines. A missing required field or section is reported under
`lore validate`'s own `frontmatter` and `required-section` rule names.
`singleton-type` is a second Constitution in one bundle root, error-tier. `lore
validate` runs the same `type-shape` rules per file; `singleton-type` is
bundle-scoped, so only `lore check` can judge it. These rules attach only to
lore's built-in Constitution: a `.lore/profile.toml` that declares its own
`Constitution` keeps exactly the fields and sections it declares.

The lore-only `Constants` type (LCLI-596) is declared on every OKF version for
the same reason, and is also a `singleton-type`. Its `type-shape` rules, run by
both `lore validate` and `lore check`, cover a malformed `version` (SemVer) or
`last_reviewed` (calendar date), an empty `owner`, and every entry: a `###`
heading under a `##` group whose text is an id matching
`^[a-z0-9]+(\.[a-z0-9-]+)+$`, unique, owning its own heading anchor, followed
only by a bullet list of `name: value` fields. A `###` nested inside a
blockquote or list item is an error, since lore reads only top-level entries.
`value`, `meaning`, `source_of_truth` (`<path>#<key>` or `this-doc`) and
`status` (`active`, `deprecated`, `retired`) are required; `kind`, `avoid`,
`owner`, `used_by`, `hot` and `replaced_by` are optional, and any other field
fails. A deprecated entry must name an active `replaced_by`. Fields are read as
rendered text, so write a value in backticks: unquoted, `__proto__` reads as
`proto` and `List<String>` as `List`. An entry is cited by its heading anchor,
which drops the dots: `service.http-port` is cited as `#servicehttp-port`, not
`#service.http-port`.

Three further Constants rules are bundle-scoped, so only `lore check` runs
them. `source-of-truth` (error) covers every non-retired entry whose
`source_of_truth` names a file. The file is opened whatever its extension, and
fails if it is missing, not a regular file, outside the repository, or not
tracked by git; an untracked or ignored file is never read, so a local run and
a fresh-clone CI run agree. A JSON, TOML or YAML source must also parse, have
the key, and hold there a single value equal to the entry's `value`. A number
there is rendered by JavaScript's `String()` and a boolean as `true` or
`false`, then compared as exact text. Any other extension is opened but not
compared, and `this-doc` is not compared. Active and deprecated entries are
compared; retired entries are skipped because their source key may rightly be
gone (opum-doc `f51e8b0`, ODOC-292, Constants ADR Amendment 2). No finding
prints what a source holds or a parser's message, since a source may be a
secret: a mismatch names the `path#key` and the entry's own `value`, and a
parse failure names the error class and, for YAML, the line. A TOML file
containing a date-time is rejected as unparseable, because the TOML parser lore
uses does not read date-times. An integer above 2^53 in a JSON or TOML source
loses precision when parsed, so it compares as a mismatch. JSONC files such as
`tsconfig.json` cannot be cited, because comments fail the JSON parse, and a
key that itself contains a dot cannot be addressed. `zero-entries-read`
(error) is a Constants document from which no entry was read, the gate's
positive control. `deprecated-reference` (warning; an error only under
`--strict`) is a link, on the citing file, to a deprecated or a retired entry's
anchor, and its message says which (retired: the same Amendment 2); a link to
an anchor that does not exist is already `broken-anchor`. `lore check` reports
what it read as `readCounts` (entries, comparable and not-comparable sources,
references) beside its findings.

The lore-only `Standard` type (DEC-167 (3), LCLI-687) is declared on every OKF
version for the same reason as Constitution and Constants. It adds no rule of its
own beyond six required sections — Purpose, Scope, Rules, Enforcement, Exceptions
and Related — which `lore validate`'s `required-section` rule enforces by
PRESENCE, not order. No field beyond the shared base set is required, and
`status` keeps the base `draft | stable | deprecated` enum.

`relation-version-drift` stays a warning on principle rather than convenience.
Lore can see that a cited version moved; it cannot see whether the citing
argument still holds, so it reports possible impact and never a correctness
verdict. Only the drifted state produces a finding — a relation that recorded no
version, and one whose target declares none, are the common cases and would bury
the actionable one. They stay distinguishable in the data: `lore graph --json`
carries a `versionState` of `current`, `stale`, `unversioned` or `untracked` on
every relation edge, present even when nothing drifted, so the absence of a
warning can never be misread as "compared and agreed".

Missing `index.md` files do not produce an OKF conformance finding. Lore may
generate indexes for its own producer output during `lore sync`, but an OKF
consumer is not entitled to reject a bundle merely because an optional index is
absent.

Lore emits relative, URL-encoded, `.md`-suffixed links with no leading slash.
OKF 0.2 §6 (0.1 §5) permits relative links while recommending bundle-root
absolute links. Lore's choice keeps links portable across GitHub, Obsidian,
MkDocs, and Docusaurus; its portability warnings remain Lore policy.

## Command interpretation

| Command | Question answered | Meaning of exit `6` |
|---|---|---|
| `lore validate` | Does each file satisfy the OKF floor and, for a known type, Lore's producer profile? | One or more OKF-floor or Lore-profile errors; under `--strict`, an advisory warning may also gate |
| `lore check` | Is the whole bundle coherent under this repository's graph, task, and portability policy? | A Lore-specific coherence error, or an error-tier `frontmatter` or `required-section` finding `lore validate` also reports; under `--strict`, an advisory warning may also gate |

Read the finding rule and tier rather than inferring “non-conformant OKF” from
the shared numeric exit code.

## Current repository checklist

- [x] Root [`docs/index.md`](../index.md) explicitly declares `okf_version: "0.1"`.
- [x] Every concept has parseable frontmatter and a non-empty `type`.
- [x] Reserved `index.md` and `log.md` files follow their versioned structure.
- [x] Unknown types and keys are tolerated and preserved.
- [x] Known types pass Lore's stricter producer profile.
- [x] Cross-links use Lore's portable relative form.
- [x] `lore check` (bare, no `--strict`, no `strict_types`) is this repository's own actual CI gate
      (`.github/workflows/ci.yml`) — corrected 2026-09-18 (LCLI-538): an earlier revision of this
      line claimed `--strict` for both `validate` and `check`, but neither runs in CI here, and this
      repository declares no `.lore/profile.toml` (so `strict_types` is unset too, per AC#3's own
      default). Adopting either is a separate decision, not implied by this bundle passing today.

## See also

- [CLI surface](./cli-surface.md) — command behavior and output contracts.
- [Portable Markdown](./portable-markdown.md) — Lore's link and lint policy.
- [Consumer compatibility](./consumer-compatibility.md) — renderer behavior.
- [ADR-0003 — OKF as the documentation substrate](../adr/0003-okf-substrate.md)
- [ADR-0006 — Schema, types & templates](../adr/0006-schema-types-templates.md)
- [ADR-0007 — Validation & coherence checking](../adr/0007-validation-and-coherence.md)
- [ADR-0010 — Multi-consumer docs layer & link convention](../adr/0010-multi-consumer-docs-layer.md)
- [ADR-0019 — Separate OKF lifecycle from Lore task progress](../adr/0019-separate-okf-lifecycle-from-lore-task-progress.md)
