import { describe, expect, test } from "bun:test";
import {
  type Concept,
  parseConcept,
  serializeConcept,
  serializeConceptWithModeline,
  tryParseConcept,
} from "../src/core/concept";
import { compileProfile, defaultProfile, parseProfile, profileForBundle } from "../src/core/profile";
import { validateConceptText } from "../src/core/validate";
import { LoreError, WarningCollector } from "../src/errors";

/** A leading UTF-8 BOM, built ASCII-safely so there is no literal U+FEFF in source. */
const BOM = String.fromCharCode(0xfeff);

/** Read an own property's value through its descriptor — so a `__proto__` key reads its data, not the prototype. */
function readOwnKey(obj: Record<string, unknown>, key: string): unknown {
  return Object.getOwnPropertyDescriptor(obj, key)?.value;
}

/** Assert `fn` throws a `validation` {@link LoreError}, returning it for further assertions. */
function expectValidation(fn: () => unknown): LoreError {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(LoreError);
    expect((err as LoreError).type).toBe("validation");
    return err as LoreError;
  }
  throw new Error("expected a validation LoreError, but the call returned");
}

// ── Golden fixtures: exact canonical bytes (design §9.2) ───────────────────────
//
// Each is the byte-for-byte output lore emits, authored in canonical form so that
// `serialize(parse(raw)) === raw`. They are the tripwire for any unintended
// serialization change (a YAML-engine upgrade, an options edit) — if these bytes
// move without a deliberate edit here, a golden fails loudly in review.

const STORY_GOLDEN = `---
type: Story
title: Bulk archive
tags:
  - orders
  - archive
summary: Archive in bulk.
timestamp: 2026-06-21T00:00:00Z
tasks:
  - LORE-1
  - LORE-2
---
# Bulk archive

Archive many orders at once.
`;

const MINIMAL_GOLDEN = `---
type: Reference
---
Body only.
`;

describe("parseConcept — structure", () => {
  test("derives id (path minus .md), mirrors type, and splits frontmatter from body", () => {
    const concept = parseConcept("stories/bulk-archive.md", STORY_GOLDEN);
    expect(concept.id).toBe("stories/bulk-archive");
    expect(concept.path).toBe("stories/bulk-archive.md");
    expect(concept.type).toBe("Story");
    expect(concept.frontmatter.title).toBe("Bulk archive");
    expect(concept.body).toBe("# Bulk archive\n\nArchive many orders at once.\n");
  });

  test("a path without a .md suffix yields an id equal to the path", () => {
    expect(parseConcept("index", MINIMAL_GOLDEN).id).toBe("index");
  });

  test("the .md suffix is stripped case-insensitively (one id per file on a case-insensitive FS)", () => {
    expect(parseConcept("stories/Foo.MD", MINIMAL_GOLDEN).id).toBe("stories/Foo");
    expect(parseConcept("stories/Foo.md", MINIMAL_GOLDEN).id).toBe("stories/Foo");
  });

  test("timestamps stay ISO strings — never coerced to Date (ADR-0006 §2)", () => {
    const concept = parseConcept("x.md", "---\ntype: ADR\ntimestamp: 2026-06-21T00:00:00Z\n---\nB\n");
    expect(typeof concept.frontmatter.timestamp).toBe("string");
    expect(concept.frontmatter.timestamp).toBe("2026-06-21T00:00:00Z");
  });

  test("OKF 0.2 generated.at stays an ISO string and round-trips byte-identically", () => {
    const raw = `---
type: Reference
title: Generated
summary: Provenance fixture.
generated:
  by: lore/0.1.1
  at: 2026-06-21T00:00:00Z
---
Body.
`;
    const state = { okfVersion: "0.2" as const, source: "declared" as const };
    const concept = parseConcept("reference/generated.md", raw, { bundleState: state });
    expect((concept.frontmatter.generated as { at: unknown }).at).toBe("2026-06-21T00:00:00Z");
    expect(typeof (concept.frontmatter.generated as { at: unknown }).at).toBe("string");
    expect(serializeConcept(concept, { profile: profileForBundle(defaultProfile(), state) })).toBe(raw);
  });

  test("a legacy timestamp in a 0.2 concept warns but remains byte-stable on ordinary write", () => {
    const raw =
      "---\ntype: Reference\ntitle: Legacy\nsummary: Legacy timestamp.\ntimestamp: 2026-06-21T00:00:00Z\n---\nBody.\n";
    const state = { okfVersion: "0.2" as const, source: "declared" as const };
    const warnings = new WarningCollector();
    const concept = parseConcept("reference/legacy.md", raw, { bundleState: state, warnings });
    expect(warnings.list()).toContainEqual(expect.stringContaining('legacy key "timestamp"'));
    expect(serializeConcept(concept, { profile: profileForBundle(defaultProfile(), state) })).toBe(raw);
  });

  test("a legacy body-level Citations section is tolerated and never deleted", () => {
    const raw = `---
type: Reference
title: Legacy citations
summary: Keeps authored provenance prose.
---
# Legacy citations

# Citations

- https://example.com/source
`;
    const state = { okfVersion: "0.2" as const, source: "declared" as const };
    const concept = parseConcept("reference/legacy-citations.md", raw, { bundleState: state });
    expect(concept.body).toContain("# Citations\n\n- https://example.com/source");
    expect(serializeConcept(concept, { profile: profileForBundle(defaultProfile(), state) })).toBe(raw);
  });

  test("a 0.1 producer extension named sources stays byte-stable without 0.2 validation", () => {
    const raw = `---
type: Reference
summary: Legacy extension.
sources: legacy producer value
---
Body.
`;
    const state = { okfVersion: "0.1" as const, source: "declared" as const };
    const warnings = new WarningCollector();
    const concept = parseConcept("reference/legacy-sources.md", raw, { bundleState: state, warnings });
    expect(warnings.list()).toContainEqual(expect.stringContaining('unknown key "sources"'));
    expect(serializeConcept(concept, { profile: profileForBundle(defaultProfile(), state) })).toBe(raw);
  });

  test("serialization honors negotiated OKF 0.1 task status without weakening OKF 0.2 lifecycle validation", () => {
    const raw = "---\ntype: Story\nstatus: done\n---\n# Legacy task rollup\n";
    const state = { okfVersion: "0.1" as const, source: "declared" as const };
    const concept = parseConcept("stories/legacy.md", raw, { bundleState: state });

    expect(serializeConcept(concept, { bundleState: state })).toBe(raw);
    expectValidation(() => serializeConcept(concept));
  });
});

