import { describe, expect, test } from "bun:test";
import {
  parseConcept,
  serializeConcept,
  splitRawConcept,
  tryParseConcept,
  tryReadFrontmatter,
} from "../src/core/concept";
import { defaultProfile, profileForBundle } from "../src/core/profile";
import { LoreError } from "../src/errors";

const V3 = { okfVersion: "0.3", source: "declared" } as const;
const V3_PROFILE = profileForBundle(defaultProfile(), V3);
const V2 = { okfVersion: "0.2", source: "declared" } as const;
const V2_PROFILE = profileForBundle(defaultProfile(), V2);

/** A leading UTF-8 BOM, built ASCII-safely so there is no literal U+FEFF in source. */
const BOM = String.fromCharCode(0xfeff);

const V3_OPTIONS = { profile: V3_PROFILE, bundleState: V3 };
const V2_OPTIONS = { profile: V2_PROFILE, bundleState: V2 };

/** Assert `fn` throws a `validation` {@link LoreError}, returning it for further assertions. */
function expectValidationError(fn: () => unknown): LoreError {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(LoreError);
    expect((err as LoreError).type).toBe("validation");
    return err as LoreError;
  }
  throw new Error("expected a validation LoreError, but the call returned");
}

describe("OKF 0.3 concept parsing", () => {
  test("core YAML scalars are read as YAML 1.2", () => {
    const raw =
      "---\ntype: Reference\nbool: True\nnull_tilde: ~\nnull_word: NULL\nhex: 0x10\nleading: 007\n---\nBody.\n";
    const concept = parseConcept("reference/scalars.md", raw, V3_OPTIONS);
    expect(concept.frontmatter.bool).toBe(true);
    expect(concept.frontmatter.null_tilde).toBeNull();
    expect(concept.frontmatter.null_word).toBeNull();
    expect(concept.frontmatter.hex).toBe(16);
    expect(concept.frontmatter.leading).toBe(7);

    const old = parseConcept("reference/scalars.md", raw, V2_OPTIONS);
    expect(old.frontmatter.bool).toBe("True");
    expect(old.frontmatter.null_tilde).toBe("~");
    expect(old.frontmatter.null_word).toBe("NULL");
    expect(old.frontmatter.hex).toBe("0x10");
    expect(old.frontmatter.leading).toBe("007");
  });

  test("native dates stay strings", () => {
    const raw = "---\ntype: Reference\nat: 2026-12-30\nat_time: 2026-06-21T00:00:00Z\n---\nBody.\n";
    const concept = parseConcept("reference/dates.md", raw, V3_OPTIONS);
    expect(concept.frontmatter.at).toBe("2026-12-30");
    expect(concept.frontmatter.at_time).toBe("2026-06-21T00:00:00Z");
  });

  test("duplicate key is an error", () => {
    const raw = "---\ntype: Reference\nkey: one\nkey: two\n---\nBody.\n";
    for (const options of [V3_OPTIONS, V2_OPTIONS]) {
      const error = expectValidationError(() => parseConcept("reference/duplicate.md", raw, options));
      expect(error.message).toMatch(/duplicated mapping key/);
    }
  });

  test("a missing closing fence is an error", () => {
    const raw = "---\ntype: Reference\nsummary: No close\n";
    const error = expectValidationError(() => parseConcept("reference/no-close.md", raw, V3_OPTIONS));
    expect(error.message).toMatch(/has no closing --- line/);
    expect(() => tryParseConcept("reference/no-close.md", raw, V3_OPTIONS)).toThrow(LoreError);

    const old = parseConcept("reference/no-close.md", raw, V2_OPTIONS);
    expect(old.type).toBe("Reference");
    expect(old.body).toBe("");
  });

  test("an opening fence with trailing spaces is not frontmatter", () => {
    const padded = "--- \ntype: Reference\n---\nBody.\n";
    expect(tryParseConcept("reference/padded.md", padded, V3_OPTIONS)).toBeNull();
    const error = expectValidationError(() => parseConcept("reference/padded.md", padded, V3_OPTIONS));
    expect(error.message).toMatch(/has no usable frontmatter/);
    expect(splitRawConcept(padded)).toEqual({ head: "", body: padded });
    expect(parseConcept("reference/padded.md", padded, V2_OPTIONS).type).toBe("Reference");

    const blankLine = "\n---\ntype: Reference\n---\nBody.\n";
    expect(tryParseConcept("reference/blank-line.md", blankLine, V3_OPTIONS)).toBeNull();
  });

  test("an empty block is not an unclosed fence", () => {
    const raw = "---\n---\nbody";
    expect(splitRawConcept(raw)).toEqual({ head: "---\n---\n", body: "body" });
    expect(tryParseConcept("reference/empty.md", raw, V3_OPTIONS)).toBeNull();
    const error = expectValidationError(() => parseConcept("reference/empty.md", raw, V3_OPTIONS));
    expect(error.message).toMatch(/has no usable frontmatter/);
    expect(error.message).not.toMatch(/no closing --- line/);
    expect(tryParseConcept("reference/empty.md", raw, V2_OPTIONS)).toBeNull();
  });

  test("a file without a usable type is not a concept", () => {
    const cases = [
      "---\ntitle: No type\n---\nBody.\n",
      '---\ntype: ""\ntitle: Empty\n---\nBody.\n',
      '---\ntype: "   "\ntitle: Spaces\n---\nBody.\n',
      "---\ntype: 5\ntitle: Number\n---\nBody.\n",
    ];
    for (const raw of cases) {
      expect(tryParseConcept("reference/typeless.md", raw, V3_OPTIONS)).toBeNull();
      expectValidationError(() => parseConcept("reference/typeless.md", raw, V3_OPTIONS));
      expectValidationError(() => tryParseConcept("reference/typeless.md", raw, V2_OPTIONS));
    }
  });

  test("the version comes from the profile when bundleState is absent", () => {
    const raw = "---\ntype: Reference\nbool: True\n---\nBody.\n";
    const concept = parseConcept("reference/profile-only.md", raw, { profile: V3_PROFILE });
    expect(concept.frontmatter.bool).toBe(true);
    expect(concept.raw).toEqual(splitRawConcept(raw));
    expect(
      tryParseConcept("reference/profile-only.md", "---\ntitle: No type\n---\nBody.\n", { profile: V3_PROFILE }),
    ).toBeNull();
  });

  test("tryReadFrontmatter reads a 0.3 page by the 0.3 rules", () => {
    const raw = "---\ntype: Reference\nbool: True\n---\nBody.\n";
    expect(tryReadFrontmatter("reference/read.md", raw, "0.3")).toEqual({ type: "Reference", bool: true });
    expect(tryReadFrontmatter("reference/read.md", raw, "0.2")).toEqual({ type: "Reference", bool: "True" });
    expect(tryReadFrontmatter("reference/read.md", "--- \ntype: Reference\n---\nBody.\n", "0.3")).toBeNull();
    expect(() => tryReadFrontmatter("reference/read.md", "---\ntype: Reference\n", "0.3")).toThrow(LoreError);
  });

  test("the core loader rejects an expanding YAML alias chain", () => {
    const lines = ["type: Reference", 'a0: &a0 ["x"]'];
    for (let i = 1; i <= 18; i++) {
      lines.push(`a${i}: &a${i} [*a${i - 1}, *a${i - 1}]`);
    }
    const raw = `---\n${lines.join("\n")}\n---\nBody.\n`;
    const error = expectValidationError(() => parseConcept("reference/bomb.md", raw, V3_OPTIONS));
    expect(error.message).toMatch(/not valid YAML/);
    expect(error.message).toMatch(/anchors\/aliases would expand to over/);

    const cyclic = "---\ntype: Reference\na: &a\n  b: *a\n---\nBody.\n";
    const cyclicError = expectValidationError(() => parseConcept("reference/cycle.md", cyclic, V3_OPTIONS));
    expect(cyclicError.message).toContain("cyclic");
  });

  test("head plus body is the original file, with BOM and CRLF", () => {
    const raw = `${BOM}---\r\ntype: Reference\r\nsummary: Windows line endings.\r\n---\r\nBody line\r\n\r\n---\r\nafter\r\n`;
    const concept = parseConcept("reference/crlf.md", raw, V3_OPTIONS);
    const rawHalves = splitRawConcept(raw);
    expect(concept.raw).toBeDefined();
    expect(concept.raw).toEqual(rawHalves);
    expect(rawHalves.head + rawHalves.body).toBe(raw);
    expect(rawHalves.head.startsWith(`${BOM}---\r\n`)).toBe(true);
    expect(rawHalves.head.endsWith("---\r\n")).toBe(true);
    expect(rawHalves.body).toBe("Body line\r\n\r\n---\r\nafter\r\n");
    expect(concept.body).toBe("Body line\n\n---\nafter\n");
    expect(concept.frontmatter.summary).toBe("Windows line endings.");
  });

  test("splitRawConcept and the 0.3 parser share one fence, line-end and BOM rule", () => {
    type Outcome = "concept" | "missing" | "empty" | "unclosed" | "invalid-yaml";
    interface FenceCase {
      readonly name: string;
      readonly raw: string;
      readonly head: string;
      readonly body: string;
      readonly hasFences: boolean;
      readonly outcome: Outcome;
    }
    const cases: readonly FenceCase[] = [
      {
        name: "LF",
        raw: "---\ntype: A\n---\nBody\n",
        head: "---\ntype: A\n---\n",
        body: "Body\n",
        hasFences: true,
        outcome: "concept",
      },
      {
        name: "CRLF",
        raw: "---\r\ntype: A\r\n---\r\nBody\r\n",
        head: "---\r\ntype: A\r\n---\r\n",
        body: "Body\r\n",
        hasFences: true,
        outcome: "concept",
      },
      {
        name: "lone CR",
        raw: "---\rtype: A\r---\rBody\r",
        head: "---\rtype: A\r---\r",
        body: "Body\r",
        hasFences: true,
        outcome: "concept",
      },
      {
        name: "one BOM",
        raw: `${BOM}---\ntype: A\n---\nBody\n`,
        head: `${BOM}---\ntype: A\n---\n`,
        body: "Body\n",
        hasFences: true,
        outcome: "concept",
      },
      {
        name: "two BOMs (review input)",
        raw: `${BOM}${BOM}---\ntype: A\n---\nBody\n`,
        head: `${BOM}${BOM}---\ntype: A\n---\n`,
        body: "Body\n",
        hasFences: true,
        outcome: "concept",
      },
      {
        name: "mixed ends (review input)",
        raw: "---\ntype: A\r---\rBody\n---\ntail\n",
        head: "---\ntype: A\r---\r",
        body: "Body\n---\ntail\n",
        hasFences: true,
        outcome: "concept",
      },
      {
        name: "lone CR with no final newline (review input)",
        raw: "---\rtype: A\r---\rBody",
        head: "---\rtype: A\r---\r",
        body: "Body",
        hasFences: true,
        outcome: "concept",
      },
      {
        name: "no final newline after the closing fence",
        raw: "---\ntype: A\n---",
        head: "---\ntype: A\n---",
        body: "",
        hasFences: true,
        outcome: "concept",
      },
      {
        name: "no final newline in the body",
        raw: "---\ntype: A\n---\nBody",
        head: "---\ntype: A\n---\n",
        body: "Body",
        hasFences: true,
        outcome: "concept",
      },
      {
        name: "padded opening line",
        raw: "--- \ntype: A\n---\nBody\n",
        head: "",
        body: "--- \ntype: A\n---\nBody\n",
        hasFences: false,
        outcome: "missing",
      },
      {
        name: "--- space inside the block",
        raw: "---\ntype: A\n--- \nmore: y\n---\nBody\n",
        head: "---\ntype: A\n--- \nmore: y\n---\n",
        body: "Body\n",
        hasFences: true,
        outcome: "invalid-yaml",
      },
      {
        name: "---x inside the block",
        raw: "---\ntype: A\n---x\nmore: y\n---\nBody\n",
        head: "---\ntype: A\n---x\nmore: y\n---\n",
        body: "Body\n",
        hasFences: true,
        outcome: "invalid-yaml",
      },
      {
        name: "blank line first",
        raw: "\n---\ntype: A\n---\nBody\n",
        head: "",
        body: "\n---\ntype: A\n---\nBody\n",
        hasFences: false,
        outcome: "missing",
      },
      {
        name: "no closing line",
        raw: "---\ntype: A\nsummary: No close\n",
        head: "",
        body: "---\ntype: A\nsummary: No close\n",
        hasFences: false,
        outcome: "unclosed",
      },
      {
        name: "empty block",
        raw: "---\n---\nbody",
        head: "---\n---\n",
        body: "body",
        hasFences: true,
        outcome: "empty",
      },
    ];

    for (const c of cases) {
      const halves = splitRawConcept(c.raw);
      expect({ name: c.name, head: halves.head, body: halves.body }).toEqual({
        name: c.name,
        head: c.head,
        body: c.body,
      });
      expect({ name: c.name, exact: halves.head + halves.body }).toEqual({ name: c.name, exact: c.raw });
      expect({ name: c.name, headEmpty: halves.head === "" }).toEqual({ name: c.name, headEmpty: !c.hasFences });

      if (c.outcome === "concept") {
        const concept = parseConcept("reference/fences.md", c.raw, V3_OPTIONS);
        expect(concept.raw).toEqual(halves);
        expect(concept.body).toBe(halves.body.replace(/\r\n?/g, "\n"));
        expect(tryParseConcept("reference/fences.md", c.raw, V3_OPTIONS)?.body).toBe(concept.body);
        continue;
      }
      if (c.outcome === "missing" || c.outcome === "empty") {
        expect(tryParseConcept("reference/fences.md", c.raw, V3_OPTIONS)).toBeNull();
        expect(tryReadFrontmatter("reference/fences.md", c.raw, "0.3")).toBeNull();
        const error = expectValidationError(() => parseConcept("reference/fences.md", c.raw, V3_OPTIONS));
        expect(error.message).toMatch(/has no usable frontmatter/);
        continue;
      }
      if (c.outcome === "unclosed") {
        const error = expectValidationError(() => parseConcept("reference/fences.md", c.raw, V3_OPTIONS));
        expect(error.message).toMatch(/has no closing --- line/);
        expect(() => tryParseConcept("reference/fences.md", c.raw, V3_OPTIONS)).toThrow(LoreError);
        expect(() => tryReadFrontmatter("reference/fences.md", c.raw, "0.3")).toThrow(LoreError);
        continue;
      }
      const error = expectValidationError(() => parseConcept("reference/fences.md", c.raw, V3_OPTIONS));
      expect(error.message).toMatch(/not valid YAML/);
      expect(() => tryParseConcept("reference/fences.md", c.raw, V3_OPTIONS)).toThrow(LoreError);
      expect(() => tryReadFrontmatter("reference/fences.md", c.raw, "0.3")).toThrow(LoreError);
    }
  });

  test("written lookalikes are quoted", () => {
    const lookalikes = [
      "True",
      "~",
      "NULL",
      "0x10",
      "+1",
      ".inf",
      "007",
      "yes",
      "2026-12-30",
      "12:30",
      "1_000",
      "0b101",
      "1:30:00.5",
      "1_0.5",
      "2026-12-30T10:00:00Z",
      "<<",
      "=",
      "1:30:00",
      "2026-12-30 10:00:00Z",
    ];
    const lookalikeKeys = ["12:30", "yes"];
    const plain = ["a:b", "v1_000", "10:30 Uhr"];
    const frontmatter: Record<string, unknown> = { type: "Reference" };
    lookalikes.forEach((value, index) => {
      frontmatter[`value_${index}`] = value;
    });
    lookalikeKeys.forEach((key) => {
      frontmatter[key] = "plain";
    });
    plain.forEach((value, index) => {
      frontmatter[`plain_${index}`] = value;
    });
    const concept = {
      id: "reference/lookalikes",
      path: "reference/lookalikes.md",
      type: "Reference",
      frontmatter,
      body: "Body.\n",
    };
    const serialized = serializeConcept(concept, V3_OPTIONS);
    lookalikes.forEach((value, index) => {
      expect(serialized).toContain(`value_${index}: "${value}"`);
    });
    lookalikeKeys.forEach((key) => {
      expect(serialized).toContain(`"${key}": plain`);
    });
    plain.forEach((value, index) => {
      expect(serialized).toContain(`plain_${index}: ${value}\n`);
    });
    const reparsed = parseConcept("reference/lookalikes.md", serialized, V3_OPTIONS);
    lookalikes.forEach((value, index) => {
      expect(reparsed.frontmatter[`value_${index}`]).toBe(value);
    });
    lookalikeKeys.forEach((key) => {
      expect(reparsed.frontmatter[key]).toBe("plain");
    });
    plain.forEach((value, index) => {
      expect(reparsed.frontmatter[`plain_${index}`]).toBe(value);
    });

    const old = serializeConcept(concept, V2_OPTIONS);
    expect(old).toContain("value_9: 12:30\n");
    expect(old).toContain("value_10: 1_000\n");
    expect(old).toContain("value_11: 0b101\n");
    expect(old).toContain("value_12: 1:30:00.5\n");
    expect(old).toContain("value_13: 1_0.5\n");
    expect(old).toContain("value_14: 2026-12-30T10:00:00Z\n");
    expect(old).toContain("value_15: <<\n");
    expect(old).toContain('value_16: "="\n');
  });

  test("0.2 keeps no raw halves", () => {
    const raw = "---\ntype: Reference\n---\nBody.\n";
    const concept = parseConcept("reference/old.md", raw);
    expect(concept.raw).toBeUndefined();
    expect(Object.hasOwn(concept, "raw")).toBe(false);
    const v3 = parseConcept("reference/new.md", raw, V3_OPTIONS);
    expect(v3.raw).toEqual(splitRawConcept(raw));
  });

  test("both readers find the same closing line", () => {
    const paddedClose = "---\ntype: Reference\n--- \nmore: y\n---\nBody\n";
    expect(splitRawConcept(paddedClose)).toEqual({
      head: "---\ntype: Reference\n--- \nmore: y\n---\n",
      body: "Body\n",
    });
    const paddedError = expectValidationError(() => parseConcept("reference/padded-close.md", paddedClose, V3_OPTIONS));
    expect(paddedError.message).toMatch(/not valid YAML/);

    const extraCharClose = "---\ntype: Reference\n---x\nmore: y\n---\nBody\n";
    expect(splitRawConcept(extraCharClose)).toEqual({
      head: "---\ntype: Reference\n---x\nmore: y\n---\n",
      body: "Body\n",
    });
    const extraCharError = expectValidationError(() =>
      parseConcept("reference/extra-char-close.md", extraCharClose, V3_OPTIONS),
    );
    expect(extraCharError.message).toMatch(/not valid YAML/);

    const crlf = "---\r\ntype: Reference\r\n---\r\nBody\r\n";
    expect(splitRawConcept(crlf)).toEqual({
      head: "---\r\ntype: Reference\r\n---\r\n",
      body: "Body\r\n",
    });
    const parsedCrlf = parseConcept("reference/closing-crlf.md", crlf, V3_OPTIONS);
    expect(parsedCrlf.raw).toEqual(splitRawConcept(crlf));
    expect(parsedCrlf.body).toBe("Body\n");

    const noNewline = "---\ntype: Reference\n---";
    expect(splitRawConcept(noNewline)).toEqual({ head: noNewline, body: "" });
    const parsedNoNewline = parseConcept("reference/closing-eof.md", noNewline, V3_OPTIONS);
    expect(parsedNoNewline.raw).toEqual(splitRawConcept(noNewline));
    expect(parsedNoNewline.body).toBe("");

    const directClose = "---\n---";
    expect(splitRawConcept(directClose)).toEqual({ head: directClose, body: "" });
    const directError = expectValidationError(() => parseConcept("reference/direct-close.md", directClose, V3_OPTIONS));
    expect(directError.message).not.toMatch(/no closing --- line/);
    expect(directError.message).toMatch(/has no usable frontmatter/);
  });
});
