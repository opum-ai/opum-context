import { z } from "zod";
import { okfInstant } from "./okf-time";
import { toDraft7 } from "./zod-compat";

export const OKF_OPTIONAL_FIELDS: ReadonlySet<string> = new Set([
  "title",
  "description",
  "resource",
  "tags",
  "timestamp",
  "status",
  "superseded_by",
  "generated",
  "sources",
  "usage_window",
  "verified",
  "stale_after",
  "runtime",
  "parameters",
  "computation",
  "executor",
  "attester",
]);

export const isAbsent = (v: unknown): boolean =>
  v === undefined || v === null || v === "" || (Array.isArray(v) && v.length === 0);

export const listOf = (v: unknown): readonly unknown[] => (isAbsent(v) ? [] : Array.isArray(v) ? v : [v]);

const TIMESTAMP = z
  .string()
  .regex(
    /^(?:\d{4}-\d{2}-\d{2}|\d{4}-\d{2}-\d{2}[Tt](?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:[Zz]|[+-](?:[01]\d|2[0-3]):[0-5]\d))$/,
    "must be a YYYY-MM-DD date or an RFC 3339 timestamp",
  )
  .refine((value) => okfInstant(value) !== null, "must be a valid date or timestamp");

// RFC 3339 allows a small `t` and `z`; outer whitespace is trimmed, which JSON Schema cannot
// express, so the pattern itself admits it too. The id after a scheme is opaque (OKF §7), so it may
// hold spaces; it only has to hold something.
const ACTOR = z
  .string()
  .trim()
  .regex(/^\s*(?:[^\s/:]+\/\S+|[A-Za-z][A-Za-z0-9+.-]*:\s*\S[\s\S]*)\s*$/, "must be producer/version or <scheme>:<id>");
const TEXT = z.string().trim().min(1);

const GENERATED_SCHEMA = z.looseObject({
  by: ACTOR,
  at: TIMESTAMP.nullish(),
});

const USAGE_WINDOW_SCHEMA = z.looseObject({
  from: TIMESTAMP,
  to: TIMESTAMP,
});

const SOURCE_SCHEMA = z.looseObject({
  resource: TEXT,
  id: TEXT.nullish(),
  title: TEXT.nullish(),
  author: ACTOR.nullish(),
  usage_count: z.number().int().nonnegative().nullish(),
  last_modified: TIMESTAMP.nullish(),
  usage_window: USAGE_WINDOW_SCHEMA.nullish(),
});
const SOURCES_SCHEMA = z.union([SOURCE_SCHEMA, z.array(SOURCE_SCHEMA)]);

const VERIFICATION_EVENT_SCHEMA = z.looseObject({
  by: ACTOR,
  at: TIMESTAMP,
});
const VERIFIED_SCHEMA = z.union([VERIFICATION_EVENT_SCHEMA, z.array(VERIFICATION_EVENT_SCHEMA)]);

const PARAMETER_SCHEMA = z.looseObject({
  name: TEXT,
  type: TEXT,
  required: z.boolean().nullish(),
});
const PARAMETERS_SCHEMA = z.union([PARAMETER_SCHEMA, z.array(PARAMETER_SCHEMA)]);

const EXECUTOR_SCHEMA = z.looseObject({
  resource: TEXT,
  receipt: z.array(TEXT).nullish(),
});

const ATTESTER_SCHEMA = z.looseObject({
  resource: TEXT,
});

const STALE_AFTER_SCHEMA = TIMESTAMP;
const SUPERSEDED_BY_SCHEMA = z.union([TEXT, z.array(TEXT)]).nullish();
const TAGS_SCHEMA = z.union([z.string(), z.array(z.string())]).nullish();

type JsonSchemaObject = Record<string, unknown>;

const ABSENT_EDITOR_BRANCHES: readonly JsonSchemaObject[] = [
  { type: "null" },
  { type: "string", const: "" },
  { type: "array", maxItems: 0 },
];

function isJsonObject(value: unknown): value is JsonSchemaObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Remove every `$schema` keyword below `value` (draft-7 only allows it at the document root). */
export function withoutSchemaKeywords(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutSchemaKeywords);
  if (!isJsonObject(value)) return value;
  const out: JsonSchemaObject = {};
  for (const [key, member] of Object.entries(value)) {
    if (key === "$schema") continue;
    out[key] = withoutSchemaKeywords(member);
  }
  return out;
}