describe("parseConcept — OKF tolerance (AC#2)", () => {
  test("an unknown type parses, validates on type only, and keeps every extra key verbatim", () => {
    const raw = "---\ntype: Glossary\nterm: idempotent\nseealso:\n  - retry\n  - replay\n---\nA definition.\n";
    const warnings = new WarningCollector();
    const concept = parseConcept("notes/idempotent.md", raw, { warnings });
    expect(concept.type).toBe("Glossary");
    expect(concept.frontmatter.term).toBe("idempotent");
    expect(concept.frontmatter.seealso).toEqual(["retry", "replay"]);
    expect(warnings.list().some((w) => w.includes("unknown type"))).toBe(true);
    // ...and the unknown concept still round-trips byte-stably.
    expect(serializeConcept(parseConcept(concept.path, serializeConcept(concept)))).toBe(serializeConcept(concept));
  });

  test("a whitespace-padded unknown type trims for the mirror while frontmatter keeps it verbatim", () => {
    const raw = '---\ntype: " Glossary "\n---\nB\n';
    const warnings = new WarningCollector();
    const concept = parseConcept("notes/x.md", raw, { warnings });
    expect(concept.type).toBe("Glossary"); // resolved/trimmed mirror
    expect(concept.frontmatter.type).toBe(" Glossary "); // verbatim, byte-stable
    expect(warnings.list().some((w) => w.includes("unknown type"))).toBe(true);
  });

  test("an extra key on a known type is preserved and warned, not rejected", () => {
    const raw = "---\ntype: Reference\ntitle: T\ncustom_key: kept\n---\nB\n";
    const warnings = new WarningCollector();
    const concept = parseConcept("reference/x.md", raw, { warnings });
    expect(concept.frontmatter.custom_key).toBe("kept");
    expect(warnings.list().some((w) => w.includes('unknown key "custom_key"'))).toBe(true);
  });
});

describe("parseConcept — error tier (throws validation, exit 6)", () => {
  test("malformed YAML in the frontmatter throws", () => {
    const err = expectValidation(() => parseConcept("x.md", "---\ntype: : :\n  bad\n---\nB\n"));
    expect(err.message).toContain("not valid YAML");
  });

  test("a file with no frontmatter throws (a concept needs at least a type)", () => {
    const err = expectValidation(() => parseConcept("x.md", "# Just a heading\n\nNo frontmatter.\n"));
    expect(err.message).toContain("no usable frontmatter");
  });

  test("an empty frontmatter block throws (no type)", () => {
    expectValidation(() => parseConcept("x.md", "---\n---\nbody\n"));
  });

  test("a null frontmatter block reports the broadened 'no usable frontmatter' diagnostic", () => {
    const err = expectValidation(() => parseConcept("x.md", "---\nnull\n---\nB\n"));
    expect(err.message).toContain("no usable frontmatter");
  });

  test("a non-mapping frontmatter (a bare scalar) throws", () => {
    const err = expectValidation(() => parseConcept("x.md", "---\njust a string\n---\nB\n"));
    expect(err.message).toContain("must be a YAML mapping");
  });

  test("a missing type throws even when other keys are present", () => {
    expectValidation(() => parseConcept("x.md", "---\ntitle: No type here\n---\nB\n"));
  });
});

describe("parseConcept — malformed closing fence (LORE-141)", () => {
  // gray-matter's closing-delimiter search is a plain `str.indexOf('\n---')` substring
  // match, not an exact-line match, so a closing fence with extra trailing characters
  // (e.g. `----` instead of `---`) is silently accepted and a few stray bytes from the
  // fence bleed into the parsed body instead of raising an error. Live repro from the
  // task: parsing `---\ntype: Reference\n----\nbody text here\n` used to yield
  // `body: "-\nbody text here\n"` — a leaked leading `-`. These pin that the malformed
  // fence is now rejected outright (never both a false-success AND a corrupted body).

  test("a closing fence with extra trailing dashes (----) throws instead of leaking a stray '-' into the body", () => {
    const raw = "---\ntype: Reference\n----\nbody text here\n";
    const err = expectValidation(() => parseConcept("x.md", raw));
    expect(err.message).toContain("malformed closing fence");
    expect(err.message).toContain("x.md");
  });

  test("tryParseConcept also throws (not swallowed as a non-concept) for the same malformed fence", () => {
    const raw = "---\ntype: Reference\n----\nbody text here\n";
    expectValidation(() => tryParseConcept("x.md", raw));
  });

  test("a closing fence with other trailing junk (not just dashes) is rejected the same way", () => {
    const raw = "---\ntype: Reference\n---junk\nbody text here\n";
    const err = expectValidation(() => parseConcept("x.md", raw));
    expect(err.message).toContain("malformed closing fence");
  });

  test("a well-formed bare closing fence still parses normally — no regression (AC#3)", () => {
    const raw = "---\ntype: Reference\n---\nbody text here\n";
    const concept = parseConcept("x.md", raw);
    expect(concept.frontmatter.type).toBe("Reference");
    expect(concept.body).toBe("body text here\n");
  });

  test("a body that legitimately opens with a dash (a markdown list) is left untouched", () => {
    const raw = "---\ntype: Reference\n---\n- item one\n- item two\n";
    expect(parseConcept("x.md", raw).body).toBe("- item one\n- item two\n");
  });

  test("an unterminated fence (no closing --- at all) is unaffected — pre-existing behavior, not this bug", () => {
    const raw = "---\ntype: Reference\n";
    expect(parseConcept("x.md", raw).body).toBe("");
  });
});

