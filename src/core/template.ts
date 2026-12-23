/**
 * template.ts — the **pure** rendering core behind `lore new`.
 *
 * Where `commands/new.ts` is the thin side-effecting layer (read the template file, write
 * the result), this module computes — with no filesystem access — the exact bytes a new
 * concept file should contain, and is the reason `lore new`'s output validates **by
 * construction** ([ADR-0006](../../docs/adr/0006-schema-types-templates.md) §6; LORE-18 AC#1).
 *
 * The split that makes that guarantee hold (cli-surface §new: "valid OKF frontmatter **and**
 * the per-type required sections; the **body** is rendered from `.lore/templates/<type>.md`"):
 *
 * - **lore owns the frontmatter.** {@link buildNewConcept} builds the frontmatter mapping
 *   *structurally* from typed inputs (type/title/summary/versioned provenance/tags) and serializes it
 *   through the byte-stable concept boundary, so js-yaml quotes whatever needs quoting — a
 *   title or summary containing `:`, `#`, or a leading `-` can never corrupt the YAML the way
 *   raw string substitution into a `key: {{value}}` line would.
 * - **the template owns the body.** A template is body-only markdown with `{{placeholders}}`;
 *   {@link renderTemplate} fills the auto tokens (`{{title}}`/`{{type}}`/`{{timestamp}}`/
 *   `{{summary}}`) plus any `--var`, and *reports* an unfilled token rather than leaving a
 *   literal `{{…}}` in the file, so a missing value fails loud (exit `6`).
 *
 * **What "by construction" does and does not cover** (reconciled by LCLI-535, whose AC#3 exists
 * because this header and the {@link BUILTIN_TEMPLATES} note below described two different
 * guarantees). There are three body sources, and only two of them are lore's to guarantee:
 *
 * - A **built-in** type renders {@link BUILTIN_TEMPLATES}, which carry that type's conventional
 *   section skeleton. Validates by construction.
 * - A **profile-declared** type with no template file used to fall through to the lenient
 *   {@link GENERIC_TEMPLATE}, which carries no sections at all — so `lore new` emitted a file
 *   `lore validate` immediately rejected, since a profile's declared `sections` ARE enforced.
 *   That was the gap: the guarantee was stated unconditionally and held only for the built-ins.
 *   {@link sectionScaffoldTemplate} now closes it, and `commands/new.ts` selects it.
 * - A **user template** under `.lore/templates/` overrides the body wholesale (AC#2). lore cannot
 *   guarantee this one and does not try: a user who removes a required heading from their own
 *   template gets a `lore validate` error, which is the correct outcome rather than a defect.
 *   That filesystem resolution is the command's concern, not this module's.
 *
 * So the claim is precisely: **every body lore itself generates carries its type's required
 * sections.** An overriding user template is outside it, deliberately.
 */

import { posix } from "node:path";
import { LoreError, WarningCollector } from "../errors";
import { VERSION } from "../meta";
import { inStartedName } from "./command-name";
import { type Concept, idFromPath, serializeConcept, serializeConceptWithModeline } from "./concept";
import { encodePathSegments } from "./links";
import { type BundleState, type OkfVersion, okfCapabilities } from "./okf-version";
import {
  ATTESTED_COMPUTATION_TYPE,
  CONSTANTS_TYPE,
  CONSTITUTION_TYPE,
  defaultProfile,
  type Profile,
  profileForBundle,
  STANDARD_TYPE,
  slugForTypeName,
} from "./profile";
import { canonicalType, validateFrontmatter } from "./schema";
import { type TypeSeed, typeRuleFor } from "./type-rules";

/**
 * Derive a filename slug from a concept title — the LOWER-KEBAB transform {@link slugForTypeName}
 * applies to type names (`"Bulk Archive Orders!"` → `"bulk-archive-orders"`). The result is the last
 * path segment of the new doc's id, so it uses the `[a-z0-9-]` alphabet a portable bundle path
 * needs. A title with no alphanumeric content yields `""`; the caller treats that as "cannot derive
 * a path, pass `--out`" rather than writing a `-.md` file. Aliased to the canonical slug algorithm
 * so a title and a type name can never slug two different ways.
 */
