/**
 * profile.ts — the declarative type profile: lore's type vocabulary as **data**.
 *
 * Per [ADR-0006](../../docs/adr/0006-schema-types-templates.md) (amended by LORE-46),
 * the OKF type system is **profile-driven**: a committed, declarative
 * `.lore/profile.toml` is the single source of truth for the type vocabulary, each
 * type's frontmatter shape, its required body sections, and its template. lore
 * **generates** its runtime Zod validators and the editor Draft-7 JSON Schemas *from*
 * the profile at load — inverting the old "Zod-in-code is the source of truth" so a
 * project can add or retype concepts by editing data, never code (AC#4, AC#5).
 *
 * This module owns **loading and compiling** a profile; `schema.ts` consumes the
 * compiled {@link Profile} to validate frontmatter and emit editor schemas. The split
 * keeps the data/IO concern (here) apart from the validation/emission concern (there)
 * and means the compiler has one home with one test surface.
 *
 * Three properties define its behavior, mirroring {@link import("../config")}:
 *
 * - **Zero-config.** A missing `profile.toml` is not an error: {@link loadProfile}
 *   returns the built-in {@link defaultProfile} — the story-convention types, the lore-only
 *   Constitution and Constants types, and the OKF 0.2 Attested Computation type. Consuming an OKF 0.1 bundle
 *   omits the additive 0.2 spec type so it remains a tolerated producer extension there.
 * - **The declarative language is the boundary.** The grammar expresses field kinds,
 *   enums, list items, required-ness, required sections, and a template ref — and
 *   nothing else (AC#5). There is no code-registration escape hatch and no
 *   cross-field/custom refinement; the [ADR-0006 §5 summary heuristic](../../docs/adr/0006-schema-types-templates.md)
 *   stays a lore built-in in `validate.ts` precisely because it is not declaratively
 *   expressible.
 * - **Deterministic + injectable.** The repo `root` is an injectable seam
 *   (lore-design §8); compilation reads no clock and no global state, so the same
 *   profile always compiles to the same validators and the same emitted bytes
 *   ([ADR-0014](../../docs/adr/0014-core-has-no-llm-dependency.md)).
 *
 * Profile parsing adds **no dependency**: Bun parses TOML natively (`Bun.TOML.parse`)
 * and shape validation is hand-rolled, exactly as `config.ts` does. A malformed
 * profile is a {@link LoreError} of type `"validation"` (exit 6) — the same diagnostic
 * contract as the rest of lore. `profile.toml` is **separate from `config.toml`**
 * ([ADR-0013](../../docs/adr/0013-lore-state-directory.md)): config carries operational
 * knobs (reconcile/validate/Confluence), the profile carries the type system.
 */

import { readFileSync } from "node:fs";
import { isAbsolute, join, posix, win32 } from "node:path";
import { z } from "zod";
import { dataPath } from "../adapters/data-directory";
import { errnoCode, LoreError } from "../errors";
import {
  type BundleState,
  DEFAULT_OKF_VERSION,
  type OkfVersion,
  okfCapabilities,
  requireSupportedOkfVersion,
} from "./okf-version";
import {
  CLAIM_EVIDENCE_LEVEL_FIELD,
  CLAIM_OUTCOME_FIELD,
  CLAIM_VERSION_FIELD,
  claimFieldValidator,
  RELATIONS_FIELD,
  relationsValidator,
} from "./relations";

/** The additive concept type introduced by OKF 0.2 section 10. */
export const ATTESTED_COMPUTATION_TYPE = "Attested Computation";

/**
 * A project's durable principles, non-negotiables and amendment process (OPAG-425 R1, LCLI-595). A
 * lore-only built-in, not an OKF spec type, so unlike {@link ATTESTED_COMPUTATION_TYPE} it is
 * declared on every OKF version lore consumes -- see {@link storyConventionProfile}.
 */
export const CONSTITUTION_TYPE = "Constitution";

/**
 * A project's catalogue of named concrete values -- ports, versions, limits, paths -- each a `###`
 * entry citable by its heading anchor (OPAG-425 R1/R5, LCLI-596). A lore-only built-in, declared on
 * every OKF version for the same reason as {@link CONSTITUTION_TYPE}.
 */
export const CONSTANTS_TYPE = "Constants";

/**
 * An Opum engineering standard — a project's MUST/SHOULD rules for one topic, each naming the check
 * that enforces it (DEC-167 (3), LCLI-687). A lore-only built-in like {@link CONSTITUTION_TYPE}, so
 * it is declared on every OKF version rather than gated to 0.2, and its six required sections
 * (Purpose, Scope, Rules, Enforcement, Exceptions, Related) are the standard format DEC-167 (2)
 * fixes. The order here drives the `lore new` template and the documented convention; validation
 * matches required sections by presence, not order.
 */
export const STANDARD_TYPE = "Standard";

/** Where the declarative profile lives, relative to the repo root (ADR-0013). `.toml` wins over `.json`. */
export const PROFILE_REL_PATH = ".lore/profile.toml";

/** The JSON form a project may use instead of TOML; identical semantics, lower precedence. */
export const PROFILE_JSON_REL_PATH = ".lore/profile.json";

/**
 * The scalar kinds a field may declare (the grammar's `kind`). Named `kind` — not
 * `type` — to avoid colliding with the OKF `type` frontmatter key. `string` is the
 * default; `datetime` is an ISO-8601 string with offset (never coerced to a `Date`,
 * ADR-0006 §2); `list` is a sequence whose element shape comes from `items`.
 */
export const FIELD_KINDS = ["string", "list", "datetime", "number", "integer", "boolean"] as const;

/** A declared field's scalar/sequence kind. */
export type FieldKind = (typeof FIELD_KINDS)[number];

/** A scalar (non-list) kind — what a list's element may be (no nested lists). */
export type ScalarKind = Exclude<FieldKind, "list">;

/**
 * The casing convention a profile's type names follow. Advisory only — it never coerces an
 * authored `type` value, and nothing reads it at runtime today. `Title` is the default (and what
 * both the story convention and ECK use).
 *
 * CORRECTED (LCLI-537): an earlier revision of this comment claimed this field "powers the
 * unknown-type 'did you mean' hint". Grepping the source for "did you mean" before that task found
 * only this one comment — no hint was ever emitted anywhere, wired to `case` or otherwise. It could
 * not have been: `type`'s case-insensitive resolution ({@link canonicalType}'s `byLowerName` lookup)
 * already runs before the unknown-type branch in `validateFrontmatter`, so every input that actually
 * reaches that branch differs from every known type by more than casing — a same-name-different-case
 * suggestion built from `case` would never have anything to suggest. LCLI-537 added the actual hint
 * (`unknownTypeHint`, `core/schema.ts`): a plain case-insensitive edit-distance match across the
 * profile's known type names, independent of this field.
 */
export const CASE_STYLES = ["Title", "lower", "UPPER", "kebab", "snake"] as const;

/** A profile's declared casing convention. */
export type CaseStyle = (typeof CASE_STYLES)[number];

/**
 * The built-in OKF lifecycle `status` vocabulary, used whenever a profile declares no `status`
 * enum of its own. It is the ONLY place these three values are spelled in this module.
 *
 * This is the built-in half of DEC-192 (4)'s *effective* status enum: a project's DECLARED
 * `status` enum takes precedence where it has one, and this triple is the fallback where it does
 * not. It lives here, rather than in `schema.ts` where the runtime check is, because the profile
 * is what decides the vocabulary — `schema.ts` is a consumer of it.
 */
export const BUILTIN_LIFECYCLE_STATUS = ["draft", "stable", "deprecated"] as const;

/**
 * The **effective lifecycle `status` enum** for one type's `status` field spec (`undefined` = the
 * type carries no `status` field at all): the profile's declared `enum` when its `status` spec
 * declares one, else {@link BUILTIN_LIFECYCLE_STATUS}.
 *
 * The single source three consumers share, so they cannot disagree — which IS the defect DEC-192
 * (4) names. Before it, the emitted schema read the profile's declared enum (`FieldSpec.enum`
 * through `baseKindToZod`) while the runtime load check hard-coded the built-in triple in
 * `schema.ts`, so a custom `[draft, approved]` profile emitted its own enum and enforced the
 * built-in one. Returning `readonly string[]` rather than a Zod schema keeps this module free of
 * `schema.ts`'s dependency direction: `schema.ts` imports `profile.ts`, never the reverse.
 */
function effectiveLifecycleStatusEnum(statusSpec: FieldSpec | undefined): readonly string[] {
  return statusSpec?.enum ?? BUILTIN_LIFECYCLE_STATUS;
}

/**
 * One declared field's spec — the parsed form of an inline table in `[base.fields]`
 * or a type's `fields`. `{}` (every attribute defaulted) is an optional string field.
 */
export interface FieldSpec {
  /** Whether the field must be present and non-null (default `false`). OKF's only hard requirement is `type`. */
  readonly required: boolean;
  /** The scalar/sequence kind (default `"string"`). */
  readonly kind: FieldKind;
  /** A closed set of allowed string values (implies `kind: "string"`, exact case-sensitive match). */
  readonly enum?: readonly string[];
  /** For a `list`, the element kind/enum (default: string elements; no nested lists). */
  readonly items?: { readonly kind: ScalarKind; readonly enum?: readonly string[] };
  /**
   * Editor-advertised default surfaced in the JSON Schema — **never** stamped onto a concept
   * (byte-stability). Validated at PARSE time ({@link assertDefaultMatchesShape}, LORE-242)
   * against this same spec's `kind`/`enum`/`items` — a `default` that contradicts its own
   * field's declared shape is a load-time `validation` error, not a silently-emitted lie in the
   * editor schema. For a `list` field the whole-list shape is checked (an array whose elements
   * satisfy `items`), not merely "is it an array" — the same {@link baseKindToZod} an element/
   * scalar field's own default is checked against, so list and scalar defaults share one rule.
   */
  readonly default?: unknown;
}

