/**
 * schema.ts — validate concept frontmatter against the **active profile**.
 *
 * Per [ADR-0006](../../docs/adr/0006-schema-types-templates.md) (inverted by LORE-46),
 * the type vocabulary is no longer hand-authored Zod here: it is **data**, loaded and
 * compiled by [profile.ts](./profile.ts) into a {@link Profile} whose per-type Zod
 * validators and editor JSON Schemas are *generated* from a declarative
 * `.lore/profile.toml`. This module is the **consumer** of that compiled profile: it runs
 * the per-type validator, classifies findings into OKF's tiers, and owns the editor
 * schema-file naming + modeline conventions. With no profile passed, every function
 * defaults to the built-in story-convention {@link defaultProfile} — so a caller that
 * does not opt into a custom profile sees exactly the behavior lore shipped before the
 * profile existed.
 *
 * The validation tiers mirror the OKF 0.2 §11 conformance floor (legacy 0.1 §9)
 * plus the active profile
 * ([okf-conformance](../../docs/reference/okf-conformance.md) "How lore checks conformance"):
 *
 * - **ERROR** (throws a `validation` {@link LoreError}, exit 6): unparseable frontmatter
 *   (handled upstream in concept.ts), a missing/empty `type`, or a *known* field carrying
 *   the wrong type (e.g. `tags` that is not a list).
 * - **WARNING** (recorded on a {@link WarningCollector}, never fatal): an unknown `type`
 *   (validated on `type` alone), an extra key on a *known* type, or a missing/over-long
 *   `summary`.
 *
 * Two deliberate departures from a naive reading of ADR-0006 are preserved by the
 * generated profile (see [profile.ts](./profile.ts)): known schemas are **loose** (extra
 * keys pass validation and are warned separately, preserving OKF tolerance), and
 * validation **never rewrites** the data — {@link validateFrontmatter} only inspects the
 * frontmatter and returns the resolved `type`, so byte-stable round-tripping
 * ([ADR-0011](../../docs/adr/0011-frontmatter-serialization-stability.md)) is never
 * compromised by coercion, key-stripping, or reordering. Dates stay **ISO strings**, never
 * coerced to `Date` (ADR-0006 §2).
 */

import { createHash } from "node:crypto";
import { posix } from "node:path";
import { z } from "zod";
import { LoreError, type WarningCollector } from "../errors";
import { inStartedName } from "./command-name";
import {
  type FieldIssueDescriber,
  isAbsent,
  OKF_ATTESTER_JSON_SCHEMA,
  OKF_EXECUTOR_JSON_SCHEMA,
  OKF_GENERATED_JSON_SCHEMA,
  OKF_OPTIONAL_FIELDS,
  OKF_PARAMETERS_JSON_SCHEMA,
  OKF_SOURCES_JSON_SCHEMA,
  OKF_STALE_AFTER_JSON_SCHEMA,
  OKF_SUPERSEDED_BY_JSON_SCHEMA,
  OKF_TAGS_JSON_SCHEMA,
  OKF_TEXT_JSON_SCHEMA,
  OKF_USAGE_WINDOW_JSON_SCHEMA,
  OKF_VERIFIED_JSON_SCHEMA,
  okfFieldFindings,
  optionalOkfEditorSchema,
  withoutSchemaKeywords,
} from "./okf-fields";
import { type BundleState, okfCapabilities } from "./okf-version";
import {
  ATTESTED_COMPUTATION_TYPE,
  BUILTIN_LIFECYCLE_STATUS,
  type CompiledType,
  defaultProfile,
  isProjectRuledKey,
  type Profile,
  profileForBundle,
  slugForTypeName,
} from "./profile";

/**
 * The errors of a page that has no field to name and whose text holds nothing from the page, with
 * that text (OCTX-993). `record-problems.ts` repeats no other error's words.
 */
export const pageProblems = new WeakMap<LoreError, string>();

/** A `validation` error reading `frontmatter<where> <problem>`, with `problem` registered in {@link pageProblems}. */
export function pageError(where: string, problem: string, hint: string, input: Record<string, unknown>): LoreError {
  const error = new LoreError("validation", `frontmatter${where} ${problem}`, hint, input);
  pageProblems.set(error, problem);
  return error;
}

/**
 * The bundle-root index's path, in the two conventions a caller of {@link validateFrontmatter} may
 * pass for the identical physical file: **bundle-root-relative** (`"index.md"` — every
 * {@link import("./bundle").loadBundle}-backed command (`sync`/`query`/`graph`/`link`/…) reaches
 * this module through {@link import("./concept").parseConcept}/`tryParseConcept`, fed
 * bundle-root-relative paths by `loadBundle`'s own walk) and **repo-relative**
 * (`"docs/index.md"` — `core/validate.ts`'s `validateConceptText` threads this form instead; see
 * its own `ROOT_INDEX_PATH`, LORE-144). Both name the one file `lore init` ever stamps
 * `okf_version` onto, so both must be recognized as "the root" here. This module cannot import
 * `scaffold.ts`'s `ROOT_INDEX_PATH` directly — `scaffold.ts` already imports from this module, and
 * doing so would be a circular import — so the two literal spellings are pinned locally instead.
 */
const ROOT_INDEX_PATHS: ReadonlySet<string> = new Set(["index.md", "docs/index.md"]);

/** Whether `path` names the bundle-root index, under either convention {@link ROOT_INDEX_PATHS} pins. */
export function isRootIndexPath(path: string | undefined): boolean {
  return path !== undefined && ROOT_INDEX_PATHS.has(path);
}

/**
 * Whether `key` is an OKF-reserved key that passes the extra-key warning on a known type.
 * `resource`, root-only `okf_version`, and the 0.2 families are lore-recognized fields, not stray
 * producer extensions — so flagging any of them as unknown (as the generic extra-key check otherwise would)
 * would be a false positive on lore's own conformant output, but each is reserved only in the
 * ONE position lore itself ever writes it:
 *
 * - `resource` is the OKF-recommended canonical link `lore new` stamps from the profile's
 *   `resource_base` (LORE-47) onto an ordinary concept. **Index files are the exception**: lore
 *   never stamps `resource` on an `index.md` (it is a structure page, not a cited concept —
 *   LORE-47 AC#4/#5), so a `resource:` hand-authored onto one (`isIndex`) is not lore's
 *   recognized output and is warned like any other extra key.
 * - `okf_version` is the bundle-root index's version marker (OKF 0.2 §12; 0.1 §4) — a whole-bundle
 *   conformance property, not a per-concept one. Only the bundle-ROOT index
 *   ({@link isRootIndexPath}) — the one file `lore init`'s `serializeStructuralConcept` ever
 *   stamps it onto — is exempt. A hand-authored `okf_version` anywhere else (an ordinary
 *   concept, or a *sub*-index like `docs/adr/index.md`) is not lore's own output and is warned
 *   like any other extra key (LORE-168; previously this was unconditionally exempt everywhere,
 *   contradicting the conformance check `docs/reference/okf-conformance.md` documents).
 */
function isReservedKey(
  key: string,
  isIndex: boolean,
  isRootIndex: boolean,
  profile: Profile,
  compiled: CompiledType,
): boolean {
  if (key === "resource") {
    return !isIndex;
  }
  if (key === "okf_version") {
    return isRootIndex;
  }
  if (
    key === "generated" ||
    key === "sources" ||
    key === "usage_window" ||
    key === "verified" ||
    key === "status" ||
    key === "stale_after" ||
    key === "lore_task_status"
  ) {
    return okfCapabilities(profile.okfVersion).provenanceFields;
  }
  if (key === "lore_adoption") return true;
  if (
    okfCapabilities(profile.okfVersion).attestedComputation &&
    compiled.name === ATTESTED_COMPUTATION_TYPE &&
    ATTESTED_COMPUTATION_FIELDS.has(key)
  ) {
    return true;
  }
  return false;
}

/** OKF 0.2 section 7 actor identity: producer/version, human:<id>, or process:<id>. */
const ACTOR_SCHEMA = z
  .string()
  .trim()
  .regex(/^(?:[^\s/:]+\/[^\s/]+|human:\S+|process:\S+)$/, "must use producer/version, human:<id>, or process:<id>");