export const slugify = slugForTypeName;

/**
 * The OKF `resource` link value for a concept at `docPath` under `resourceBase` (LORE-47 / AC#4) —
 * the canonical published location a reader follows, joined producer-side from two parts:
 *
 * - **`resourceBase`** is the configured prefix verbatim (`[profile].resource_base`), with any
 *   trailing slash(es) trimmed so the join contributes exactly one. It is *not* re-encoded: it is
 *   a user-authored URL that may legitimately carry a scheme, host, and its own path separators.
 * - **`docPath`** is the doc's repo-relative POSIX path (e.g. `docs/stories/bulk-archive.md`),
 *   appended with each segment encoded through the shared {@link encodePathSegments} so a
 *   title-derived slug stays byte-identical (the `-` `_` `.` set is preserved) while a space-,
 *   paren-, or non-ASCII-bearing `--out` path is percent-escaped into a valid URL. Using the same
 *   encoder as the body cross-link writer ({@link normalizeLink}) keeps a doc's `resource` URL and
 *   its cross-links encoded identically. The `/` separators and the `.md` suffix are kept.
 *
 * Pure and total: the result is `<base-without-trailing-slash>/<encoded-doc-path>`, always exactly
 * one slash at the seam. The caller decides *whether* to stamp ({@link stampResource}); this only
 * computes the value.
 */
export function resourceFor(resourceBase: string, docPath: string): string {
  // Trim before joining so a base padded with stray whitespace (or one whose configured value
  // carried trailing whitespace after a slash) can never contribute an embedded space — `https://x/ `
  // + `docs/a.md` would otherwise yield the broken `https://x/ /docs/a.md`.
  const base = resourceBase.trim().replace(/\/+$/, "");
  return `${base}/${encodePathSegments(docPath)}`;
}

/**
 * Any brace-shaped `{{…}}` token — matches regardless of what the inside holds, so a malformed
 * shape ({@link PLACEHOLDER_NAME} rejects it) is still captured for {@link renderTemplate} to
 * flag rather than falling through the old strict-grammar-only match untouched (LORE-157).
 */
const PLACEHOLDER = /\{\{([^{}]*)\}\}/g;

/**
 * The strict `{{ key }}` name grammar: word chars, dots, and dashes, once a token's inner text
 * is trimmed of its optional padding. A brace-shaped token whose trimmed inner text fails this —
 * internal whitespace (`{{owner name}}`), empty (`{{}}`), or a disallowed character
 * (`{{ owner/name }}`) — is not a legitimate placeholder (LORE-157).
 */
const PLACEHOLDER_NAME = /^[A-Za-z0-9_.-]+$/;

/** The outcome of {@link renderTemplate}: the filled text and any placeholders no value covered. */
export interface RenderResult {
  /** The template with every resolved `{{key}}` substituted; unresolved tokens are left verbatim. */
  text: string;
  /**
   * Distinct placeholder names that had no value in `vars`, in first-seen order — plus any
   * malformed brace-shaped token (LORE-157), reported by its trimmed inner text since it can
   * never be resolved regardless of what `vars` holds.
   */
  unresolved: string[];
}

/**
 * Substitute every `{{key}}` in `template` with `vars[key]`, reporting the names that had
 * no value rather than silently dropping or blanking them. Membership is tested with
 * {@link Object.hasOwn}, so a key present with an empty-string value resolves to `""`
 * (intentional) while a key that is merely inherited (or absent) is reported unresolved —
 * the caller turns a non-empty {@link RenderResult.unresolved} into a fail-loud error so a
 * literal `{{…}}` never reaches a written file.
 *
 * A brace-shaped token whose trimmed inner text fails {@link PLACEHOLDER_NAME} is never
 * resolvable no matter what `vars` holds, so it is always reported unresolved (LORE-157) instead
 * of silently reaching `text` verbatim the way a strict-grammar-only match would miss it.
 */
