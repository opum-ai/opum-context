/**
 * concept.ts — a single concept `.md` file ⇄ a typed {@link Concept}.
 *
 * This module is the **frontmatter boundary**
 * ([ADR-0011](../../docs/adr/0011-frontmatter-serialization-stability.md) §1): the
 * one place lore turns a file's raw bytes into a structured object
 * ({@link parseConcept}) and back again ({@link serializeConcept}). Everything
 * downstream — the bundle graph, validation, status reconciliation, refactoring —
 * reads and writes concepts through here, so the byte-stability contract has a
 * single home to enforce and test.
 *
 * The load-bearing guarantee is **byte-stable serialization** (ADR-0011, design
 * §6): re-serializing a concept whose frontmatter is already in lore-canonical form
 * reproduces the exact bytes, so a semantic no-op is a *byte-level* no-op and
 * `lore sync`/`lore check` produce clean diffs and a trustworthy drift gate. The
 * tested property is a **fixpoint**: for any input,
 * `serialize(parse(serialize(parse(raw))))` equals `serialize(parse(raw))` — the
 * first write normalizes to canonical form, every write after is identical
 * (design §9.2).
 *
 * Four mechanisms make that true:
 *
 * - **A frozen YAML config.** The YAML is parsed and dumped by js-yaml under one
 *   pinned config ({@link YAML_DUMP_OPTIONS}) reused by every path — no
 *   line-wrapping, no key sorting, deterministic block style, minimal-but-stable
 *   quoting.
 * - **`JSON_SCHEMA` on parse.** js-yaml's `JSON_SCHEMA` never resolves a timestamp
 *   to a `Date`, so `2026-06-21T00:00:00Z` stays the ISO **string** ADR-0006 §2
 *   requires — which is also what keeps it byte-stable and Zod-validatable. The
 *   schema is extended (OCTX-955) so an omitted mapping value reads as `null`; an
 *   omitted list item stays `""` (a null item would fail string-list fields such
 *   as `tags`); YAML's core schema reads an omitted key as null, js-yaml gives
 *   `""` under `JSON_SCHEMA`, and lore keeps that (so a repeat is a duplicate).
 * - **Canonical key order on serialize.** Known keys are emitted in a fixed order (the active
 *   profile's {@link Profile.canonicalKeyOrder}, from [core/profile.ts](./profile.ts)); unknown
 *   producer-extension keys follow in their existing order, preserved verbatim
 *   (ADR-0011 §3, §5; OKF tolerance).
 * - **Input normalization on parse.** A leading BOM, CRLF/CR line endings, and
 *   blank-line padding before the opening fence are normalized to canonical form (no
 *   BOM, LF, fence-first) on read, so such a file is *accepted* (not rejected) and
 *   reaches a fixpoint after one write rather than churning or erroring.
 *
 * Serialization composes the fence directly (`---` + dumped YAML + `---` + body).
 * This avoids object-copy helpers whose `Object.assign({}, data)` semantics **silently drop an own
 * `__proto__` data key** (a tolerated OKF producer extension) and reflow the body —
 * both of which would break the no-key-dropped (ADR-0011 §5) and byte-stability
 * guarantees this module exists to provide. The fence split and YAML parse therefore share this
 * module as one hardened boundary.
 *
 * Per the core contract (design §2.1) this module is a pure library: it returns a
 * {@link Concept} or throws a {@link LoreError}; it never prints, reads flags, or
 * calls `process.exit`. Advisory warnings flow to an optional {@link WarningCollector}.
 *
 * Scope note: a concept document is the `---`-fenced frontmatter plus its body. The
 * editor modeline (`# yaml-language-server: …`) is spliced in as the first line
 * *inside* the opening fence by {@link serializeConceptWithModeline} — the only
 * placement lore's own parser reads back as a concept (`parseConcept` needs `---` at
 * byte 0, so an above-fence comment makes the file a non-concept). The modeline text
 * itself is `schema.schemaModeline`'s concern (ADR-0006 §3). Parsing captures the comment
 * lines that open the fence ({@link Concept.leadingComments}) and serializing re-emits them,
 * so a modeline survives every command that rewrites the file (LCLI-601).
 *
 * Documented limitations, all for inputs no real concept produces (frontmatter keys
 * are field-name identifiers and values are short scalars/dates/lists — never comments,
 * blank-line-terminated values, integer keys, or huge numbers). Each still reaches a
 * stable fixpoint; only the *first* write may normalize:
 *
 * - An in-frontmatter YAML *comment after the first key* is not preserved across a
 *   round-trip (the YAML emitter drops comments — an accepted ADR-0011 limitation). The
 *   comment block *opening* the fence, where the editor modeline lives, is preserved.
 * - A frontmatter scalar value ending in two-or-more newlines emits a `|+` keep-chomped
 *   block that abuts the closing fence and loses one trailing newline on the first
 *   re-parse (a value with ≤1 trailing newline round-trips exactly).
 * - Integer-like keys (e.g. a `9:` producer-extension key) are emitted in ascending
 *   numeric order ahead of the named keys, not in authored order — JS object semantics
 *   reorder integer keys at parse time (`js-yaml` builds a plain object), so the order
 *   is unrecoverable here regardless of the profile's canonical key order.
 * - A large/high-precision unquoted *numeric* value loses precision (`js-yaml`'s
 *   `JSON_SCHEMA` parses numbers to JS doubles); quote such a value to keep it exact.
 */

import { posix } from "node:path";
import type { Document, DumpOptions, LoadOptions, Node } from "js-yaml";
import * as yaml from "js-yaml";
import { deriveMessage, LoreError, singleLine, type WarningCollector } from "../errors";
import { type BundleState, type OkfVersion, okfCapabilities, resolveBundleState } from "./okf-version";
import { defaultProfile, type Profile, profileForBundle } from "./profile";
import { pageError, validateFrontmatter } from "./schema";

/**
 * A single concept file as a typed object. `frontmatter` is the **verbatim**
 * parsed YAML mapping (every key preserved, never coerced or reordered on read);
 * `type` is a convenience mirror of `frontmatter.type` (always a non-empty string
 * after {@link parseConcept}); `body` is the markdown after the closing fence.
 *
 * `id`, `path`, and `type` are **`readonly`** identity/derived fields: they snapshot
 * what was parsed and are not the write surface. `frontmatter` is authoritative for
 * serialization — to retype a concept, set `frontmatter.type` (assigning the readonly
 * `type` mirror is a compile error precisely because serialize ignores it).
 */
