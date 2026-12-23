/** frontmatter-edit.ts — change named frontmatter keys and leave every other byte alone. */
import { isDeepStrictEqual } from "node:util";
import * as yaml from "js-yaml";
import { LoreError } from "../errors";
export const REMOVE: unique symbol = Symbol("remove this key");
export interface FrontmatterEdit {
  /** ["status"] for a key, ["sources", 0, "resource"] for one nested text value. */
  readonly path: readonly [string, ...(string | number)[]];
  readonly value: unknown;
}
export interface EditCodec {
  load(text: string): unknown;
  dump(mapping: Record<string, unknown>): string;
}
type ScalarNode = {
  kind: "scalar";
  start: number;
  end: number;
  valueEnd: number;
  style: number;
  value: string;
  inFlow: boolean;
  decorated: boolean;
  /** The tag as written (`!!null`), or "" when the scalar has none. */
  tag: string;
  /** The anchor name as written, or "" when the scalar has none. */
  anchor: string;
};
type SequenceNode = { kind: "sequence"; start: number; items: YNode[] };
type MappingNode = { kind: "mapping"; start: number; flow: boolean; pairs: Array<{ key: YNode; value: YNode }> };
type AliasNode = { kind: "alias"; start: number; anchor: string };
type YNode = ScalarNode | SequenceNode | MappingNode | AliasNode;
type MappingPair = { key: YNode; value: YNode };
type Splice = { start: number; end: number; text: string; order: number };
const PLAIN = yaml.SCALAR_STYLE_PLAIN;
const SINGLE = yaml.SCALAR_STYLE_SINGLE_QUOTED;
const DOUBLE = yaml.SCALAR_STYLE_DOUBLE_QUOTED;
function isPlainOrQuoted(node: YNode): node is ScalarNode {
  return (
    node.kind === "scalar" &&
    node.start >= 0 &&
    (node.style === PLAIN || node.style === SINGLE || node.style === DOUBLE)
  );
}
function keysText(edits: readonly FrontmatterEdit[]): string {
  return edits.map((edit) => edit.path.join(".")).join(", ");
}
function failure(file: string, edits: readonly FrontmatterEdit[]): LoreError {
  const keys = keysText(edits);
  return new LoreError(
    "validation",
    `cannot change ${keys} in ${file} without changing other frontmatter`,
    "edit that key by hand, or write the frontmatter as simple `key: value` lines without anchors",
    { path: file },
  );
}
/** The 1-based page line of a character offset inside the YAML text (line 1 is the opening fence). */
function pageLine(text: string, position: number): number {
  let line = 2;
  for (let index = 0; index < position && index < text.length; index += 1) {
    if (text[index] === "\n") line += 1;
  }
  return line;
}
function invalid(file: string, message: string): LoreError {
  return new LoreError("validation", message, "write simple `key: value` frontmatter lines", { path: file });
}
function documentEnd(file: string): LoreError {
  return new LoreError(
    "validation",
    `cannot change frontmatter in ${file}: it has a \`...\` document-end line`,
    "remove the `...` line, then run the command again",
    { path: file },
  );
}
/** Run one read of the unedited frontmatter, and report why it could not be read. */
function readOriginal<T>(file: string, read: () => T): T {
  try {
    return read();
  } catch (error) {
    if (error instanceof LoreError || !(error instanceof yaml.YAMLException)) throw error;
    const duplicate = error.reason === "duplicated mapping key";
    const rawLine = (error as { mark?: { line?: unknown } }).mark?.line;
    const line = typeof rawLine === "number" ? rawLine + 2 : undefined;
    throw new LoreError(
      "validation",
      `cannot change frontmatter in ${file}: ${duplicate ? "it has a duplicate key" : `it is not valid YAML (${error.reason})`}`,
      duplicate
        ? "remove the repeated key, then run the command again"
        : line === undefined
          ? "correct the YAML, then run the command again"
          : `correct the YAML on line ${line}, then run the command again`,
      { path: file, ...(line === undefined ? {} : { line }) },
    );
  }
}
function pathsOverlap(a: readonly (string | number)[], b: readonly (string | number)[]): boolean {
  const shared = Math.min(a.length, b.length);
  for (let index = 0; index < shared; index += 1) if (a[index] !== b[index]) return false;
  return true;
}
function refusePathOverlaps(file: string, edits: readonly FrontmatterEdit[]): void {
  for (const [first, one] of edits.entries()) {
    for (const two of edits.slice(first + 1)) {
      if (pathsOverlap(one.path, two.path)) throw failure(file, edits);
    }
  }
}
function splicesOverlap(a: Splice, b: Splice): boolean {
  const aEmpty = a.start === a.end;
  const bEmpty = b.start === b.end;
  if (aEmpty && bEmpty) return false;
  if (aEmpty) return a.start > b.start && a.start < b.end;
  if (bEmpty) return b.start > a.start && b.start < a.end;
  return a.start < b.end && b.start < a.end;
}
function refuseSpliceOverlaps(file: string, edits: readonly FrontmatterEdit[], splices: readonly Splice[]): void {
  for (const [first, one] of splices.entries()) {
    for (const two of splices.slice(first + 1)) {
      if (splicesOverlap(one, two)) throw failure(file, edits);
    }
  }
}
function splitHead(
  file: string,
  head: string,
): { prefix: string; open: string; text: string; close: string; crlf: boolean } {
  const prefix = head.startsWith("\uFEFF") ? "\uFEFF" : "";
  const rest = prefix ? head.slice(1) : head;
  const firstNewline = rest.indexOf("\n");
  if (firstNewline < 0) throw invalid(file, `frontmatter head in ${file} has no opening fence line`);
  const open = rest.slice(0, firstNewline + 1);
  const eol = open.endsWith("\r\n") ? "\r\n" : "\n";
  const after = rest.slice(open.length);
  const trailing = after.endsWith("\n") ? "\n" : "";
  const body = trailing ? after.slice(0, -1) : after;
  const closeStart = body.lastIndexOf("\n") + 1;
  const close = body.slice(closeStart) + trailing;
  const rawYaml = body.slice(0, closeStart);
  if (close.replace(/\r?\n$/, "") !== "---")
    throw invalid(file, `frontmatter head in ${file} has no closing fence line`);
  if (trailing && close.endsWith("\r\n") !== (eol === "\r\n")) throw invalid(file, `mixed line endings in ${file}`);
  if (eol === "\r\n") {
    if (/(?:^|[^\r])\n/.test(rawYaml) || /\r(?!\n)/.test(rawYaml)) throw invalid(file, `mixed line endings in ${file}`);
    return { prefix, open, text: rawYaml.replace(/\r\n/g, "\n"), close, crlf: true };
  }
  if (rawYaml.includes("\r")) throw invalid(file, `mixed line endings in ${file}`);
  return { prefix, open, text: rawYaml, close, crlf: false };
}
const lineStartOf = (text: string, position: number): number => text.lastIndexOf("\n", position - 1) + 1;
function previousLineStart(text: string, lineEnd: number): number {
  const before = lineEnd > 0 && text[lineEnd - 1] === "\n" ? lineEnd - 2 : lineEnd - 1;
  return before < 0 ? 0 : text.lastIndexOf("\n", before) + 1;
}
function isBlankLine(line: string): boolean {
  let end = line.length;
  if (end > 0 && line[end - 1] === "\n") end -= 1;
  for (let index = 0; index < end; index += 1) {
    const char = line[index];
    if (char !== " " && char !== "\t") return false;
  }
  return true;
}
function trimTrailingBlankLines(text: string, start: number, end: number): number {
  let stop = end;
  while (stop > start) {
    const lineStart = previousLineStart(text, stop);
    if (lineStart < start) break;
    if (!isBlankLine(text.slice(lineStart, stop))) break;
    stop = lineStart;
  }
  return stop;
}
function parseTree(file: string, text: string, anchors?: Map<string, ScalarNode>): YNode | null {
  const events = yaml.parseEvents(text, {});
  // Nothing after a `...` line belongs to the document, so a key's range could swallow it.
  // With only comments there is no document event, so look for the line itself.
  const ended =
    events[0] === undefined
      ? text.split("\n").some((line) => !isBlankOrCommentLine(line))
      : events[0].type === yaml.EVENT_DOCUMENT && events[0].explicitEnd;
  if (ended) throw documentEnd(file);
  let index = events[0]?.type === yaml.EVENT_DOCUMENT ? 1 : 0;
  if (index >= events.length) return null;
  const parseNode = (inFlow: boolean): YNode => {
    const event = events[index];
    index += 1;
    if (event === undefined) throw new Error("unexpected end of YAML events");
    if (event.type === yaml.EVENT_SCALAR) {
      const quoted = event.style === SINGLE || event.style === DOUBLE;
      const omitted = event.valueStart === -1;
      const start = omitted ? -1 : quoted ? event.valueStart - 1 : event.valueStart;
      const end = omitted ? -1 : quoted ? event.valueEnd + 1 : event.valueEnd;
      let valueEnd = event.valueEnd;
      if (
        (event.style === yaml.SCALAR_STYLE_LITERAL_BLOCK || event.style === yaml.SCALAR_STYLE_FOLDED_BLOCK) &&
        event.chomping !== yaml.CHOMPING_KEEP &&
        event.valueStart >= 0 &&
        event.valueEnd >= event.valueStart
      ) {
        valueEnd = trimTrailingBlankLines(text, event.valueStart, event.valueEnd);
      }
      const anchor = event.anchorStart === -1 ? "" : text.slice(event.anchorStart, event.anchorEnd);
      const node: ScalarNode = {
        kind: "scalar",
        start,
        end,
        valueEnd,
        style: event.style,
        value: omitted ? "" : yaml.getScalarValue(text, event),
        inFlow,
        decorated: event.anchorStart !== -1 || event.tagStart !== -1,
        tag: event.tagStart === -1 ? "" : text.slice(event.tagStart, event.tagEnd),
        anchor,
      };
      if (anchor !== "" && anchors !== undefined) anchors.set(anchor, node);
      return node;
    }
    if (event.type === yaml.EVENT_ALIAS) {
      return {
        kind: "alias",
        start: event.anchorStart - 1,
        anchor: text.slice(event.anchorStart, event.anchorEnd),
      };
    }
    if (event.type === yaml.EVENT_SEQUENCE || event.type === yaml.EVENT_MAPPING) {
      const flow = event.style === yaml.COLLECTION_STYLE_FLOW;
      const childInFlow = inFlow || flow;
      if (event.type === yaml.EVENT_SEQUENCE) {
        const items: YNode[] = [];
        while (events[index] !== undefined && events[index]?.type !== yaml.EVENT_POP)
          items.push(parseNode(childInFlow));
        index += 1;
        return { kind: "sequence", start: event.start, items };
      }
      const pairs: Array<{ key: YNode; value: YNode }> = [];
      while (events[index] !== undefined && events[index]?.type !== yaml.EVENT_POP) {
        const key = parseNode(childInFlow);
        pairs.push({ key, value: parseNode(childInFlow) });
      }
      index += 1;
      return { kind: "mapping", start: event.start, flow, pairs };
    }
    throw new Error(`unexpected YAML event ${event.type}`);
  };
  return parseNode(false);
}
/**
 * Whether a scalar is YAML core's null: tagged as null, or a plain, untagged `null`, `~` or nothing.
 * An anchor changes no value; any other tag (`!!str null`) makes the scalar something else.
 */