export function renderTemplate(template: string, vars: Record<string, string>): RenderResult {
  const unresolved: string[] = [];
  const seen = new Set<string>();
  const report = (key: string): void => {
    if (!seen.has(key)) {
      seen.add(key);
      unresolved.push(key);
    }
  };
  const text = template.replace(PLACEHOLDER, (match: string, inner: string) => {
    const key = inner.trim();
    if (!PLACEHOLDER_NAME.test(key)) {
      report(key);
      return match;
    }
    if (Object.hasOwn(vars, key)) {
      return vars[key] as string;
    }
    report(key);
    return match;
  });
  return { text, unresolved };
}

/** The inputs {@link buildNewConcept} turns into final concept bytes. */
export interface BuildNewConceptInput {
  /** The new doc's repo-relative POSIX path — used for the id, diagnostics, and the modeline depth. */
  docPath: string;
  /** The concept `type` (canonical for a known type, verbatim for a producer extension). */
  type: string;
  /** The title — set on `title:` and available as `{{title}}` in the body. */
  title: string;
  /** The one-line summary — set on `summary:` (0.1/0.2) or `description:` (0.3) and `{{summary}}` in the body. */
  summary: string;
  /** The ISO-8601 creation instant — emitted as versioned provenance and available as `{{timestamp}}`. */
  timestamp: string;
  /** Optional `--tags` list, set on `tags:` as a YAML sequence (built structurally, never substituted). */
  tags?: readonly string[];
  /** The resolved **body** template (a user template, or a {@link builtinTemplateFor} fallback). */
  bodyTemplate: string;
  /** Extra `--var` placeholder values for the body (the auto tokens are added and take precedence). */
  vars: Record<string, string>;
  /**
   * The editor modeline to splice inside the fence, or absent for none. The command decides: a
   * known type whose exported schema actually exists on disk gets one; an unknown type, or a
   * doc written outside an initialized bundle, gets none rather than a modeline pointing at a
   * schema file that is not there.
   */
  modeline?: string;
  /** The active profile to validate/serialize against; defaults to the built-in {@link defaultProfile}. */
  profile?: Profile;
  /** Typed semantics resolved from the bundle-root index; controls version-specific emission. */
  bundleState?: BundleState;
}

/** The result of {@link buildNewConcept}: the bytes to write and any advisory warnings raised on validation. */
export interface BuildNewConceptResult {
  /** The exact bytes to write — frontmatter (+ editor modeline for a known type) + rendered body. */
  contents: string;
  /** The resolved (trimmed, non-empty) `type` of the concept, for the command to report. */
  type: string;
  /** Advisory warnings from validating the frontmatter (unknown type, …). */
  warnings: readonly string[];
}

/**
 * Build the final concept bytes from typed inputs and a body template.
 *
 * The body is rendered first ({@link renderTemplate}); an unfilled `{{placeholder}}` is a
 * fail-loud `validation` {@link LoreError} (exit `6`, matching cli-surface §new "template
 * missing required `{{var}}`") so no `{{…}}` is ever written. The auto tokens
 * (`type`/`title`/`timestamp`/`summary`) are layered over any `--var` and **win**, so the
 * positional title/type and resolved summary are authoritative.
 *
 * The frontmatter is assembled **structurally** — never by substituting into YAML text — so
 * it is valid by construction regardless of what characters the title/summary/tags contain.
 * It is validated ({@link validateFrontmatter}: a known type yields a clean concept; an
 * unknown type warns and is tolerated) and serialized through the byte-stable concept
 * boundary, with the caller-supplied editor modeline spliced inside the fence when present
 * ({@link serializeConceptWithModeline}), else no modeline. A `--var` that shadows an auto
 * token is reported as an advisory warning rather than silently dropped.
 */
