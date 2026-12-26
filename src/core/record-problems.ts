/**
 * record-problems.ts — the shared shape for a partially unreadable bundle (OCTX-993).
 *
 * `query` and `read` opt into collecting broken pages (loadBundle's `malformedByPath`)
 * instead of failing on the first one: one page that cannot be read or parsed is left
 * out of the answer, and the answer says so. This module turns the collected errors
 * into the `recordProblems` envelope key both commands carry (between `data` and
 * `principal`) and into the texts that name what is broken. Two rules bind everything
 * here:
 *
 * - **The content of a field is NEVER shown.** `value` is `null`, and `problem` never
 *   repeats the received value either. Where a schema rule's own text would write the
 *   received value into the answer — a union, an enum, a pattern, a custom rule — the
 *   text used here is built without it: the expected and found TYPES are named for a
 *   mistyped field, the allowed values for an enum, and the rule's fixed wording
 *   otherwise. A page whose YAML does not parse has no field to name: `field` is
 *   `null` and `problem` is a reason with line and column. The parser's own reason
 *   is used only when it is one of {@link FIXED_YAML_REASONS}; any other reason,
 *   including one a later library version adds, becomes {@link UNNAMED_YAML_REASON}.
 *   `test/broken-page.test.ts` runs marker values through the schema rules and the
 *   parser failures that quote their input, and holds the list against the texts
 *   of the installed library.
 * - **A failure that leaves nothing to judge by keeps today's refusal.** A collected
 *   error that is not a page-validation error (a permission error, a vanished file)
 *   makes {@link recordsFor} rethrow the FIRST collected error — the one the strict
 *   loader would have thrown — so no command answers from a bundle it could not fully
 *   judge, with nothing on stdout, exactly as before. The bundle-root `index.md` is
 *   never collected at all: `loadBundleState` reads it before the walk and still
 *   throws, so a bundle whose version cannot be judged keeps today's refusal too.
 */

import { LoreError, singleLine, stripAnsiAndControls } from "../errors";
import { inStartedName } from "./command-name";
import { idFromPath, type YamlFailure, yamlFailures } from "./concept";
import { pageProblems } from "./schema";

/** What a parser reason outside {@link FIXED_YAML_REASONS} is replaced with. */
export const UNNAMED_YAML_REASON = "the header isn't valid YAML";

/**
 * The reasons of the YAML library (js-yaml) that are fixed texts: none holds anything from the page.
 * The two with a number in them carry the library's own default limit. Every reason the library
 * builds around page text (an alias, a tag, a tag handle) is deliberately absent.
 */
export const FIXED_YAML_REASONS: ReadonlySet<string> = new Set([
  "TAG directive accepts exactly two arguments",
  "YAML directive accepts exactly one argument",
  "a line break is expected",
  "a whitespace character is expected after the key-value separator within a block mapping",
  "alias node should not have any properties",
  "bad explicit indentation width of a block scalar; it cannot be less than one",
  "bad indentation of a mapping entry",
  "bad indentation of a sequence entry",
  "can not read a block mapping entry; a multiline key may not be an implicit key",
  "can not read a document",
  "cannot merge mappings; the provided source object is unacceptable",
  "cannot resolve a pairs item",
  "cannot resolve a set item",
  "cannot resolve an ordered map item",
  "deficient indentation",
  "directive name must not be less than one character in length",
  "directives end mark is expected",
  "duplicate key in ordered map",
  "duplicated mapping key",
  "duplication of %YAML directive",
  "duplication of a tag property",
  "duplication of an anchor property",
  "end of the stream or a document separator is expected",
  "expected ':' after a mapping key",
  "expected a document, but the input is empty",
  "expected a single document in the stream, but found more",
  "expected hexadecimal character",
  "expected the node content, but found ','",
  "expected valid JSON character",
  "ill-formed argument of the YAML directive",
  "ill-formed tag handle (first argument) of the TAG directive",
  "ill-formed tag prefix (second argument) of the TAG directive",
  "merge keys exceeded maxTotalMergeKeys (10000)",
  "missed comma between flow collection entries",
  "name of an alias node must contain at least one character",
  "name of an anchor node must contain at least one character",
  "named tag handle cannot contain such characters",
  "nested arrays are not supported inside keys",
  "nesting exceeded maxDepth (100)",
  "null byte is not allowed in input",
  "object-based map does not support complex keys",
  "repeat of a chomping mode identifier",
  "repeat of an indentation width identifier",
  "tab characters must not be used in indentation",
  "tag suffix cannot contain exclamation marks",
  "tag suffix cannot contain flow indicator characters",
  "the stream contains non-printable characters",
  "unacceptable YAML version of the document",
  "unexpected end of the document within a double quoted scalar",
  "unexpected end of the document within a single quoted scalar",
  "unexpected end of the stream within a double quoted scalar",
  "unexpected end of the stream within a flow collection",
  "unexpected end of the stream within a single quoted scalar",
  "unexpected end of the stream within a verbatim tag",
  "unknown escape sequence",
]);