export interface Concept {
  /** Repo-relative path minus the `.md` suffix, e.g. `stories/bulk-archive`. */
  readonly id: string;
  /** Repo-relative path as given to {@link parseConcept}, e.g. `stories/bulk-archive.md`. */
  readonly path: string;
  /**
   * The resolved (trimmed, non-empty) `type` — a read-only mirror of
   * `frontmatter.type`. `frontmatter.type` is authoritative for serialization; to
   * retype a concept, set `frontmatter.type` (this mirror cannot be assigned).
   */
  readonly type: string;
  /**
   * The verbatim parsed frontmatter mapping — validated where known, passthrough
   * where not. Keys are never dropped or reordered on read; a value may be `null`
   * (an empty `key:`), so consumers must be null-safe, not merely absent-safe.
   */
  frontmatter: Record<string, unknown>;
  /** The markdown body after the frontmatter fence. */
  body: string;
  /**
   * The YAML comment lines that open the frontmatter, verbatim — the block between the opening
   * `---` and the first key, with surrounding blank lines trimmed, each line ending in `\n` — or
   * absent when there are none. This is where the editor modeline
   * (`# yaml-language-server: $schema=…`) lives, and {@link serializeConcept} re-emits it ahead
   * of the dumped YAML, so every write path that spreads a parsed concept (`rename`, `supersede`,
   * `link`, `sync`) keeps it rather than letting the YAML emitter drop it (LCLI-601). Comments
   * *after* the first key are still not preserved (the documented ADR-0011 limitation).
   */
  leadingComments?: string;
  /**
   * The file's original raw halves — `head` through the closing fence line, `body` after it, with
   * `head + body === raw` — kept only when the bundle's `frontmatterWrites` capability is
   * `"edited-keys"` (OKF 0.3), so an edit can change only the keys it touches and leave every other
   * byte alone. Absent for 0.1 and 0.2.
   */
  readonly raw?: RawConcept;
}

/** The frontmatter fence delimiter. */
const FENCE = "---\n";

const OMITTED: unique symbol = Symbol("omitted YAML value");

const omittedNullTag = yaml.defineScalarTag<null | typeof OMITTED>(yaml.nullJsonTag.tagName, {
  implicit: true,
  implicitFirstChars: ["", "n"],
  resolve: (source, isExplicit, tagName) =>
    source === "" && !isExplicit ? OMITTED : yaml.nullJsonTag.resolve(source, isExplicit, tagName),
});
const omittedSeqTag: typeof yaml.seqTag = {
  ...yaml.seqTag,
  addItem: (items, item, index) => yaml.seqTag.addItem(items, item === OMITTED ? "" : item, index),
};
const omittedMapTag: typeof yaml.mapTag = {
  ...yaml.mapTag,
  has: (map, key) => yaml.mapTag.has(map, key === OMITTED ? "" : key),
  addPair: (map, key, value) => yaml.mapTag.addPair(map, key === OMITTED ? "" : key, value === OMITTED ? null : value),
};

/**
 * The frozen js-yaml load config (ADR-0011 §2). `JSON_SCHEMA` is the crux: it
 * resolves only JSON's own types, so an ISO timestamp stays a **string** (never a
 * `Date`) and round-trips byte-for-byte.
 *
 * Amended (OCTX-955): `JSON_SCHEMA` plus three tags that tell an omitted mapping
 * value from an explicit empty string. js-yaml 5 parses an omitted value as the
 * plain scalar `""`, which only reaches an implicit tag that opts into the empty
 * first char. The null tag claims an implicit `""` as {@link OMITTED} and the map
 * tag turns that into `null`; the YAML text is never edited before parsing. An
 * omitted **list item** stays `""` on purpose (as `null` it would fail
 * string-list fields such as `tags`), and an omitted **key** stays `""`: YAML's
 * core schema reads an omitted key as `null`; js-yaml gives `""` under
 * `JSON_SCHEMA`, and lore keeps that (so a second one is a duplicate).
 */
const YAML_LOAD_OPTIONS: LoadOptions = Object.freeze({
  schema: yaml.JSON_SCHEMA.withTags(omittedNullTag, omittedSeqTag, omittedMapTag),
});

/**
 * The frozen js-yaml dump config (ADR-0011 §2) — chosen for *stability over
 * prettiness* and reused by every write:
 *
 * - `schema: JSON_SCHEMA` — symmetric with the load schema.
 * - `lineWidth: -1` — never wrap/reflow long strings or lists into different bytes.
 * - `sortKeys: false` — we control key order ourselves (the active profile's canonical key order).
 * - `noRefs: true` — never emit YAML anchors/aliases for a shared object.
 * - `quoteStyle: "double"` + `forceQuotes: false` — when a value *must* be quoted, use
 *   double quotes; otherwise leave it unquoted (don't gratuitously re-quote).
 * - `transform: quoteLeadingZeroStrings` — retain js-yaml 4's stable treatment
 *   of digit strings such as `"007"` after js-yaml 5 stopped quoting them, and
 *   double-quote a bare `YYYY-MM-DD` date string (LCLI-595, ADR-0011 §4).
 */
const YAML_DUMP_OPTIONS: DumpOptions = Object.freeze({
  schema: yaml.JSON_SCHEMA,
  lineWidth: -1,
  sortKeys: false,
  noRefs: true,
  quoteStyle: "double",
  forceQuotes: false,
  transform: quoteLeadingZeroStrings,
});

/** The YAML load/dump pair selected by a bundle's `yamlSchema` capability. */
export interface FrontmatterCodec {
  load(text: string): unknown;
  dump(mapping: Record<string, unknown>): string;
}

const CORE_LOAD_OPTIONS: LoadOptions = Object.freeze({ schema: yaml.CORE_SCHEMA });
const CORE_DUMP_OPTIONS: DumpOptions = Object.freeze({
  ...YAML_DUMP_OPTIONS,
  schema: yaml.CORE_SCHEMA,
  transform: quoteLookalikes,
});

const CODECS: Readonly<Record<"json" | "core", FrontmatterCodec>> = Object.freeze({
  json: {
    load: parseYamlFrontmatter,
    dump: (mapping) => yaml.dump(mapping, YAML_DUMP_OPTIONS),
  },
  core: {
    load: parseCoreYamlFrontmatter,
    dump: (mapping) => yaml.dump(mapping, CORE_DUMP_OPTIONS),
  },
});

/** The codec for one OKF version, chosen only through its `yamlSchema` capability. */
export function frontmatterCodec(version: OkfVersion): FrontmatterCodec {
  return CODECS[okfCapabilities(version).yamlSchema];
}

/** A file's original raw halves: `head` through the closing fence, `body` after it. */
export interface RawConcept {
  readonly head: string;
  readonly body: string;
}