export function buildNewConcept(input: BuildNewConceptInput): BuildNewConceptResult {
  const warnings = new WarningCollector();
  const baseProfile = input.profile ?? defaultProfile();
  const profile = input.bundleState === undefined ? baseProfile : profileForBundle(baseProfile, input.bundleState);
  // A registered type's seed (type-rules.ts, LCLI-595): the frontmatter values and body vars that
  // make a fresh document pass that type's own rules. Only for a type the profile declares.
  const seed = typeRuleFor(canonicalType(input.type, profile), profile)?.seed?.(input.timestamp);

  warnShadowedVars(input.vars, input.docPath, warnings, seed);
  const body = renderBody(input, seed);

  const capabilities = okfCapabilities(profile.okfVersion);
  // OKF 0.3 writes the one-line summary as `description` and never writes Lore's old `summary` key.
  // An empty or blank summary writes no key at all there: the validator's missing-description
  // warning stays the advisory it is, and no empty `description:` reaches the file.
  const summaryEntry =
    capabilities.summaryKey === "description" && input.summary.trim() === ""
      ? {}
      : { [capabilities.summaryKey]: input.summary };
  const frontmatter: Record<string, unknown> = {
    type: input.type,
    title: input.title,
    ...summaryEntry,
    ...seed?.frontmatter,
    ...(capabilities.attestedComputation &&
    input.type === ATTESTED_COMPUTATION_TYPE &&
    profile.types.has(ATTESTED_COMPUTATION_TYPE)
      ? { runtime: "TODO" }
      : {}),
    ...versionedProvenance(input.timestamp, profile.okfVersion),
  };
  if (input.tags && input.tags.length > 0) {
    frontmatter.tags = [...input.tags];
  }

  stampResource(frontmatter, input.type, input.docPath, profile);
  const resolvedType = validateFrontmatter(frontmatter, {
    warnings,
    path: input.docPath,
    profile,
    bundleState: input.bundleState,
  });
  const concept: Concept = {
    id: idFromPath(input.docPath),
    path: input.docPath,
    type: resolvedType,
    frontmatter,
    body,
  };

  const contents =
    input.modeline !== undefined
      ? serializeConceptWithModeline(concept, input.modeline, { profile })
      : serializeConcept(concept, { profile });
  return { contents, type: resolvedType, warnings: warnings.list() };
}

/** Frontmatter provenance lore emits for one supported OKF target. */
export function versionedProvenance(timestamp: string, okfVersion: OkfVersion): Record<string, unknown> {
  return okfCapabilities(okfVersion).generatedProvenance
    ? { generated: { by: `lore/${VERSION}`, at: timestamp } }
    : { timestamp };
}

/**
 * The OKF `resource` value lore stamps for a concept of `type` at `docPath` under `profile`, or
 * `undefined` when none should be stamped (LORE-47 / AC#4). The **single source** shared by the
 * `lore new` write path ({@link stampResource}) and the `lore validate` drift check, so a value lore
 * writes and a value it later checks for staleness are computed one way and can never disagree.
 * Three guards keep the zero-config default **byte-identical to before the key existed** and stop
 * lore writing a value its own profile would reject:
 *
 * - **`resourceBase` empty** (the default) → none. A project that sets no `[profile].resource_base`
 *   gets no `resource` line at all.
 * - **the doc is an index** (`index.md`, root or sub-index) → none. Index/sub-index files are
 *   bundle-structure pages, not authored concepts a reader cites; a `resource` link on them would
 *   point a reader at scaffolding. The basename test covers `docs/index.md` and every
 *   `docs/<dir>/index.md` in one rule.
 * - **the concept's own type owns an incompatible `resource` field** → none. If *this* type declares
 *   a `resource` field whose shape a URL string cannot satisfy (a `datetime`/`number`/`list` field,
 *   or a closed `enum`), the field is the profile's to fill, not lore's — auto-stamping a URL would
 *   fail that type's validator. The test is **per-type** ({@link import("./profile").CompiledType.acceptsStampedResource}),
 *   not the old global key-order union: one type declaring its own `resource` no longer suppresses
 *   stamping for every other type, and a `resource = { required = true }` *string* field is now
 *   **satisfied** by the stamp instead of making `lore new` fail with a missing-required error.
 *
 * Otherwise the value is {@link resourceFor}; `concept.ts` emits it as a recognized key and
 * `schema.ts` keeps it from tripping the extra-key warning.
 */