/** OKF 0.2's generated provenance mapping; JSON_SCHEMA keeps `at` a string before this check. */
const GENERATED_SCHEMA = z.looseObject({
  by: ACTOR_SCHEMA,
  at: z.iso.datetime({ offset: true }).nullish(),
});

/** The editor form is derived from the same runtime schema, never hand-maintained in parallel. */
const GENERATED_JSON_SCHEMA = z.toJSONSchema(GENERATED_SCHEMA, { target: "draft-7" });

/** OKF 0.2's shared/per-source usage window. Dates remain authored YYYY-MM-DD strings. */
const USAGE_WINDOW_SCHEMA = z.looseObject({
  from: z.iso.date(),
  to: z.iso.date(),
});

/** One OKF 0.2 provenance source. Unknown producer extensions remain round-trip-safe. */
const SOURCE_SCHEMA = z.looseObject({
  resource: z.string().trim().min(1),
  id: z.string().trim().min(1).nullish(),
  title: z.string().trim().min(1).nullish(),
  author: ACTOR_SCHEMA.nullish(),
  usage_count: z.number().int().nonnegative().nullish(),
  last_modified: z.iso.date().nullish(),
  usage_window: USAGE_WINDOW_SCHEMA.nullish(),
});

/** The complete OKF 0.2 sources family, derived once for runtime and editor use. */
const SOURCES_SCHEMA = z.array(SOURCE_SCHEMA);
const SOURCES_JSON_SCHEMA = z.toJSONSchema(SOURCES_SCHEMA, { target: "draft-7" });
const USAGE_WINDOW_JSON_SCHEMA = z.toJSONSchema(USAGE_WINDOW_SCHEMA, { target: "draft-7" });

/**
 * OKF lifecycle and Lore task-progress vocabularies are deliberately disjoint. Only the task-rollup
 * one is a constant here: the lifecycle enum is per-type, owned by `profile.ts`
 * ({@link BUILTIN_LIFECYCLE_STATUS} plus anything the active profile declares) and materialized
 * into a validator on demand by {@link lifecycleStatusSchema}.
 */
const TASK_ROLLUP_STATUS_SCHEMA = z.enum(["todo", "in-progress", "done"]);
const STALE_AFTER_SCHEMA = z.iso.date();

/** One OKF verification event; a bare event is normalized conceptually as a one-item list. */
const VERIFICATION_EVENT_SCHEMA = z.looseObject({
  by: ACTOR_SCHEMA,
  at: z.iso.datetime({ offset: true }),
});
const VERIFIED_SCHEMA = z.union([VERIFICATION_EVENT_SCHEMA, z.array(VERIFICATION_EVENT_SCHEMA)]);

/** One typed parameter hole exposed by an OKF 0.2 Attested Computation. */
const COMPUTATION_PARAMETER_SCHEMA = z.looseObject({
  name: z.string().trim().min(1),
  type: z.string().trim().min(1),
  required: z.boolean(),
});

/** Run instructions plus the receipt fields a deterministic attester may inspect. */
const COMPUTATION_EXECUTOR_SCHEMA = z.looseObject({
  resource: z.string().trim().min(1),
  receipt: z.array(z.string().trim().min(1)).nullish(),
});

/** A deterministic, consumer-side attester resource. Lore only represents this path. */
const COMPUTATION_ATTESTER_SCHEMA = z.looseObject({
  resource: z.string().trim().min(1),
});

/** The complete OKF 0.2 section-10 frontmatter contract for the known computation type. */
const ATTESTED_COMPUTATION_SCHEMA = z.looseObject({
  runtime: z.string().trim().min(1),
  parameters: z.array(COMPUTATION_PARAMETER_SCHEMA).nullish(),
  computation: z.string().trim().min(1).nullish(),
  executor: COMPUTATION_EXECUTOR_SCHEMA.nullish(),
  attester: COMPUTATION_ATTESTER_SCHEMA.nullish(),
});
const ATTESTED_COMPUTATION_JSON_SCHEMA = z.toJSONSchema(ATTESTED_COMPUTATION_SCHEMA, { target: "draft-7" });
const ATTESTED_COMPUTATION_FIELDS: ReadonlySet<string> = new Set([
  "runtime",
  "parameters",
  "computation",
  "executor",
  "attester",
]);

/** Editor forms are generated from the same runtime validators. */
const TASK_ROLLUP_STATUS_JSON_SCHEMA = z.toJSONSchema(TASK_ROLLUP_STATUS_SCHEMA, { target: "draft-7" });
const STALE_AFTER_JSON_SCHEMA = z.toJSONSchema(STALE_AFTER_SCHEMA, { target: "draft-7" });
const VERIFIED_JSON_SCHEMA = z.toJSONSchema(VERIFIED_SCHEMA, { target: "draft-7" });

/** The longest a `summary` should be before lore warns it is no longer a one-liner (ADR-0006 §5). */
const SUMMARY_SOFT_LIMIT = 200;

/** Options for {@link validateFrontmatter}. */
export interface ValidateOptions {
  /** Sink for advisory warnings (unknown type, extra keys, summary). Absent → warnings are dropped. */
  warnings?: WarningCollector;
  /** The concept's repo-relative path, woven into diagnostics so a finding names its file. */
  path?: string;
  /** The active profile to validate against; defaults to the built-in {@link defaultProfile}. */
  profile?: Profile;
  /** Typed bundle semantics resolved from the root index; absent only for isolated concept APIs. */
  bundleState?: BundleState;
}

/** Narrow an arbitrary string to a type the `profile` (default: built-in) validates strictly-by-field. */
export function isKnownType(type: string, profile: Profile = defaultProfile()): boolean {
  return profile.types.has(type);
}

/**
 * Resolve a user-supplied `<type>` token to its canonical spelling in `profile`. `lore new`
 * accepts a type case-insensitively (`arc`, `ADR`, `reference`), so a token whose lower-case
 * form names a profile type returns that type's canonical casing (`Arc`, `ADR`, `Reference`) —
 * the value lore writes to `type:` and keys its schema by. A token that names a type's LOWER-KEBAB
 * slug resolves too (`attested-computation` → `Attested Computation`), which is the only way a
 * multi-word type is reachable from a command line: its `byLowerName` key contains a SPACE
 * (LCLI-534). An **unknown** type is a tolerated OKF producer extension: it is returned **trimmed
 * but otherwise verbatim** (the author's own casing preserved), never folded or rejected.
 *
 * Name beats slug when both match. That precedence is near-theoretical — a lower-cased name can
 * only equal a different type's slug if their slugs collide, which fails profile load — but the
 * order is fixed here so the two lookups can never be read as interchangeable.
 */
export function canonicalType(input: string, profile: Profile = defaultProfile()): string {
  const trimmed = input.trim();
  const lower = trimmed.toLowerCase();
  return profile.byLowerName.get(lower) ?? profile.bySlug.get(lower) ?? trimmed;
}

/**
 * The parenthetical the unknown-type warning appends after "validated on `type` only" (LCLI-537):
 * the profile's full valid type set, plus a nearest-match "did you mean" suggestion when one is
 * close enough to be worth surfacing. Exported so {@link import("../commands/types").runTypes} and
 * tests can reuse the exact wording `validateFrontmatter` emits.
 *
 * `case` (the profile's declared casing convention, {@link Profile.case}) intentionally plays no
 * part here: a same-name-different-casing typo never reaches this function at all —
 * {@link canonicalType}'s `byLowerName` lookup already resolves it upstream in
 * {@link validateFrontmatter}, so every input this function ever sees differs from every known type
 * by more than casing. The suggestion is a plain case-insensitive edit distance across the known
 * names instead ({@link nearestKnownType}).
 */
export function unknownTypeHint(type: string, profile: Profile): string {
  const known = [...profile.types.keys()];
  if (known.length === 0) {
    return "the active profile declares no types";
  }
  const suggestion = nearestKnownType(type, known);
  const knownList = `known types: ${known.join(", ")}`;
  return suggestion === undefined ? knownList : `did you mean "${suggestion}"? ${knownList}`;
}