describe("parseConcept — bounded YAML anchor/alias expansion (LORE-85 anchor-bomb guard)", () => {
  /** A frontmatter body with `levels` anchors, each aliasing the previous one TWICE (doubling chain). */
  function doublingAnchorFrontmatter(levels: number): string {
    const lines = ["type: Reference", 'a0: &a0 ["x"]'];
    for (let i = 1; i <= levels; i++) {
      lines.push(`a${i}: &a${i} [*a${i - 1}, *a${i - 1}]`);
    }
    return lines.join("\n");
  }

  test("a crafted doubling-anchor chain is rejected cleanly and fast, not a crash or multi-second expansion", () => {
    // 18 levels over ~400 bytes of source is the task's own repro; it fully expands to tens of
    // megabytes via yaml.dump({noRefs: true}) if ever allowed through unchecked.
    const raw = `---\n${doublingAnchorFrontmatter(18)}\n---\nBody.\n`;
    const start = performance.now();
    const err = expectValidation(() => parseConcept("bomb.md", raw));
    const elapsedMs = performance.now() - start;
    expect(err.message).toContain("not valid YAML");
    expect(elapsedMs).toBeLessThan(1000); // bounded, not the multi-second blowup AC2 rules out
  });

  test("a much deeper doubling-anchor chain (40 levels, still under 1KB of source) is rejected just as fast", () => {
    // 2^40 would be ~1 trillion naive expansion steps if the guard didn't exit early — proves the
    // walk's own cost is bounded by the budget, not by how deep the malicious chain goes.
    const raw = `---\n${doublingAnchorFrontmatter(40)}\n---\nBody.\n`;
    const start = performance.now();
    expectValidation(() => parseConcept("deep-bomb.md", raw));
    expect(performance.now() - start).toBeLessThan(1000);
  });

  test("a cyclic anchor (referencing its own ancestor) is rejected, not an infinite loop or stack overflow", () => {
    const raw = "---\ntype: Reference\na: &a\n  b: *a\n---\nBody.\n";
    const err = expectValidation(() => parseConcept("cycle.md", raw));
    expect(err.message).toContain("cyclic");
  });

  test("ordinary, harmless anchor reuse (a DAG, not exponential) still parses normally", () => {
    // The same anchor referenced by two unrelated siblings is a common, safe YAML pattern — the
    // guard must not mistake this for the attack shape.
    const raw = "---\ntype: Reference\ntags: &t\n  - a\n  - b\nmore_tags: *t\n---\nBody.\n";
    const concept = parseConcept("dag.md", raw);
    expect(concept.frontmatter.tags).toEqual(["a", "b"]);
    expect(concept.frontmatter.more_tags).toEqual(["a", "b"]);
  });
});