/** An opening fence with trailing spaces or tabs, which OKF 0.3's exact fence does not accept. */
const SPACED_OPENING_FENCE = /^\uFEFF*---[ \t]+(?:\r\n|\r|\n|$)/;
/** Whether the file opens with `---` followed by spaces or tabs, which OKF 0.3 does not accept. */
export function hasSpacedOpeningFence(raw: string): boolean {
  return SPACED_OPENING_FENCE.test(raw);
}

/**
 * The one line-end and BOM rule shared by the exact-fence reader and {@link splitRawConcept}: any
 * number of leading BOMs is accepted, and a line ends in LF, CRLF or a lone CR.
 */
const BOM_RUN_SOURCE = "\\uFEFF*";
const LINE_END_SOURCE = "(?:\\r\\n|\\r|\\n)";
const LEADING_BOMS = new RegExp(`^${BOM_RUN_SOURCE}`);
const LINE_ENDINGS = new RegExp(LINE_END_SOURCE, "g");
const OPENING_FENCE = new RegExp(`^${BOM_RUN_SOURCE}---${LINE_END_SOURCE}`);
const CLOSING_FENCE = new RegExp(`(?:^|${LINE_END_SOURCE})---(?=${LINE_END_SOURCE}|$)`);

/** Where a closing fence line starts and ends within the text searched after an opening fence. */
interface ClosingFence {
  readonly start: number;
  readonly end: number;
}

/** The exact opening and closing fence positions within one file text. */
type ExactFences =
  | { readonly found: false }
  | { readonly found: true; readonly openEnd: number; readonly close: ClosingFence | null };

/**
 * Find the next line that is exactly `---` (LF-, CRLF- or CR-terminated, or the last line with no
 * terminator) in text that begins right after an opening fence line. A line such as `--- ` or
 * `---x` is not a closing fence and the search goes on.
 */
function findClosingFence(rest: string): ClosingFence | null {
  const match = CLOSING_FENCE.exec(rest);
  if (match === null) return null;
  const start = match.index + match[0].length - 3;
  let end = start + 3;
  if (rest.startsWith("\r\n", end)) {
    end += 2;
  } else if (rest.charAt(end) === "\r" || rest.charAt(end) === "\n") {
    end += 1;
  }
  return { start, end };
}

/**
 * Locate the exact opening fence and, when present, its closing fence. Both {@link splitRawConcept}
 * and the exact-fence reader in {@link splitFrontmatter} share this one function, so they always
 * find the same fence lines and accept the same BOMs and line endings.
 */
function findExactFences(text: string): ExactFences {
  const open = OPENING_FENCE.exec(text);
  if (open === null) return { found: false };
  const openEnd = open[0].length;
  return { found: true, openEnd, close: findClosingFence(text.slice(openEnd)) };
}

/**
 * Split a file's original text into its raw halves without normalizing anything: `head` runs
 * through the closing `---` line (including any leading BOMs, which stay in the head, and any line
 * terminators), and `body` is everything after it. A file that does not open with an exact fence
 * line, or has no exact closing fence line, has no frontmatter: `{ head: "", body: raw }`.
 */
export function splitRawConcept(raw: string): RawConcept {
  const fences = findExactFences(raw);
  if (!fences.found || fences.close === null) return { head: "", body: raw };
  const end = fences.openEnd + fences.close.end;
  return { head: raw.slice(0, end), body: raw.slice(end) };
}

/**
 * A bare `YYYY-MM-DD` calendar date. Under the `JSON_SCHEMA` lore dumps with it is an ordinary
 * string and would be written plain, but a YAML 1.1 consumer (and `lore validate`'s own
 * quote-safety lint) reads a plain one as a timestamp — so it is double-quoted, the minimal
 * YAML-safe quoting ADR-0011 §4 calls for. Added for LCLI-595, whose Constitution seeds
 * `ratified`/`last_amended`; measured before landing, 0 of 384 fleet docs carried an unquoted
 * bare-date frontmatter value, so no existing document is rewritten differently.
 */
const BARE_CALENDAR_DATE = /^\d{4}-\d{2}-\d{2}$/;

/** Preserve strings whose plain form is unstable or ambiguous for YAML consumers. */
function quoteLeadingZeroStrings(documents: Document[]): void {
  const stack: Node[] = documents.flatMap((document) => (document.contents ? [document.contents] : []));
  while (stack.length > 0) {
    const node = stack.pop() as Node;
    if (node.kind === "scalar") {
      if (
        node.tag === "tag:yaml.org,2002:str" &&
        (/^[-+]?0[0-9]+$/.test(node.value) || /^[-?:]/.test(node.value) || BARE_CALENDAR_DATE.test(node.value))
      ) {
        node.style.doubleQuoted = true;
      }
    } else if (node.kind === "sequence") {
      stack.push(...node.items);
    } else if (node.kind === "mapping") {
      for (const item of node.items) {
        stack.push(item.key, item.value);
      }
    }
  }
}

/** Strings a YAML 1.1 reader would take as booleans, though YAML 1.2 core keeps them strings. */
const YAML11_BOOLEAN_LOOKALIKE = /^(?:yes|no|on|off|y|n)$/i;

/** YAML 1.1 integers and floats, including underscores, 0b/0x/octal and base-60 forms. */
const YAML11_NUMBER_LOOKALIKE =
  /^(?:[-+]?0b[0-1_]+|[-+]?0[0-7_]+|[-+]?0x[0-9a-fA-F_]+|[-+]?[0-9][0-9_]*(?::[0-5]?[0-9])+|[-+]?(?:0|[1-9][0-9_]*)|[-+]?[0-9][0-9_]*\.[0-9_]*(?:[eE][-+][0-9]+)?|[-+]?\.[0-9_]+(?:[eE][-+][0-9]+)?|[-+]?[0-9][0-9_]*(?::[0-5]?[0-9])+\.[0-9_]*|[-+]?\.(?:inf|Inf|INF)|\.(?:nan|NaN|NAN))$/;

/** YAML 1.1 full timestamps: a date and time, separated by T/t or whitespace, with optional zone. */
const YAML11_FULL_TIMESTAMP_LOOKALIKE =
  /^\d{4}-\d{1,2}-\d{1,2}(?:[Tt]|[ \t]+)\d{1,2}:\d{2}:\d{2}(?:\.\d*)?(?:[ \t]*(?:Z|[-+]\d{1,2}(?::\d{2})?))?$/;

/** YAML 1.1's merge-key (`<<`) and value (`=`) scalars. */
const YAML11_SPECIAL_LOOKALIKE = /^(?:<<|=)$/;