/**
 * The closest known type name to `input` by case-insensitive Levenshtein edit distance, or
 * `undefined` when nothing is close enough to be a plausible typo rather than a coincidence. Ties
 * keep the first (declaration-order) candidate. The threshold scales with the input's length
 * (`max(2, ceil(length / 3))`) so a short name like `"ADR"` still needs a tight match while a
 * longer custom type name tolerates a couple more edits.
 */
function nearestKnownType(input: string, known: readonly string[]): string | undefined {
  const lower = input.trim().toLowerCase();
  let best: string | undefined;
  let bestDistance = Number.POSITIVE_INFINITY;
  for (const candidate of known) {
    const distance = levenshteinDistance(lower, candidate.toLowerCase());
    if (distance < bestDistance) {
      bestDistance = distance;
      best = candidate;
    }
  }
  const threshold = Math.max(2, Math.ceil(lower.length / 3));
  return best !== undefined && bestDistance <= threshold ? best : undefined;
}

/** Classic single-row Levenshtein edit distance (insert/delete/substitute), case-sensitive — callers fold case themselves. */
function levenshteinDistance(a: string, b: string): number {
  const row = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let diagonal = row[0] as number;
    row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const above = row[j] as number;
      row[j] = a[i - 1] === b[j - 1] ? diagonal : 1 + Math.min(diagonal, above, row[j - 1] as number);
      diagonal = above;
    }
  }
  return row[b.length] as number;
}

/**
 * The **required body sections** (`##` headings) a concept of `type` must carry under `profile` —
 * the per-type tier-2 section contract `lore validate` enforces as an **error** (ADR-0007). An
 * unknown (producer-extension) type yields `[]` (OKF tolerance: lore never imposes a section shape
 * on a type it does not own). The single source the validator reads.
 */
export function requiredSectionsFor(type: string, profile: Profile = defaultProfile()): readonly string[] {
  // Resolved through {@link canonicalType}, NOT looked up raw: the validator hands this the
  // document's own `type:` spelling, so a deprecated alias (`type: Story` after the Arc rename,
  // LCLI-554) missed the map and yielded `[]` — silently EXEMPTING every un-migrated document
  // from the section contract its canonical type declares, while the same document validated
  // fine on every other tier. An unknown type still resolves to itself and still yields `[]`.
  return profile.types.get(canonicalType(type, profile))?.requiredSections ?? [];
}

/**
 * The bundle sub-directory each story-convention type's concepts conventionally live under,
 * relative to the bundle root (`docs/`). These plural/acronym directory names are **not derivable**
 * from the type by any single rule (the bundle uses the acronym `adr`, the singular `reference`, and
 * the plurals `runbooks`/`specs`), so they are a lore built-in convenience map — independent of the
 * profile, which (by its finalized grammar) carries no per-type directory. A type outside this map
 * (a producer extension, or a custom-profile type) falls back to its LOWER-KEBAB slug.
 */
const TYPE_DIRECTORIES: Readonly<Record<string, string>> = Object.freeze({
  Epic: "epics",
  Arc: "arcs",
  // The deprecated `Story` SPELLING keeps its pre-rename directory until 1.0.0 (ODOC-262,
  // LCLI-570): `lore new story` writes `type: Arc` into docs/stories/, so lore's own README
  // quickstart and consumers asserting the folder keep working. Keyed on the spelling the input
  // matched, not the canonical type -- see {@link typeDirectory}. Removed with the alias at 1.0.0.
  Story: "stories",
  Spec: "specs",
  ADR: "adr",
  Runbook: "runbooks",
  Reference: "reference",
  // Standard (DEC-167 (3), LCLI-687): standards live in docs/standards/ (DEC-167 (2)), and a Standard
  // is a many-instance type like Epic/Arc/Spec/Runbook, so it takes the plural directory rather than
  // the single-doc slug fallback Constitution/Constants use.
  Standard: "standards",
});

/**
 * The bundle sub-directory a concept of `type` is scaffolded into: the {@link TYPE_DIRECTORIES}
 * convention for a story-convention type, else the type's {@link slugForTypeName LOWER-KEBAB slug}
 * (so `lore new "QA Plan" …` lands under `docs/qa-plan/`, never `docs/qa plan/`). Using the slug —
 * not a bare lower-case — keeps a multi-word/space-containing profile type from yielding an invalid
 * path segment. Returns a path segment relative to the bundle root, never including `docs/` itself.
 * A caller may always override the computed path (`lore new … --out`).
 *
 * `spelling`, when given, is the alias the caller's input actually matched ({@link matchedAlias});
 * a map entry keyed on it wins over the canonical type's own. That is how `lore new story` lands in
 * `docs/stories/` while writing `type: Arc` (ODOC-262). Omitted, the lookup is by `type` alone.
 */
export function typeDirectory(type: string, spelling?: string): string {
  const bySpelling = spelling === undefined ? undefined : TYPE_DIRECTORIES[spelling];
  return bySpelling ?? TYPE_DIRECTORIES[type] ?? slugForTypeName(type);
}

/**
 * The declared alias `input` resolved through (in the alias's own declared casing), or `undefined`
 * when `input` named a canonical type, an unknown type, or nothing. Matched the same two ways
 * {@link canonicalType} matches -- lower-cased name, then slug -- so `STORY`, `story` and `Story`
 * all return `"Story"`. `lore new` passes it to {@link typeDirectory} as the `spelling` that picks
 * the output directory (ODOC-262); the written `type:` stays canonical regardless.
 */
export function matchedAlias(input: string, profile: Profile = defaultProfile()): string | undefined {
  const lower = input.trim().toLowerCase();
  const aliases = profile.types.get(canonicalType(input, profile))?.aliases ?? [];
  return (
    aliases.find((alias) => alias.toLowerCase() === lower) ?? aliases.find((alias) => slugForTypeName(alias) === lower)
  );
}

/** Warning kind for a malformed Lore task rollup on OKF 0.3; `check` and `validate` report it as an error. */
export const LORE_TASK_ROLLUP_KIND = "lore-task-rollup";

/** Keys whose empty list stays a list in the lenient profile view; scalar OKF fields treat it as absent. */
const LIST_VALUED_OKF_FIELDS: ReadonlySet<string> = new Set([
  "tags",
  "sources",
  "verified",
  "parameters",
  "superseded_by",
]);

/** Keys for which OKF 0.3 reads one item as a list of one (§11.2 rule 2). */
const ONE_ITEM_LIST_FIELDS: ReadonlySet<string> = new Set(["tags", "sources", "verified", "parameters"]);

/**
 * A copy of `fm` for **lore's own** 0.3 rules only: absent OKF fields dropped, scalar tags read as one
 * tag. A rule the project wrote never sees it — see {@link projectRuleIssues}.
 */
function okfView(fm: Record<string, unknown>): Record<string, unknown> {
  const view: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(fm)) {
    if (OKF_OPTIONAL_FIELDS.has(key)) {
      if (value === null || value === "") continue;
      if (Array.isArray(value) && value.length === 0 && !LIST_VALUED_OKF_FIELDS.has(key)) continue;
      view[key] = key === "tags" && !Array.isArray(value) ? [value] : value;
    } else {
      view[key] = value;
    }
  }
  return view;
}

const describeFieldIssues: FieldIssueDescriber = (error) => error.issues.map((issue) => issue.message).join("; ");

interface VersionedContext {
  /** The canonical type for type-specific semantics; a generic spelling keeps its own text. */
  readonly canonical: string;
  /** Whether the page is a generic concept, so no profile type's rules apply to it. */
  readonly generic: boolean;
  /** Keys already warned by another check, so one of lore's schema issues is not repeated. */
  readonly warnedKeys: Set<string>;
}

/**
 * Whether 0.3 reads a page's `type` as a generic concept: it resolves to a profile type but is not
 * spelled as that type's name or one of its aliases. Always false before 0.3. Surrounding whitespace
 * is no other spelling: every caller, with the trimmed or the written value, gets the same answer.
 */
export function isGenericSpelling(writtenType: string, profile: Profile): boolean {
  if (okfCapabilities(profile.okfVersion).optionalFieldProblem !== "warning") return false;
  const type = writtenType.trim();
  const compiled = profile.types.get(canonicalType(type, profile));
  return compiled !== undefined && type !== compiled.name && !compiled.aliases.includes(type);
}