describe("omitted YAML values (OCTX-955)", () => {
  /** Parse a Reference concept whose frontmatter is `type` plus `fields`. */
  function read(fields: string): Record<string, unknown> {
    return parseConcept("reference/x.md", `---\ntype: Reference\n${fields}---\nB\n`).frontmatter;
  }

  /** Parse a complete raw file under the canonical reference path. */
  function parse(raw: string): Concept {
    return parseConcept("reference/x.md", raw);
  }

  test("omitted value is null in every position", () => {
    expect(read("a:\n").a).toBeNull();
    expect(read("a:\nb: 1\n")).toEqual({ type: "Reference", a: null, b: 1 });
    expect(read("a:\n# comment\nb: 1\n")).toEqual({ type: "Reference", a: null, b: 1 });
    expect(read("a:\n\nb: 1\n")).toEqual({ type: "Reference", a: null, b: 1 });
    expect(read("a: \n").a).toBeNull();
    expect(read("a: # note\n").a).toBeNull();
    expect(read("outer:\n  a:\n").outer).toEqual({ a: null });
    expect(read("outer:\n  x: 1\n  a:\n  b: 2\n").outer).toEqual({ x: 1, a: null, b: 2 });
    expect(read("items:\n  - a: 1\n    b:\n").items).toEqual([{ a: 1, b: null }]);
    expect(read("items:\n  - b:\n  - a: 1\n").items).toEqual([{ b: null }, { a: 1 }]);
  });

  test("omitted value under quoted, dotted, digit-first and non-ASCII keys is null", () => {
    const outer = read(
      [
        "outer:",
        '  "quoted key":',
        "  dotted.key:",
        "  1st:",
        "  café:",
        '  "valued key": 1',
        "  valued.dotted: 2",
        "  2nd: 3",
        "  naïve: 4",
        "",
      ].join("\n"),
    ).outer;
    expect(outer).toEqual({
      "quoted key": null,
      "dotted.key": null,
      "1st": null,
      café: null,
      "valued key": 1,
      "valued.dotted": 2,
      "2nd": 3,
      naïve: 4,
    });
  });

  test("explicit empty string stays an empty string", () => {
    expect(read("a: \"\"\nb: ''\n")).toEqual({ type: "Reference", a: "", b: "" });
    expect(read("items:\n  - \"\"\n  - ''\n").items).toEqual(["", ""]);
    expect(read('outer:\n  a: ""\n').outer).toEqual({ a: "" });
  });

  test("tagged null in a list stays null", () => {
    expect(read("items:\n  - !!null\n  - !!null null\n").items).toEqual([null, null]);
    expect(read("a: !!null\nb: !!null null\n")).toEqual({ type: "Reference", a: null, b: null });
  });

  test("an explicit null tag in a list stays null with an empty scalar", () => {
    expect(read('items:\n  - !!null ""\n  - !!str ""\n').items).toEqual([null, ""]);
  });

  test("empty list item stays an empty string", () => {
    expect(read("items:\n  - \n  - a\n").items).toEqual(["", "a"]);
    expect(read("items:\n  -\n  - \n").items).toEqual(["", ""]);
    expect(read("tags:\n  - a\n  - \n").tags).toEqual(["a", ""]);
  });

  test("omitted key stays an empty string and a second one is a duplicate", () => {
    expect(read(": v\n")).toEqual({ type: "Reference", "": "v" });
    expect(read("outer:\n  : v\n").outer).toEqual({ "": "v" });
    const err = expectValidation(() => parse("---\ntype: Reference\n: one\n: two\n---\nB\n"));
    expect(err.message).toContain("duplicated mapping key");
  });

  test("a duplicate omitted key or omitted value is refused as a duplicate mapping key", () => {
    for (const fields of [': one\n"": two\n', "a:\na:\n"]) {
      const err = expectValidation(() => read(fields));
      expect(err.message).toContain("duplicated mapping key");
    }
  });

  test("a tab after the colon is an omitted value", () => {
    expect(read("a:\t\nb: \t# note\n")).toEqual({ type: "Reference", a: null, b: null });
    expect(read("outer:\n  a:\t\n").outer).toEqual({ a: null });
    expect(read("items:\n  - b:\t\n").items).toEqual([{ b: null }]);
  });

  test("CRLF input reads omitted values as null and keeps block text", () => {
    const raw = "---\r\ntype: Reference\r\na:\r\ndescription: |\r\n  Note:\r\n  text\r\n---\r\nB\r\n";
    const concept = parse(raw);
    expect(concept.frontmatter).toEqual({ type: "Reference", a: null, description: "Note:\ntext\n" });
    expect(concept.body).toBe("B\n");
  });

  test("the << key stays an ordinary key", () => {
    const fm = read("defaults: &x\n  a: 1\n<<: *x\n");
    expect(fm.a).toBeUndefined();
    expect(fm["<<"]).toEqual({ a: 1 });
    expect(read("<<:\n")["<<"]).toBeNull();
  });

  test("unindented list is read", () => {
    expect(read("tags:\n- a\n- b\n").tags).toEqual(["a", "b"]);
    expect(read("outer:\n  tags:\n  - a\n  - b\n").outer).toEqual({ tags: ["a", "b"] });
  });

  test("comment or blank line before a list is allowed", () => {
    expect(read("tags:\n  # note\n  - a\n  - b\n").tags).toEqual(["a", "b"]);
    expect(read("tags:\n\n  - a\n  - b\n").tags).toEqual(["a", "b"]);
    expect(read("tags:\n# at column zero\n  - a\n").tags).toEqual(["a"]);
  });

  test("flow, plain and quoted values on the next line are read exactly", () => {
    expect(read("tags:\n  [a, b]\n").tags).toEqual(["a", "b"]);
    expect(read("meta:\n  {a: 1}\n").meta).toEqual({ a: 1 });
    expect(read("summary:\n  A long text\n").summary).toBe("A long text");
    expect(read("summary:\n  A long\n  text\n").summary).toBe("A long text");
    expect(read('summary:\n  "text"\n').summary).toBe("text");
    expect(read("summary:\n  'quoted text'\n").summary).toBe("quoted text");
    expect(read("a: &x hello\nb:\n  *x\n").b).toBe("hello");
    expect(read("base: &x [a, b]\ntags:\n  *x\n").tags).toEqual(["a", "b"]);
  });

  test("block text ending in a colon is unchanged", () => {
    const headers = ["|", "|-", "|+", ">", ">-", ">+", "|2"];
    const expectedMiddle: Record<string, string> = {
      "|": "First\nNote:\nLast\n",
      "|-": "First\nNote:\nLast",
      "|+": "First\nNote:\nLast\n",
      ">": "First Note: Last\n",
      ">-": "First Note: Last",
      ">+": "First Note: Last\n",
      "|2": "First\nNote:\nLast\n",
    };
    const expectedLast: Record<string, string> = {
      "|": "First\nNote:\n",
      "|-": "First\nNote:",
      "|+": "First\nNote:\n",
      ">": "First Note:\n",
      ">-": "First Note:",
      ">+": "First Note:\n",
      "|2": "First\nNote:\n",
    };
    for (const header of headers) {
      const middle = parse(`---\ntype: Reference\ndescription: ${header}\n  First\n  Note:\n  Last\n---\nB\n`);
      expect(middle.frontmatter.description).toBe(expectedMiddle[header]);
      const middleBytes = serializeConcept(middle);
      expect(middleBytes).not.toContain("Note: null");
      expect(parse(middleBytes).frontmatter.description).toBe(expectedMiddle[header]);

      const last = parse(`---\ntype: Reference\ndescription: ${header}\n  First\n  Note:\n---\nB\n`);
      expect(last.frontmatter.description).toBe(expectedLast[header]);
      const lastBytes = serializeConcept(last);
      expect(lastBytes).not.toContain("Note: null");
      expect(parse(lastBytes).frontmatter.description).toBe(expectedLast[header]);
    }
    const nested = parse("---\ntype: Reference\ndescription: |\n  First\n  Note:\n    - x\n  word: y\n---\nB\n");
    expect(nested.frontmatter.description).toBe("First\nNote:\n  - x\nword: y\n");
  });

  test("multi-line quoted text is unchanged", () => {
    const double = '---\ntype: Reference\ndescription: "line one\n  Note:\n  line three"\n---\nB\n';
    expect(parse(double).frontmatter.description).toBe("line one Note: line three");
    const single = "---\ntype: Reference\ndescription: 'line one\n  Note:\n  line three'\n---\nB\n";
    expect(parse(single).frontmatter.description).toBe("line one Note: line three");
    const last = '---\ntype: Reference\ndescription: "line one\n  Note:"\n---\nB\n';
    expect(parse(last).frontmatter.description).toBe("line one Note:");
  });

  test("anchored omitted value and its alias are null", () => {
    expect(read("a: &x\nb: *x\n")).toEqual({ type: "Reference", a: null, b: null });
    expect(read("a: &x hello\nb:\n  *x\n")).toEqual({ type: "Reference", a: "hello", b: "hello" });
  });

  test("broken YAML message shows only file text", () => {
    const err = expectValidation(() => parse("---\ntype: Reference\nowner:\ntags: [a, b\n---\nB\n"));
    expect(err.message).toContain("unexpected end of the stream within a flow collection");
    expect(err.message).toContain("owner:");
    expect(err.message).not.toContain("null");
  });

  test("refused forms equal their indented forms and reach a fixpoint", () => {
    const expected = parse("---\ntype: Reference\ntags:\n  - a\n  - b\n---\nB\n").frontmatter;
    const equivalents = [
      "---\ntype: Reference\ntags:\n- a\n- b\n---\nB\n",
      "---\ntype: Reference\ntags:\n  # comment\n  - a\n  - b\n---\nB\n",
      "---\ntype: Reference\ntags:\n\n  - a\n  - b\n---\nB\n",
    ];
    for (const raw of equivalents) {
      const concept = parse(raw);
      expect(concept.frontmatter).toEqual(expected);
      const once = serializeConcept(concept);
      expect(parse(once).frontmatter).toEqual(expected);
      expect(serializeConcept(parse(once))).toBe(once);
    }
    const keyedExpected = { type: "Reference", outer: { "q k": 1, "a.b": 2, "1st": 3, café: 4 } };
    const keyed = [
      '---\ntype: Reference\nouter:\n  "q k": 1\n  "a.b": 2\n  "1st": 3\n  "café": 4\n---\nB\n',
      "---\ntype: Reference\nouter:\n  q k: 1\n  a.b: 2\n  1st: 3\n  café: 4\n---\nB\n",
    ];
    for (const raw of keyed) {
      const concept = parse(raw);
      expect(concept.frontmatter).toEqual(keyedExpected);
      const once = serializeConcept(concept);
      expect(serializeConcept(parse(once))).toBe(once);
    }
  });

  test("a hash without a space before it is refused, and a space or quotes repair it", () => {
    expectValidation(() => read("owner:#todo\nnext: x\n"));
    expect(read("owner: #todo\n").owner).toBeNull();
    expect(read('owner: "#todo"\n').owner).toBe("#todo");
  });

  test("a required custom text field with an omitted value under a quoted key is refused", () => {
    const profile = compileProfile(
      parseProfile(
        {
          profile: { name: "test", okf_version: "0.1" },
          base: { fields: { type: { required: true } } },
          types: [{ name: "Reference", fields: { owner: { required: true } } }],
        },
        "test-profile",
      ),
    );
    expectValidation(() => parseConcept("reference/x.md", '---\ntype: Reference\n"owner":\n---\nB\n', { profile }));
    const concept = parseConcept("reference/x.md", '---\ntype: Reference\n"owner": x\n---\nB\n', {
      profile,
    });
    expect(concept.frontmatter.owner).toBe("x");
  });

  test("omitted values in a flow mapping and under an explicit key are null", () => {
    expect(read("a: {b: }\n").a).toEqual({ b: null });
    expect(read("? a\n")).toEqual({ type: "Reference", a: null });
  });

  test("a second frontmatter fence with an unindented list is recognised", () => {
    const raw =
      "---\ntype: Reference\ntitle: Orders\nsummary: A ref.\n---\n" + "---\nNote:\n- item\n---\n# Orders\n\nbody\n";
    const report = validateConceptText("reference/orders.md", raw);
    expect(report.ok).toBe(false);
    expect(report.findings.some((f) => /second frontmatter fence/.test(f.message))).toBe(true);
  });

  test("a tab-indented child stays refused", () => {
    const mapErr = expectValidation(() => read("outer:\n\tb: 1\n"));
    expect(mapErr.message).toContain("tab characters must not be used in indentation");
    expectValidation(() => read("tags:\n\t- a\n"));
  });

  test("a tilde stays the text ~", () => {
    expect(read("a: ~\n").a).toBe("~");
  });
});