/**
 * The projected form of one Zod issue, as {@link import("./schema").issueList} emits it
 * for a page error's `input.issues` — exactly `{ path, message }`, which is the pinned
 * shape of the error envelope; the received value is never projected at all.
 */
export interface ProjectedIssue {
  readonly path: string;
  readonly message: string;
}

/** One page that could not be read: what is known without repeating the page's content. */
export interface UnreadableRecord {
  /** Repo-relative file path, e.g. `docs/stories/a.md`. */
  readonly file: string;
  /** Bundle-relative concept id, e.g. `stories/a`. */
  readonly id: string;
  /** The frontmatter field the page failed on, or `null` when there is none to name. */
  readonly field: string | null;
  /** Always `null` in 1.0.2: the content of the field is not repeated. */
  readonly value: null;
  /** A description of the mismatch that never repeats the received value. */
  readonly problem: string;
}

/** The `recordProblems` envelope key `query` and `read` place between `data` and `principal`. */
export interface RecordProblems {
  /** `true` for a `query` that exits 6 over an unreadable page, `false` for a successful `read`. */
  readonly incomplete: boolean;
  readonly unreadable: readonly UnreadableRecord[];
  /** Pages have no version of their own; kept so both commands share one shape. */
  readonly newer: readonly [];
}

/**
 * Build the `recordProblems` envelope key from already-collected records. The callers attach the
 * key only when a page could not be read: a clean bundle's envelope stays byte-identical to what
 * it was.
 */
export function recordProblems(incomplete: boolean, unreadable: readonly UnreadableRecord[]): RecordProblems {
  return { incomplete, unreadable, newer: [] };
}

/**
 * Turn loadBundle's `malformedByPath` (bundle-root-relative path → error, in walk
 * order) into records. Throws the FIRST collected error when any collected error is
 * not a page-validation error — a permission error or a vanished file leaves nothing
 * to judge by, so the caller keeps today's refusal with no data, and the error thrown
 * is the one the strict loader would have thrown (the first in walk order).
 */
export function recordsFor(
  malformedByPath: ReadonlyMap<string, unknown> | undefined,
  docsDir: string,
): readonly UnreadableRecord[] {
  const records: UnreadableRecord[] = [];
  let first: unknown | undefined;
  for (const [rel, err] of malformedByPath ?? []) {
    if (first === undefined) first = err;
    if (!(err instanceof LoreError) || err.type !== "validation") {
      throw first;
    }
    records.push(recordFor(rel, err, docsDir));
  }
  return records;
}