/** The message for a page {@link isGenericSpelling} calls generic; `lore check` and the loader share it. */
export function genericSpellingMessage(type: string, where: string, profile: Profile): string {
  const name = canonicalType(type, profile);
  return `\`type\` ${JSON.stringify(type)}${where} is not the profile spelling "${name}"; kept as written and validated as a generic concept (${unknownTypeHint(type, profile)})`;
}

function issueKey(issue: { readonly path: readonly PropertyKey[] }): string | undefined {
  const key = issue.path[0];
  return typeof key === "string" ? key : undefined;
}

function reportsMissingRequired(
  issue: { readonly path: readonly PropertyKey[] },
  fm: Record<string, unknown>,
): boolean {
  const key = issueKey(issue);
  return issue.path.length === 1 && key !== undefined && (fm[key] === undefined || !Object.hasOwn(fm, key));
}

/** The other form OKF 0.3 reads `fm[key]` as: a list of its one item, or no key at all when absent. */
function otherOkfForm(fm: Record<string, unknown>, key: string): Record<string, unknown> | undefined {
  if (!Object.hasOwn(fm, key)) return undefined;
  const value = fm[key];
  if (isAbsent(value)) {
    if (!OKF_OPTIONAL_FIELDS.has(key)) return undefined;
    const { [key]: _absent, ...rest } = fm;
    return rest;
  }
  return ONE_ITEM_LIST_FIELDS.has(key) && !Array.isArray(value) ? { ...fm, [key]: [value] } : undefined;
}

/**
 * The 0.3 issues of the rules the **project** wrote. Each rule is given the page's own value, so a rule
 * for text accepts text. Only where that value fails is the other form OKF reads it as tried, so a
 * rule for a list also accepts one item, and an absent value passes an optional rule.
 */
function projectRuleIssues(compiled: CompiledType, fm: Record<string, unknown>): z.core.$ZodIssue[] {
  const written = compiled.schema.safeParse(fm);
  if (written.success) return [];
  const byKey = new Map<string, z.core.$ZodIssue[]>();
  for (const issue of written.error.issues) {
    const key = issueKey(issue);
    if (key === undefined || !isProjectRuledKey(compiled, key)) continue;
    byKey.set(key, [...(byKey.get(key) ?? []), issue]);
  }
  const issues: z.core.$ZodIssue[] = [];
  for (const [key, own] of byKey) {
    const other = otherOkfForm(fm, key);
    if (other === undefined) {
      issues.push(...own);
      continue;
    }
    const retried = compiled.schema.safeParse(other);
    const remaining = retried.success ? [] : retried.error.issues.filter((issue) => issueKey(issue) === key);
    if (remaining.length === 0) continue;
    // Report what is wrong with the item, not that one item is no list, when the rule wants a list.
    const wantsList = own.some((issue) => issue.code === "invalid_type" && issue.expected === "array");
    issues.push(...(wantsList && !isAbsent(fm[key]) ? remaining : own));
  }
  return issues;
}

/**
 * Validate a frontmatter object against `options.profile` (default: built-in), **throwing** on an
 * error-tier problem and **recording** warning-tier ones on `options.warnings`. It never mutates
 * `fm` — the caller keeps the verbatim object so byte-stable round-tripping is preserved (ADR-0011).
 * It **returns the resolved type** (the `type` value, trimmed). Behavior by tier:
 *
 * - Missing/empty `type` → throw (`validation`). This is the OKF 0.2 §11 floor (0.1 §9).
 * - Unknown `type` → warn (tagged `"unknown-type"` on `options.warnings`, LCLI-538 — see
 *   {@link Profile.strictTypes} for who reads that tag and escalates it); the type-only floor
 *   already passed, so nothing else is checked and every key is preserved (OKF tolerance). This
 *   function's own throw/warn split is unaffected by `profile.strictTypes` — it is never
 *   consulted here; escalation happens at the three call sites {@link Profile.strictTypes} names.
 * - Known `type` with a mistyped field → throw (`validation`) citing the field(s). A `type`
 *   carrying surrounding whitespace, or spelled in a different casing than the profile's
 *   canonical form (`arc` for `Arc`), classifies via {@link canonicalType} — so it is
 *   looked up and validated against that type's *real* schema — and then fails the schema's
 *   `type` literal check loudly here, rather than being silently demoted to an unvalidated
 *   unknown type. Only the lookup key is folded; `fm` itself is never rewritten (ADR-0011).
 * - Known `type` with extra keys → one warning per extra key.
 * - Missing or over-long (~{@link SUMMARY_SOFT_LIMIT}-char) `summary` → warn.
 */
export function validateFrontmatter(fm: Record<string, unknown>, options: ValidateOptions = {}): string {
  const baseProfile = options.profile ?? defaultProfile();
  const profile = options.bundleState === undefined ? baseProfile : profileForBundle(baseProfile, options.bundleState);
  const where = options.path ? ` in ${options.path}` : "";
  const type = requireType(fm, where, options.path);
  const caps = okfCapabilities(profile.okfVersion);
  const lenient = caps.optionalFieldProblem === "warning";
  const canonical = canonicalType(type, profile);
  const compiled = profile.types.get(canonical);
  const generic = isGenericSpelling(type, profile);
  const context: VersionedContext = {
    canonical: generic ? type : canonical,
    generic,
    warnedKeys: new Set<string>(),
  };

  validateVersionedFrontmatter(fm, type, profile, where, options.path, options.warnings, context);
  // Version-independent (DEC-192): the OKF lifecycle `status` enum holds on EVERY OKF version.
  validateLifecycleStatus(fm, type, profile, where, options.path, options.warnings, context);

  if (generic && compiled !== undefined) {
    // A profile type spelled differently from its canonical name/alias is a generic concept in 0.3.
    // It is a type the profile does not declare, so it carries the kind `strict_types` escalates.
    options.warnings?.add(genericSpellingMessage(type, where, profile), "unknown-type");
    return type;
  }
  if (compiled === undefined) {
    // Unknown type: the non-empty-`type` floor (OKF 0.2 §11; 0.1 §9) is already satisfied, so this is a
    // tolerated producer extension — warn, validate nothing further, leave every key untouched. The
    // warning names the valid set (and a nearest-match suggestion, when one is close enough) so the
    // caller can self-correct without hand-reading `.lore/profile.toml`/`.lore/schemas/*.json` — see
    // `unknownTypeHint` (LCLI-537; previously this named only the rejected value).
    options.warnings?.add(
      `unknown type "${type}"${where}; validated on \`type\` only (${unknownTypeHint(type, profile)})`,
      "unknown-type",
    );
    return type;
  }

  // On 0.3 only a rule the project wrote refuses the page, whatever else was warned for that key.
  const refusing = lenient ? projectRuleIssues(compiled, fm) : (compiled.schema.safeParse(fm).error?.issues ?? []);
  if (refusing.length > 0) {
    const error = new z.ZodError(refusing);
    const hint = "fix the field(s) named above to match the type's schema, or run `lore validate`";
    throw new LoreError(
      "validation",
      `invalid ${type} frontmatter${where}: ${describeIssues(error)}`,
      hint,
      { path: options.path, type, issues: issueList(error) },
      inStartedName(hint),
    );
  }
  if (lenient) {
    const advisory = (compiled.schema.safeParse(okfView(fm)).error?.issues ?? []).filter((issue) => {
      const key = issueKey(issue);
      return key === undefined || !isProjectRuledKey(compiled, key);
    });
    addLoreRuleWarnings(advisory, fm, type, where, options.warnings, context.warnedKeys);
  }

  const isIndex = options.path !== undefined && posix.basename(options.path) === "index.md";
  const isRootIndex = isRootIndexPath(options.path);
  warnExtraKeys(fm, compiled, where, options.warnings, isIndex, isRootIndex, profile, context.warnedKeys);
  warnSummary(fm, caps.summaryKey, where, options.warnings);
  return type;
}