/** Whether a YAML 1.1 reader would resolve `value` as a non-string. */
function isYaml11Lookalike(value: string): boolean {
  return (
    YAML11_BOOLEAN_LOOKALIKE.test(value) ||
    YAML11_NUMBER_LOOKALIKE.test(value) ||
    YAML11_FULL_TIMESTAMP_LOOKALIKE.test(value) ||
    YAML11_SPECIAL_LOOKALIKE.test(value)
  );
}

/** Quote every lookalike string the core dump would otherwise leave plain. */
function quoteLookalikes(documents: Document[]): void {
  quoteLeadingZeroStrings(documents);
  const stack: Node[] = documents.flatMap((document) => (document.contents ? [document.contents] : []));
  while (stack.length > 0) {
    const node = stack.pop() as Node;
    if (node.kind === "scalar") {
      if (node.tag === "tag:yaml.org,2002:str" && isYaml11Lookalike(node.value)) {
        node.style.doubleQuoted = true;
      }
    } else if (node.kind === "sequence") {
      stack.push(...node.items);
    } else if (node.kind === "mapping") {
      for (const item of node.items) {
        stack.push(item.key, item.value);
      }
    }
  }
}

/**
 * `assertBoundedYamlExpansion` runs on every parsed document at the single choke point
 * every read path (`parseConcept`/`tryParseConcept`/
 * `tryReadFrontmatter`, all via {@link splitFrontmatter}) shares, so a malicious file is
 * rejected the moment it is first read, before any downstream consumer (validation, the
 * bundle graph, a later `serializeConcept` dump) can ever touch the dangerous object
 * (LORE-85). A thrown error here is caught and path-annotated by `splitFrontmatter`'s
 * existing try/catch, exactly like a plain YAML syntax error.
 */
function parseYamlFrontmatter(input: string): unknown {
  const parsed = yaml.load(input, YAML_LOAD_OPTIONS);
  assertBoundedYamlExpansion(parsed);
  return parsed;
}

/** YAML 1.2 core-schema load, keeping the same bounded-expansion guard as {@link parseYamlFrontmatter}. */
function parseCoreYamlFrontmatter(input: string): unknown {
  const parsed = yaml.load(input, CORE_LOAD_OPTIONS);
  assertBoundedYamlExpansion(parsed);
  return parsed;
}

/**
 * The budget {@link assertBoundedYamlExpansion} enforces, in "expanded units" (roughly
 * chars — see its own doc for the exact accounting). Frontmatter is metadata, never
 * prose (the body carries that) — real frontmatter is at most a few KB even for a
 * concept with a long tags/list field, so this leaves generous headroom (hundreds of
 * KB) while still aborting a doubling-anchor attack within a couple dozen levels,
 * almost instantly (LORE-85).
 */
const MAX_EXPANDED_YAML_UNITS = 100_000;

/**
 * Reject a parsed YAML document whose anchor/alias structure would expand to an
 * unreasonable size or contains a cycle, **before** anything downstream (validation,
 * canonicalization, a later `noRefs: true` {@link YAML_DUMP_OPTIONS} dump) ever walks it
 * naively and pays the cost.
 *
 * js-yaml's `load` never expands an alias (`*a`) — it points the SAME JS object
 * reference back at its anchor (`&a`), so parsing a doubling-anchor chain is always
 * fast regardless of depth (LORE-85's own repro: an 18-level, ~400-byte chain loads in
 * ~1ms). The danger is downstream: any code that walks the result treating shared
 * references as if they were distinct subtrees — exactly what `yaml.dump({noRefs:
 * true})` does, by design, so a re-serialize never emits `&`/`*` — re-visits each
 * shared subtree once per incoming reference, and a chain of `n` doubling levels
 * revisits the base subtree `2^n` times: ~400 bytes of source YAML can demand
 * megabytes-to-gigabytes of work.
 *
 * This walker performs the SAME kind of naive, reference-blind traversal (deliberately
 * NOT memoizing by object identity — a memoized walk would undercount the very
 * blowup a real `dump` would suffer), but tracks a running total and aborts the
 * instant it crosses {@link MAX_EXPANDED_YAML_UNITS} — since the total at least
 * doubles every level in an exponential attack, the walk itself never runs longer
 * than a small multiple of the budget, however deep the malicious chain goes.
 *
 * A **cycle** (an anchor referencing one of its own ancestors — legal under js-yaml's
 * `JSON_SCHEMA`, confirmed empirically: `a: &a {b: *a}` loads with `doc.a === doc.a.b`)
 * is a distinct, unbounded hazard a size budget alone cannot catch (an unmemoized walk
 * of a true cycle never terminates) — detected via a path-scoped ancestor set (added on
 * entering a node, removed on leaving it), which correctly tells a real cycle apart
 * from harmless DAG-style sharing (the same anchor reused by two unrelated siblings,
 * an ordinary and safe YAML pattern that must not be rejected).
 *
 * @throws Error when the budget is exceeded or a cycle is found; caught and
 *   path-annotated by {@link splitFrontmatter}'s surrounding `matter(...)` try/catch.
 */
function assertBoundedYamlExpansion(value: unknown): void {
  const ancestors = new Set<object>();
  const seen = new Set<object>();
  let aliased = false;
  let units = 0;

  const walk = (node: unknown): void => {
    if (typeof node === "string") {
      units += node.length;
    } else if (typeof node !== "object" || node === null) {
      units += 1; // number, boolean, null — a fixed small cost
    } else {
      if (ancestors.has(node)) {
        throw new YamlGuardError(
          "frontmatter contains a cyclic YAML anchor (an anchor referencing one of its own ancestors)",
        );
      }
      if (seen.has(node)) {
        aliased = true;
      }
      seen.add(node);
      ancestors.add(node);
      if (Array.isArray(node)) {
        units += 1;
        for (const item of node) {
          walk(item);
        }
      } else {
        units += 1;
        for (const [key, val] of Object.entries(node)) {
          units += key.length;
          walk(val);
        }
      }
      ancestors.delete(node);
    }
    if (units > MAX_EXPANDED_YAML_UNITS) {
      const limit = MAX_EXPANDED_YAML_UNITS.toLocaleString();
      throw new YamlGuardError(
        aliased
          ? `frontmatter's YAML anchors/aliases would expand to over ${limit} characters when fully resolved — refusing rather than risk unbounded memory/CPU use`
          : `frontmatter is too large: it is over ${limit} units, refusing rather than risk unbounded memory/CPU use`,
      );
    }
  };
  walk(value);
}

/** Options for {@link parseConcept}. */
export interface ParseConceptOptions {
  /** Sink for advisory warnings (unknown type, extra keys, summary); absent → dropped. */
  warnings?: WarningCollector;
  /** The active profile to validate against; defaults to the built-in {@link defaultProfile}. */
  profile?: Profile;
  /** Typed semantics resolved from the bundle-root index, when parsing as part of a bundle. */
  bundleState?: BundleState;
}

