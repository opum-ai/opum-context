/**
 * link-destination.ts — locate the authored destination bytes of a Markdown link or reference
 * definition from its mdast node's positions, without trusting `node.url` to equal the source.
 *
 * Shared by the rewrite engine (which splices new destination bytes over this range) and the
 * footnote-link reader (`bundle.ts`), which needs the raw footnote text to parse the links inside
 * an OKF 0.3 footnote definition.
 */

import type { Nodes } from "mdast";

/** A half-open `[start, end)` byte range within a body, locating a link destination to splice. */
export interface ByteRange {
  readonly start: number;
  readonly end: number;
}

/**
 * The `[start, end)` byte range of an **inline** link's destination token (`[label](DEST)` or
 * `[label](<DEST>)`, with an optional `"title"` after `DEST`), located structurally from the
 * link node's offsets — because `node.url` is not byte-equal to the source (see the module
 * header). Returns the full token including a `<…>` wrapper (so it is replaced by the canonical,
 * wrapper-free form) and any `#fragment`/`?query`, but excludes a following `"title"`. `null` if
 * the structure cannot be located (never expected for a parsed link).
 */
export function destRangeForLink(body: string, node: Nodes): ByteRange | null {
  const span = positionOf(node);
  if (span === null) {
    return null;
  }
  let rb: number;
  if (node.type === "image") {
    // An image node carries its alt text as a string, not children, so locate its closing `]`
    // with an escape- and nesting-aware bracket scan starting just after `![`.
    rb = findBracketClose(body, span.start + 2, span.end);
  } else {
    // End of the label content: the last child's end offset, or just past `[` for an empty label.
    const contentEnd = maxChildEnd(node) ?? span.start + 1;
    rb = body.indexOf("]", contentEnd); // the label's closing `]`
  }
  if (rb === -1 || body[rb + 1] !== "(") {
    return null;
  }
  return scanDestination(body, rb + 2, span.end, true);
}

/** The closing `]` for a label starting after `from`, honoring `\` escapes and nested brackets. */
function findBracketClose(body: string, from: number, end: number): number {
  let depth = 0;
  for (let i = from; i < end; i++) {
    const c = body[i];
    if (c === "\\") {
      i++;
      continue;
    }
    if (c === "[") {
      depth++;
    } else if (c === "]") {
      if (depth === 0) {
        return i;
      }
      depth--;
    }
  }
  return -1;
}

/**
 * The `[start, end)` byte range of a **reference definition**'s destination (`[label]: DEST
 * "title"`), located structurally from the node's offsets. Unlike an inline link, the raw form
 * has no enclosing `()`, so the destination ends at whitespace (a following title) or the node's
 * end — not at a closing paren. `null` if the structure cannot be located.
 *
 * Unlike {@link destRangeForLink}, a `definition` node carries no parsed `children` to derive the
 * label's end from structurally (mdast gives only its decoded `identifier`/`label` strings, whose
 * lengths are not byte-equal to the raw source once escapes are involved — the same reason
 * `node.url` can't drive a text search, see the module header) — so the closing `]` is located by
 * an escape-aware raw scan ({@link findLabelClose}) instead of a plain `indexOf`, which would
 * match an escaped `\]` *inside* the label rather than the real closing bracket (LORE-87).
 */
export function destRangeForDefinition(body: string, node: Nodes): ByteRange | null {
  const span = positionOf(node);
  if (span === null) {
    return null;
  }
  const rb = findLabelClose(body, span.start + 1, span.end); // the label's closing `]`
  if (rb === -1) {
    return null;
  }
  const colon = body.indexOf(":", rb);
  if (colon === -1) {
    return null;
  }
  return scanDestination(body, colon + 1, span.end, false);
}

/**
 * The index of a reference definition's label-closing `]`, scanned from just after the opening
 * `[` (`from`) and honoring `\` escapes — the same escape convention {@link scanDestination}
 * applies to a destination, so `\]` inside the label is skipped rather than mistaken for the real
 * closing bracket (LORE-87). `-1` if none is found before `end`.
 */
function findLabelClose(body: string, from: number, end: number): number {
  let j = from;
  while (j < end) {
    if (body[j] === "\\") {
      j += 2;
      continue;
    }
    if (body[j] === "]") {
      return j;
    }
    j++;
  }
  return -1;
}

/**
 * Scan a link destination starting at `from` (just after `(` for an inline link, or after `:`
 * for a definition), bounded by `end` (the node's end offset). Leading whitespace is skipped;
 * then either an angle-bracket `<…>` form (scanned to its closing `>`, honoring `\` escapes) or
 * a raw form (honoring `\` escapes and — for an inline link — balanced `()`, stopping at
 * unescaped whitespace before a title, or at the inline link's closing `)`). `inline` selects
 * whether an unescaped depth-0 `)` ends the destination.
 */
function scanDestination(body: string, from: number, end: number, inline: boolean): ByteRange | null {
  let i = from;
  while (i < end && isWhitespace(body[i])) {
    i++;
  }
  if (i >= end) {
    return null;
  }
  const start = i;
  if (body[i] === "<") {
    let j = i + 1;
    while (j < end && body[j] !== ">") {
      j += body[j] === "\\" ? 2 : 1;
    }
    return { start, end: Math.min(j + 1, end) }; // include the closing `>`
  }
  let depth = 0;
  let j = i;
  while (j < end) {
    const c = body[j];
    if (c === "\\") {
      j += 2;
      continue;
    }
    if (isWhitespace(c)) {
      break; // a title (or nothing) follows
    }
    if (c === "(") {
      depth++;
    } else if (c === ")") {
      if (inline && depth === 0) {
        break; // the inline link's closing `)`
      }
      if (depth > 0) {
        depth--;
      }
    }
    j++;
  }
  return { start, end: Math.min(j, end) };
}

/** Whether `c` is ASCII whitespace that bounds a link destination (space, tab, newline, CR, FF). */
function isWhitespace(c: string | undefined): boolean {
  return c === " " || c === "\t" || c === "\n" || c === "\r" || c === "\f";
}

/** The max end offset among a node's direct children, or `null` when it has none (an empty label). */
function maxChildEnd(node: Nodes): number | null {
  if (!("children" in node) || node.children.length === 0) {
    return null;
  }
  let max = 0;
  let seen = false;
  for (const child of node.children) {
    const span = positionOf(child);
    if (span !== null) {
      max = Math.max(max, span.end);
      seen = true;
    }
  }
  return seen ? max : null;
}

/** A node's `[start, end)` source offsets, or `null` when position info is absent (defensive). */
export function positionOf(node: Nodes): ByteRange | null {
  const position = node.position;
  if (position?.start.offset === undefined || position.end.offset === undefined) {
    return null;
  }
  return { start: position.start.offset, end: position.end.offset };
}