/** Turn the 0.3 schema issues of lore's own rules into advisory warnings (never an error). */
function addLoreRuleWarnings(
  issues: readonly z.core.$ZodIssue[],
  fm: Record<string, unknown>,
  type: string,
  where: string,
  warnings: WarningCollector | undefined,
  warnedKeys: ReadonlySet<string>,
): void {
  if (warnings === undefined) return;
  const missing: string[] = [];
  const reportedPaths = new Set<string>();
  for (const issue of issues) {
    const key = issueKey(issue);
    if (key !== undefined && warnedKeys.has(key)) continue;
    if (reportsMissingRequired(issue, fm)) {
      if (key !== undefined && !missing.includes(key)) missing.push(key);
      continue;
    }
    const path = issue.path.join(".");
    if (reportedPaths.has(path)) continue;
    reportedPaths.add(path);
    warnings.add(`\`${path || "(root)"}\`${where} is malformed: ${issue.message}; the value is kept as written`);
  }
  if (missing.length > 0) {
    warnings.add(`${type}${where} is missing required field${missing.length === 1 ? "" : "s"}: ${missing.join(", ")}`);
  }
}

/**
 * The OKF lifecycle `status` enum (DEC-192, LCLI-669): `draft`/`stable`/`deprecated` as the
 * BUILT-IN default. A `status` outside the effective enum is a defect — `superseded` in
 * particular was written by `lore supersede` on 0.1 bundles but has never been a valid value, and
 * every profile's emitted `adr.schema.json` has always declared the three.
 *
 * **The effective enum, not the built-in one (DEC-192 (4), LCLI-723).** When the active profile
 * declares its own `status` enum, THAT is the vocabulary an ADR is judged against, and the built-in
 * triple is only the fallback for a profile that declares none. Reading it from the compiled type
 * here rather than hard-coding the built-in triple is what puts this check and the emitted schema
 * ({@link schemaForVersion}) on one source: a `[draft, approved]` profile used to EMIT its own enum
 * while LOAD enforced the built-in, so a document its own committed schema declared valid was
 * rejected at load.
 *
 * SCOPE, because "every OKF version" needs one qualification: on OKF 0.2 the enum governs `status`
 * for every type, but on OKF 0.1 `status` IS the task-rollup key for task-coupled types
 * (`check.ts`'s version-selected rollup: `status` on 0.1, `lore_task_status` on 0.2), whose
 * vocabulary is `todo`/`in-progress`/`done`. So on 0.1 the enum applies only where `status` is the
 * LIFECYCLE field — ADR documents. Enforcing it more broadly would reject every 0.1 task-coupled
 * `status` and break the rollup it is not about (DEC-192 as read by the leader, 2026-10-14).
 */
function validateLifecycleStatus(
  fm: Record<string, unknown>,
  type: string,
  profile: Profile,
  where: string,
  path: string | undefined,
  warnings: WarningCollector | undefined,
  context: VersionedContext,
): void {
  if (!Object.hasOwn(fm, "status")) return;
  const canonical = canonicalType(type, profile);
  const caps = okfCapabilities(profile.okfVersion);
  if (!caps.lifecycleStatusOnEveryType && canonical !== "ADR") return;
  if (caps.optionalFieldProblem === "warning" && isAbsent(fm.status)) return;
  // An unknown type — an OKF producer extension this profile cannot speak for — falls back to the
  // built-in triple, which is the only vocabulary available for it (and what lore has always
  // enforced there).
  const compiled = context.generic ? undefined : profile.types.get(canonical);
  const effective = compiled?.lifecycleStatusEnum ?? BUILTIN_LIFECYCLE_STATUS;
  const result = lifecycleStatusSchema(effective).safeParse(fm.status);
  if (result.success) return;
  if (caps.optionalFieldProblem === "warning" && compiled?.lifecycleStatusDeclared !== true) {
    const expected =
      effective.length <= 1 ? effective.join("") : `${effective.slice(0, -1).join(", ")} or ${effective.at(-1)}`;
    warnings?.add(`unknown \`status\` ${JSON.stringify(fm.status)}${where}; kept as written, expected ${expected}`);
    context.warnedKeys.add("status");
    return;
  }
  throw new LoreError(
    "validation",
    `invalid OKF lifecycle status${where}: ${describeIssues(result.error)} (got ${JSON.stringify(fm.status)})`,
    lifecycleStatusRemedy(effective),
    { path, key: "status", issues: issueList(result.error) },
  );
}

/**
 * The Zod validator for one effective lifecycle enum, memoized by its values (the same profile is
 * threaded through every concept of a bundle, and `defaultProfile()` is module-cached, so this map
 * holds one entry per distinct enum a run actually meets). Keyed on the values joined by a NUL,
 * which no status value can contain.
 */
const LIFECYCLE_STATUS_VALIDATORS = new Map<string, z.ZodType>();

/** The shared validator for `allowed` — see {@link LIFECYCLE_STATUS_VALIDATORS}. */
function lifecycleStatusSchema(allowed: readonly string[]): z.ZodType {
  const key = allowed.join("\u0000");
  const cached = LIFECYCLE_STATUS_VALIDATORS.get(key);
  if (cached !== undefined) return cached;
  const schema = z.enum([...allowed]);
  LIFECYCLE_STATUS_VALIDATORS.set(key, schema);
  return schema;
}

/** The Draft-7 editor form of one type's effective lifecycle enum, memoized on the same key. */
const LIFECYCLE_STATUS_JSON_SCHEMAS = new Map<string, Record<string, unknown>>();

/** See {@link LIFECYCLE_STATUS_JSON_SCHEMAS}; derives from the SAME validator the load check uses. */
function lifecycleStatusJsonSchema(type: CompiledType): Record<string, unknown> {
  const key = type.lifecycleStatusEnum.join("\u0000");
  const cached = LIFECYCLE_STATUS_JSON_SCHEMAS.get(key);
  if (cached !== undefined) return cached;
  const json = z.toJSONSchema(lifecycleStatusSchema(type.lifecycleStatusEnum), { target: "draft-7" }) as Record<
    string,
    unknown
  >;
  LIFECYCLE_STATUS_JSON_SCHEMAS.set(key, json);
  return json;
}

/** Whether `allowed` IS the built-in triple, by value — the two remedies below differ on it. */
function isBuiltinLifecycleEnum(allowed: readonly string[]): boolean {
  return (
    allowed.length === BUILTIN_LIFECYCLE_STATUS.length && allowed.every((v, i) => v === BUILTIN_LIFECYCLE_STATUS[i])
  );
}

/**
 * The remedy for an out-of-enum lifecycle `status`, naming the values that would have been
 * accepted. The built-in case keeps the CHANGELOG's one-line fix for the legacy `superseded`
 * marker, because that is the migration an existing 0.1 bundle actually needs; a profile-declared
 * enum names two things instead, since neither the legacy fix nor `lore_task_status` applies to a
 * bundle that has its own vocabulary.
 */
function lifecycleStatusRemedy(allowed: readonly string[]): string {
  const list = allowed.map((value) => `"${value}"`).join(", ");
  if (isBuiltinLifecycleEnum(allowed)) {
    return "set `status` to draft, stable, or deprecated; `status: superseded`, which an older `lore supersede` wrote on a 0.1 bundle, is the one-line fix in the CHANGELOG (`status: superseded` -> `status: deprecated`); Lore task progress belongs in `lore_task_status`";
  }
  return `set \`status\` to one of this profile's declared values (${list}); the built-in draft/stable/deprecated values do NOT apply here, because the active profile's \`status\` enum replaces them (DEC-192)`;
}