describe("serializeConcept — golden byte-exactness (design §9.2)", () => {
  test("a Story serializes to its exact golden bytes", () => {
    expect(serializeConcept(parseConcept("stories/bulk-archive.md", STORY_GOLDEN))).toBe(STORY_GOLDEN);
  });

  test("a minimal Reference serializes to its exact golden bytes", () => {
    expect(serializeConcept(parseConcept("reference/x.md", MINIMAL_GOLDEN))).toBe(MINIMAL_GOLDEN);
  });

  test("serialize enforces full write/read symmetry — it never emits bytes parse would reject", () => {
    // No type at all.
    expectValidation(() => serializeConcept({ id: "x", path: "x.md", type: "", frontmatter: {}, body: "B\n" }));
    // A whitespace-padded known type (would fail the literal check on read).
    expectValidation(() =>
      serializeConcept({
        id: "x",
        path: "x.md",
        type: "Story",
        frontmatter: { type: " Story " },
        body: "B\n",
      }),
    );
    // A mistyped known field (would fail the per-type schema on read).
    expectValidation(() =>
      serializeConcept({
        id: "x",
        path: "x.md",
        type: "Story",
        frontmatter: { type: "Story", tags: "notarray" },
        body: "B\n",
      }),
    );
  });

  test("known keys are emitted in canonical order; unknown keys follow verbatim", () => {
    // Input keys are deliberately out of canonical order, with an unknown key last.
    const messy = "---\nsummary: S.\ntype: Reference\ntitle: T\ncustom_key: kept\n---\nBody.\n";
    const canonical = "---\ntype: Reference\ntitle: T\nsummary: S.\ncustom_key: kept\n---\nBody.\n";
    expect(serializeConcept(parseConcept("reference/x.md", messy))).toBe(canonical);
  });
});