export function expectedResource(type: string, docPath: string, profile: Profile): string | undefined {
  if (profile.resourceBase === "" || posix.basename(docPath) === "index.md") {
    return undefined;
  }
  // Canonicalized for the same reason as {@link import("./schema").requiredSectionsFor}: a raw
  // lookup misses a deprecated alias and falls through to the stamping default, so an aliased
  // type would be stamped where its canonical type opts out. Unreachable under the built-in
  // profile (empty `resourceBase` short-circuits above), fixed here because it is the identical
  // defect rather than a second one (LCLI-554).
  if (profile.types.get(canonicalType(type, profile))?.acceptsStampedResource === false) {
    return undefined;
  }
  return resourceFor(profile.resourceBase, docPath);
}

/** Stamp {@link expectedResource} onto `frontmatter` in place when one is due, else leave it untouched. */
function stampResource(frontmatter: Record<string, unknown>, type: string, docPath: string, profile: Profile): void {
  const value = expectedResource(type, docPath, profile);
  if (value !== undefined) {
    frontmatter.resource = value;
  }
}

/** The placeholder names lore fills automatically; a `--var` for one of these is ignored (it would be overridden). */
const AUTO_TOKENS = ["type", "title", "timestamp", "summary"] as const;

/**
 * Warn for each `--var` whose key shadows an auto token — or one of a registered type's seeded vars,
 * which win for the same reason: they must agree with the frontmatter lore writes — so a discarded
 * override is visible rather than silent.
 */
function warnShadowedVars(
  vars: Record<string, string>,
  path: string,
  warnings: WarningCollector,
  seed?: TypeSeed,
): void {
  for (const token of [...AUTO_TOKENS, ...Object.keys(seed?.vars ?? {})]) {
    if (Object.hasOwn(vars, token)) {
      warnings.add(
        `ignoring --var ${token} in ${path}; \`${token}\` is set automatically by \`${inStartedName("opum-context")} new\``,
      );
    }
  }
}

/**
 * Render the body template with the auto tokens (and any seeded vars) layered over `--var` (they
 * win), failing loud on any unfilled token.
 */
function renderBody(input: BuildNewConceptInput, seed?: TypeSeed): string {
  const vars: Record<string, string> = Object.create(null);
  for (const key of Object.keys(input.vars)) {
    vars[key] = input.vars[key] as string;
  }
  for (const [key, value] of Object.entries(seed?.vars ?? {})) {
    vars[key] = value;
  }
  vars.type = input.type;
  vars.title = input.title;
  vars.timestamp = input.timestamp;
  vars.summary = input.summary;

  const rendered = renderTemplate(input.bodyTemplate, vars);
  if (rendered.unresolved.length > 0) {
    const tokens = rendered.unresolved.map((key) => `{{${key}}}`).join(", ");
    throw new LoreError(
      "validation",
      `template for ${input.docPath} has unfilled placeholder(s): ${tokens}`,
      "supply each missing value with `--var key=value`",
      { path: input.docPath, placeholders: [...rendered.unresolved] },
    );
  }
  return rendered.text;
}