/** A declared type — the parsed form of one `[[types]]` table. */
export interface ParsedType {
  /** The OKF `type` value (canonical spelling). */
  readonly name: string;
  /**
   * Deprecated former spellings that still RESOLVE to {@link name} (LCLI-553). An alias is a full
   * peer of the canonical name for resolution AND for schema-file identity: it seeds both
   * `byLowerName` and `bySlug`, and {@link import("./schema").emitSchemaFiles} writes a
   * `<aliasSlug>.schema.json` beside the canonical one. That second half is what lets a rename
   * ship without breaking a consumer who references the old schema path directly, and it is why
   * the retained file is OWNED rather than orphaned by the committed-schema drift gate.
   *
   * Optional here and CONCRETE on {@link CompiledType}: the built-in profile's type literals omit
   * it, the same way they omit `template`, so a consumer of a compiled profile never branches.
   */
  readonly aliases?: readonly string[];
  /** Fields ADDED to the base, or a base field OVERRIDDEN by re-declaring its name (full replace). */
  readonly fields: Readonly<Record<string, FieldSpec>>;
  /** Required body section headings (matched by text, depth ≤2, order not enforced — ADR-0007 Tier 2). */
  readonly sections: readonly string[];
  /** The template filename under `.lore/templates/` `lore new` renders for this type. */
  readonly template?: string;
  /**
   * The `status` value `lore supersede` writes on a concept of this type when the effective
   * lifecycle enum has no `deprecated` member (DEC-192 (6)) — `superseded_status = "approved"` on
   * an ADR type whose declared enum is `[draft, approved]`. A key BESIDE `fields` and `sections`,
   * not a field: it is profile configuration, so it is never emitted into `<slug>.schema.json` and
   * never appears in a document. {@link parseProfile} refuses a value outside the type's own
   * {@link effectiveLifecycleStatusEnum} at load, by name; `lore supersede` refuses, also by name,
   * when the type needs one and declares none.
   */
  readonly superseded_status?: string;
}

/** A fully-parsed-but-uncompiled profile — what {@link compileProfile} turns into a {@link Profile}. */
export interface ParsedProfile {
  readonly name: string;
  readonly okfVersion: OkfVersion;
  readonly case: CaseStyle;
  readonly resourceBase: string;
  /**
   * `[profile] strict_types` (default `false`, LCLI-538): whether an unrecognized `type` is an
   * unconditional validation error rather than the Tier-3 OKF-tolerance warning ADR-0007 documents.
   * See {@link Profile.strictTypes} for the full rationale and its scope.
   */
  readonly strictTypes: boolean;
  /** Fields every type carries, in declaration order (insertion-ordered object). `type` must be required. */
  readonly baseFields: Readonly<Record<string, FieldSpec>>;
  /** Declared types, in declaration order. */
  readonly types: readonly ParsedType[];
}

/** A compiled type: its generated runtime validator plus the metadata the commands need. */
export interface CompiledType {
  /** The canonical OKF `type` value. */
  readonly name: string;
  /** The LOWER-KEBAB slug — the stem of its schema file and conventional template (`QA Plan` → `qa-plan`). */
  readonly slug: string;
  /**
   * Deprecated former spellings that resolve to {@link name} (LCLI-553), in declaration order.
   * Each also owns a `<slug>.schema.json` of its own — see {@link ParsedType.aliases}.
   */
  readonly aliases: readonly string[];
  /** The generated loose Zod object (extra keys pass; warned separately, OKF tolerance). */
  readonly schema: z.ZodType;
  /**
   * The generated Draft-7 JSON Schema for editors (ADR-0006 §3): the **lenient** tier
   * (`required: ["type"]`, open `additionalProperties`) with each field's editor-advertised
   * `default` injected. Derived once at compile, written verbatim to `.lore/schemas/<slug>.schema.json`.
   */
  readonly jsonSchema: Record<string, unknown>;
  /** The required body sections (ADR-0007 Tier 2). */
  readonly requiredSections: readonly string[];
  /** The template filename under `.lore/templates/`, if the type declares one. */
  readonly template?: string;
  /**
   * The **effective lifecycle `status` enum** for this type (DEC-192 (4)): its own `status` field
   * spec's declared `enum` when it has one, else the `[base.fields]` one, else
   * {@link BUILTIN_LIFECYCLE_STATUS}. Computed once at compile so the runtime check
   * (`schema.ts`'s `validateLifecycleStatus`), the emitted 0.2 `status` property
   * (`schemaForVersion`) and `lore supersede` all read one value and cannot disagree — the
   * disagreement between the emitted schema and the load check is the defect LCLI-723 fixes.
   */
  readonly lifecycleStatusEnum: readonly string[];
  /**
   * Whether {@link lifecycleStatusEnum} was **declared** (a `status` spec carrying an `enum`, own or
   * inherited from `[base.fields]`) rather than falling back to {@link BUILTIN_LIFECYCLE_STATUS}.
   *
   * Kept BESIDE the enum because the enum alone cannot answer it: an open `status`, the built-in
   * profile and a profile whose declared enum is byte-equal to the built-in triple all produce the
   * same three values, so `lifecycleStatusEnum` conflates "no enum declared" with "this exact enum
   * declared". A consumer that must act on a DECLARED closed vocabulary -- `lore check`'s
   * `task-status-enum-inherited` warning is the first (LCLI-730, DEC-192 (8)) -- would otherwise skip
   * the declared-built-in-triple case as though it were the fallback. `schema.ts`'s
   * `isBuiltinLifecycleEnum` makes that conflation deliberately, for the REMEDY text, where naming
   * the triple is correct either way; this flag is for the callers where it is not.
   */
  readonly lifecycleStatusDeclared: boolean;
  /**
   * The `status` value `lore supersede` writes on this type when {@link lifecycleStatusEnum} has
   * no `deprecated` member (DEC-192 (6)) — the ADR type's `superseded_status` profile key.
   * `undefined` when the type declares none. Already validated at parse against
   * {@link lifecycleStatusEnum}; NOT part of {@link declaredFields} or {@link jsonSchema}, because
   * it is profile configuration rather than a document field.
   */
  readonly supersededStatus?: string;
  /** The field names this type declares (base ∪ own ∪ reserved), for the extra-key warning. */
  readonly declaredFields: ReadonlySet<string>;
  /**
   * The subset of {@link declaredFields} whose spec is `required = true`, in the same order. Kept
   * because {@link jsonSchema} is the LENIENT tier (`required: ["type"]`) and so cannot answer it;
   * read by {@link import("./schema").profileDigest}'s projection (LCLI-565).
   */
  readonly requiredFields: ReadonlySet<string>;
  /**
   * The keys whose rule was written as a field spec in the profile (`[base.fields]` or this type's
   * `fields`). The `type` literal and the reserved validators are lore's own, so they are absent.
   * Read it through {@link isProjectRuledKey}, which also excludes the built-in profile.
   */
  readonly specFields: ReadonlySet<string>;
  /**
   * Whether `lore new` may auto-stamp a `resource` URL string onto a concept of **this** type
   * (LORE-47 / AC#4). `true` unless the type **owns** a `resource` field whose shape a URL string
   * cannot satisfy — i.e. a declared `resource` field with a non-`string` `kind` (a `datetime`,
   * `number`, … `resource` would reject the stamped URL) or an `enum` (a closed value set a free
   * URL is not in). A type that does **not** declare `resource`, or declares it as a plain
   * (optionally required) string, accepts the stamp. Computed per-type so one type declaring its
   * own `resource` never suppresses stamping for the others (the old global-key-order guard did),
   * and a `resource = { required = true }` string field is **satisfied** by the stamp rather than
   * failing `lore new` with a missing-required error. The single fact {@link import("./template").expectedResource}
   * reads to decide whether to stamp.
   */
  readonly acceptsStampedResource: boolean;
}

/**
 * A compiled, ready-to-use profile: the type vocabulary as runtime validators plus the
 * derived facts the serializer and scaffolder consume. Immutable; build it once
 * ({@link loadProfile}/{@link defaultProfile}) and thread it through the pure core.
 */