function isNullScalar(node: ScalarNode): boolean {
  if (node.tag !== "") return node.tag === "!!null" || node.tag === "!<tag:yaml.org,2002:null>";
  return node.style === PLAIN && /^(?:|~|null|Null|NULL)$/.test(node.value);
}
/**
 * The scalar text written for every top-level `key` (matched case-insensitively) in a raw
 * frontmatter head: a scalar value as its authored token, a sequence's scalar items in order.
 * A null is no value and is left out (OKF §11.2 rule 1); the quoted text "null" is kept.
 * `undefined` when the key is absent or the head cannot be read; `[]` when the value holds no
 * scalar (for example a mapping). Used to compare a number or date by the text in the file rather
 * than by a converted value.
 */
export function rawFrontmatterScalars(head: string, key: string): readonly string[] | undefined {
  try {
    const { text } = splitHead("<frontmatter>", head);
    const anchors = new Map<string, ScalarNode>();
    const root = parseTree("<frontmatter>", text, anchors);
    if (root === null || root.kind !== "mapping") return undefined;
    const pairs = root.pairs.filter(
      (pair) => isPlainOrQuoted(pair.key) && pair.key.value.toLowerCase() === key.toLowerCase(),
    );
    if (pairs.length === 0) return undefined;
    const scalarText = (node: YNode): string | undefined => {
      const target = node.kind === "alias" ? anchors.get(node.anchor) : node;
      if (target === undefined || target.kind !== "scalar" || target.start < 0 || isNullScalar(target)) {
        return undefined;
      }
      return target.value;
    };
    const texts: string[] = [];
    for (const pair of pairs) {
      const value = pair.value;
      if (value.kind === "sequence") {
        for (const item of value.items) {
          const itemText = scalarText(item);
          if (itemText !== undefined) texts.push(itemText);
        }
      } else {
        const valueText = scalarText(value);
        if (valueText !== undefined) texts.push(valueText);
      }
    }
    return texts;
  } catch {
    return undefined;
  }
}
function maxValueEnd(node: YNode): number {
  if (node.kind === "scalar") return node.valueEnd;
  if (node.kind === "sequence") return node.items.reduce((max, item) => Math.max(max, maxValueEnd(item)), -1);
  if (node.kind === "mapping") {
    return node.pairs.reduce((max, pair) => Math.max(max, maxValueEnd(pair.key), maxValueEnd(pair.value)), -1);
  }
  return -1;
}
function pairFor(mapping: MappingNode, key: string): MappingPair | undefined {
  return mapping.pairs.find((pair) => isPlainOrQuoted(pair.key) && pair.key.value === key);
}
function resolveNode(start: YNode, path: readonly (string | number)[]): YNode | null {
  let current = start;
  for (const step of path) {
    if (typeof step === "number") {
      if (current.kind !== "sequence" || !Number.isInteger(step) || step < 0) return null;
      const next = current.items[step];
      if (next === undefined) return null;
      current = next;
    } else {
      if (current.kind !== "mapping") return null;
      const pair = pairFor(current, step);
      if (pair === undefined) return null;
      current = pair.value;
    }
  }
  return current;
}
/** The value at `path` in a loaded mapping, with whether every step existed. */
function valueAt(value: unknown, path: readonly (string | number)[]): { found: boolean; value: unknown } {
  let current = value;
  for (const step of path) {
    if (typeof step === "number") {
      if (!Array.isArray(current) || step < 0 || step >= current.length) return { found: false, value: undefined };
      current = current[step];
    } else {
      if (!isRecord(current) || !Object.hasOwn(current, step)) return { found: false, value: undefined };
      current = current[step];
    }
  }
  return { found: true, value: current };
}
/** The deepest parsed node on `path` that exists, for naming a missing nested key's line. */
function lastKnownNode(start: YNode, path: readonly (string | number)[]): YNode {
  let current = start;
  let last = start;
  for (const step of path) {
    if (typeof step === "number") {
      if (current.kind !== "sequence" || !Number.isInteger(step) || step < 0) break;
      const next = current.items[step];
      if (next === undefined) break;
      current = next;
      last = next;
    } else {
      if (current.kind !== "mapping") break;
      const pair = pairFor(current, step);
      if (pair === undefined) break;
      current = pair.value;
      last = pair.value;
    }
  }
  return last;
}
function missingKeyFailure(
  file: string,
  edits: readonly FrontmatterEdit[],
  edit: FrontmatterEdit,
  text: string,
  root: MappingNode,
): LoreError {
  const last = lastKnownNode(root, edit.path);
  const at = pageLine(text, last.start >= 0 ? last.start : 0);
  return new LoreError(
    "validation",
    `cannot change ${keysText(edits)} in ${file} without changing other frontmatter: the nested key at line ${at} is missing`,
    "add the missing nested key by hand, then run the command again",
    { path: file, line: at },
  );
}
/** Whether a splice replaces a range covering `lineText` with fewer copies of it than it held. */
function lineLostBySplice(
  text: string,
  start: number,
  end: number,
  lineText: string,
  splices: readonly Splice[],
): boolean {
  for (const splice of splices) {
    if (start < splice.start || end > splice.end) continue;
    const before = text
      .slice(splice.start, splice.end)
      .split("\n")
      .filter((line) => line === lineText).length;
    const after = splice.text.split("\n").filter((line) => line === lineText).length;
    if (before > after) return true;
  }
  return false;
}
/** The first blank or comment line inside an edited entry's value that a replacement would drop. */
function blankLineInsideEdit(
  text: string,
  root: MappingNode,
  edit: FrontmatterEdit,
  splices: readonly Splice[],
): number | null {
  const top = edit.path[0];
  if (typeof top !== "string") return null;
  const pairIndex = root.pairs.findIndex((pair) => isPlainOrQuoted(pair.key) && pair.key.value === top);
  if (pairIndex < 0) return null;
  const pair = root.pairs[pairIndex] as MappingPair;
  const range = entryRange(text, pair.key, pair.value, root.pairs[pairIndex + 1]?.key);
  const floor = Math.max(maxValueEnd(pair.key), maxValueEnd(pair.value));
  for (let start = lineEndOf(text, range.start) + 1; start < range.end; ) {
    const end = lineEndOf(text, start);
    const line = text.slice(start, end);
    if (start >= floor && isBlankOrCommentLine(line) && lineLostBySplice(text, start, end, line, splices)) {
      return pageLine(text, start);
    }
    start = end + 1;
  }
  return null;
}
function entryRange(
  text: string,
  key: YNode,
  value: YNode,
  nextKey: YNode | undefined,
): { start: number; end: number } {
  const start = lineStartOf(text, key.start);
  let end = nextKey ? lineStartOf(text, nextKey.start) : text.length;
  const floor = Math.max(maxValueEnd(key), maxValueEnd(value));
  while (end > start) {
    const lineStart = previousLineStart(text, end);
    if (lineStart < start || lineStart < floor) break;
    const trimmed = text.slice(lineStart, end).trim();
    const isBlankOrComment = trimmed === "" || trimmed.startsWith("#");
    if (!isBlankOrComment) break;
    end = lineStart;
  }
  return { start, end };
}
/** Ranges of quoted and block text, where `#` is not a comment. */
function collectTextRanges(node: YNode, ranges: Array<[number, number]>): void {
  if (node.kind === "scalar") {
    if (node.style === SINGLE || node.style === DOUBLE) ranges.push([node.start, node.end]);
    else if (node.style !== PLAIN) ranges.push([node.start, node.valueEnd]);
  } else if (node.kind === "sequence") {
    for (const item of node.items) collectTextRanges(item, ranges);
  } else if (node.kind === "mapping") {
    for (const pair of node.pairs) {
      collectTextRanges(pair.key, ranges);
      collectTextRanges(pair.value, ranges);
    }
  }
}
function lineEndOf(text: string, lineStart: number): number {
  const newline = text.indexOf("\n", lineStart);
  return newline === -1 ? text.length : newline;
}
/** The comment on one line with the spaces before it, or null when the line has none. */
function commentOnLine(
  text: string,
  lineStart: number,
  pair: MappingPair,
): { readonly index: number; readonly suffix: string } | null {
  const lineEnd = lineEndOf(text, lineStart);
  const ranges: Array<[number, number]> = [];
  collectTextRanges(pair.key, ranges);
  collectTextRanges(pair.value, ranges);
  for (let index = lineStart; index < lineEnd; index += 1) {
    if (text[index] !== "#") continue;
    if (index !== lineStart && text[index - 1] !== " " && text[index - 1] !== "\t") continue;
    if (ranges.some(([start, end]) => index >= start && index < end)) continue;
    let start = index;
    while (start > lineStart && (text[start - 1] === " " || text[start - 1] === "\t")) start -= 1;
    return { index, suffix: text.slice(start, lineEnd) };
  }
  return null;
}
/** The comment on one line with the spaces before it, or "" when the line has none. */
function commentSuffixOnLine(text: string, lineStart: number, pair: MappingPair): string {
  return commentOnLine(text, lineStart, pair)?.suffix ?? "";
}
/**
 * Refuse to replace or remove an entry with a comment below its key's line. A comment on the key's
 * own line is not refused: a replacement keeps it, and REMOVE removes it together with that line.
 */