/** Editor form of one optional value: the shape itself plus the absent forms the reader allows. */
export function optionalOkfEditorSchema(schema: unknown): JsonSchemaObject {
  const clean = withoutSchemaKeywords(schema);
  return { anyOf: [isJsonObject(clean) ? clean : {}, ...ABSENT_EDITOR_BRANCHES.map((branch) => ({ ...branch }))] };
}

function withOptionalProperties(schema: JsonSchemaObject, keys: readonly string[]): JsonSchemaObject {
  const properties = schema.properties;
  if (!isJsonObject(properties)) return schema;
  const next: JsonSchemaObject = { ...properties };
  for (const key of keys) {
    if (next[key] !== undefined) next[key] = optionalOkfEditorSchema(next[key]);
  }
  return { ...schema, properties: next };
}

/** Apply optional-property wrapping to every object branch (and array item object) of a shape. */
function withOptionalBranches(schema: JsonSchemaObject, keys: readonly string[]): JsonSchemaObject {
  const apply = (node: JsonSchemaObject): JsonSchemaObject => {
    if (Array.isArray(node.anyOf)) {
      return { ...node, anyOf: node.anyOf.map((branch) => (isJsonObject(branch) ? apply(branch) : branch)) };
    }
    if (node.type === "object" && isJsonObject(node.properties)) return withOptionalProperties(node, keys);
    if (node.type === "array" && isJsonObject(node.items)) return { ...node, items: apply(node.items) };
    return node;
  };
  return apply(schema);
}

function jsonSchemaOf(schema: z.ZodType): JsonSchemaObject {
  return toDraft7(schema) as JsonSchemaObject;
}

export const OKF_GENERATED_JSON_SCHEMA = withOptionalProperties(jsonSchemaOf(GENERATED_SCHEMA), ["at"]);
export const OKF_USAGE_WINDOW_JSON_SCHEMA = jsonSchemaOf(USAGE_WINDOW_SCHEMA);
export const OKF_SOURCES_JSON_SCHEMA = withOptionalBranches(jsonSchemaOf(SOURCES_SCHEMA), [
  "id",
  "title",
  "author",
  "usage_count",
  "last_modified",
  "usage_window",
]);
export const OKF_VERIFIED_JSON_SCHEMA = jsonSchemaOf(VERIFIED_SCHEMA);
export const OKF_STALE_AFTER_JSON_SCHEMA = jsonSchemaOf(STALE_AFTER_SCHEMA);
export const OKF_PARAMETERS_JSON_SCHEMA = withOptionalBranches(jsonSchemaOf(PARAMETERS_SCHEMA), ["required"]);
export const OKF_EXECUTOR_JSON_SCHEMA = withOptionalProperties(jsonSchemaOf(EXECUTOR_SCHEMA), ["receipt"]);
export const OKF_ATTESTER_JSON_SCHEMA = jsonSchemaOf(ATTESTER_SCHEMA);
export const OKF_TEXT_JSON_SCHEMA = jsonSchemaOf(TEXT);
export const OKF_SUPERSEDED_BY_JSON_SCHEMA = jsonSchemaOf(SUPERSEDED_BY_SCHEMA);
export const OKF_TAGS_JSON_SCHEMA = jsonSchemaOf(TAGS_SCHEMA);

export type FieldIssueDescriber = (error: z.ZodError) => string;

/** The warnings for one page, paired with the top-level keys that produced them. */
export interface OkfFieldFindings {
  readonly warnings: readonly string[];
  readonly keys: ReadonlySet<string>;
}

interface FieldShape {
  readonly schema: z.ZodType;
  readonly required: readonly string[];
  readonly list: boolean;
  /** Whether a value without a required key is an entry OKF ignores (§11.2). */
  readonly entry: boolean;
}

const SHAPES: Readonly<Record<string, FieldShape>> = {
  generated: { schema: GENERATED_SCHEMA, required: ["by"], list: false, entry: true },
  usage_window: { schema: USAGE_WINDOW_SCHEMA, required: ["from", "to"], list: false, entry: false },
  sources: { schema: SOURCE_SCHEMA, required: ["resource"], list: true, entry: true },
  verified: { schema: VERIFICATION_EVENT_SCHEMA, required: ["by", "at"], list: true, entry: true },
  stale_after: { schema: STALE_AFTER_SCHEMA, required: [], list: false, entry: false },
  runtime: { schema: TEXT, required: [], list: false, entry: false },
  computation: { schema: TEXT, required: [], list: false, entry: false },
  parameters: { schema: PARAMETER_SCHEMA, required: ["name", "type"], list: true, entry: true },
  executor: { schema: EXECUTOR_SCHEMA, required: ["resource"], list: false, entry: true },
  attester: { schema: ATTESTER_SCHEMA, required: ["resource"], list: false, entry: true },
};