/**
 * The built-in **body** template for `type`: the matching {@link BUILTIN_TEMPLATES} entry for
 * a known type, else the lenient {@link GENERIC_TEMPLATE} for a tolerated producer-extension
 * type (cli-surface §new accepts unknown types). Always returns a usable body, so `lore new`
 * has a fallback for every type when no user template is present.
 */
export function builtinTemplateFor(type: string): string {
  return Object.hasOwn(BUILTIN_TEMPLATES, type) ? (BUILTIN_TEMPLATES[type] as string) : GENERIC_TEMPLATE;
}

/**
 * Whether `type` has a built-in body template of its own, as opposed to falling back to the
 * lenient {@link GENERIC_TEMPLATE}. Exposed so `lore new` can tell the two cases apart without
 * comparing rendered strings — a profile-declared type reaches the generic fallback, and that is
 * exactly the case {@link sectionScaffoldTemplate} exists to improve on (LCLI-535).
 */
export function hasBuiltinTemplate(type: string): boolean {
  return Object.hasOwn(BUILTIN_TEMPLATES, type);
}

/**
 * A body scaffold carrying one empty `## ` heading per declared required section.
 *
 * `lore validate` ENFORCES a profile type's declared `sections` (validate.ts's
 * `requiredSectionFindings`, one error per missing `##` heading) but `lore new` did not SCAFFOLD
 * them, so the tool's own scaffold emitted a file the tool's own validator immediately rejected
 * (LCLI-535). The built-in types were unaffected only because their hand-written templates happen
 * to carry their sections already — which is why this is keyed off {@link hasBuiltinTemplate}
 * rather than applied to everything.
 *
 * Takes plain strings rather than a `Profile` on purpose: this module stays decoupled from the
 * profile (see {@link BUILTIN_TEMPLATES}), so the lookup lives in the caller and this function
 * stays a pure formatter. Headings are emitted at `##` because that is the only depth
 * `requiredSectionFindings` matches.
 */
export function sectionScaffoldTemplate(sections: readonly string[]): string {
  return `\n# {{title}}\n\n${sections.map((section) => `## ${section}\n`).join("\n")}`;
}

// ── Built-in body templates ──────────────────────────────────────────────────────
//
// Each is the markdown **body** (everything after the frontmatter fence) for a type, using
// only the auto-filled tokens so `lore new <type> "<title>"` with no flags renders cleanly.
// Each leads with a blank line (the body begins right after the closing `---\n`, so the
// leading newline gives the heading its own line) and carries the type's conventional
// section skeleton. lore builds the frontmatter and splices the editor modeline itself —
// templates contain neither.

/** Reference: a documentation page — intro plus a place for detail. */
const REFERENCE_TEMPLATE = `
# {{title}}

Describe the subject of this reference here.

## Details
`;

/** Spec: a design/requirements document with the usual sections. */
const SPEC_TEMPLATE = `
# {{title}}

## Summary

## Requirements

## Design

## Open questions
`;

/**
 * ADR: an architecture decision record, starting in the Proposed state.
 *
 * `lore new adr "<title>"` auto-numbers the output filename to the next unused
 * `docs/adr/NNNN-` prefix (LCLI-373) -- this template supplies only the body; the
 * numbered `docs/adr/NNNN-<slug>.md` path itself comes from `new.ts`'s
 * `nextAdrNumber()`, not from this template.
 */
const ADR_TEMPLATE = `
# {{title}}

## Status

Proposed

## Context

## Decision

## Consequences
`;

/** Runbook: an operational procedure with prerequisites, steps, and rollback. */
const RUNBOOK_TEMPLATE = `
# {{title}}

## Purpose

## Prerequisites

## Steps

## Rollback
`;

/** Epic: a body of work that groups stories. */
const EPIC_TEMPLATE = `
# {{title}}

## Goal

## Scope

## Stories
`;