describe("serializeConceptWithModeline — modeline spliced inside the opening fence", () => {
  const MODELINE = "# yaml-language-server: $schema=../.lore/schemas/reference.schema.json";

  test("inserts the modeline as the first line inside the fence, leaving the rest byte-identical", () => {
    const concept = parseConcept("reference/x.md", MINIMAL_GOLDEN);
    const expected = `---\n${MODELINE}\n${MINIMAL_GOLDEN.slice("---\n".length)}`;
    expect(serializeConceptWithModeline(concept, MODELINE)).toBe(expected);
  });

  test("the result still round-trips through parseConcept as the same concept", () => {
    const concept = parseConcept("reference/x.md", MINIMAL_GOLDEN);
    const withModeline = serializeConceptWithModeline(concept, MODELINE);
    expect(withModeline.startsWith("---\n")).toBe(true); // fence still at byte 0
    expect(parseConcept("reference/x.md", withModeline).type).toBe("Reference");
  });

  test("targets the opening fence, not a `---` that appears in the body", () => {
    // A body containing its own `---\n` must not be where the modeline lands.
    const concept: Concept = {
      id: "reference/x",
      path: "reference/x.md",
      type: "Reference",
      frontmatter: { type: "Reference" },
      body: "intro\n---\na thematic break in the body\n",
    };
    const out = serializeConceptWithModeline(concept, MODELINE);
    // The modeline is on line 2 (inside the opening fence), and the body's own
    // `---` is untouched further down.
    expect(out.split("\n")[1]).toBe(MODELINE);
    expect(out.endsWith("a thematic break in the body\n")).toBe(true);
  });

  test("replaces a modeline the parsed concept already carries instead of duplicating it (LCLI-601)", () => {
    const withOld = `---\n# yaml-language-server: $schema=old.json\n# keep me\n${MINIMAL_GOLDEN.slice("---\n".length)}`;
    const out = serializeConceptWithModeline(parseConcept("reference/x.md", withOld), MODELINE);
    expect(out).toBe(`---\n${MODELINE}\n# keep me\n${MINIMAL_GOLDEN.slice("---\n".length)}`);
  });

  test("rejects a multi-line modeline instead of splicing it verbatim", () => {
    // A modeline containing a newline would inject arbitrary extra lines inside/after
    // the opening fence if spliced verbatim — reject it before splicing (LORE-219).
    const concept = parseConcept("reference/x.md", MINIMAL_GOLDEN);
    const evilModeline = `${MODELINE}\ntype: Injected`;
    const err = expectValidation(() => serializeConceptWithModeline(concept, evilModeline));
    expect(err.message).toContain("single line");
  });
});

describe("frontmatter leading comments — the modeline survives a rewrite (LCLI-601)", () => {
  const MODELINE = "# yaml-language-server: $schema=../.lore/schemas/reference.schema.json";
  const WITH_MODELINE = `---\n${MODELINE}\ntype: Reference\ntitle: T\n---\nBody.\n`;

  test("a modeline-bearing doc round-trips byte-identically", () => {
    const concept = parseConcept("reference/x.md", WITH_MODELINE);
    expect(concept.leadingComments).toBe(`${MODELINE}\n`);
    expect(serializeConcept(concept)).toBe(WITH_MODELINE);
  });

  test("a frontmatter mutation keeps the modeline as the first line inside the fence", () => {
    const concept = parseConcept("reference/x.md", WITH_MODELINE);
    const out = serializeConcept({ ...concept, frontmatter: { ...concept.frontmatter, title: "U" } });
    expect(out).toBe(`---\n${MODELINE}\ntype: Reference\ntitle: U\n---\nBody.\n`);
  });

  test("several opening comment lines are kept in order; blank padding around them is normalized once", () => {
    const raw = `---\n\n${MODELINE}\n# second\n\n  # indented\n\ntype: Reference\n---\nB\n`;
    const once = serializeConcept(parseConcept("reference/x.md", raw));
    expect(once).toBe(`---\n${MODELINE}\n# second\n\n  # indented\ntype: Reference\n---\nB\n`);
    expect(serializeConcept(parseConcept("reference/x.md", once))).toBe(once); // fixpoint
  });

  test("a comment after the first key is still dropped (the documented ADR-0011 limitation)", () => {
    const raw = "---\ntype: Reference\n# trailing\ntitle: T\n---\nB\n";
    const concept = parseConcept("reference/x.md", raw);
    expect(concept.leadingComments).toBeUndefined();
    expect(serializeConcept(concept)).toBe("---\ntype: Reference\ntitle: T\n---\nB\n");
  });

  test("a comment-free doc has no leadingComments key at all", () => {
    expect(Object.hasOwn(parseConcept("reference/x.md", MINIMAL_GOLDEN), "leadingComments")).toBe(false);
  });

  test("refuses to serialize leadingComments that are not pure comment lines", () => {
    const base = parseConcept("reference/x.md", MINIMAL_GOLDEN);
    for (const bad of ["type: Injected\n", "# ok\ntitle: Injected\n", "# no trailing newline"]) {
      const err = expectValidation(() => serializeConcept({ ...base, leadingComments: bad }));
      expect(err.message).toContain("leading frontmatter comments");
    }
  });
});