/**
 * Parse a concept file's raw bytes into a typed {@link Concept}.
 *
 * Normalizes the input ({@link normalizeInput}), splits the frontmatter via
 * the frozen YAML engine, validates it against the lore profile
 * ({@link validateFrontmatter} — throws a `validation` {@link LoreError} on a missing
 * `type` or a mistyped known field; warns on unknown types/keys), and returns the
 * **verbatim** frontmatter object so a later {@link serializeConcept} can reproduce
 * the bytes.
 *
 * @param path repo-relative path, used to derive {@link Concept.id} and to name diagnostics.
 * @param raw  the file's raw text (the `---`-fenced frontmatter plus body).
 */
export function parseConcept(path: string, raw: string, options: ParseConceptOptions = {}): Concept {
  const version = options.bundleState?.okfVersion ?? options.profile?.okfVersion;
  const split = splitFrontmatter(path, normalizeForVersion(raw, version), version);
  if (!split.present) {
    const spaced = version !== undefined && okfCapabilities(version).exactFences && hasSpacedOpeningFence(raw);
    throw absentFrontmatterError(path, split.reason, spaced);
  }
  return conceptFromSplit(path, split, options, raw, version);
}

/**
 * Like {@link parseConcept}, but returns `null` when `raw` is **not a concept
 * file** — it has no frontmatter, an empty fence, or a non-mapping fence (a bare
 * scalar/list, e.g. a hand-written doc that merely *opens* with a `---` thematic
 * break). It still **throws** for a real but malformed concept: unparseable YAML,
 * or a frontmatter *mapping* that fails the lore profile (missing/invalid `type`,
 * mistyped field).
 *
 * This is the distinction a bundle walk ({@link loadBundle}) needs: a non-concept
 * is skipped, a broken concept fails loud. A plain `hasFrontmatter`-style prefix
 * check cannot draw it — telling "an empty/HR `---`" from "real frontmatter"
 * requires actually parsing the YAML, which is exactly what this does (once), so a
 * caller never parses the same bytes twice.
 */
export function tryParseConcept(path: string, raw: string, options: ParseConceptOptions = {}): Concept | null {
  const version = options.bundleState?.okfVersion ?? options.profile?.okfVersion;
  const split = splitFrontmatter(path, normalizeForVersion(raw, version), version, raw);
  if (!split.present) return null;
  if (version !== undefined && okfCapabilities(version).typelessFile === "skip" && !hasVisibleType(split.frontmatter)) {
    return null;
  }
  return conceptFromSplit(path, split, options, raw, version);
}

/** Whether frontmatter carries a `type` that is a string with visible text. */
function hasVisibleType(frontmatter: Record<string, unknown>): boolean {
  const type = frontmatter.type;
  return typeof type === "string" && type.trim() !== "";
}

/**
 * Best-effort read of a file's frontmatter **mapping alone**, without validating it against any
 * profile schema — deliberately narrower than {@link tryParseConcept} (which always validates), but
 * NOT more tolerant of a genuine parse failure: like {@link tryParseConcept}, this returns `null` for
 * a file with no usable frontmatter mapping (nothing to skip), but still **throws** when the YAML
 * itself is unparseable — there is no mapping to safely hand back in that case, so a caller cannot
 * treat "unparseable" and "absent" as the same outcome (an unparseable file could easily have
 * declared `tasks:`; there is no way to know, so it must not be assumed innocent).
 *
 * For a caller that needs to know a FACT about a file's frontmatter (e.g. does it declare `tasks:`?)
 * without committing to full schema validation succeeding: `lore check`'s reconciliation-eligibility
 * scan (LORE-27) uses this to recognize a concept that fails the lore profile but still links a
 * Backlog task as reconciliation-relevant (and so re-throw the original error loud, matching what
 * `lore sync` would do for the identical file) — rather than silently treating it as if it never
 * existed, which it does for every OTHER malformed file with no such bearing. When the YAML itself
 * is unparseable, this function's own throw propagates the same way, which is the conservative,
 * correct default for that case.
 *
 * @throws LoreError `validation` — {@link splitFrontmatter}'s own contract — for unparseable YAML.
 */
export function tryReadFrontmatter(path: string, raw: string, version?: OkfVersion): Record<string, unknown> | null {
  const split = splitFrontmatter(path, normalizeForVersion(raw, version), version);
  return split.present ? split.frontmatter : null;
}

/**
 * Read a bundle-root index's frontmatter by the rules of the version it declares. The declaration
 * is read first under the default rules; the frontmatter is then read again under the declared
 * version's rules (OKF 0.3's exact fences and YAML core schema), so a file whose fence the
 * declared version does not accept has no frontmatter at all.
 */
export function tryReadDeclaredFrontmatter(path: string, raw: string): Record<string, unknown> | null {
  const initial = tryReadFrontmatter(path, raw);
  if (initial === null) return null;
  const version = resolveBundleState(initial).state.okfVersion;
  return tryReadFrontmatter(path, raw, version);
}

/** Whether a page's frontmatter block holds something that is no mapping: a list or a bare value. */
export function hasNonMappingFrontmatter(path: string, raw: string, version: OkfVersion): boolean {
  const split = splitFrontmatter(path, normalizeForVersion(raw, version), version);
  return !split.present && split.reason === "non-mapping";
}

/** An `okf_version` line inside frontmatter that cannot be parsed as a whole. */
const OKF_VERSION_LINE = /^okf_version:[ \t]*(?:"([^"\r\n]*)"|'([^'\r\n]*)')[ \t]*(?:#.*)?$/m;

/**
 * The version a root index.md declares although its frontmatter is not valid YAML, or `undefined`.
 * One bad line in the root index must not turn a 0.3 bundle into a run that ends at once.
 */
export function visibleOkfVersion(raw: string): string | undefined {
  const line = OKF_VERSION_LINE.exec(splitRawConcept(raw).head);
  return line?.[1] ?? line?.[2];
}

/**
 * Validate a present frontmatter split against the lore profile and assemble the
 * {@link Concept}. Shared by {@link parseConcept} and {@link tryParseConcept} so
 * the validate-and-construct step (and the byte-stable `frontmatter`/`body`
 * passthrough) has one home. `validateFrontmatter` returns the resolved (trimmed,
 * non-empty) `type`, so the `type` mirror is correct even when `frontmatter.type`
 * carries stray whitespace; it throws a `validation` {@link LoreError} on a
 * malformed mapping.
 */