/** Validate and classify the OKF 0.2 frontmatter families without mutating authored data. */
function validateVersionedFrontmatter(
  fm: Record<string, unknown>,
  type: string,
  profile: Profile,
  where: string,
  path: string | undefined,
  warnings: WarningCollector | undefined,
  context: VersionedContext,
): void {
  const caps = okfCapabilities(profile.okfVersion);
  if (!caps.provenanceFields) {
    return;
  }
  const canonical = canonicalType(type, profile);
  const lenient = caps.optionalFieldProblem === "warning";
  const isComputation = lenient
    ? context.canonical === ATTESTED_COMPUTATION_TYPE
    : canonical === ATTESTED_COMPUTATION_TYPE && profile.types.has(canonical);
  if (lenient) {
    const findings = okfFieldFindings(fm, where, isComputation, describeFieldIssues);
    for (const message of findings.warnings) {
      warnings?.add(message);
    }
    for (const key of findings.keys) {
      context.warnedKeys.add(key);
    }
    validateTaskRollupLenient(fm, where, warnings);
    if (Object.hasOwn(fm, "timestamp")) {
      warnings?.add(
        `legacy key "timestamp"${where}; tolerated under OKF ${profile.okfVersion}, but new content should use generated.at`,
      );
    }
    return;
  }
  if (isComputation) {
    const result = ATTESTED_COMPUTATION_SCHEMA.safeParse(fm);
    if (!result.success) {
      throw new LoreError(
        "validation",
        `invalid ${ATTESTED_COMPUTATION_TYPE} contract${where}: ${describeIssues(result.error)}`,
        "set a non-empty `runtime` and fix the computation contract field(s) named above",
        { path, type: ATTESTED_COMPUTATION_TYPE, key: "runtime", issues: issueList(result.error) },
      );
    }
  }
  if (Object.hasOwn(fm, "generated") && fm.generated !== null) {
    const result = GENERATED_SCHEMA.safeParse(fm.generated);
    if (!result.success) {
      throw new LoreError(
        "validation",
        `invalid generated provenance${where}: ${describeIssues(result.error)}`,
        "set `generated.by` to a non-empty actor and `generated.at` to an ISO-8601 datetime",
        { path, issues: issueList(result.error) },
      );
    }
  }
  if (Object.hasOwn(fm, "sources")) {
    const result = SOURCES_SCHEMA.safeParse(fm.sources);
    if (!result.success) {
      throw new LoreError(
        "validation",
        `invalid sources provenance${where}: ${describeIssues(result.error)}`,
        "set `sources` to a list whose entries carry a non-empty `resource` and valid credibility signals",
        { path, key: "sources", issues: issueList(result.error) },
      );
    }
  }
  if (Object.hasOwn(fm, "usage_window")) {
    const result = USAGE_WINDOW_SCHEMA.safeParse(fm.usage_window);
    if (!result.success) {
      throw new LoreError(
        "validation",
        `invalid sources usage_window${where}: ${describeIssues(result.error)}`,
        "set `usage_window.from` and `usage_window.to` to YYYY-MM-DD dates",
        { path, key: "usage_window", issues: issueList(result.error) },
      );
    }
  }
  // The OKF lifecycle `status` enum is enforced for EVERY version (DEC-192), so its check lives in
  // {@link validateFrontmatter} above rather than here in the OKF 0.2-only family. `status` is a
  // base field every type can carry, and `superseded` was never a valid value in 0.1 either — the
  // profile's `adr.schema.json` has always declared [draft, stable, deprecated]. Enforcing it only
  // under 0.2 let an invalid status through silently on the legacy path.
  validateTaskRollup(fm, where, path);
  if (Object.hasOwn(fm, "stale_after")) {
    const result = STALE_AFTER_SCHEMA.safeParse(fm.stale_after);
    if (!result.success) {
      throw new LoreError(
        "validation",
        `invalid stale_after lifecycle date${where}: ${describeIssues(result.error)}`,
        "set `stale_after` to an absolute YYYY-MM-DD date",
        { path, key: "stale_after", issues: issueList(result.error) },
      );
    }
  }
  if (Object.hasOwn(fm, "verified")) {
    const result = VERIFIED_SCHEMA.safeParse(fm.verified);
    if (!result.success) {
      throw new LoreError(
        "validation",
        `invalid verification evidence${where}: ${describeIssues(result.error)}`,
        "set `verified` to one event or a list of events with an actor-valued `by` and ISO-8601 `at`",
        { path, key: "verified", issues: issueList(result.error) },
      );
    }
  }
  if (Object.hasOwn(fm, "timestamp")) {
    warnings?.add(
      `legacy key "timestamp"${where}; tolerated under OKF ${profile.okfVersion}, but new content should use generated.at`,
    );
  }
}

/** Validate Lore's own task-rollup key; it stays an error on every version that validates provenance. */
function validateTaskRollup(fm: Record<string, unknown>, where: string, path: string | undefined): void {
  if (!Object.hasOwn(fm, "lore_task_status")) return;
  const result = TASK_ROLLUP_STATUS_SCHEMA.safeParse(fm.lore_task_status);
  if (!result.success) {
    throw new LoreError(
      "validation",
      `invalid Lore task rollup${where}: ${describeIssues(result.error)}`,
      "set `lore_task_status` to todo, in-progress, or done; OKF lifecycle belongs in `status`",
      { path, key: "lore_task_status", issues: issueList(result.error) },
    );
  }
}

/**
 * 0.3 records a malformed `lore_task_status` as an error-kind warning so the page still loads;
 * `lore check` and `lore validate` escalate that kind back to an error finding.
 */
function validateTaskRollupLenient(
  fm: Record<string, unknown>,
  where: string,
  warnings: WarningCollector | undefined,
): void {
  if (!Object.hasOwn(fm, "lore_task_status") || isAbsent(fm.lore_task_status)) return;
  const result = TASK_ROLLUP_STATUS_SCHEMA.safeParse(fm.lore_task_status);
  if (result.success) return;
  warnings?.add(`invalid Lore task rollup${where}: ${describeIssues(result.error)}`, LORE_TASK_ROLLUP_KIND);
}

/**
 * Read a non-empty string `type` and return it **trimmed**, or throw the OKF 0.2 §11 / 0.1 §9 floor error.
 * Trimming the return means a `type` with accidental surrounding whitespace classifies on its real
 * value (so a known type is type-checked, not silently demoted to "unknown"); the frontmatter object
 * keeps the verbatim value. `path` is echoed on the error's `input.path` so a consumer gets a usable path.
 */
function requireType(fm: Record<string, unknown>, where: string, path: string | undefined): string {
  const type = fm.type;
  if (type === undefined || type === null) {
    throw pageError(
      where,
      "is missing a `type`",
      "every concept needs a `type:` field (OKF 0.2 §11; 0.1 §9); add one, e.g. `type: Reference`",
      { path },
    );
  }
  if (typeof type !== "string" || type.trim() === "") {
    throw pageError(
      where,
      "has an invalid `type` (must be a non-empty string)",
      'set `type` to a non-empty string; quote it if it looks like a number or date, e.g. `type: "2026"`',
      { path },
    );
  }
  return type.trim();
}

/**
 * Warn for each key on a *known*-type concept that its profile type does not declare. Diffs the
 * frontmatter's own keys against the compiled type's {@link CompiledType.declaredFields} (the
 * generated schema is loose, so these extras validated fine) — the tier-3 OKF-tolerance warning,
 * not an error. A key in `warnedKeys` (only ever filled on 0.3) already has its one warning.
 */
function warnExtraKeys(
  fm: Record<string, unknown>,
  compiled: CompiledType,
  where: string,
  warnings: WarningCollector | undefined,
  isIndex: boolean,
  isRootIndex: boolean,
  profile: Profile,
  warnedKeys: ReadonlySet<string>,
): void {
  if (warnings === undefined) {
    return;
  }
  for (const key of Object.getOwnPropertyNames(fm)) {
    if (warnedKeys.has(key)) continue;
    if (!compiled.declaredFields.has(key) && !isReservedKey(key, isIndex, isRootIndex, profile, compiled)) {
      warnings.add(`unknown key "${key}"${where}; preserved but not validated`);
    }
  }
}

/** Warn when the profile's summary key is absent or runs past the one-liner soft limit (ADR-0006 §5). */
function warnSummary(
  fm: Record<string, unknown>,
  key: "summary" | "description",
  where: string,
  warnings: WarningCollector | undefined,
): void {
  if (warnings === undefined) {
    return;
  }
  if (key === "summary") {
    const summary = fm.summary;
    if (summary === undefined || summary === null) {
      warnings.add(`missing \`summary\`${where}; add a one-line summary for indexes and query snippets`);
      return;
    }
    if (typeof summary === "string") {
      warnSummaryLength(summary, "summary", where, warnings);
    }
    return;
  }
  const description = fm.description;
  let textKey: "description" | "summary" = "description";
  let text: string | undefined = typeof description === "string" && !isAbsent(description) ? description : undefined;
  if (text === undefined && typeof fm.summary === "string" && !isAbsent(fm.summary)) {
    text = fm.summary;
    textKey = "summary";
  }
  if (text !== undefined) {
    warnSummaryLength(text, textKey, where, warnings);
    return;
  }
  if (!isAbsent(description) || !isAbsent(fm.summary)) {
    // A present non-text value was already reported as malformed; never convert it to text.
    return;
  }
  warnings.add(`missing \`description\`${where}; add a one-line summary for indexes and query snippets`);
}