/** One collected page error turned into a record; see the module doc for the value rule. */
function recordFor(rel: string, err: LoreError, docsDir: string): UnreadableRecord {
  const file = `${docsDir}/${rel}`;
  const id = idFromPath(rel);
  const input =
    typeof err.input === "object" && err.input !== null && !Array.isArray(err.input)
      ? (err.input as Record<string, unknown>)
      : undefined;
  const issues = input?.issues;
  if (input !== undefined && Array.isArray(issues) && issues.length > 0 && issues.every(isProjectedIssue)) {
    return { file, id, value: null, ...fieldProblems(input, issues) };
  }
  // No field to name: the page's YAML does not parse, or a whole-page error such as a missing
  // `type` or a malformed fence. An error that registered neither gets the fixed text, never its
  // own message, which may quote the page.
  const failure = yamlFailures.get(err);
  const problem = failure !== undefined ? yamlProblem(failure) : (pageProblems.get(err) ?? UNNAMED_YAML_REASON);
  return { file, id, field: null, value: null, problem };
}

/** A parser failure as one value-free line: an allowed reason or the fixed one, then the position. */
function yamlProblem(failure: YamlFailure): string {
  if (failure.ownGuard) return failure.reason;
  const reason = FIXED_YAML_REASONS.has(failure.reason) ? failure.reason : UNNAMED_YAML_REASON;
  const at = failure.position;
  return at === undefined ? reason : `${reason} (${at.line}:${at.column})`;
}

/** How many of a page's problems are named before the rest are only counted. */
const NAMED_PROBLEMS = 3;

/**
 * The first field, and the text for it and the further problems, each with its own field. A field is
 * the path as the frontmatter writes it (`generated.by`, `parameters.0.required`). A whole-type rule
 * (`input.type`) reports paths from the top of the frontmatter; a single family's rule reports them
 * from below the key it names in `input.key`, and `generated` is the one family that names none.
 */
function fieldProblems(
  input: Record<string, unknown>,
  issues: readonly ProjectedIssue[],
): { readonly field: string | null; readonly problem: string } {
  const root = typeof input.type === "string" ? "" : typeof input.key === "string" ? input.key : "generated";
  const fieldOf = (issue: ProjectedIssue): string | null =>
    [root, issue.path].filter((part) => part !== "").join(".") || null;
  const named = issues.slice(0, NAMED_PROBLEMS).map((issue, index) => {
    const field = fieldOf(issue);
    const text = problemForIssue(issue);
    return index === 0 || field === null ? text : `field ${JSON.stringify(field)}: ${text}`;
  });
  if (issues.length > NAMED_PROBLEMS) named.push(`and ${issues.length - NAMED_PROBLEMS} more`);
  return { field: fieldOf(issues[0] as ProjectedIssue), problem: named.join("; ") };
}

function isProjectedIssue(value: unknown): value is ProjectedIssue {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { path?: unknown }).path === "string" &&
    typeof (value as { message?: unknown }).message === "string"
  );
}

/** The words an EXPECTED Zod type name reads as (`string` → `text`; everything else stays). */
const EXPECTED_WORDS: Readonly<Record<string, string>> = Object.freeze({
  string: "text",
  int: "integer",
  null: "nothing",
  undefined: "nothing",
  bigint: "integer",
});

/** The words a RECEIVED JS kind reads as (`array` → `list`, `string` → `text`, …). */
const FOUND_WORDS: Readonly<Record<string, string>> = Object.freeze({
  array: "list",
  string: "text",
  int: "integer",
  number: "number",
  boolean: "boolean",
  object: "mapping",
  null: "nothing",
  undefined: "nothing",
  bigint: "integer",
});

function expectedWord(kind: string): string {
  return EXPECTED_WORDS[kind] ?? kind;
}

function foundWord(kind: string): string {
  return FOUND_WORDS[kind] ?? kind;
}

/**
 * The messages of the page schemas that are repeated word for word: lore's own rules, then Zod's
 * fixed wordings (which name allowed values and limits, never the received value). Any other
 * message, including one a later rule adds, becomes {@link UNNAMED_FIELD_PROBLEM}.
 */