function conceptFromSplit(
  path: string,
  split: PresentSplit,
  options: ParseConceptOptions,
  originalRaw: string,
  version: OkfVersion | undefined,
): Concept {
  const type = validateFrontmatter(split.frontmatter, {
    warnings: options.warnings,
    path,
    profile: options.profile,
    bundleState: options.bundleState,
  });
  const concept: Concept = { id: idFromPath(path), path, type, frontmatter: split.frontmatter, body: split.body };
  // Set only when present, so a comment-free concept keeps exactly its pre-LCLI-601 shape.
  const withComments = split.leadingComments === "" ? concept : { ...concept, leadingComments: split.leadingComments };
  if (version !== undefined && okfCapabilities(version).frontmatterWrites === "edited-keys") {
    return { ...withComments, raw: splitRawConcept(originalRaw) };
  }
  return withComments;
}

/**
 * Serialize a {@link Concept} back to bytes with the byte-stable contract:
 * `---` + frontmatter (canonical key order, frozen YAML config) + `---` + body.
 * Re-serializing an already-canonical concept reproduces the exact input bytes. The
 * body is emitted verbatim (line-ending/whitespace normalization happens on parse,
 * not here), so an empty or no-trailing-newline body is not silently padded.
 *
 * Serialization re-asserts the **same** {@link validateFrontmatter} the read path
 * runs (its warnings are irrelevant on write and are dropped), so lore can never
 * write bytes it would then refuse to parse back — a hand-built or edited Concept
 * with a missing/whitespace-padded/mistyped `type` or a mistyped known field throws a
 * `validation` {@link LoreError} here instead of producing an unreadable file. This is
 * exact write/read symmetry, not a weaker non-empty-`type` floor.
 */
export function serializeConcept(concept: Concept, options: SerializeConceptOptions = {}): string {
  const baseProfile = options.profile ?? defaultProfile();
  const profile = options.bundleState === undefined ? baseProfile : profileForBundle(baseProfile, options.bundleState);
  validateFrontmatter(concept.frontmatter, { path: concept.path, profile, bundleState: options.bundleState });
  const comments = concept.leadingComments ?? "";
  assertCommentBlock(concept.path, comments);
  const ordered = canonicalize(concept.frontmatter, profile.canonicalKeyOrder);
  return `${FENCE}${comments}${frontmatterCodec(profile.okfVersion).dump(ordered)}${FENCE}${concept.body}`;
}

/**
 * One line of a leading comment block: a YAML comment (optionally indented) or a blank line between
 * comments — both inert to the YAML parser — with no line terminator.
 */