function warnSummaryLength(
  summary: string,
  key: "summary" | "description",
  where: string,
  warnings: WarningCollector,
): void {
  const codePointLength = [...summary].length;
  if (codePointLength > SUMMARY_SOFT_LIMIT) {
    warnings.add(`\`${key}\`${where} is ${codePointLength} chars; keep it under ~${SUMMARY_SOFT_LIMIT} (one sentence)`);
  }
}

/**
 * Project one Zod issue onto its `{ path, message }` pair — the single source of the dotted-path
 * rendering, so the human message and the JSON envelope's `input.issues` can never spell a nested
 * path two different ways if Zod's issue shape changes.
 */
function projectIssue(issue: z.core.$ZodIssue): { path: string; message: string } {
  return { path: issue.path.join("."), message: issue.message };
}

/** Flatten Zod issues to a single-line, human "field: reason; field: reason" string. */
function describeIssues(error: z.ZodError): string {
  return error.issues
    .map((issue) => {
      const { path, message } = projectIssue(issue);
      return `${path || "(root)"}: ${message}`;
    })
    .join("; ");
}

/** Project Zod issues onto a plain, JSON-safe array for the error envelope's `input`. */
function issueList(error: z.ZodError): Array<{ path: string; message: string }> {
  return error.issues.map(projectIssue);
}

// ── JSON Schema emission + editor modeline (ADR-0006 §3) ───────────────────────
//
// The generated profile already carries each type's Draft-7 JSON Schema
// ({@link CompiledType.jsonSchema}); `lore init` writes one per type under `.lore/schemas/`.
// This module owns the **filename + modeline conventions** that bind a doc to its schema, kept
// here beside the validator so the emitter, the modeline writer, and the runtime check can never
// disagree about what a type's schema is called or where it lives.

/** Where lore writes the emitted JSON Schemas, relative to the repo root (ADR-0013). */
export const SCHEMAS_DIR = ".lore/schemas";

/**
 * The on-disk filename for a type's JSON Schema: its LOWER-KEBAB slug plus `.schema.json`
 * (`Reference` → `reference.schema.json`, `QA Plan` → `qa-plan.schema.json` — AC#7). For the
 * single-word story-convention types the slug equals the lower-cased name, so the filenames are
 * unchanged from before the profile existed (the committed modelines in this bundle still resolve).
 * The single source of the convention, shared by the scaffolder and {@link schemaModeline}.
 */
export function schemaFileName(type: string): string {
  return `${slugForTypeName(type)}.schema.json`;
}

/**
 * The editor modeline for a concept at `docPath` of `type` — the comment
 * `# yaml-language-server: $schema=<relative path to .lore/schemas/<slug>.schema.json>` (ADR-0006 §3).
 * The `$schema` path is computed **relative to the document's own directory** with POSIX separators,
 * so it resolves identically on every consumer regardless of how deep the doc sits. Pure and
 * filesystem-free.
 */
export function schemaModeline(docPath: string, type: string, schemasDir: string = SCHEMAS_DIR): string {
  const relDir = posix.relative(posix.dirname(docPath), schemasDir);
  return `# yaml-language-server: $schema=${posix.join(relDir, schemaFileName(type))}`;
}

/** A single emitted JSON Schema file: its `<dir>`-relative path and the exact bytes to write. */
export interface SchemaFile {
  /** `<dir>/<slug>.schema.json`, POSIX-joined (`.lore/schemas/reference.schema.json`). */
  readonly path: string;
  /** The type's Draft-7 JSON Schema, two-space pretty-printed with one trailing newline (the byte contract). */
  readonly contents: string;
}

/** Options for {@link emitSchemaFiles}. */
export interface EmitSchemaFilesOptions {
  /** Directory the files are placed under (default {@link SCHEMAS_DIR}). */
  readonly dir?: string;
  /** Emit only this one compiled type; default: every type in the profile, in declaration order. */
  readonly only?: CompiledType;
}

/**
 * The emitted JSON Schema files for a `profile` — one {@link SchemaFile} per type (or just
 * `options.only`), each the type's generated Draft-7 JSON Schema pretty-printed with a two-space
 * indent and a single trailing newline (the committed byte contract), placed under `options.dir`.
 * Pure and deterministic: the same profile always yields the same files in the same order. This is
 * the **single source** `lore init` ({@link import("./scaffold").buildScaffold}) and
 * `lore schema export` share, so a scaffolded schema file and a re-exported one are byte-identical.
 */
export function emitSchemaFiles(profile: Profile, options: EmitSchemaFilesOptions = {}): SchemaFile[] {
  const dir = options.dir ?? SCHEMAS_DIR;
  const types = options.only ? [options.only] : [...profile.types.values()];
  // Computed over the WHOLE profile even under `only`: the stamp names the profile a file came
  // from, not the one type in it, so a `--type` export and a full export stamp identically.
  const digest = profileDigest(profile);
  return types.flatMap((type) => {
    const contents = `${JSON.stringify(stampSchema(schemaForVersion(type, profile), digest), null, 2)}\n`;
    // A type's DEPRECATED ALIASES each get a byte-identical file of their own (LCLI-553), so a
    // consumer who references `.lore/schemas/<oldSlug>.schema.json` by path keeps resolving across
    // a type rename. Emitting them HERE rather than special-casing the drift gate is what makes
    // them owned rather than orphaned: `schemaDriftFindings` defines "owned" as whatever this
    // emitter produces, so one change buys both the file and its ownership.
    //
    // Emitted under a single-`--type` export too. A `--type` export that skipped them would leave
    // the bundle reporting the alias file as `missing` until the next full export — the drift gate
    // compares against a FULL regeneration regardless of how the last export was scoped.
    return [type.name, ...type.aliases].map((spelling) => ({
      path: posix.join(dir, schemaFileName(spelling)),
      contents,
    }));
  });
}

// ── Generator stamp (LCLI-565; spec: docs/specs/committed-schema-generator-stamp.md) ─────────────

/**
 * The top-level key every emitted schema file carries its provenance under. `x-`-prefixed so JSON
 * Schema validators and the editor language servers reading these files through the `$schema`
 * modeline treat it as an inert unknown keyword.
 */
export const GENERATOR_STAMP_KEY = "x-lore-generator";

/**
 * The domain tag hashed ahead of the projection. It is the projection's VERSION: bump it only
 * together with a deliberate change to what {@link profileDigest} projects, and ship a rollout
 * note with that release, because every committed stamp in every repository then stops matching.
 */
const PROFILE_DIGEST_PROJECTION = "lore-profile-digest/1";

/**
 * The profile digest stamped into every emitted schema as `x-lore-generator.profileDigest`:
 * `sha256:<64 hex>` over a canonical projection of the compiled profile's TYPE DEFINITIONS. It is
 * the ONLY key `lore check` and `lore schema export` use to decide whether an orphaned schema is
 * this binary's own (prune affirmed) or unattributable (never pruned). No lore version is part of
 * it, by ruling: a version would change every release whether or not the profile did.
 *
 * STABILITY CONTRACT — the digest is taken over exactly this, and nothing else:
 *
 *   - the tag {@link PROFILE_DIGEST_PROJECTION};
 *   - every declared type, in profile declaration order, as `[name, slug, aliases, fields]`:
 *     - `name`: the canonical OKF `type` spelling;
 *     - `slug`: its LOWER-KEBAB slug (the schema file stem);
 *     - `aliases`: its deprecated alias spellings, in declaration order (LCLI-553);
 *     - `fields`: every declared field name (base, then own, then lore's reserved coupling fields)
 *       in declaration order, each as `[name, required]`.
 *
 * Serialized with `JSON.stringify` of nested ARRAYS only — never objects — so no key order, and no
 * serializer default, can enter the bytes. Deliberately EXCLUDED, so they can change without
 * moving any repository's digest: field kinds, enums, list item shapes and editor defaults; the
 * OKF-version-conditional families {@link schemaForVersion} adds; required body sections;
 * templates; and every `[profile]` scalar (`name`, `case`, `resource_base`, `strict_types`,
 * `okf_version`). A change to one of those alters a schema's BYTES and so still surfaces as
 * `stale` (rewrite), which is recoverable from git; it just does not alter attribution.
 *
 * INCLUDED, and therefore a fleet-wide rollout event when a built-in changes: adding, removing or
 * renaming a type or alias; adding or removing a field, INCLUDING a reserved coupling field every
 * type carries; flipping a field's requiredness. Any change to this list or to the serialization
 * is a projection change and must bump {@link PROFILE_DIGEST_PROJECTION}.
 */