/**
 * Arc: a unit of deliverable work with acceptance criteria (renamed from Story, LCLI-554;
 * `Story` still resolves to it as a deprecated alias). Ships the empty
 * `<!-- lore:tasks:begin -->`/`<!-- lore:tasks:end -->` managed block (LORE-59) so a
 * freshly-created Arc is immediately `lore sync`-able once linked to a task, with no
 * hand-authored markup step — `lore sync`/`managed-block.ts` still fail loud (exit `6`) for
 * any doc whose block is totally absent, e.g. one where the markers were hand-deleted.
 */
const ARC_TEMPLATE = `
# {{title}}

## Goal

## Acceptance criteria

## Tasks

<!-- lore:tasks:begin -->
<!-- lore:tasks:end -->

## Notes
`;

/**
 * Attested Computation: representation-only scaffold. The text fence is deliberately inert;
 * Lore writes and validates this contract but never binds parameters or executes its content.
 */
const ATTESTED_COMPUTATION_TEMPLATE = `
# Computation

\`\`\`text
Replace this placeholder with the sanctioned computation for {{title}}.
\`\`\`
`;

/**
 * Constitution (OPAG-425 R9, LCLI-595): the RFC 8174 boilerplate, one example principle showing
 * MUST / Rationale / Check, a Governance section naming agent-drafted, human-ratified amendment by
 * pull request linked to an ADR, and the Amendment log. `{{version}}`/`{{date}}` come from the
 * type's seed (type-rules.ts), the same values `lore new` writes to `version`/`last_amended`, so a
 * fresh document passes `lore check` as written. The CODEOWNERS comment says plainly what lore
 * cannot do rather than implying it (R9).
 */
const CONSTITUTION_TEMPLATE = `
# {{title}}

<!--
Protect this file with a CODEOWNERS entry and a required review on its path. lore checks the shape
of this document; it cannot enforce who edits it, so that control belongs to your repository host.
-->

The key words "MUST", "MUST NOT", "REQUIRED", "SHALL", "SHALL NOT", "SHOULD", "SHOULD NOT",
"RECOMMENDED", "NOT RECOMMENDED", "MAY", and "OPTIONAL" in this document are to be interpreted as
described in BCP 14 ([RFC 2119](https://www.rfc-editor.org/rfc/rfc2119),
[RFC 8174](https://www.rfc-editor.org/rfc/rfc8174)) when, and only when, they appear in all
capitals, as shown here.

## Principles

<!--
Each principle is a "### P<n>. <Name>" heading. Its id is stable and never reused, even after the
principle is retired. Each holds at least one capitalized keyword above, a "Rationale:" line, and a
"Check:" line naming how compliance is verified: a CI job, a lint, a review gate, or "review only".
Keep principles normative; link a Constants entry for a concrete value instead of restating it.
-->

### P1. Every principle names its check

Every principle in this constitution MUST name how compliance with it is verified.

Rationale: a rule that nothing verifies is context rather than enforcement, and it drifts unnoticed.

Check: \`opum-context check\` rejects a principle that has no Check line.

## Governance

Amendments are drafted by an agent and ratified by a human. An agent MAY draft an amendment; it
takes effect only when a human holding this document's \`amendment_authority\` approves its pull
request. Every amendment is made by pull request, links the ADR that records the decision, bumps
\`version\`, sets \`last_amended\`, and adds a row to the top of the Amendment log.

Versioning follows SemVer: MAJOR removes or redefines a principle, MINOR adds a principle or
materially expands one, PATCH clarifies wording without changing meaning.

## Amendment log

| Version | Date | Change | ADR |
|---|---|---|---|
| {{version}} | {{date}} | Initial ratification. | |
`;

/**
 * Constants (OPAG-425 R9, LCLI-596): one example group holding one example entry, the field list
 * spelled out in a comment, the facts-not-rules-or-secrets guidance, and the same CODEOWNERS comment
 * as Constitution's — saying plainly that lore cannot enforce who edits the file. The example entry
 * is `source_of_truth: this-doc`, so a fresh document passes R7 without naming a file the project
 * may not have. The field syntax is type-rules.ts's.
 */