describe("serializeConcept — quote-safety (stable, minimal quoting)", () => {
  test("values needing quotes are quoted identically and strings stay strings", () => {
    // Built via an object so we control the exact values: a leading `@` and a `: `
    // sequence force quoting, while a boolean-like ("true") and a leading-zero
    // ("007") string must stay quoted strings rather than become a bool/number.
    const concept: Concept = {
      id: "reference/x",
      path: "reference/x.md",
      type: "Reference",
      frontmatter: { type: "Reference", title: "@handle", description: "a: b", summary: "true", note: "007" },
      body: "B\n",
    };
    const bytes = serializeConcept(concept);
    expect(bytes).toBe(
      '---\ntype: Reference\ntitle: "@handle"\ndescription: "a: b"\nsummary: "true"\nnote: "007"\n---\nB\n',
    );
    // The quoted forms round-trip to the same string values (still strings).
    const back = parseConcept("reference/x.md", bytes).frontmatter;
    expect([back.title, back.description, back.summary, back.note]).toEqual(["@handle", "a: b", "true", "007"]);
  });

  test("a bare YYYY-MM-DD string is double-quoted, round-trips as a string, and is a fixpoint (LCLI-595)", () => {
    // A YAML 1.1 consumer reads a plain 2026-09-26 as a timestamp; ADR-0011 §4's minimal quoting.
    // Only a WHOLE bare date is quoted: a datetime, a date inside a sentence, and a date-shaped
    // non-string are left alone, so nothing else moves.
    const concept: Concept = {
      id: "reference/x",
      path: "reference/x.md",
      type: "Reference",
      frontmatter: {
        type: "Reference",
        title: "Released 2026-09-26",
        timestamp: "2026-09-26T00:00:00Z",
        stale_after: "2026-09-26",
        dates: ["2026-01-02", "not 2026-01-02"],
      },
      body: "B\n",
    };
    const bytes = serializeConcept(concept);
    expect(bytes).toBe(
      '---\ntype: Reference\ntitle: Released 2026-09-26\ntimestamp: 2026-09-26T00:00:00Z\nstale_after: "2026-09-26"\ndates:\n  - "2026-01-02"\n  - not 2026-01-02\n---\nB\n',
    );
    const back = parseConcept("reference/x.md", bytes);
    expect(back.frontmatter.stale_after).toBe("2026-09-26");
    expect(back.frontmatter.dates).toEqual(["2026-01-02", "not 2026-01-02"]);
    expect(serializeConcept(back)).toBe(bytes);
  });

  test("an UNQUOTED bare date on disk is quoted on its next rewrite, and only that line changes", () => {
    const authored = "---\ntype: Reference\nstale_after: 2026-09-26\n---\nB\n";
    expect(serializeConcept(parseConcept("reference/x.md", authored))).toBe(
      '---\ntype: Reference\nstale_after: "2026-09-26"\n---\nB\n',
    );
  });

  test("a multi-line string serializes as a YAML block scalar and round-trips", () => {
    const concept: Concept = {
      id: "x",
      path: "x.md",
      type: "Reference",
      frontmatter: { type: "Reference", description: "line1\nline2" },
      body: "B\n",
    };
    const bytes = serializeConcept(concept);
    expect(bytes).toContain("description: |-");
    // Round-trips: parsing the block scalar back yields the same multi-line value.
    expect(parseConcept("x.md", bytes).frontmatter.description).toBe("line1\nline2");
    expect(serializeConcept(parseConcept("x.md", bytes))).toBe(bytes);
  });
});

describe("serializeConcept — idempotency & the fixpoint (AC#1, ADR-0011)", () => {
  // The corpus the byte-stability contract is tested against. Each is canonical, so
  // a single round-trip is byte-identical; a second application must be a no-op.
  const CORPUS: Array<{ path: string; raw: string }> = [
    { path: "stories/bulk-archive.md", raw: STORY_GOLDEN },
    { path: "reference/x.md", raw: MINIMAL_GOLDEN },
    {
      path: "notes/g.md",
      raw: "---\ntype: Glossary\nterm: idempotent\nseealso:\n  - retry\n  - replay\n---\nDef.\n",
    },
  ];

  test("round-tripping a canonical doc is byte-identical (AC#1)", () => {
    for (const { path, raw } of CORPUS) {
      expect(serializeConcept(parseConcept(path, raw))).toBe(raw);
    }
  });

  test("a second serialize over the first output is a no-op (fixpoint)", () => {
    for (const { path, raw } of CORPUS) {
      const once = serializeConcept(parseConcept(path, raw));
      const twice = serializeConcept(parseConcept(path, once));
      expect(twice).toBe(once);
    }
  });

  test("a non-canonical input reaches a fixpoint after the first write", () => {
    const messy = "---\nsummary: S.\ntype: Spec\ntitle: T\n---\nBody.\n";
    const first = serializeConcept(parseConcept("specs/x.md", messy));
    const second = serializeConcept(parseConcept("specs/x.md", first));
    expect(second).toBe(first);
  });
});

describe("serializeConcept — prototype-pollution safety", () => {
  test("a literal __proto__ frontmatter key is preserved (not dropped) and never pollutes the prototype", () => {
    const raw = "---\ntype: Glossary\n__proto__: producer-ext\n---\nB\n";
    const concept = parseConcept("x.md", raw);
    // Parsing must not pollute Object.prototype.
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    const bytes = serializeConcept(concept);
    // The key SURVIVES serialization (the gray-matter.stringify Object.assign trap
    // would silently drop it) and serializing must not pollute either.
    expect(bytes).toContain("__proto__: producer-ext");
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    // ...and it round-trips byte-stably with the value intact.
    expect(serializeConcept(parseConcept("x.md", bytes))).toBe(bytes);
    expect(readOwnKey(parseConcept("x.md", bytes).frontmatter, "__proto__")).toBe("producer-ext");
  });
});