function isPresent(fm: Record<string, unknown>, key: string): boolean {
  return Object.hasOwn(fm, key) && !isAbsent(fm[key]);
}

function isMapping(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function cleanCopy(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(cleanCopy);
  if (!isMapping(value)) return value;
  const copy: Record<string, unknown> = {};
  for (const [key, member] of Object.entries(value)) {
    if (!isAbsent(member)) copy[key] = cleanCopy(member);
  }
  return copy;
}

function recordWarning(warnings: string[], keys: Set<string>, key: string, message: string): void {
  warnings.push(message);
  keys.add(key);
}

function checkValue(
  key: string,
  value: unknown,
  shape: FieldShape,
  where: string,
  describe: FieldIssueDescriber,
  warnings: string[],
  keys: Set<string>,
): void {
  const items = shape.list ? listOf(value) : [value];
  items.forEach((item, index) => {
    const base = shape.list ? `${key}[${index}]` : key;
    const cleaned = cleanCopy(item);
    const missing = shape.entry
      ? isMapping(cleaned)
        ? shape.required.find((name) => !Object.hasOwn(cleaned, name))
        : shape.required[0]
      : undefined;
    if (missing !== undefined) {
      recordWarning(warnings, keys, key, `\`${base}\`${where} is ignored: ${missing} is missing`);
      return;
    }
    const result = shape.schema.safeParse(cleaned);
    if (result.success) return;
    const suffix = key === "stale_after" ? "; this page is never treated as fresh" : "";
    const reported = new Set<string>();
    for (const issue of result.error.issues) {
      const pathKey = issue.path.join(".");
      if (reported.has(pathKey)) continue;
      reported.add(pathKey);
      const sub = issue.path.length === 0 ? "" : `.${pathKey}`;
      recordWarning(
        warnings,
        keys,
        key,
        `\`${base}${sub}\`${where} is malformed: ${describe(new z.ZodError([issue]))}; the value is kept as written${suffix}`,
      );
    }
  });
}

function supersededByWarnings(
  fm: Record<string, unknown>,
  where: string,
  describe: FieldIssueDescriber,
  warnings: string[],
  keys: Set<string>,
): void {
  if (!isPresent(fm, "superseded_by")) return;
  const value = fm.superseded_by;
  if (Array.isArray(value) && value.length > 1) {
    recordWarning(warnings, keys, "superseded_by", `\`superseded_by\`${where} must be one path`);
  } else {
    const target = Array.isArray(value) ? value[0] : value;
    if (!isAbsent(target)) {
      const result = TEXT.safeParse(cleanCopy(target));
      if (!result.success) {
        const path = Array.isArray(value) ? "superseded_by[0]" : "superseded_by";
        for (const issue of result.error.issues) {
          recordWarning(
            warnings,
            keys,
            "superseded_by",
            `\`${path}\`${where} is malformed: ${describe(new z.ZodError([issue]))}; the value is kept as written`,
          );
        }
        return; // read as absent, so its status says nothing about it
      }
    }
  }
  if (fm.status !== "deprecated") {
    recordWarning(
      warnings,
      keys,
      "superseded_by",
      `\`superseded_by\`${where} has a meaning only with \`status: deprecated\``,
    );
  }
}

const TEXT_KEY_NAMES = ["title", "description", "resource", "summary"] as const;
const REFERENCE_TEXT_KEY_NAMES = ["specs", "supersedes", "tasks"] as const;

/**
 * Keys slice C's field rules read as text or a list of text: the OKF optional text fields and
 * type, plus Lore's reserved text keys. A non-text value is absent for these, never converted.
 */
const TEXT_ONLY_FIELDS: ReadonlySet<string> = new Set([
  ...TEXT_KEY_NAMES,
  ...REFERENCE_TEXT_KEY_NAMES,
  "type",
  "tags",
  "status",
  "timestamp",
  "superseded_by",
  "stale_after",
  "runtime",
  "computation",
  "decisions",
  "claim_version",
  "lore_task_status",
  "okf_version",
]);

/** Whether OKF 0.3 reads `key` as text or a list of text, so a non-text value never matches. */
export function isTextOnlyField(key: string): boolean {
  return TEXT_ONLY_FIELDS.has(key.toLowerCase());
}

function textKeyWarnings(
  fm: Record<string, unknown>,
  where: string,
  describe: FieldIssueDescriber,
  warnings: string[],
  keys: Set<string>,
): void {
  for (const key of TEXT_KEY_NAMES) {
    if (!isPresent(fm, key)) continue;
    const result = z.string().safeParse(fm[key]);
    if (result.success) continue;
    for (const issue of result.error.issues) {
      recordWarning(
        warnings,
        keys,
        key,
        `\`${key}\`${where} is malformed: ${describe(new z.ZodError([issue]))}; the value is kept as written`,
      );
    }
  }
}

function tagWarnings(
  fm: Record<string, unknown>,
  where: string,
  describe: FieldIssueDescriber,
  warnings: string[],
  keys: Set<string>,
): void {
  if (!isPresent(fm, "tags")) return;
  const tags = fm.tags;
  if (typeof tags === "string") {
    recordWarning(warnings, keys, "tags", `\`tags\`${where} is one value; write a list`);
    return;
  }
  const result = z.array(z.string()).safeParse(tags);
  if (result.success) return;
  const reported = new Set<string>();
  for (const issue of result.error.issues) {
    const pathKey = issue.path.join(".");
    if (reported.has(pathKey)) continue;
    reported.add(pathKey);
    const base = pathKey === "" ? "tags" : `tags[${pathKey}]`;
    recordWarning(
      warnings,
      keys,
      "tags",
      `\`${base}\`${where} is malformed: ${describe(new z.ZodError([issue]))}; the value is kept as written`,
    );
  }
}

/** One warning per key whose references are not all text: a reader takes only the text ones. */
function referenceWarnings(fm: Record<string, unknown>, where: string, warnings: string[], keys: Set<string>): void {
  for (const key of REFERENCE_TEXT_KEY_NAMES) {
    if (!isPresent(fm, key)) continue;
    const value = fm[key];
    const at = listOf(value).findIndex((item) => typeof item !== "string");
    if (at === -1) continue;
    const path = Array.isArray(value) ? `${key}[${at}]` : key;
    recordWarning(warnings, keys, key, `\`${path}\`${where} is malformed: expected text; the value is kept as written`);
  }
}

/** One warning for each relation or claim version that is a number: it is no version text, so it is absent. */
function versionTextWarnings(fm: Record<string, unknown>, where: string, warnings: string[], keys: Set<string>): void {
  const message = (path: string): string =>
    `\`${path}\`${where} is a number, not text; the value is kept as written and read as absent, quote it to use it`;
  if (typeof fm.claim_version === "number") {
    recordWarning(warnings, keys, "claim_version", message("claim_version"));
  }
  if (!Array.isArray(fm.relations)) return;
  fm.relations.forEach((entry, index) => {
    // Not recorded as a warned key: another defect in the same list must still be reported.
    if (isMapping(entry) && typeof entry.version === "number") warnings.push(message(`relations[${index}].version`));
  });
}

/** Warnings for malformed or ignored OKF 0.3 optional fields; never mutates `fm`. */
export function okfFieldFindings(
  fm: Record<string, unknown>,
  where: string,
  isComputation: boolean,
  describe: FieldIssueDescriber,
): OkfFieldFindings {
  const warnings: string[] = [];
  const keys = new Set<string>();
  textKeyWarnings(fm, where, describe, warnings, keys);
  tagWarnings(fm, where, describe, warnings, keys);
  for (const key of ["generated", "usage_window", "sources", "verified", "stale_after"] as const) {
    if (isPresent(fm, key)) {
      checkValue(key, fm[key], SHAPES[key] as FieldShape, where, describe, warnings, keys);
    }
  }
  supersededByWarnings(fm, where, describe, warnings, keys);
  referenceWarnings(fm, where, warnings, keys);
  versionTextWarnings(fm, where, warnings, keys);
  if (isComputation) {
    if (!isPresent(fm, "runtime")) {
      recordWarning(
        warnings,
        keys,
        "runtime",
        `\`runtime\`${where} is missing; this computation cannot be shown as attested`,
      );
    } else {
      checkValue("runtime", fm.runtime, SHAPES.runtime as FieldShape, where, describe, warnings, keys);
    }
    for (const key of ["computation", "parameters", "executor", "attester"] as const) {
      if (isPresent(fm, key)) {
        checkValue(key, fm[key], SHAPES[key] as FieldShape, where, describe, warnings, keys);
      }
    }
  }
  return { warnings, keys };
}

/** Warnings for malformed or ignored OKF 0.3 optional fields; never mutates `fm`. */
export function okfFieldWarnings(
  fm: Record<string, unknown>,
  where: string,
  isComputation: boolean,
  describe: FieldIssueDescriber,
): string[] {
  return [...okfFieldFindings(fm, where, isComputation, describe).warnings];
}