export function profileDigest(profile: Profile): string {
  const projection = [...profile.types.values()].map((type) => [
    type.name,
    type.slug,
    [...type.aliases],
    [...type.declaredFields].map((field) => [field, type.requiredFields.has(field)]),
  ]);
  const bytes = JSON.stringify([PROFILE_DIGEST_PROJECTION, projection]);
  return `sha256:${createHash("sha256").update(bytes, "utf8").digest("hex")}`;
}

/**
 * `schema` with the generator stamp inserted directly after `$schema` (or first, if a schema has
 * no `$schema`), so every emitted file reads `$schema`, then its provenance, then its shape.
 */
function stampSchema(schema: Record<string, unknown>, digest: string): Record<string, unknown> {
  const stamp = { [GENERATOR_STAMP_KEY]: { profileDigest: digest } };
  if (!("$schema" in schema)) {
    return { ...stamp, ...schema };
  }
  const { $schema, ...rest } = schema;
  return { $schema, ...stamp, ...rest };
}

/**
 * A schema file name (or path) as a case-insensitive, normalization-insensitive filesystem — APFS,
 * NTFS — compares it. Two names with the same fold may be ONE file on disk, so neither the drift
 * gate nor the export's prune pass may treat a case variant of an owned schema as an orphan
 * (LCLI-565 review).
 */
export function foldSchemaName(name: string): string {
  return name.normalize("NFC").toLowerCase();
}

/**
 * The `profileDigest` a committed schema file's bytes carry, or `null` when it carries none: not
 * JSON, not an object, no {@link GENERATOR_STAMP_KEY}, or a digest that is not a string. Every one
 * of those means "this binary cannot attribute the file", which is exactly how the caller treats
 * `null` — there is deliberately no distinction between "unstamped" and "unreadable" here, because
 * neither may ever lead to a prune.
 */
export function readGeneratorStamp(contents: string): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(contents);
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return null;
  }
  const stamp = (parsed as Record<string, unknown>)[GENERATOR_STAMP_KEY];
  if (stamp === null || typeof stamp !== "object" || Array.isArray(stamp)) {
    return null;
  }
  const digest = (stamp as Record<string, unknown>).profileDigest;
  return typeof digest === "string" ? digest : null;
}

function keepOnlyRootSchemaKeyword(schema: Record<string, unknown>): Record<string, unknown> {
  const { $schema, ...rest } = schema;
  const cleaned = withoutSchemaKeywords(rest) as Record<string, unknown>;
  return $schema === undefined ? cleaned : { $schema, ...cleaned };
}

/** A project's list rule for a key OKF 0.3 may write as one item, in the editor form that admits both. */
function orOneItem(key: string, schema: unknown): unknown {
  if (!ONE_ITEM_LIST_FIELDS.has(key) || schema === null || typeof schema !== "object") return schema;
  const { type, items, anyOf } = schema as Record<string, unknown>;
  if (type === "array") return items === undefined ? schema : { anyOf: [schema, items] };
  return Array.isArray(anyOf) ? { ...schema, anyOf: anyOf.map((branch) => orOneItem(key, branch)) } : schema;
}

/**
 * Add the 0.2 shared families and the type-specific computation contract to editor schemas. Exported
 * (beyond {@link emitSchemaFiles}'s own use) so `lore types` ({@link import("../commands/types").runTypes}
 * via {@link import("./type-vocabulary").buildTypeVocabulary}) reports the SAME effective field set that
 * ships to `.lore/schemas/*.json` — a caller asking "what fields does this type actually carry" would
 * otherwise see the profile-declared fields alone and miss the version-conditional OKF 0.2 families,
 * which is not what "the active type vocabulary" means for a 0.2 bundle.
 */
export function schemaForVersion(type: CompiledType, profile: Profile): Record<string, unknown> {
  const schema = type.jsonSchema;
  const caps = okfCapabilities(profile.okfVersion);
  if (!caps.provenanceFields) {
    return schema;
  }
  const properties = (schema.properties ?? {}) as Record<string, unknown>;
  if (caps.optionalFieldProblem === "warning") {
    const optional = (value: unknown): Record<string, unknown> => optionalOkfEditorSchema(value);
    const required = new Set<string>(((schema.required ?? []) as string[]).map(String));
    const baseProperties: Record<string, unknown> = { ...properties };
    for (const key of ["title", "description", "resource"]) {
      if (!required.has(key) && baseProperties[key] !== undefined) {
        baseProperties[key] = optional(baseProperties[key]);
      }
    }
    const computationProperties =
      type.name === ATTESTED_COMPUTATION_TYPE
        ? {
            runtime: optional(OKF_TEXT_JSON_SCHEMA),
            parameters: optional(OKF_PARAMETERS_JSON_SCHEMA),
            computation: optional(OKF_TEXT_JSON_SCHEMA),
            executor: optional(OKF_EXECUTOR_JSON_SCHEMA),
            attester: optional(OKF_ATTESTER_JSON_SCHEMA),
          }
        : {};
    const built = {
      ...schema,
      properties: {
        ...baseProperties,
        generated: optional(OKF_GENERATED_JSON_SCHEMA),
        sources: optional(OKF_SOURCES_JSON_SCHEMA),
        usage_window: optional(OKF_USAGE_WINDOW_JSON_SCHEMA),
        verified: optional(OKF_VERIFIED_JSON_SCHEMA),
        status: optional(lifecycleStatusJsonSchema(type)),
        stale_after: optional(OKF_STALE_AFTER_JSON_SCHEMA),
        lore_task_status: optional(TASK_ROLLUP_STATUS_JSON_SCHEMA),
        ...computationProperties,
        tags: optional(OKF_TAGS_JSON_SCHEMA),
        superseded_by: optional(OKF_SUPERSEDED_BY_JSON_SCHEMA),
      },
    };
    // A rule the project wrote stays in the editor schema. `status` already carries its own enum.
    const merged = built.properties as Record<string, unknown>;
    for (const key of Object.keys(merged)) {
      if (key !== "status" && properties[key] !== undefined && isProjectRuledKey(type, key)) {
        const own = orOneItem(key, properties[key]);
        merged[key] = type.requiredFields.has(key) ? own : optional(own);
      }
    }
    return keepOnlyRootSchemaKeyword(built);
  }
  const computationProperties =
    type.name === ATTESTED_COMPUTATION_TYPE
      ? ((ATTESTED_COMPUTATION_JSON_SCHEMA.properties ?? {}) as Record<string, unknown>)
      : {};
  const required = [...((schema.required ?? []) as string[])];
  if (type.name === ATTESTED_COMPUTATION_TYPE && !required.includes("runtime")) {
    required.push("runtime");
  }
  return {
    ...schema,
    required,
    properties: {
      ...properties,
      generated: GENERATED_JSON_SCHEMA,
      sources: SOURCES_JSON_SCHEMA,
      usage_window: USAGE_WINDOW_JSON_SCHEMA,
      verified: VERIFIED_JSON_SCHEMA,
      // THE EFFECTIVE ENUM, not the built-in one (DEC-192 (4), LCLI-723). A profile that declares
      // its own `status` enum must see it here too, or the editor schema and the load check
      // disagree again — the emitted schema declaring a `[draft, approved]` profile's values while
      // `validateLifecycleStatus` rejected them was the reported defect. For a profile that
      // declares NO enum this is byte-identical to the built-in enum it has always emitted.
      status: lifecycleStatusJsonSchema(type),
      stale_after: STALE_AFTER_JSON_SCHEMA,
      lore_task_status: TASK_ROLLUP_STATUS_JSON_SCHEMA,
      ...computationProperties,
    },
  };
}