describe("parseConcept — input normalization & byte-stability for non-canonical inputs (ADR-0011 §8)", () => {
  // The byte-stability contract is a FIXPOINT: a non-canonical input is accepted and
  // normalized to canonical form on the first write, after which writes are identical.
  function expectFixpoint(path: string, raw: string): string {
    const once = serializeConcept(parseConcept(path, raw));
    const twice = serializeConcept(parseConcept(path, once));
    expect(twice).toBe(once);
    return once;
  }

  test("a UTF-8 BOM is normalized away and the result is a fixpoint", () => {
    const bom = `${BOM}---\ntype: Reference\ntitle: T\n---\nBody.\n`;
    const out = expectFixpoint("reference/x.md", bom);
    expect(out.startsWith(BOM)).toBe(false);
    expect(out).toBe("---\ntype: Reference\ntitle: T\n---\nBody.\n");
  });

  test("multiple leading BOMs are all stripped (a single-strip would leave a residual and reject the file)", () => {
    const doubleBom = `${BOM}${BOM}---\ntype: Reference\n---\nB\n`;
    expect(() => parseConcept("reference/x.md", doubleBom)).not.toThrow();
    expect(expectFixpoint("reference/x.md", doubleBom)).toBe("---\ntype: Reference\n---\nB\n");
  });

  test("CRLF line endings are normalized to LF (no mixed endings) and the result is a fixpoint", () => {
    const crlf = "---\r\ntype: Reference\r\ntitle: T\r\n---\r\nBody line.\r\n";
    const out = expectFixpoint("reference/x.md", crlf);
    expect(out.includes("\r")).toBe(false);
    expect(out).toBe("---\ntype: Reference\ntitle: T\n---\nBody line.\n");
  });

  test("blank-line padding before the opening fence is accepted (not rejected) and normalized", () => {
    const padded = "\n\n---\ntype: Reference\n---\nBody.\n";
    // Regression: gray-matter alone sees no frontmatter here and would throw "no frontmatter".
    expect(() => parseConcept("reference/x.md", padded)).not.toThrow();
    const out = expectFixpoint("reference/x.md", padded);
    expect(out).toBe("---\ntype: Reference\n---\nBody.\n");
  });

  test("leading spaces/tabs before the opening fence are stripped (not just blank lines)", () => {
    const padded = "  \t\n---\ntype: Reference\n---\nBody.\n";
    expect(() => parseConcept("reference/x.md", padded)).not.toThrow();
    expect(expectFixpoint("reference/x.md", padded)).toBe("---\ntype: Reference\n---\nBody.\n");
  });

  test("a frontmatter scalar ending in multiple newlines converges (documented limitation)", () => {
    // KNOWN LIMITATION: a scalar value ending in 2+ newlines emits a `|+` keep-chomped
    // block that abuts the closing fence and loses one trailing newline on re-parse, so
    // it normalizes over the SECOND write rather than the first. Frontmatter scalars don't
    // legitimately end in blank lines, so this is a documented edge — but it must still
    // CONVERGE (reach a stable fixpoint), which is what this pins.
    const concept: Concept = {
      id: "x",
      path: "x.md",
      type: "Reference",
      frontmatter: { type: "Reference", description: "a\n\n" },
      body: "B\n",
    };
    const once = serializeConcept(concept);
    const twice = serializeConcept(parseConcept("x.md", once));
    const thrice = serializeConcept(parseConcept("x.md", twice));
    // Converged by the second write and stable thereafter.
    expect(thrice).toBe(twice);
  });

  test("an empty body is serialized verbatim — no trailing newline is invented", () => {
    const raw = "---\ntype: Reference\n---\n";
    expect(serializeConcept(parseConcept("reference/x.md", raw))).toBe(raw);
  });

  test("a body without a trailing newline is preserved byte-for-byte", () => {
    const raw = "---\ntype: Reference\n---\nno trailing newline";
    expect(serializeConcept(parseConcept("reference/x.md", raw))).toBe(raw);
  });

  test("unicode and nested maps round-trip byte-identically", () => {
    const raw = "---\ntype: Reference\ntitle: café — naïve ✓\nnested:\n  a: 1\n  b:\n    - x\n    - y\n---\nBödy.\n";
    expect(serializeConcept(parseConcept("reference/x.md", raw))).toBe(raw);
  });

  test("integer-like extension keys reorder (JS object limitation) but still converge to a fixpoint", () => {
    // DOCUMENTED LIMITATION: js-yaml builds a plain object, so integer-like keys are
    // hoisted ahead in ascending order at parse time — authored order is unrecoverable.
    // The realistic guarantee is convergence, which this pins.
    const raw = "---\ntype: Glossary\n9: nine\n3: three\n---\nB\n";
    const once = serializeConcept(parseConcept("notes/x.md", raw));
    const twice = serializeConcept(parseConcept("notes/x.md", once));
    expect(twice).toBe(once);
  });

  test("a huge unquoted numeric extension value normalizes once (JS double precision) then is a fixpoint", () => {
    // DOCUMENTED LIMITATION: JSON_SCHEMA parses numbers to JS doubles, so a value past
    // 2^53 loses precision on the first write; quoting keeps it exact. Pin convergence.
    const raw = "---\ntype: Glossary\nbig: 12345678901234567890\n---\nB\n";
    const once = serializeConcept(parseConcept("notes/x.md", raw));
    const twice = serializeConcept(parseConcept("notes/x.md", once));
    expect(twice).toBe(once);
    // ...and quoting the value preserves it byte-for-byte (the documented workaround).
    const quoted = '---\ntype: Glossary\nbig: "12345678901234567890"\n---\nB\n';
    expect(serializeConcept(parseConcept("notes/x.md", quoted))).toBe(quoted);
  });
});