export interface Profile {
  /** The profile name (`[profile].name`). */
  readonly name: string;
  /** The OKF version the profile targets, stamped on the bundle-root index. */
  readonly okfVersion: OkfVersion;
  /** The declared casing convention (advisory only; see {@link CASE_STYLES}'s docstring — it does not power the unknown-type "did you mean" hint, despite an earlier comment here claiming it did). */
  readonly case: CaseStyle;
  /** The base a stamped `resource` value joins to a concept path (empty → no `resource` stamped). */
  readonly resourceBase: string;
  /**
   * `[profile] strict_types` (default `false`, LCLI-538): whether an unrecognized `type` fails
   * `lore new`/`lore check`/`lore validate` as an unconditional error, rather than only the Tier-3
   * OKF-tolerance warning ADR-0007 documents ("fails only under `--strict`"). This repository's own
   * `ci.yml` gate runs bare `bun run lore check` (no `--strict`), so before this knob existed an
   * unrecognized type shipped through the actual CI gate at exit `0` — the same fails-green shape
   * LCLI-534 was rated HIGH for.
   *
   * Deliberately **independent of `--strict`**, not a redefinition of it: `--strict` is a per-
   * invocation flag that promotes *every* deterministic warning (unknown type, extra key, missing
   * summary, portability lint, …) for a single run, opt-in each time it matters. `strict_types` is
   * a per-bundle, committed policy that escalates *only* the unknown-type finding, every run,
   * whether or not `--strict` is passed — the two compose (a bundle may set `strict_types` and
   * still separately choose `--strict` for everything else) rather than one subsuming the other.
   * Scoped to `new`/`check`/`validate` only: it does **not** change {@link import("./schema").validateFrontmatter}'s
   * own throw contract, so a tolerant whole-bundle parse (`lore sync`/`query`/`graph`/…, all built on
   * {@link import("./concept").tryParseConcept} via {@link import("./bundle").loadBundle}) is
   * unaffected — an unknown type still loads into the graph exactly as before. Escalation happens
   * at each of the three read/report/write sites instead: {@link import("../commands/new").runNew}
   * throws a `validation` {@link LoreError} before writing when the requested type is unknown;
   * {@link import("../core/validate").validateConceptText} promotes its per-file finding's severity
   * to `error`; {@link import("../commands/check").runCheck}'s own separate unknown-type scan does
   * the same. A plain boolean, not a richer per-type allow/exempt list — see ADR-0007's amendment
   * for why a closed vocabulary of exemptions was left for a later task if ever needed.
   */
  readonly strictTypes: boolean;
  /** Compiled types keyed by canonical `type` value, in declaration order. */
  readonly types: ReadonlyMap<string, CompiledType>;
  /** Canonical `type` value keyed by its lower-cased spelling, for case-insensitive resolution. */
  readonly byLowerName: ReadonlyMap<string, string>;
  /**
   * Canonical `type` value keyed by its LOWER-KEBAB slug ({@link slugForTypeName}), so a
   * multi-word type is reachable from the same token that already names its schema and template
   * files (`attested-computation` → `Attested Computation`). Without this a multi-word type is
   * unreachable from its own natural slug: {@link byLowerName} holds `"attested computation"`
   * with a SPACE, which no shell-friendly argument can spell (LCLI-534).
   *
   * Unambiguous by an invariant the compiler already enforces rather than by assumption: two type
   * names that reduce to the same slug are a hard load error above, so slug → name is a function.
   */
  readonly bySlug: ReadonlyMap<string, string>;
  /**
   * The canonical frontmatter key emission order: base fields (declaration order) then each type's
   * own fields appended in first-seen order (ADR-0011 append-slot = profile declaration order).
   * `concept.ts` orders known keys by this on serialize; unknown producer keys follow verbatim.
   */
  readonly canonicalKeyOrder: readonly string[];
}

/** Options for {@link loadProfile}; `root` is an injectable seam for determinism in tests. */
export interface LoadProfileOptions {
  /** Repo root containing `.lore/`; defaults to {@link process.cwd}. */
  root?: string;
}

// ── Slug ───────────────────────────────────────────────────────────────────────

/**
 * The LOWER-KEBAB slug for a type name — the stem of its `.lore/schemas/<slug>.schema.json`
 * and its conventional `.lore/templates/<slug>.md` (AC#7). Lower-cased, every run of
 * non-alphanumerics collapsed to a single `-`, edges trimmed: `"QA Plan"` → `"qa-plan"`,
 * `"ADR"` → `"adr"`, `"Reference"` → `"reference"`. For the single-word story-convention
 * types the slug equals the lower-cased name, so their schema filenames are unchanged from
 * before the profile existed. A name with no alphanumeric content yields `""` (rejected at
 * load as an invalid type name), so a slug is never empty and never an invalid path segment.
 */