const COMMENT_LINE = /^[ \t]*(?:#[^\r\n\u2028\u2029]*)?$/;

/**
 * Refuse to emit a {@link Concept.leadingComments} that is not purely comment lines, each ending
 * in `\n` — a hand-built value such as `"type: Injected\n"` would otherwise be spliced into the
 * frontmatter verbatim and change what the file parses back to. Throw-before-corrupt, the same
 * invariant {@link serializeConceptWithModeline} enforces for its modeline.
 */
function assertCommentBlock(path: string, comments: string): void {
  if (comments === "") return;
  const lines = comments.endsWith("\n") ? comments.slice(0, -1).split("\n") : null;
  if (lines === null || !lines.every((line) => COMMENT_LINE.test(line))) {
    throw new LoreError(
      "validation",
      `leading frontmatter comments for ${path} must be YAML comment lines each ending in a newline: ${singleLine(comments)}`,
      "pass only `# …` lines (as parseConcept captures them), or omit leadingComments",
      { path },
    );
  }
}

/**
 * The comment block that opens a frontmatter fence's YAML: the run of comment and blank lines
 * before the first non-comment line, with blank lines trimmed from both ends, re-joined with a
 * trailing `\n` — or `""` when the run holds no comment. Trimming the blanks keeps the existing
 * one-time normalization of blank-line padding inside the fence; only the comments are kept.
 */
function leadingCommentBlock(yamlText: string): string {
  const lines = yamlText.split("\n");
  let end = 0;
  while (end < lines.length && /^[ \t]*(?:#.*)?$/.test(lines[end] as string)) {
    end++;
  }
  let start = 0;
  while (start < end && (lines[start] as string).trim() === "") {
    start++;
  }
  while (end > start && (lines[end - 1] as string).trim() === "") {
    end--;
  }
  return start === end ? "" : `${lines.slice(start, end).join("\n")}\n`;
}

/** Options for {@link serializeConcept}/{@link serializeConceptWithModeline}. */
export interface SerializeConceptOptions {
  /**
   * The active profile, supplying the canonical key order (ADR-0011 append-slot = profile field
   * declaration order) and the validators re-asserted on write. Defaults to the built-in
   * {@link defaultProfile}, so a caller that does not opt into a custom profile is unaffected.
   */
  profile?: Profile;
  /** Negotiated consumed-bundle semantics; keeps legacy writes and read-only re-serialization on 0.1. */
  bundleState?: BundleState;
}

/**
 * Serialize a {@link Concept} and splice an editor modeline (a `# yaml-language-server:`
 * comment, produced by `schema.schemaModeline`) in as the **first line inside** the
 * opening `---` fence. The single home for that placement, so every command that emits a
 * modeline-bearing doc (`lore init`, and `lore new` next) shares one implementation
 * instead of re-deriving the splice.
 *
 * Inside-fence is the only placement lore's own parser reads back as a concept
 * ({@link parseConcept} requires `---` at byte 0, so an above-fence comment would make
 * the file a non-concept). The splice slices off {@link serializeConcept}'s known `---\n`
 * opening fence and re-prepends it with the modeline — operating on that fixed prefix,
 * never a content search, so a `---\n` occurring later in a value or the body can never
 * be targeted.
 *
 * Round-trip: {@link parseConcept} captures the modeline back as part of
 * {@link Concept.leadingComments} and {@link serializeConcept} re-emits it, so a doc written this
 * way keeps its modeline when a later command rewrites it (LCLI-601). A concept that already
 * carries a `# yaml-language-server:` line in its leading comments has it replaced by `modeline`
 * rather than duplicated; any other leading comment is kept after it.
 *
 * `modeline` must be a single line: it is spliced in verbatim (never content-searched
 * or escaped), so a `modeline` containing a line break would inject arbitrary extra
 * lines inside/after the opening fence and corrupt the emitted document. Every caller
 * today passes `schema.schemaModeline` output, which is single-line by construction —
 * this check is fail-loud contract enforcement for a case no current caller can
 * reach, matching the rest of this module's throw-before-corrupt invariants.
 */
export function serializeConceptWithModeline(
  concept: Concept,
  modeline: string,
  options: SerializeConceptOptions = {},
): string {
  if (/[\r\n\u2028\u2029]/.test(modeline)) {
    throw new LoreError(
      "validation",
      `modeline must be a single line, but contained a line break: ${singleLine(modeline)}`,
      "pass a one-line modeline (e.g. schema.schemaModeline output) with no embedded line break",
      { modeline },
    );
  }
  const others = (concept.leadingComments ?? "")
    .split(/(?<=\n)/)
    .filter((line) => line !== "" && !MODELINE_LINE.test(line))
    .join("");
  const serialized = serializeConcept({ ...concept, leadingComments: others }, options);
  return `${FENCE}${modeline}\n${serialized.slice(FENCE.length)}`;
}

/** An existing editor-modeline comment line, as {@link serializeConceptWithModeline} replaces it. */
const MODELINE_LINE = /^[ \t]*#[ \t]*yaml-language-server:/;

/**
 * Normalize raw bytes to lore-canonical encoding before parsing: strip leading UTF-8
 * BOM(s), convert CRLF/CR line endings to LF, and drop any leading whitespace
 * (blank lines, spaces, tabs) before the opening fence. This makes a BOM-prefixed,
 * Windows-CRLF, or whitespace-padded concept *parse* (rather than be rejected as
 * "no frontmatter") and reach a fixpoint after one write.
 *
 * lore canonicalizes line endings to **LF** — the repo pins LF (`.gitattributes`), so
 * a CRLF/CR file is non-canonical and is rewritten to LF (frontmatter *and* body,
 * including line endings *inside* frontmatter values) on the first write, exactly as a
 * BOM is dropped; this is a deliberate one-time normalization, not incidental churn.
 * Multiple leading BOMs are all stripped (some Windows editors emit more than one —
 * the same case config.ts handles).
 */
export function normalizeInput(raw: string): string {
  return raw
    .replace(/^\uFEFF+/, "")
    .replace(/\r\n?/g, "\n")
    .replace(/^\s+/, "");
}

/**
 * Normalize for the selected version: exact-fence bundles strip leading BOMs and convert line
 * endings only, keeping any leading whitespace so a blank line before `---` is not frontmatter;
 * older bundles keep {@link normalizeInput}'s leading-whitespace strip. No version is today's
 * behaviour.
 */
function normalizeForVersion(raw: string, version: OkfVersion | undefined): string {
  if (version !== undefined && okfCapabilities(version).exactFences) {
    return raw.replace(LEADING_BOMS, "").replace(LINE_ENDINGS, "\n");
  }
  return normalizeInput(raw);
}

/** A frontmatter split that yielded a usable mapping. */
interface PresentSplit {
  readonly present: true;
  readonly frontmatter: Record<string, unknown>;
  readonly body: string;
  /** {@link leadingCommentBlock} of the fence's YAML — `""` when it opens with no comment. */
  readonly leadingComments: string;
}

/**
 * The outcome of splitting a normalized file: either a usable frontmatter mapping
 * ({@link PresentSplit}), or **absent** — the file is not a concept at all. `reason`
 * distinguishes the two absent shapes so {@link parseConcept} can raise the precise
 * diagnostic: `"non-mapping"` is a fence holding a bare scalar/list (e.g. a doc
 * that merely *opens* with a `---` thematic break), `"missing"` is no fence, an
 * empty fence, or a `null` fence.
 */
type FrontmatterSplit = PresentSplit | { readonly present: false; readonly reason: "non-mapping" | "missing" };

/**
 * What the parser said about a frontmatter block that did not load, taken from the exception itself
 * and kept beside the error (OCTX-993): `record-problems.ts` must name the reason and the position
 * without reading them back out of a message that also quotes the page.
 */
export interface YamlFailure {
  readonly reason: string;
  /** 1-based; the line counts from the start of the file, as an editor shows it. */
  readonly position?: { readonly line: number; readonly column: number };
  /** `true` for lore's own expansion guard, whose texts never quote the page. */
  readonly ownGuard: boolean;
}

/** Keyed by the error thrown for the page; not part of the error's envelope. */
export const yamlFailures = new WeakMap<LoreError, YamlFailure>();

/** An error of {@link assertBoundedYamlExpansion}, as opposed to one of the YAML library. */
class YamlGuardError extends Error {}

/**
 * How many lines of the file come before the frontmatter block: the opening `---`, and any blank
 * lines above it that {@link normalizeForVersion} strips.
 */
function linesAboveBlock(original: string, version: OkfVersion | undefined): number {
  if (version !== undefined && okfCapabilities(version).exactFences) return 1;
  const stripped = /^\s*/.exec(original.replace(/^\uFEFF+/, "").replace(/\r\n?/g, "\n"))?.[0] ?? "";
  return stripped.split("\n").length;
}

function yamlFailure(cause: unknown, linesAbove: number): YamlFailure {
  if (cause instanceof YamlGuardError) return { reason: cause.message, ownGuard: true };
  if (!(cause instanceof yaml.YAMLException)) return { reason: "", ownGuard: false };
  const mark = cause.mark as { line: number; column: number } | null | undefined;
  return {
    reason: cause.reason,
    ...(mark ? { position: { line: linesAbove + mark.line + 1, column: mark.column + 1 } } : {}),
    ownGuard: false,
  };
}

/**
 * Split normalized bytes into a frontmatter mapping + body.
 *
 * It **throws** a `validation` {@link LoreError} for genuinely malformed YAML
 * inside a fence, or for a malformed *closing* fence (LORE-141). The two
 * *not-a-concept* shapes — a non-mapping fence (a bare
 * scalar/list, which is what a leading `---` thematic break parses to) and a
 * missing/empty/`null` fence — are returned as `present: false`, **not** thrown, so
 * a caller can decide: {@link parseConcept} turns them into the matching error,
 * while {@link tryParseConcept} skips the file. This is what keeps a stray
 * thematic-break doc from aborting a whole {@link loadBundle}.
 */
function splitFrontmatter(path: string, raw: string, version?: OkfVersion, original = raw): FrontmatterSplit {
  const exact = version !== undefined && okfCapabilities(version).exactFences;
  let yamlText: string;
  let bodyStart: number;
  if (exact) {
    const fences = findExactFences(raw);
    if (!fences.found) return { present: false, reason: "missing" };
    const openEnd = fences.openEnd;
    const close = fences.close;
    if (close === null) {
      throw pageError(
        ` in ${path}`,
        "has no closing --- line",
        "close the frontmatter with a line containing exactly `---` and nothing else",
        { path },
      );
    }
    yamlText = raw.slice(openEnd, openEnd + close.start);
    bodyStart = openEnd + close.end;
  } else {
    const opening = /^---[ \t]*\n/.exec(raw);
    if (opening === null) return { present: false, reason: "missing" };
    const openEnd = opening[0].length;
    const closeStart = raw.indexOf("\n---", openEnd);
    const cleanClose = closeStart < 0 || raw.charAt(closeStart + 4) === "" || raw.charAt(closeStart + 4) === "\n";
    if (!cleanClose) {
      throw pageError(
        ` in ${path}`,
        "has a malformed closing fence (extra characters after the closing ---)",
        "close the frontmatter with a line containing exactly `---` and nothing else",
        { path },
      );
    }
    yamlText = closeStart < 0 ? raw.slice(openEnd) : raw.slice(openEnd, closeStart);
    bodyStart = closeStart < 0 ? raw.length : closeStart + (raw.charAt(closeStart + 4) === "\n" ? 5 : 4);
  }

  if (yamlText.replace(/^[ \t]*#.*$/gm, "").trim() === "") {
    return { present: false, reason: "missing" };
  }
  let data: unknown;
  try {
    data = version === undefined ? CODECS.json.load(yamlText) : frontmatterCodec(version).load(yamlText);
  } catch (cause) {
    const error = new LoreError(
      "validation",
      `frontmatter in ${path} is not valid YAML: ${singleLine(deriveMessage(cause))}`,
      "fix the YAML syntax inside the --- frontmatter fences",
      { path },
    );
    yamlFailures.set(error, yamlFailure(cause, linesAboveBlock(original, version)));
    throw error;
  }

  if (data === null || data === undefined) return { present: false, reason: "missing" };
  if (typeof data !== "object" || Array.isArray(data)) {
    return { present: false, reason: "non-mapping" };
  }
  if (Object.getOwnPropertyNames(data).length === 0) {
    // A missing fence, an empty fence, and a bare `null` share one
    // "no usable frontmatter mapping" outcome.
    return { present: false, reason: "missing" };
  }
  return {
    present: true,
    frontmatter: data as Record<string, unknown>,
    body: raw.slice(bodyStart),
    leadingComments: leadingCommentBlock(yamlText),
  };
}

/**
 * Detect a stray second frontmatter fence at the very start of a concept's body (LCLI-372): a
 * leading `---` fence enclosing a parseable YAML mapping, immediately after the real frontmatter
 * block already closed. `lore new` rejects this shape in the source *template* at scaffold time
 * (src/commands/new.ts's `LEADING_FRONTMATTER_FENCE` check); this is the defense-in-depth catch
 * for a file that reaches disk another way -- hand-edited, copied from elsewhere, or written by a
 * future scaffold path that does not funnel through that same guard.
 *
 * Reuses {@link splitFrontmatter}'s own fence/mapping parsing on the body, so "does this look
 * like frontmatter" is judged once, the same way, everywhere it matters. A body that merely
 * *opens* with a thematic-break `---` (no mapping following) is not flagged: `splitFrontmatter`
 * already draws that exact distinction for the top-level parse, and this reuses it rather than
 * re-deriving a looser heuristic that would false-positive on ordinary Markdown.
 */
export function hasStrayFrontmatterFence(body: string, version?: OkfVersion): boolean {
  try {
    return splitFrontmatter("<body>", body.replace(/^\n+/, ""), version).present;
  } catch {
    return false;
  }
}

/**
 * The `validation` {@link LoreError} {@link parseConcept} raises when frontmatter
 * is absent — the strict-parse counterpart to {@link tryParseConcept} returning
 * `null`. The message matches the absent `reason` so the diagnostic points at the
 * real fix.
 */
function absentFrontmatterError(path: string, reason: "non-mapping" | "missing", spaced = false): LoreError {
  if (reason === "non-mapping") {
    return new LoreError(
      "validation",
      `frontmatter in ${path} must be a YAML mapping`,
      "write frontmatter as `key: value` lines between the --- fences",
      { path },
    );
  }
  if (spaced) {
    return new LoreError(
      "validation",
      `${path} has no usable frontmatter (it is missing, empty, or null); a concept file needs at least a \`type:\` — the opening \`---\` line has a space after it`,
      "remove the space after the opening `---` on line 1, then run the command again",
      { path, line: 1 },
    );
  }
  return new LoreError(
    "validation",
    `${path} has no usable frontmatter (it is missing, empty, or null); a concept file needs at least a \`type:\``,
    "add a frontmatter block, e.g. `---` then `type: Reference` then `---`",
    { path },
  );
}

/**
 * Reorder a frontmatter mapping into canonical emission order — the profile's
 * {@link Profile.canonicalKeyOrder} first (those present, in order), then every remaining key in
 * its existing order. The order is the active profile's field-declaration order (ADR-0011
 * append-slot), so a custom profile drives where its own fields sit; unknown producer keys always
 * trail verbatim.
 *
 * The result is a **null-prototype** object so a literal `__proto__` data key (which
 * js-yaml stores as an own property, a tolerated OKF producer extension) is assigned
 * as an own property rather than hitting the prototype setter — no key is dropped
 * (ADR-0011 §5). This mirrors the `Object.create(null)` technique errors.ts uses for
 * the same prototype-pollution hazard; js-yaml dumps a null-prototype object the same
 * as a plain one. Reads are plain index access: an own `__proto__` *data* property
 * shadows the inherited accessor, so `frontmatter["__proto__"]` returns its value (no
 * descriptor read needed); the null-proto target is what makes the *write* side safe.
 */
function canonicalize(frontmatter: Record<string, unknown>, keyOrder: readonly string[]): Record<string, unknown> {
  const ordered: Record<string, unknown> = Object.create(null);
  for (const key of keyOrder) {
    if (Object.hasOwn(frontmatter, key)) {
      ordered[key] = frontmatter[key];
    }
  }
  for (const key of Object.getOwnPropertyNames(frontmatter)) {
    if (!Object.hasOwn(ordered, key)) {
      ordered[key] = frontmatter[key];
    }
  }
  return ordered;
}

/**
 * Derive a concept id from its path: the path minus a trailing `.md`, matched
 * **case-insensitively** so the same on-disk file yields one id whether referenced
 * as `Foo.md` or `Foo.MD` (a real divergence on case-insensitive filesystems).
 *
 * Exported as the single source of the path→id rule so the bundle layer
 * ({@link loadBundle}) strips the `.md` suffix the exact same way when resolving a
 * cross-link target to a concept id — the resolution must agree byte-for-byte with
 * how this module derived the id, or a valid link would dangle. The path is
 * POSIX-normalized first (`adr/./x.md` and `a/../adr/x.md` collapse to `adr/x`), so
 * a stored id and a link that resolves to it agree even when one side carries a
 * redundant `.`/`..` segment.
 */
export function idFromPath(path: string): string {
  const normalized = posix.normalize(path);
  return /\.md$/i.test(normalized) ? normalized.slice(0, -3) : normalized;
}