function refuseInnerComments(
  file: string,
  key: string,
  text: string,
  range: { start: number; end: number },
  pair: MappingPair,
): void {
  for (let line = lineEndOf(text, range.start) + 1; line < range.end; line = lineEndOf(text, line) + 1) {
    const comment = commentOnLine(text, line, pair);
    if (comment === null) continue;
    const at = pageLine(text, comment.index);
    throw new LoreError(
      "validation",
      `cannot change \`${key}\` in ${file}: a comment inside its value would be lost`,
      `move the comment on line ${at} first, then run the command again`,
      { path: file, line: at },
    );
  }
}
function attachComment(entry: string, suffix: string): string {
  if (suffix === "") return entry;
  const newline = entry.indexOf("\n");
  if (newline === -1) return `${entry}${suffix}\n`;
  return `${entry.slice(0, newline)}${suffix}${entry.slice(newline)}`;
}
function tokenFor(value: unknown, inFlow: boolean, codec: EditCodec): string | null {
  if (typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean") return null;
  const dumped = codec.dump({ k: value });
  const body = dumped.endsWith("\n") ? dumped.slice(0, -1) : dumped;
  if (body.includes("\n") || !body.startsWith("k:")) return null;
  let start = 2;
  let end = body.length;
  while (start < end && (body[start] === " " || body[start] === "\t")) start += 1;
  while (end > start && (body[end - 1] === " " || body[end - 1] === "\t")) end -= 1;
  const token = body.slice(start, end);
  if (token === "") return null;
  return inFlow && typeof value === "string" ? JSON.stringify(value) : token;
}
function dumpEntry(key: string, value: unknown, indent: string, codec: EditCodec, suffix = ""): string {
  const raw = codec.dump({ [key]: value }).replace(/\n?$/, "\n");
  // Split at line feeds only: U+2028 and U+2029 are ordinary characters in YAML.
  return attachComment(raw, suffix)
    .split("\n")
    .map((line) => (line === "" ? line : indent + line))
    .join("\n");
}
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function clone(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(clone);
  if (isRecord(value)) return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, clone(item)]));
  return value;
}
/** Internal helper, exported so the caller-data copy can be tested directly. */
export function applyEdits(mapping: unknown, edits: readonly FrontmatterEdit[]): unknown {
  const result = clone(mapping);
  if (!isRecord(result)) return result;
  for (const edit of edits) {
    if (edit.value === REMOVE && edit.path.length === 1) {
      delete result[edit.path[0]];
      continue;
    }
    let current: unknown = result;
    for (const step of edit.path.slice(0, -1)) {
      if (typeof step === "number") current = Array.isArray(current) ? current[step] : undefined;
      else current = isRecord(current) ? current[step] : undefined;
    }
    const last = edit.path[edit.path.length - 1];
    if (typeof last === "number" && Array.isArray(current)) current[last] = clone(edit.value);
    else if (typeof last === "string" && isRecord(current)) current[last] = clone(edit.value);
  }
  return result;
}
function isBlankOrCommentLine(line: string): boolean {
  return /^[ \t]*(?:#[^\n]*)?$/.test(line);
}
function loadMapping(text: string, codec: EditCodec): unknown {
  return text.split("\n").every(isBlankOrCommentLine) ? {} : codec.load(text);
}
/**
 * Every line that no edit may touch: all lines outside the edited keys, and the blank and comment
 * lines that follow an edited key's value. Taken from the parse tree, never from the splice ranges.
 */
function protectedLines(file: string, text: string, edited: ReadonlySet<string>): string[] {
  const tree = parseTree(file, text);
  const pairs = tree?.kind === "mapping" ? tree.pairs : [];
  const owned = pairs.flatMap(({ key, value }, index) => {
    if (!isPlainOrQuoted(key) || !edited.has(key.value)) return [];
    const next = pairs[index + 1]?.key;
    return [
      {
        start: lineStartOf(text, key.start),
        floor: Math.max(maxValueEnd(key), maxValueEnd(value)),
        end: next ? lineStartOf(text, next.start) : text.length,
      },
    ];
  });
  const lines: string[] = [];
  for (let start = 0; start < text.length; start = lineEndOf(text, start) + 1) {
    const line = text.slice(start, lineEndOf(text, start) + 1);
    const blankOrComment = isBlankOrCommentLine(line.replace(/\n$/, ""));
    if (owned.some((own) => start >= own.start && start < own.end && !(blankOrComment && start >= own.floor))) continue;
    lines.push(line);
  }
  return lines;
}
/** Internal helper, exported so the two range checks can be tested with ranges that are wrong. */
export function spliceAndCheck(
  file: string,
  text: string,
  edits: readonly FrontmatterEdit[],
  splices: readonly Splice[],
): string {
  refuseSpliceOverlaps(file, edits, splices);
  let editedYaml = text;
  for (const splice of [...splices].sort((a, b) => b.start - a.start || b.order - a.order)) {
    editedYaml = editedYaml.slice(0, splice.start) + splice.text + editedYaml.slice(splice.end);
  }
  const edited = new Set(edits.map((edit) => edit.path[0]));
  if (!isDeepStrictEqual(protectedLines(file, editedYaml, edited), protectedLines(file, text, edited))) {
    throw failure(file, edits);
  }
  return editedYaml;
}
/** Whether applying `splices` loses protected lines other than blank or comment lines. */
function onlyBlankLinesWereLost(
  file: string,
  text: string,
  edits: readonly FrontmatterEdit[],
  splices: readonly Splice[],
): boolean {
  for (const [first, one] of splices.entries()) {
    for (const two of splices.slice(first + 1)) {
      if (splicesOverlap(one, two)) return false;
    }
  }
  let editedYaml = text;
  for (const splice of [...splices].sort((a, b) => b.start - a.start || b.order - a.order)) {
    editedYaml = editedYaml.slice(0, splice.start) + splice.text + editedYaml.slice(splice.end);
  }
  const edited = new Set(edits.map((edit) => edit.path[0]));
  let before: string[];
  let after: string[];
  try {
    before = protectedLines(file, text, edited);
    after = protectedLines(file, editedYaml, edited);
  } catch {
    return false;
  }
  const remaining = new Map<string, number>();
  for (const line of after) {
    remaining.set(line, (remaining.get(line) ?? 0) + 1);
  }
  const missing: string[] = [];
  for (const line of before) {
    const count = remaining.get(line) ?? 0;
    if (count > 0) {
      remaining.set(line, count - 1);
    } else {
      missing.push(line);
    }
  }
  return (
    missing.length > 0 && missing.every((line) => isBlankOrCommentLine(line.endsWith("\n") ? line.slice(0, -1) : line))
  );
}
function editFrontmatterText(file: string, head: string, edits: readonly FrontmatterEdit[], codec: EditCodec): string {
  refusePathOverlaps(file, edits);
  const { prefix, open, text, close, crlf } = splitHead(file, head);
  const tree = readOriginal(file, () => parseTree(file, text));
  const original = readOriginal(file, () => loadMapping(text, codec));
  if (tree !== null && tree.kind !== "mapping") throw failure(file, edits);
  const root: MappingNode = tree ?? { kind: "mapping", start: 0, flow: false, pairs: [] };
  if (root.flow) throw failure(file, edits);
  for (const pair of root.pairs) if (!isPlainOrQuoted(pair.key)) throw failure(file, edits);
  const firstKey = root.pairs[0]?.key;
  const indent = firstKey ? (/^[ \t]*/.exec(text.slice(lineStartOf(text, firstKey.start)))?.[0] ?? "") : "";
  const splices: Splice[] = [];
  const add = (start: number, end: number, replacement: string): void => {
    splices.push({ start, end, text: replacement, order: splices.length });
  };
  for (const edit of edits) {
    const [top, ...rest] = edit.path;
    if (typeof top !== "string") throw failure(file, edits);
    const pairIndex = root.pairs.findIndex((pair) => isPlainOrQuoted(pair.key) && pair.key.value === top);
    const pair = pairIndex >= 0 ? root.pairs[pairIndex] : undefined;
    if (edit.value !== REMOVE) {
      const current = valueAt(original, edit.path);
      if (current.found && isDeepStrictEqual(current.value, edit.value)) continue;
    }
    if (edit.value === REMOVE) {
      if (edit.path.length !== 1) throw failure(file, edits);
      if (pair === undefined) continue;
      const range = entryRange(text, pair.key, pair.value, root.pairs[pairIndex + 1]?.key);
      refuseInnerComments(file, top, text, range, pair);
      add(range.start, range.end, "");
      continue;
    }
    if (pair === undefined) {
      if (rest.length > 0) throw missingKeyFailure(file, edits, edit, text, root);
      const entry = dumpEntry(top, edit.value, indent, codec);
      const lead = text.length > 0 && !text.endsWith("\n") ? "\n" : "";
      add(text.length, text.length, lead + entry);
      continue;
    }
    const target = resolveNode(pair.value, rest);
    if (target === null) throw missingKeyFailure(file, edits, edit, text, root);
    if (isPlainOrQuoted(target) && !target.decorated) {
      const token = tokenFor(edit.value, target.inFlow, codec);
      if (token !== null) {
        add(target.start, target.end, token);
        continue;
      }
    }
    if (rest.length > 0) throw failure(file, edits);
    const range = entryRange(text, pair.key, pair.value, root.pairs[pairIndex + 1]?.key);
    refuseInnerComments(file, top, text, range, pair);
    const suffix = commentSuffixOnLine(text, range.start, pair);
    add(range.start, range.end, dumpEntry(top, edit.value, indent, codec, suffix));
  }
  let editedYaml: string;
  try {
    editedYaml = spliceAndCheck(file, text, edits, splices);
  } catch (error) {
    if (
      error instanceof LoreError &&
      error.message === failure(file, edits).message &&
      onlyBlankLinesWereLost(file, text, edits, splices)
    ) {
      for (const edit of edits) {
        if (edit.value === REMOVE) continue;
        const at = blankLineInsideEdit(text, root, edit, splices);
        if (at !== null) {
          throw new LoreError(
            "validation",
            `cannot change ${keysText(edits)} in ${file}: a blank or comment line at line ${at} inside its value would be lost`,
            `remove or move the line at line ${at} by hand, then run the command again`,
            { path: file, line: at },
          );
        }
      }
    }
    throw error;
  }
  const expected = applyEdits(original, edits);
  const actual = loadMapping(editedYaml, codec);
  if (!isDeepStrictEqual(actual, expected)) throw failure(file, edits);
  return prefix + open + (crlf ? editedYaml.replace(/\n/g, "\r\n") : editedYaml) + close;
}
export function editFrontmatter(
  file: string,
  head: string,
  edits: readonly FrontmatterEdit[],
  codec: EditCodec,
): string {
  try {
    return editFrontmatterText(file, head, edits, codec);
  } catch (error) {
    if (error instanceof LoreError) throw error;
    throw failure(file, edits);
  }
}