export function slugForTypeName(name: string): string {
  return name
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

// ── Load ─────────────────────────────────────────────────────────────────────—

/**
 * Load and compile the active profile under `root` (default cwd). Reads
 * `.lore/profile.toml` (or `.lore/profile.json`, lower precedence) and compiles it to a
 * {@link Profile}; a **missing** — or present-but-empty (every line commented) — profile yields
 * the built-in {@link defaultProfile} (zero-config, AC#3), so the commented file `lore init`
 * scaffolds changes nothing until a team fills it in. Malformed TOML/JSON or an out-of-grammar
 * value throws a {@link LoreError} of type `"validation"` (exit 6).
 */
export function loadProfile(options: LoadProfileOptions = {}): Profile {
  const root = options.root ?? process.cwd();
  const resolved = resolveProfileDoc(root);
  return resolved === null ? defaultProfile() : compileProfile(parseProfile(resolved.doc, resolved.path));
}

/**
 * The repo-root-relative path of the profile file actually **in effect** under `root`, or `undefined`
 * when the built-in default loads (no populated profile: an absent file, or the present-but-empty
 * commented `.toml` `lore init` scaffolds). Shares {@link resolveProfileDoc} with {@link loadProfile},
 * so a finding attributed to "the profile file"
 * ({@link import("./check").taskStatusEnumInheritedFindings}, LCLI-730) names the SAME file the load
 * read — the lower-precedence `.json` form included, and even when an empty `.toml` skeleton sits
 * beside a populated `.json`.
 */
export function activeProfilePath(root: string): string | undefined {
  return resolveProfileDoc(root)?.path;
}

/**
 * Read and parse the populated profile under `root`, or `null` for the zero-config default. The
 * shared resolver behind {@link loadProfile} and {@link activeProfilePath}.
 *
 * A present-but-empty `.toml` (the commented file `lore init` scaffolds) is NOT a populated profile,
 * so it must not shadow a real `.json` form — it falls through to it, exactly as an absent `.toml`
 * would. Only a non-empty profile (either form) is returned; otherwise the default.
 */
function resolveProfileDoc(root: string): { path: string; doc: Record<string, unknown> } | null {
  const tomlRel = dataPath(root, PROFILE_REL_PATH);
  const jsonRel = dataPath(root, PROFILE_JSON_REL_PATH);
  const tomlText = readProfileText(join(root, tomlRel), tomlRel);
  if (tomlText !== undefined) {
    const doc = parseToml(tomlText, tomlRel);
    if (!isEmptyDoc(doc)) {
      return { path: tomlRel, doc };
    }
  }
  const jsonText = readProfileText(join(root, jsonRel), jsonRel);
  if (jsonText !== undefined) {
    const doc = parseJson(jsonText, jsonRel);
    if (!isEmptyDoc(doc)) {
      return { path: jsonRel, doc };
    }
  }
  return null;
}

/**
 * Read a profile file as UTF-8, returning `undefined` for an absent file (`ENOENT` — the
 * zero-config case, no separate `existsSync` so no time-of-check/time-of-use window) and
 * surfacing any other failure with its OS reason. Mirrors `config.ts`'s reader.
 */
function readProfileText(path: string, relPath: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch (cause) {
    // ENOENT (no file) and ENOTDIR (a path component — e.g. `.lore` itself — is not a directory)
    // both mean "no profile here": fall back to the default rather than failing the load. A
    // genuinely broken `.lore` directory is surfaced where it belongs (the scaffold/IO layer).
    const code = errnoCode(cause);
    if (code === "ENOENT" || code === "ENOTDIR") {
      return undefined;
    }
    return fail(withReason(`${relPath} could not be read`, cause), `ensure ${relPath} is a readable file`, {
      path: relPath,
    });
  }
}

/** Parse TOML via Bun's native parser, stripping a leading BOM (as `config.ts` does) and surfacing the parser's message. */
function parseToml(raw: string, relPath: string): Record<string, unknown> {
  let text = raw;
  while (text.charCodeAt(0) === 0xfeff) {
    text = text.slice(1);
  }
  try {
    return Bun.TOML.parse(text) as Record<string, unknown>;
  } catch (cause) {
    return fail(withReason(`${relPath} is not valid TOML`, cause), `fix the TOML syntax in ${relPath}`, {
      path: relPath,
    });
  }
}

/** True for a parsed doc with no own keys — an empty or all-commented profile file (→ zero-config default). */
function isEmptyDoc(doc: Record<string, unknown>): boolean {
  return Object.keys(doc).length === 0;
}

/** Parse the JSON profile form, surfacing the parser's message on failure. */
function parseJson(raw: string, relPath: string): Record<string, unknown> {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch (cause) {
    return fail(withReason(`${relPath} is not valid JSON`, cause), `fix the JSON syntax in ${relPath}`, {
      path: relPath,
    });
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return fail(`${relPath} must be a JSON object`, `make ${relPath} a JSON object`, {
      path: relPath,
    });
  }
  return value as Record<string, unknown>;
}

// ── Parse (grammar → ParsedProfile) ───────────────────────────────────────────—

/**
 * Project a parsed TOML/JSON document onto a {@link ParsedProfile}, validating the
 * finalized grammar (LORE-46). Load-tier **errors** (throw): a duplicate type name, an
 * `enum` on a non-string kind, a malformed field/type table, a missing required `[profile]`
 * key, a `type` base field that is not `{ required = true }`, or an empty/invalid type name.
 * An **unknown** top-level/`[profile]` key is ignored (forward-compatible; a load warning is
 * a future nicety, not an error). `source` names the file in diagnostics.
 */
export function parseProfile(doc: Record<string, unknown>, source: string): ParsedProfile {
  const dataDirectory = profileDataDirectory(source);
  const profileTable = asTable(doc.profile, "profile", source) ?? {};
  const name = requireString(profileTable.name, "profile.name", source);
  const okfVersion = requireSupportedOkfVersion(profileTable.okf_version, "profile.okf_version", source);
  const caseStyle = asEnum(profileTable.case, "profile.case", CASE_STYLES, source) ?? "Title";
  // Trim at the config boundary so a whitespace-only `resource_base` is treated as unset (no stamp)
  // and a base padded with stray whitespace can never join into an embedded-space (broken) URL.
  const resourceBase = (asString(profileTable.resource_base, "profile.resource_base", source) ?? "").trim();
  const strictTypes = asBoolean(profileTable.strict_types, "profile.strict_types", source) ?? false;

  const baseTable = asTable(doc.base, "base", source) ?? {};
  const baseFields = parseFieldTable(asTable(baseTable.fields, "base.fields", source) ?? {}, "base.fields", source);
  if (!baseFields.type || baseFields.type.required !== true) {
    fail(
      `${source}: [base.fields] must declare \`type\` as { required = true } (OKF's one hard requirement)`,
      "add `type = { required = true }` under [base.fields]",
      { key: "base.fields.type" },
    );
  }

  const types = parseTypes(doc.types, source, dataDirectory);
  assertSupersededStatusIsInEnum(types, baseFields, source);
  if (types.length === 0) {
    // A profile with no types validates nothing — every concept would fall through to the
    // unknown-type warning tier, silently turning `lore validate` green over real defects. The
    // common cause is uncommenting [profile]/[base.fields] but leaving the example [[types]]
    // commented; fail loud so the gate is never accidentally disabled.
    fail(
      `${source}: a profile must declare at least one [[types]]`,
      'add a [[types]] block (name = "…"), or remove the file to use the built-in story-convention profile',
      { key: "types" },
    );
  }
  return { name, okfVersion, case: caseStyle, resourceBase, strictTypes, baseFields, types };
}

/** The data directory a profile's diagnostics name: derived from the resolved profile path, else the active one. */
function profileDataDirectory(source: string): string {
  const slash = source.lastIndexOf("/");
  return slash > 0 ? source.slice(0, slash) : dataPath(process.cwd(), ".lore");
}

/** The keys a `[[types]]` table may declare. */
const TYPE_TABLE_KEYS = ["name", "aliases", "fields", "sections", "template", "superseded_status"] as const;

/** Parse the `[[types]]` array-of-tables into {@link ParsedType}s, rejecting a duplicate type name. */
function parseTypes(value: unknown, source: string, dataDirectory: string): ParsedType[] {
  if (value === undefined) {
    return [];
  }
  if (!Array.isArray(value)) {
    fail(`${source}: \`types\` must be an array of tables ([[types]])`, "declare each type with a [[types]] table", {
      key: "types",
    });
  }
  const seen = new Set<string>();
  const seenSlugs = new Set<string>();
  const types: ParsedType[] = [];
  for (let i = 0; i < value.length; i++) {
    const table = asTable(value[i], `types[${i}]`, source);
    if (table === undefined) {
      fail(`${source}: types[${i}] must be a table`, "declare each type with a [[types]] table", {
        key: `types[${i}]`,
      });
    }
    rejectUnknownKeys(table, TYPE_TABLE_KEYS, `types[${i}]`, source);
    const name = requireString(table.name, `types[${i}].name`, source).trim();
    const slug = slugForTypeName(name);
    if (slug === "") {
      fail(
        `${source}: types[${i}].name "${name}" has no slug-able characters`,
        "give the type a name with at least one letter or digit",
        { key: `types[${i}].name` },
      );
    }
    const lower = name.toLowerCase();
    if (seen.has(lower)) {
      fail(`${source}: duplicate type "${name}"`, "each [[types]] name must be unique (case-insensitively)", {
        key: `types[${i}].name`,
      });
    }
    // Two type names that differ but reduce to the same LOWER-KEBAB slug (e.g. "Foo Bar" / "Foo-Bar")
    // would key the SAME `.lore/schemas/<slug>.schema.json` and `.lore/templates/<slug>.md` file, so the
    // second silently overwrites the first on export/scaffold (a count-lying data loss). The slug is the
    // file identity, so it must be unique too — not just the type name. Reject the collision at load.
    if (seenSlugs.has(slug)) {
      fail(
        `${source}: types[${i}].name "${name}" reduces to the schema/template slug "${slug}", already used by another type`,
        "two type names must not share a lower-kebab slug (it names their schema and template files); rename one",
        { key: `types[${i}].name` },
      );
    }
    seen.add(lower);
    seenSlugs.add(slug);
    const fields = parseFieldTable(
      asTable(table.fields, `types[${i}].fields`, source) ?? {},
      `types[${i}].fields`,
      source,
    );
    const sections = asStringArray(table.sections, `types[${i}].sections`, source) ?? [];
    const template = asString(table.template, `types[${i}].template`, source);
    if (template !== undefined) {
      assertTemplateConfined(template, `types[${i}].template`, source, dataDirectory);
    }
    const aliases = (asStringArray(table.aliases, `types[${i}].aliases`, source) ?? []).map((a) => a.trim());
    // Trim at the config boundary, exactly as `resource_base` does: a padded value would be written
    // verbatim into every superseded document's `status`, where the enum match is exact.
    const supersededStatus = asString(table.superseded_status, `types[${i}].superseded_status`, source)?.trim();
    types.push({
      name,
      aliases,
      fields,
      sections,
      ...(template === undefined ? {} : { template }),
      ...(supersededStatus === undefined ? {} : { superseded_status: supersededStatus }),
    });
  }
  assertAliasesAreUnique(types, seen, seenSlugs, source, dataDirectory);
  return types;
}

/**
 * Refuse, **by name**, a `superseded_status` outside its own type's effective lifecycle enum
 * (DEC-192 (6)). Run once here, over the whole `[[types]]` array, rather than inside the per-type
 * parse loop: a type's effective enum is its own `status` field spec if it declares one, else the
 * `[base.fields]` one — so the check needs `baseFields` too, which the loop does not have.
 *
 * A load-time refusal is the point of the ruling. `superseded_status` is the value
 * `lore supersede` will WRITE into a document's `status`; a value outside the enum would be
 * written straight past the very validation the enum exists to perform, and the next `lore check`
 * would reject a file this tool itself produced. Refusing at load keeps the profile
 * self-consistent before any document is touched.
 *
 * An empty value is refused here as well. An enum MAY legally hold `""` (only its length is
 * checked, `assertNonEmptyEnum`), so membership alone would let `superseded_status = ""` through
 * and write a useless empty `status: ""`.
 */
function assertSupersededStatusIsInEnum(
  types: readonly ParsedType[],
  baseFields: Readonly<Record<string, FieldSpec>>,
  source: string,
): void {
  for (const type of types) {
    const declared = type.superseded_status;
    if (declared === undefined) {
      continue;
    }
    // Same merge `compileProfile` performs: a type's own `status` spec fully replaces the base one.
    const allowed = effectiveLifecycleStatusEnum(type.fields.status ?? baseFields.status);
    if (declared !== "" && allowed.includes(declared)) {
      continue;
    }
    fail(
      `${source}: types "${type.name}".superseded_status "${declared}" is not in that type's lifecycle \`status\` enum (${quoteEnum(allowed)})`,
      `set superseded_status to one of ${quoteEnum(allowed)}, or add "${declared}" to the \`status\` enum this type resolves (its own \`fields\`, else [base.fields])`,
      { key: "types.superseded_status" },
    );
  }
}

/** Render an enum for a diagnostic: `"draft", "approved"` — the quoting authors copy back verbatim. */
function quoteEnum(values: readonly string[]): string {
  return values.map((value) => `"${value}"`).join(", ");
}

/**
 * Reject an alias that collides with any canonical type name, any other alias, or any type's
 * schema/template SLUG — checked after the main parse loop, because an alias on the first
 * `[[types]]` table may collide with a type declared further down and a single forward pass
 * cannot see it.
 *
 * The slug half is not belt-and-braces. A slug is FILE IDENTITY: two tokens sharing a lower-kebab
 * slug key the same `.lore/schemas/<slug>.schema.json`, so the second silently overwrites the
 * first — the same count-lying data loss the canonical-name `seenSlugs` check above exists to
 * prevent, reached through an alias instead. Now that an alias emits a schema file of its own
 * ({@link import("./schema").emitSchemaFiles}), it can collide exactly as a name can.
 */
function assertAliasesAreUnique(
  types: readonly ParsedType[],
  takenNames: ReadonlySet<string>,
  takenSlugs: ReadonlySet<string>,
  source: string,
  dataDirectory: string,
): void {
  const seenAliases = new Set<string>();
  const seenAliasSlugs = new Set<string>();
  for (const [i, type] of types.entries()) {
    for (const alias of type.aliases ?? []) {
      const lower = alias.toLowerCase();
      const slug = slugForTypeName(alias);
      if (slug === "") {
        fail(
          `${source}: types[${i}].aliases entry "${alias}" has no slug-able characters`,
          "give the alias at least one letter or digit, or remove it",
          { key: `types[${i}].aliases` },
        );
      }
      if (takenNames.has(lower)) {
        fail(
          `${source}: types[${i}].aliases entry "${alias}" is already a declared type name`,
          "an alias must name a type that no longer exists; remove the alias or rename the type",
          { key: `types[${i}].aliases` },
        );
      }
      if (seenAliases.has(lower)) {
        fail(
          `${source}: duplicate alias "${alias}"`,
          "each alias must be unique (case-insensitively) across all types",
          {
            key: `types[${i}].aliases`,
          },
        );
      }
      if (takenSlugs.has(slug) || seenAliasSlugs.has(slug)) {
        fail(
          `${source}: types[${i}].aliases entry "${alias}" reduces to the schema/template slug "${slug}", already in use`,
          `an alias names its own ${dataDirectory}/schemas/<slug>.schema.json, so its slug must not collide; rename it`,
          { key: `types[${i}].aliases` },
        );
      }
      seenAliases.add(lower);
      seenAliasSlugs.add(slug);
    }
  }
}

/**
 * The way a template name/path value can fail {@link templateConfinementViolation}'s containment
 * check: an absolute path, or a value that resolves outside `.lore/templates/` via a `..` escape.
 */
export type TemplateConfinementViolation = "absolute" | "escape";

/**
 * The single containment check shared by every place lore resolves a template name/path into a
 * file under `.lore/templates/` — the profile-declared `[[types]].template` value (LORE-139) and
 * `commands/new.ts`'s `--template` CLI flag (LORE-69). Both used to run their own edge-case-
 * divergent copy of this arithmetic (one normalized backslashes and needed no real `root`, the
 * other used the host `resolve()`/`relative()` and did not); LORE-185 consolidates them onto this
 * one pure predicate so the invariant can never again drift between call sites. Left unchecked, a
 * `.lore/profile.toml` type table declaring `template = "../../../secret/leak"` — or a
 * `lore new --template ../../../secret/leak` — would have `lore new` read and embed an arbitrary
 * file's contents into the generated concept, exit `0`, no error.
 *
 * Absolute paths are rejected on the host `isAbsolute` AND both `posix.isAbsolute`/
 * `win32.isAbsolute` explicitly: lore ships as a compiled binary for both POSIX and win32 from the
 * same source, so a Windows drive-letter path must be caught even when this runs on a POSIX host
 * (it is otherwise inert syntax there), and a POSIX-style absolute path must be caught even when
 * this runs on the win32 binary. A `..`-segment escape is then caught by resolving the value
 * (backslash segments normalized to `/` first, so a Windows-style `..\..\secret` traversal is
 * caught even when parsed on a POSIX host — the cross-host drift LORE-69's own host-`resolve()`
 * implementation had) against a fixed anchor and confirming the result stays inside it — no real
 * `root` is needed: the check is pure path arithmetic, identical however the anchor is spelled, so
 * it holds regardless of where the caller's templates directory is ultimately loaded from.
 *
 * Returns the violation kind rather than throwing, so each call site can raise its own typed
 * error: a profile-declared value is a `validation` {@link LoreError} at profile PARSE time
 * (repo config, wrong exit code for a CLI mistake), while a `--template` flag value is a `usage`
 * error (a user-typed CLI argument) — those exit codes are part of each command's own observable
 * contract and must not collapse into one just because the underlying arithmetic is now shared.
 */
export function templateConfinementViolation(value: string): TemplateConfinementViolation | undefined {
  if (isAbsolute(value) || posix.isAbsolute(value) || win32.isAbsolute(value)) {
    return "absolute";
  }
  const anchor = "/.lore/templates";
  const resolved = posix.resolve(anchor, value.replace(/\\/g, "/"));
  const rel = posix.relative(anchor, resolved);
  return rel === ".." || rel.startsWith("../") ? "escape" : undefined;
}

/**
 * Reject a `[[types]].template` value that could escape `.lore/templates/` once `commands/new.ts`
 * joins it into a file path (LORE-139), via the shared {@link templateConfinementViolation}
 * predicate. Checked here, at profile PARSE time, so every current and future consumer of a
 * compiled type's `template` is protected, not just `resolveTemplate`'s one call site.
 */
function assertTemplateConfined(value: string, key: string, source: string, dataDirectory: string): void {
  const violation = templateConfinementViolation(value);
  if (violation === "absolute") {
    fail(`${source}: ${key} "${value}" must not be an absolute path`, `declare a bare template name for ${key}`, {
      key,
    });
  } else if (violation === "escape") {
    fail(
      `${source}: ${key} "${value}" must not escape ${dataDirectory}/templates/`,
      `declare a bare template name for ${key}, without any ".." segment`,
      { key },
    );
  }
}

/**
 * True for a field name that cannot be a plain-object key without being dropped or shadowing an
 * inherited member — every `Object.prototype` member (`__proto__`, `constructor`, `toString`, …)
 * plus `prototype`. The same guard `config.ts` applies to untrusted `[reconcile.overrides]` keys;
 * field specs are built the same way (bracket assignment from untrusted TOML keys), so a field
 * literally named `__proto__` would otherwise hit the prototype setter and silently vanish — a
 * required field that never enters the generated Zod object, so concepts missing it validate clean.
 */
function isUnsafeFieldName(name: string): boolean {
  return name === "prototype" || name in Object.prototype;
}

/** Parse a `fields` table (`name -> inline-table spec`) into {@link FieldSpec}s, preserving declaration order. */
function parseFieldTable(table: Record<string, unknown>, where: string, source: string): Record<string, FieldSpec> {
  const fields: Record<string, FieldSpec> = {};
  for (const [fieldName, raw] of Object.entries(table)) {
    if (isUnsafeFieldName(fieldName)) {
      fail(
        `${source}: ${where}.${fieldName} uses a reserved object key`,
        `rename the "${fieldName}" field to a real frontmatter key name`,
        { key: `${where}.${fieldName}` },
      );
    }
    fields[fieldName] = parseFieldSpec(raw, `${where}.${fieldName}`, source);
  }
  return fields;
}

/** The attribute keys a field spec inline table (`{ required = ..., kind = ..., ... }`) may declare. */
const FIELD_SPEC_KEYS = ["required", "kind", "enum", "items", "default"] as const;

/** Parse one inline-table field spec, defaulting and cross-checking its attributes. */
function parseFieldSpec(raw: unknown, where: string, source: string): FieldSpec {
  const table = asTable(raw, where, source);
  if (table === undefined) {
    fail(`${source}: ${where} must be an inline table`, `write ${where} as an inline table, e.g. { required = true }`, {
      key: where,
    });
  }
  rejectUnknownKeys(table, FIELD_SPEC_KEYS, where, source);
  const required = asBoolean(table.required, `${where}.required`, source) ?? false;
  const enumValues = asStringArray(table.enum, `${where}.enum`, source);
  assertNonEmptyEnum(enumValues, where, source);
  const declaredKind = asEnum(table.kind, `${where}.kind`, FIELD_KINDS, source);
  if (enumValues !== undefined && declaredKind !== undefined && declaredKind !== "string") {
    fail(
      `${source}: ${where} has an enum but kind "${declaredKind}" — enum implies kind "string"`,
      `drop the kind, or set kind = "string"`,
      { key: where },
    );
  }
  const kind: FieldKind = enumValues !== undefined ? "string" : (declaredKind ?? "string");
  const spec: {
    required: boolean;
    kind: FieldKind;
    enum?: readonly string[];
    items?: FieldSpec["items"];
    default?: unknown;
  } = { required, kind };
  if (enumValues !== undefined) {
    spec.enum = enumValues;
  }
  if (kind === "list") {
    spec.items = parseItems(table.items, `${where}.items`, source);
  }
  if ("default" in table) {
    assertDefaultMatchesShape(spec as FieldSpec, table.default, where, source);
    spec.default = table.default;
  }
  return spec;
}

/**
 * Reject an `enum` attribute that parsed to a zero-length array (LORE-140), shared by both
 * {@link parseFieldSpec} (a scalar field's own `enum`) and {@link parseItems} (a list field's
 * `items.enum`, LORE-193) — `baseKindToZod`/`itemToZod` pass the value straight to
 * `z.enum([...enumValues])`; Zod's `z.enum([])` rejects every possible value, so `enum = []`
 * would otherwise compile cleanly here and only surface later as a field or list element
 * (required or not) that can never validate, with no error pointing at the actual mistake.
 * Checked at parse time, right where `where` still names the offending field, so the error
 * lands where the author can fix it instead of at some unrelated concept's validation failure.
 */
function assertNonEmptyEnum(enumValues: readonly string[] | undefined, where: string, source: string): void {
  if (enumValues !== undefined && enumValues.length === 0) {
    fail(
      `${source}: ${where}.enum must not be empty`,
      `declare at least one allowed value for ${where}.enum, or remove the enum attribute`,
      { key: `${where}.enum` },
    );
  }
}

/**
 * Reject a `default` attribute whose value contradicts the field's own declared `kind`/`enum`/
 * `items` shape (LORE-242) — same class of author-mistake cross-check as
 * {@link assertNonEmptyEnum}, the enum-implies-kind-"string" check, and
 * {@link assertTemplateConfined}, each raising a `validation` {@link LoreError} that names the
 * offending field. Without this, `{ kind = "integer", default = "x" }` or
 * `{ enum = ["red","green"], default = "purple" }` loaded clean and `buildJsonSchema` emitted the
 * bad `default` verbatim into the editor-facing JSON Schema — an internally-inconsistent schema
 * that misleads autocompletion.
 *
 * Judges the default with {@link baseKindToZod} — the SAME kind→Zod predicates
 * {@link buildJsonSchema}'s emitted `type`/`enum`/`items` ultimately derive from (via
 * `z.toJSONSchema`) — rather than a second, hand-rolled kind→JS-type mapping that could drift
 * from it. This one call also covers AC#4 for free: `baseKindToZod` returns `z.array(itemToZod(…))`
 * for a `kind: "list"` field, so a list's `default` is validated as a WHOLE LIST (every element
 * checked against `items`), not merely checked for being an array.
 */
function assertDefaultMatchesShape(spec: FieldSpec, defaultValue: unknown, where: string, source: string): void {
  const result = baseKindToZod(spec).safeParse(defaultValue);
  if (!result.success) {
    const shape = spec.enum !== undefined ? "enum" : spec.kind;
    fail(
      `${source}: ${where}.default (${JSON.stringify(defaultValue)}) does not match its declared ${shape}`,
      `set ${where}.default to a value valid for its ${shape}, or remove the default attribute`,
      { key: `${where}.default` },
    );
  }
}

/** The attribute keys a list field's `items` inline table (`{ kind = ..., enum = ... }`) may declare. */
const ITEMS_TABLE_KEYS = ["kind", "enum"] as const;

/** Parse a list field's `items` element spec (default: string elements). Only `kind`/`enum` apply to an element. */
function parseItems(raw: unknown, where: string, source: string): { kind: ScalarKind; enum?: readonly string[] } {
  if (raw === undefined) {
    return { kind: "string" };
  }
  const table = asTable(raw, where, source);
  if (table === undefined) {
    fail(`${source}: ${where} must be an inline table`, `write ${where} as an inline table, e.g. { kind = "string" }`, {
      key: where,
    });
  }
  rejectUnknownKeys(table, ITEMS_TABLE_KEYS, where, source);
  const enumValues = asStringArray(table.enum, `${where}.enum`, source);
  assertNonEmptyEnum(enumValues, where, source);
  const kind =
    enumValues !== undefined ? "string" : (asEnum(table.kind, `${where}.kind`, FIELD_KINDS, source) ?? "string");
  if (kind === "list") {
    fail(`${source}: ${where}.kind cannot be "list" (no nested lists)`, "use a scalar element kind", { key: where });
  }
  return enumValues !== undefined ? { kind: "string", enum: enumValues } : { kind };
}

// ── Compile (ParsedProfile → Profile) ─────────────────────────────────────────—

/**
 * Compile a {@link ParsedProfile} into a ready-to-use {@link Profile}: generate each type's
 * loose Zod validator, compute the LOWER-KEBAB slugs, and derive the canonical key order
 * (base fields then each type's own fields, first-seen). Pure and deterministic.
 */
export function compileProfile(parsed: ParsedProfile): Profile {
  // Each type's field order is: the declarative `[base.fields]` (declaration order), then that
  // type's own new fields, then lore's reserved coupling fields (see RESERVED_FIELDS) LAST. The
  // coupling fields carry a built-in validator (their `string | list-of-refs` shape is not
  // declaratively expressible — AC#5), so they live here, like the §5 summary heuristic; emitting
  // them last keeps the canonical key order — and thus concept serialization — byte-stable against
  // what lore emitted before the profile existed (ADR-0011). A profile may still override one by
  // declaring it in `[base.fields]`, in which case it keeps its declared position.
  const declaredBase = Object.keys(parsed.baseFields);
  const reservedBase = RESERVED_FIELD_NAMES.filter((name) => !(name in parsed.baseFields));

  const types = new Map<string, CompiledType>();
  const byLowerName = new Map<string, string>();
  const bySlug = new Map<string, string>();
  const canonicalKeyOrder: string[] = [...declaredBase];
  const seenKeys = new Set<string>([...declaredBase, ...reservedBase]);

  for (const type of parsed.types) {
    // Merge base ∪ own (own overrides a base/reserved field by name = full replace); collect the
    // type's genuinely-new fields (neither base nor reserved) in declaration order.
    const merged: Record<string, FieldSpec> = { ...parsed.baseFields };
    const ownNew: string[] = [];
    for (const [fieldName, spec] of Object.entries(type.fields)) {
      merged[fieldName] = spec;
      if (!declaredBase.includes(fieldName) && !reservedBase.includes(fieldName)) {
        ownNew.push(fieldName);
        if (!seenKeys.has(fieldName)) {
          canonicalKeyOrder.push(fieldName);
          seenKeys.add(fieldName);
        }
      }
    }
    const fieldOrder = [...declaredBase, ...ownNew, ...reservedBase];
    const schema = buildTypeSchema(type.name, merged, fieldOrder, type.aliases ?? []);
    const compiled: CompiledType = {
      name: type.name,
      slug: slugForTypeName(type.name),
      schema,
      jsonSchema: buildJsonSchema(schema, merged, fieldOrder),
      requiredSections: type.sections,
      aliases: type.aliases ?? [],
      lifecycleStatusEnum: effectiveLifecycleStatusEnum(merged.status),
      lifecycleStatusDeclared: merged.status?.enum !== undefined,
      declaredFields: new Set(fieldOrder),
      requiredFields: new Set(fieldOrder.filter((field) => merged[field]?.required === true)),
      specFields: new Set(Object.keys(merged).filter((field) => field !== "type")),
      acceptsStampedResource: acceptsStampedResource(merged.resource),
      ...(type.template === undefined ? {} : { template: type.template }),
      ...(type.superseded_status === undefined ? {} : { supersededStatus: type.superseded_status }),
    };
    types.set(type.name, compiled);
    byLowerName.set(type.name.toLowerCase(), type.name);
    bySlug.set(compiled.slug, type.name);
    // An alias is seeded into the SAME two maps as the canonical name rather than a third map of
    // its own. That is deliberate: `canonicalType` (schema.ts) and `canonicalProfileType` (below)
    // are byte-identical mirrors by design, and seeding here means both learn aliases without
    // either being edited — so they cannot drift apart over this. Nothing iterates either map
    // (both are read only through `.get`), so an alias cannot leak into a type listing.
    for (const alias of type.aliases ?? []) {
      byLowerName.set(alias.toLowerCase(), type.name);
      bySlug.set(slugForTypeName(alias), type.name);
    }
  }
  // Reserved coupling fields trail every authored/known key in the global canonical order.
  canonicalKeyOrder.push(...reservedBase);

  return {
    name: parsed.name,
    okfVersion: parsed.okfVersion,
    case: parsed.case,
    resourceBase: parsed.resourceBase,
    strictTypes: parsed.strictTypes,
    types,
    byLowerName,
    bySlug,
    canonicalKeyOrder,
  };
}

/**
 * lore's reserved fields, present on every type — the ones whose shape the declarative `kind`
 * grammar cannot express, so they carry a built-in validator here (AC#5 expressiveness limit),
 * exactly as the ADR-0006 §5 summary heuristic stays a lore built-in. A profile may still override
 * any of them by declaring a field of the same name in `[base.fields]`.
 *
 * - `supersedes`/`superseded_by` — the supersession links `lore supersede` writes. Their shape is
 *   **`string | list-of-strings`** (a concept may supersede one or several), which is a union.
 * - `relations` — the typed authored relationships of
 *   [ADR-0021](../../docs/adr/0021-typed-authored-relationships-and-claim-state.md): a list of
 *   mappings, each with a `kind` and `target` and optional `statement`/`version` qualifiers. The
 *   validator is deliberately **structural only** — membership of `kind` in the closed vocabulary is
 *   `lore check`'s finding, not a parse failure, so an older lore stays able to read a bundle a
 *   newer one wrote (see `relations.ts`).
 * - `claim_outcome`/`claim_evidence_level`/`claim_version` — claim state, a third axis beside the
 *   OKF lifecycle and the task rollup ADR-0019 separated. Same structural-only rule, same reason.
 *
 * Order matters: these names trail every authored key in the canonical emission order, so appending
 * to this object is byte-stable for a document that does not use the new keys (ADR-0011).
 */
const RESERVED_FIELDS: Readonly<Record<string, () => z.ZodType>> = Object.freeze({
  supersedes: () => conceptRefs(),
  superseded_by: () => conceptRefs(),
  [RELATIONS_FIELD]: () => relationsValidator(),
  [CLAIM_OUTCOME_FIELD]: () => claimFieldValidator(),
  [CLAIM_EVIDENCE_LEVEL_FIELD]: () => claimFieldValidator(),
  [CLAIM_VERSION_FIELD]: () => claimFieldValidator(),
});

/** The reserved field names, appended to the base set in this fixed order when not re-declared. */
const RESERVED_FIELD_NAMES = Object.keys(RESERVED_FIELDS);

/** A concept reference or a list of them (the `supersedes`/`superseded_by` shape), accepting absent and null. */
function conceptRefs(): z.ZodType {
  return z.union([z.string(), z.array(z.string())]).nullish();
}

/**
 * Whether an auto-stamped `resource` URL string is valid for a type owning the given `resource`
 * field spec ({@link CompiledType.acceptsStampedResource}). `undefined` (the type declares no
 * `resource` field) → `true`: lore stamps a recognized reserved key. A declared field accepts the
 * stamp only when it is a plain `string` with no `enum` — a free URL satisfies a (required or
 * optional) string field, but never a `datetime`/`number`/`list` field or a closed `enum`.
 */
function acceptsStampedResource(spec: FieldSpec | undefined): boolean {
  return spec === undefined || (spec.kind === "string" && spec.enum === undefined);
}

/**
 * Build a type's loose Zod object from its merged fields, emitting properties in `fieldOrder`
 * so the generated JSON Schema's property order is stable and declaration-driven. `type` accepts
 * the canonical name and any DEPRECATED ALIAS (LCLI-558) -- a plain `z.literal(name)` when the
 * type has no aliases, so an aliasless profile's emitted JSON Schema keeps its existing `const`
 * form byte-for-byte. A reserved coupling field with no declared spec
 * uses its built-in {@link RESERVED_FIELDS} validator; everything else comes from {@link fieldToZod}.
 * Loose (not strict) so extra keys pass — the extra-key warning is computed separately, preserving
 * OKF producer-extension tolerance.
 */
function buildTypeSchema(
  name: string,
  merged: Record<string, FieldSpec>,
  fieldOrder: readonly string[],
  aliases: readonly string[] = [],
): z.ZodType {
  const shape: Record<string, z.ZodType> = {};
  for (const fieldName of fieldOrder) {
    const reserved = RESERVED_FIELDS[fieldName];
    if (fieldName === "type") {
      // Resolving the alias is NOT enough on its own: an un-migrated document resolves to this
      // type and is then rejected here unless the literal admits the old spelling too. LCLI-553
      // shipped the resolution without this and `lore link` still refused the very documents the
      // alias exists to keep working -- the failure moved from the coupling gate to the
      // validation gate rather than going away.
      shape[fieldName] = aliases.length === 0 ? z.literal(name) : z.literal([name, ...aliases]);
    } else if (merged[fieldName] !== undefined) {
      shape[fieldName] = fieldToZod(merged[fieldName] as FieldSpec);
    } else if (reserved !== undefined) {
      shape[fieldName] = reserved();
    }
  }
  return z.looseObject(shape);
}

/**
 * Emit a type's Draft-7 JSON Schema from its generated Zod object (the **lenient** editor tier:
 * `required: ["type"]`, open `additionalProperties`), then inject each field's editor-advertised
 * `default`. The default is added only to the JSON Schema — never to the runtime Zod — so an
 * editor offers it while a written concept stays byte-stable (it is never stamped). Property order
 * follows the Zod object's field order, so the emitted bytes are deterministic (ADR-0014).
 */
function buildJsonSchema(
  schema: z.ZodType,
  merged: Record<string, FieldSpec>,
  fieldOrder: readonly string[],
): Record<string, unknown> {
  const json = z.toJSONSchema(schema, { target: "draft-7" }) as Record<string, unknown>;
  const properties = json.properties as Record<string, Record<string, unknown>> | undefined;
  if (properties !== undefined) {
    for (const fieldName of fieldOrder) {
      const spec = merged[fieldName];
      if (spec?.default !== undefined && properties[fieldName] !== undefined) {
        properties[fieldName] = { ...properties[fieldName], default: spec.default };
      }
    }
  }
  return json;
}

/**
 * Translate one {@link FieldSpec} to a Zod schema. An optional field is `.nullish()` (accepts
 * both absent and a YAML `key:` null — an OKF-tolerated cleared value, never promoted to an
 * error); a required field must be present and non-null. `datetime` is an ISO-8601 string with
 * offset, never a `Date` (ADR-0006 §2). The editor-advertised `default` is **not** applied here
 * — `.default()` would coerce on parse and break byte-stability — it is surfaced only in the
 * emitted JSON Schema (`schema.ts`).
 */
function fieldToZod(spec: FieldSpec): z.ZodType {
  const base = baseKindToZod(spec);
  return spec.required ? base : base.nullish();
}

/** The Zod schema for a field's kind/enum (without the optional/required wrapper). */
function baseKindToZod(spec: FieldSpec): z.ZodType {
  if (spec.enum !== undefined) {
    return z.enum([...spec.enum]);
  }
  return spec.kind === "list" ? z.array(itemToZod(spec.items)) : scalarKindToZod(spec.kind);
}

/** The Zod element schema for a list's `items` spec (default: string elements). */
function itemToZod(items: FieldSpec["items"]): z.ZodType {
  if (items === undefined) {
    return z.string();
  }
  return items.enum !== undefined ? z.enum([...items.enum]) : scalarKindToZod(items.kind);
}

/**
 * The Zod schema for a scalar (non-list) kind — the single source shared by {@link baseKindToZod}
 * and {@link itemToZod} so a field and a list element of the same kind can never diverge. `list`
 * is never passed here (a field's list wraps this for its element; nested lists are rejected at
 * parse). `datetime` is an ISO-8601 string with offset, never a `Date` (ADR-0006 §2).
 */
function scalarKindToZod(kind: Exclude<FieldKind, "list">): z.ZodType {
  switch (kind) {
    case "datetime":
      return z.iso.datetime({ offset: true });
    case "number":
      return z.number();
    case "integer":
      return z.int();
    case "boolean":
      return z.boolean();
    default:
      return z.string();
  }
}

// ── The built-in story-convention profile (zero-config default) ────────────────—

/**
 * An optional string field (`{}`): the common case. Helper so the default profile reads as data.
 */
const optionalString: FieldSpec = { required: false, kind: "string" };
/** A required string field (`{ required = true }`). */
const requiredString: FieldSpec = { required: true, kind: "string" };
/** An optional list-of-strings field (`{ kind = "list" }`). */
const optionalStringList: FieldSpec = { required: false, kind: "list", items: { kind: "string" } };

/**
 * The built-in **story-convention** profile (AC#3): the six legacy types lore shipped before the
 * profile existed, the lore-only Constitution and Constants types (LCLI-595/596, on every OKF
 * version), and OKF 0.2's
 * additive Attested Computation type (0.2 only), re-expressed as data and run
 * through the same {@link compileProfile} as a loaded profile. Its generated validators are
 * byte-compatible with the old hand-authored Zod, with one documented narrowing: `supersedes` /
 * `superseded_by` are `list` rather than the old `string | list` union, which the declarative
 * `kind` grammar cannot express (AC#5 expressiveness limit) — invisible to every existing
 * concept (none use these lifecycle keys yet). The ADR-0006 §5 summary heuristic is NOT here;
 * it stays a lore built-in in `validate.ts` for the same reason.
 */
function storyConventionProfile(okfVersion: OkfVersion = DEFAULT_OKF_VERSION): ParsedProfile {
  return {
    name: "story-convention",
    okfVersion,
    case: "Title",
    resourceBase: "",
    // The built-in profile never opts in on a project's behalf (AC#3, LCLI-538): `strict_types`
    // is a per-bundle policy choice, declared in a committed `.lore/profile.toml`, never a default.
    strictTypes: false,
    baseFields: {
      type: { required: true, kind: "string" },
      title: optionalString,
      description: optionalString,
      tags: optionalStringList,
      summary: optionalString,
      // Retained as the legacy 0.1 validator and 0.2 fallback. The versioned core seam validates
      // `generated` separately so adding the nested mapping does not reorder this declared profile.
      timestamp: { required: false, kind: "datetime" },
      status: optionalString,
      // supersedes / superseded_by are reserved coupling fields (RESERVED_FIELDS): their
      // `string | list` union is added by the compiler, not declared here.
    },
    // The story-convention types declare NO `template`: their bodies come from the built-in
    // code templates (template.ts BUILTIN_TEMPLATES via builtinTemplateFor), not from a file
    // under .lore/templates/. A declared `template` is for a custom profile that ships its own
    // template files; setting one here would force `lore new`'s lookup to a lowercased filename
    // and stop honoring a canonical-case `Reference.md` on a case-sensitive filesystem.
    types: [
      { name: "Epic", fields: {}, sections: [] },
      {
        // Renamed from Story (OPAG-255, executed under LCLI-554) so `story` is free for quest's
        // Scrum issue type. `Story` is retained as a deprecated alias — removal at 1.0.0 — because
        // @opum-ai/lore is public on npm: without it, every existing `type: Story` document in
        // every consumer would be refused by `lore link`'s coupling gate on its next new task
        // link, with no deprecation window. The alias owns its slug, so `story.schema.json` is
        // still emitted beside `arc.schema.json` and stays OWNED rather than orphaned.
        name: "Arc",
        aliases: ["Story"],
        fields: { tasks: optionalStringList, specs: optionalStringList },
        sections: ["Acceptance criteria"],
      },
      { name: "Spec", fields: {}, sections: [] },
      // LCLI-670 (DEC-192 (2)): an ADR links decision ids the way an Arc links task ids. Entries are
      // repository-qualified `<repo>:DEC-N`, because a DEC-n exists in more than one fleet tracker.
      {
        name: "ADR",
        fields: { decisions: optionalStringList },
        sections: ["Status", "Context", "Decision", "Consequences"],
      },
      { name: "Runbook", fields: {}, sections: [] },
      { name: "Reference", fields: {}, sections: [] },
      // Declared on EVERY OKF version, unlike Attested Computation below (OPAG-425 R1: "available on
      // every OKF version lore supports"). The 0.1 exclusion exists so an OKF 0.2 SPEC type stays a
      // tolerated extension under the 0.1 consumer contract (docs/reference/okf-conformance.md);
      // Constitution is a lore producer type in no OKF spec, so that reason does not reach it, and
      // exempting 0.1 would leave its shape unenforced in every 0.1 or legacy-missing bundle. The
      // fields are plain strings because the grammar has no SemVer or calendar-date kind
      // (`datetime` is an instant): their FORMAT, and the Principles / Amendment log rules, live in
      // type-rules.ts, which both `lore validate` and `lore check` run (R3).
      {
        name: CONSTITUTION_TYPE,
        fields: {
          version: requiredString,
          ratified: requiredString,
          last_amended: requiredString,
          amendment_authority: requiredString,
        },
        sections: ["Principles", "Governance", "Amendment log"],
      },
      // Constants (OPAG-425 R1/R5, LCLI-596): on every OKF version for Constitution's reason above.
      // Its `##` groups are the project's own, so no section is required; the entry shape (`###`
      // ids, the field list, replaced_by) and the frontmatter FORMATS live in type-rules.ts, and
      // the bundle-scoped rules (anchor citations, source_of_truth comparison) in `lore check`.
      {
        name: CONSTANTS_TYPE,
        fields: {
          version: requiredString,
          last_reviewed: requiredString,
          owner: requiredString,
        },
        sections: [],
      },
      // Standard (DEC-167 (3), LCLI-687): a lore-only producer type like Constitution/Constants, so
      // declared on every OKF version. Its six sections are the engineering-standard format, in the
      // order DEC-167 (2) fixes; no fields beyond the base set.
      {
        name: STANDARD_TYPE,
        fields: {},
        sections: ["Purpose", "Scope", "Rules", "Enforcement", "Exceptions", "Related"],
      },
      ...(okfCapabilities(okfVersion).attestedComputation
        ? [{ name: ATTESTED_COMPUTATION_TYPE, fields: {}, sections: [] }]
        : []),
    ],
  };
}

/** Compiled built-in profiles, one per OKF version, so each version builds its Zod schemas once. */
const BUILTIN_PROFILES = new Map<OkfVersion, Profile>();

/**
 * The built-in story-convention {@link Profile} {@link loadProfile} returns when no
 * `.lore/profile.toml` exists. Compiled once and cached: it is pure and immutable, and the
 * concept serializer/validator default to it on every call, so rebuilding its Zod schemas each
 * time would be wasted work. This is a deterministic constant, not mutable global state.
 */
export function defaultProfile(): Profile {
  return defaultProfileForVersion(DEFAULT_OKF_VERSION);
}

/** The built-in vocabulary for one consumed bundle version, keeping OKF 0.2's spec type out of 0.1. */
function defaultProfileForVersion(okfVersion: OkfVersion): Profile {
  let profile = BUILTIN_PROFILES.get(okfVersion);
  if (profile === undefined) {
    profile = compileProfile(storyConventionProfile(okfVersion));
    BUILTIN_PROFILES.set(okfVersion, profile);
  }
  return profile;
}

/**
 * Apply consumed-bundle semantics to a profile without mutating its producer target. Custom
 * profiles retain their explicitly-owned type vocabulary across versions. The built-in profile is
 * versioned: OKF 0.2 includes Attested Computation, while OKF 0.1 omits it so that additive OKF spec
 * type remains unknown and therefore tolerated under the 0.1 consumer contract. The lore-only
 * Constitution and Constants types are declared on both.
 */
export function profileForBundle(profile: Profile, state: BundleState): Profile {
  if ([...BUILTIN_PROFILES.values()].includes(profile)) {
    return defaultProfileForVersion(state.okfVersion);
  }
  return profile.okfVersion === state.okfVersion ? profile : { ...profile, okfVersion: state.okfVersion };
}

/**
 * Whether `compiled` is lore's OWN built-in declaration of its type — one of the compiled types
 * of the built-in profile on any compiled OKF version — rather than a same-named type a project declared
 * in its own `.lore/profile.toml`. Decided by object identity: {@link profileForBundle} hands a
 * default-profile bundle these very objects, while a loaded profile replaces the built-in
 * vocabulary wholesale and compiles its own, so it can never share one.
 *
 * Built-in-only behaviour (type-rules.ts) keys on this, by orchestrator ruling (OPAG-425, review
 * finding 2, ruling A): adding a built-in type must never change behaviour for a bundle that already
 * declared a type of the same name, which keeps its own fields and sections exactly as before.
 */
export function isBuiltinTypeDeclaration(compiled: CompiledType | undefined): boolean {
  if (compiled === undefined) {
    return false;
  }
  for (const profile of BUILTIN_PROFILES.values()) {
    if (profile.types.get(compiled.name) === compiled) {
      return true;
    }
  }
  return false;
}

/**
 * Whether the project itself wrote the rule for `key` in this type. Everything else that can refuse
 * a value is lore's own rule, also inside a project's type.
 */
export function isProjectRuledKey(compiled: CompiledType | undefined, key: string): boolean {
  return compiled !== undefined && !isBuiltinTypeDeclaration(compiled) && compiled.specFields.has(key);
}

/**
 * Whether `type` declares `field` in the active profile, after the same case-insensitive type
 * canonicalization used by frontmatter validation. Unknown producer-extension types return false:
 * lore has no schema contract proving that a command-owned field is supported on them.
 */
export function profileTypeDeclaresField(type: string, field: string, profile: Profile = defaultProfile()): boolean {
  return profile.types.get(canonicalProfileType(type, profile))?.declaredFields.has(field) ?? false;
}

/** Resolve a type token to the active profile's canonical spelling without importing schema.ts. */
function canonicalProfileType(type: string, profile: Profile): string {
  const trimmed = type.trim();
  const lower = trimmed.toLowerCase();
  // Name first, slug second — see {@link canonicalType}, whose resolution order this mirrors
  // deliberately. The two must agree: if only one learned slugs, `profileTypeDeclaresField` would
  // call a slug an unknown producer extension while `lore new` treated it as the known type.
  return profile.byLowerName.get(lower) ?? profile.bySlug.get(lower) ?? trimmed;
}

// ── Validators (mirroring config.ts's hand-rolled shape checks) ────────────────—

/** Throw a `"validation"` {@link LoreError}; typed `never` so callers can `return fail(...)`. */
function fail(message: string, hint: string, input: Record<string, unknown>): never {
  throw new LoreError("validation", message, hint, input);
}

/** Append `: <reason>` from a thrown cause when one can be derived (single-lined). */
function withReason(base: string, cause: unknown): string {
  const reason =
    cause !== null && typeof cause === "object" && typeof (cause as { message?: unknown }).message === "string"
      ? (cause as { message: string }).message.replace(/\s*[\r\n]+\s*/g, " ").trim()
      : "";
  return reason ? `${base}: ${reason}` : base;
}

/**
 * Fail when `table` carries a key outside `allowed` — the closed-vocabulary gate for a field
 * spec, a `[[types]]` table, or an `items` table (LORE-83). Unlike the top-level/`[profile]`
 * table (documented forward-compatible tolerance, {@link parseProfile}'s own docstring), these
 * nested tables have a small, fixed attribute set with no forward-compat need — so a typo
 * (`require` for `required`) is a `validation` error rather than a silently-ignored no-op that
 * leaves the intended attribute at its default (every concept then validating clean despite
 * missing a field the author believed was required).
 */
function rejectUnknownKeys(
  table: Record<string, unknown>,
  allowed: readonly string[],
  where: string,
  source: string,
): void {
  const unknown = Object.keys(table).filter((key) => !allowed.includes(key));
  if (unknown.length > 0) {
    fail(
      `${source}: ${where} has unrecognized key${unknown.length === 1 ? "" : "s"} ${unknown.map((k) => `"${k}"`).join(", ")}`,
      `${where} only accepts: ${allowed.join(", ")} — fix the typo or remove the key`,
      { key: where, unknown },
    );
  }
}

/** Require a table (plain object) when present; `undefined` passes through for "absent". */
function asTable(value: unknown, name: string, source: string): Record<string, unknown> | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    fail(`${source}: ${name} must be a table`, `make ${name} a table`, { key: name });
  }
  return value as Record<string, unknown>;
}