const CONSTANTS_TEMPLATE = `
# {{title}}

<!--
Protect this file with a CODEOWNERS entry and a required review on its path. lore checks the shape
of this document and compares its values with their sources; it cannot enforce who edits it, so that
control belongs to your repository host.
-->

<!--
Record FACTS here: named concrete values such as ports, versions, limits and paths, never rules
(those belong in a Constitution) and never secrets (credentials, tokens, private URLs).

Group entries under "##" headings. Each entry is a "###" heading whose text is its id, lower-case
dot-separated segments such as "service.http-port", unique here and never reused. Cite an entry with
an ordinary link to its heading anchor, which drops the dots: "service.http-port" is cited as
"#servicehttp-port", not "#service.http-port". Under the heading, one bullet list of "name: value"
fields:

- value: the value itself, in backticks; fields are read as rendered text, so an unquoted
  __proto__ would read as "proto" and List<String> as "List"
- meaning: what it is for
- source_of_truth: "<repository-relative path>#<dotted.key>" in a JSON, TOML or YAML file, whose
  value \`opum-context check\` compares with this one; or "this-doc" when this document is the source
- status: active, deprecated or retired
- optional: kind, avoid, owner, used_by, hot (true or false), and replaced_by (an active entry's
  id, required when status is deprecated)

Bump version for every change: MAJOR removes an entry or changes a value, MINOR adds one.
-->

## Documentation

### docs.bundle-root

- value: \`docs\`
- meaning: The directory that holds this project's lore documentation bundle.
- source_of_truth: this-doc
- status: active
- kind: path
`;

/**
 * The Standard body template (DEC-167 (3), LCLI-687): the six sections an Opum engineering standard
 * carries, in the order the profile requires them. The comment states the format's conventions —
 * numbered MUST/SHOULD rules, each naming the check that enforces it — which DEC-167 (2) fixes.
 */
const STANDARD_TEMPLATE = `
# {{title}}

<!--
Each rule is a numbered line stating MUST or SHOULD, and names the check that enforces it (or
"unenforced", so the gap is visible). Link fleet policy rather than restating it.
-->

## Purpose

## Scope

## Rules

## Enforcement

## Exceptions

## Related
`;

/**
 * The built-in body template content lore ships for its story-convention and OKF types — the
 * zero-config fallback when no `.lore/templates/<type>.md` is present. Keyed by canonical type
 * name (a plain string map, **independent of the active profile**): a custom-profile type lore
 * ships no body for falls back to {@link GENERIC_TEMPLATE}, and the project supplies its own
 * template file. Decoupling this from the profile is why {@link builtinTemplateFor} tests
 * membership here rather than asking whether the type is profile-known.
 */
const BUILTIN_TEMPLATES: Readonly<Record<string, string>> = Object.freeze({
  Reference: REFERENCE_TEMPLATE,
  Spec: SPEC_TEMPLATE,
  ADR: ADR_TEMPLATE,
  Runbook: RUNBOOK_TEMPLATE,
  Epic: EPIC_TEMPLATE,
  Arc: ARC_TEMPLATE,
  [CONSTITUTION_TYPE]: CONSTITUTION_TEMPLATE,
  [CONSTANTS_TYPE]: CONSTANTS_TEMPLATE,
  [STANDARD_TYPE]: STANDARD_TEMPLATE,
  [ATTESTED_COMPUTATION_TYPE]: ATTESTED_COMPUTATION_TEMPLATE,
});

/**
 * The fallback body for an **unknown** (producer-extension) type — the lenient shape OKF
 * tolerates (cli-surface §new). lore validates the concept against the unknown-type floor (a
 * non-empty `type`) and writes it without an editor modeline (no schema exists for it).
 */
const GENERIC_TEMPLATE = `
# {{title}}

Describe this {{type}} here.
`;