const REGISTERED_ISSUE_MESSAGES: readonly RegExp[] = [
  /^must use producer\/version, human:<id>, or process:<id>$/,
  /^must be producer\/version or <scheme>:<id>$/,
  /^must be a YYYY-MM-DD date or an RFC 3339 timestamp$/,
  /^must be a valid date or timestamp$/,
  /^Invalid input$/,
  /^Invalid input: expected ".*"$/,
  /^Invalid option: expected one of ".*"$/,
  /^Invalid ISO (date|datetime)$/,
  /^Too (small|big): expected (string|array|number|int) to (have|be) [<>]=?-?\d+( characters| items)?$/,
];

/**
 * The message of the non-blank rule (`nonBlank()` in relations.ts), which would show its pattern.
 * Only this exact text is reworded, and only here: other commands keep the library's message.
 */
const BLANK_ISSUE_MESSAGE = "Invalid string: must match pattern /\\S/u";

/** What a schema message outside {@link REGISTERED_ISSUE_MESSAGES} is replaced with. */
const UNNAMED_FIELD_PROBLEM = "the value isn't allowed here";

/**
 * One issue's value-free description. For a mistyped field the expected and found TYPES
 * are named (`expected array, found text`), taken from Zod's own pinned wording — which
 * names types, never the received value (Zod 4's messages are value-free throughout; this
 * shape belongs to the mistyped-field message alone). A registered rule keeps its fixed
 * wording (allowed values, minima), likewise value-free; a blank field "must not be blank";
 * any other message is never repeated. The rule table in `test/broken-page.test.ts` gives each
 * page-schema rule a bad value and holds its text.
 */
function problemForIssue(issue: ProjectedIssue): string {
  const mistyped = /^Invalid input: expected (.+), received (.+)$/.exec(issue.message);
  if (mistyped !== null) {
    return `expected ${expectedWord(mistyped[1] as string)}, found ${foundWord(mistyped[2] as string)}`;
  }
  if (issue.message === BLANK_ISSUE_MESSAGE) return "must not be blank";
  return REGISTERED_ISSUE_MESSAGES.some((registered) => registered.test(issue.message))
    ? issue.message
    : UNNAMED_FIELD_PROBLEM;
}

/** Collapse a text to one sanitized line: no ANSI/control bytes can survive into a diagnostic. */
function clean(text: string): string {
  return stripAnsiAndControls(singleLine(text));
}

/** The per-record detail the texts interpolate: `field "tags": expected array, found text`. */
export function problemDetail(record: UnreadableRecord): string {
  const problem = clean(record.problem);
  return record.field === null ? problem : `field ${JSON.stringify(clean(record.field))}: ${problem}`;
}

/** The `query` error for an incomplete answer: names the first broken page, then the count of the rest. */
export function incompleteError(records: readonly UnreadableRecord[]): LoreError {
  const first = records[0] as UnreadableRecord;
  const detail = `${clean(first.file)} can't be read (${problemDetail(first)})`;
  const message = `the answer is incomplete: ${detail}${records.length > 1 ? `, and ${records.length - 1} more` : ""}`;
  return new LoreError("validation", message, incompleteHint(), { reason: "record_unreadable", records });
}

/** The repair both the `query` error and the `read` not-found hint name. */
function incompleteHint(): string {
  return `fix the page, then run the command again; ${inStartedName("`opum-context validate`")} lists every problem`;
}

/** One `read` warning for a broken page beside the one being read; the caller prefixes `warning:`. */
export function readWarning(record: UnreadableRecord): string {
  return `${clean(record.file)} can't be read (${problemDetail(record)}); this page is complete`;
}

/** The amended not-found hint for `read`: today's error, with the broken files named. */
export function notFoundHint(records: readonly UnreadableRecord[]): string {
  const files = records.map((record) => clean(record.file)).join(", ");
  return `${files} can't be read; ${incompleteHint()}`;
}

/** The text-mode `query` footer for an incomplete answer: `Incomplete: 1 page can't be read.` */
export function incompleteLine(records: readonly UnreadableRecord[]): string {
  const count = records.length;
  return `Incomplete: ${count} ${count === 1 ? "page" : "pages"} can't be read.`;
}