/** Require a string value present and non-empty. */
function requireString(value: unknown, key: string, source: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    fail(`${source}: ${key} must be a non-empty string`, `set ${key} to a string`, { key });
  }
  return value;
}

/** Require a string when present. */
function asString(value: unknown, key: string, source: string): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "string") {
    fail(`${source}: ${key} must be a string`, `quote ${key} as a string`, { key });
  }
  return value;
}

/** Require a boolean when present. */
function asBoolean(value: unknown, key: string, source: string): boolean | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "boolean") {
    fail(`${source}: ${key} must be a boolean`, `set ${key} to true or false`, { key });
  }
  return value;
}

/** Require one of `allowed` when present. */
function asEnum<T extends string>(value: unknown, key: string, allowed: readonly T[], source: string): T | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "string" || !allowed.includes(value as T)) {
    fail(
      `${source}: ${key} must be one of ${allowed.map((a) => `"${a}"`).join(", ")}`,
      `set ${key} to one of: ${allowed.join(", ")}`,
      {
        key,
      },
    );
  }
  return value as T;
}

/** Require an array of strings when present. */
function asStringArray(value: unknown, key: string, source: string): readonly string[] | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!Array.isArray(value) || !value.every((item) => typeof item === "string")) {
    fail(`${source}: ${key} must be an array of strings`, `write ${key} as a list of strings`, { key });
  }
  return value as string[];
}
