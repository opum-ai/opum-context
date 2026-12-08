import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInit } from "../src/commands/init";
import { runNew } from "../src/commands/new";
import { runValidate, type ValidateOptions } from "../src/commands/validate";
import { compileProfile, defaultProfile, parseProfile } from "../src/core/profile";
import { requiredSectionsFor } from "../src/core/schema";
import { builtinTemplateFor } from "../src/core/template";
import { quoteSafetyFindings, type ValidateReport, validateConceptText, validateFiles } from "../src/core/validate";
import { EXIT_CODES, EXIT_OK, LoreError } from "../src/errors";
import type { OutputContext } from "../src/output";
import { capture } from "./helpers";

/** The built-in OKF 0.2 type names, sourced from the profile. */
const KNOWN_TYPES = [...defaultProfile().types.keys()];

const JSON_CTX: OutputContext = { mode: "json", color: false };
const FIXED_CLOCK = (): Date => new Date("2026-06-25T12:00:00Z");

/** A complete, clean ADR with every required `##` section and a one-line summary. */
const CLEAN_ADR = `---
type: ADR
title: Use soft deletes
summary: A short summary.
generated:
  by: lore/0.1.1
  at: 2026-06-25T12:00:00Z
---

# Use soft deletes

## Status

Proposed

## Context

## Decision

## Consequences
`;

// ── Core engine: tiers, AC#1, skip/error distinction ───────────────────────────

describe("validate (core) — frontmatter tiers", () => {
  test("a clean known concept yields no findings and is ok", () => {
    const report = validateConceptText("docs/adr/x.md", CLEAN_ADR);
    expect(report.skipped).toBe(false);
    expect(report.ok).toBe(true);
    expect(report.type).toBe("ADR");
    expect(report.findings).toEqual([]);
  });

  test("AC#1: an unknown type warns but never fails validation", () => {
    const raw = `---
type: Glossary
custom: anything
---

# Term
`;
    const report = validateConceptText("docs/glossary/term.md", raw);
    expect(report.ok).toBe(true); // no error-severity finding
    expect(report.skipped).toBe(false);
    expect(report.findings.some((f) => f.severity === "error")).toBe(false);
    expect(report.findings.some((f) => f.severity === "warning" && /unknown type/.test(f.message))).toBe(true);
  });

  test("LCLI-538: `strict_types` escalates the unknown-type finding to an unconditional error", () => {
    const strictProfile = compileProfile(
      parseProfile(
        {
          profile: { name: "x", okf_version: "0.1", strict_types: true },
          base: { fields: { type: { required: true } } },
          types: [{ name: "ADR" }],
        },
        "test-profile",
      ),
    );
    const raw = `---
type: Glossary
---

# Term
`;
    const report = validateConceptText("docs/glossary/term.md", raw, strictProfile);
    expect(report.ok).toBe(false); // now an error-severity finding
    expect(report.skipped).toBe(false);
    expect(report.findings).toContainEqual(
      expect.objectContaining({
        severity: "error",
        rule: "unknown-type",
        message: expect.stringContaining("Glossary"),
      }),
    );
  });

  test("LCLI-538 AC#3: with `strict_types` explicitly false, the unknown-type finding is unchanged", () => {
    const profileOff = compileProfile(
      parseProfile(
        {
          profile: { name: "x", okf_version: "0.1", strict_types: false },
          base: { fields: { type: { required: true } } },
          types: [{ name: "ADR" }],
        },
        "test-profile",
      ),
    );
    const raw = `---
type: Glossary
---

# Term
`;
    const report = validateConceptText("docs/glossary/term.md", raw, profileOff);
    expect(report.ok).toBe(true);
    expect(report.findings).toContainEqual(
      expect.objectContaining({
        severity: "warning",
        rule: "unknown-type",
        message: expect.stringContaining("Glossary"),
      }),
    );
  });

  test("a missing `type` is an error finding (not a skip)", () => {
    const raw = `---
title: No type here
---

# Body
`;
    const report = validateConceptText("docs/x.md", raw);
    expect(report.skipped).toBe(false);
    expect(report.ok).toBe(false);
    expect(report.findings).toHaveLength(1);
    expect(report.findings[0]).toMatchObject({ severity: "error", rule: "frontmatter" });
  });

  test("a mistyped known field is an error finding", () => {
    const raw = `---
type: ADR
tags: not-a-list
---

# X

## Status

## Context

## Decision

## Consequences
`;
    const report = validateConceptText("docs/adr/x.md", raw);
    expect(report.ok).toBe(false);
    expect(report.findings.some((f) => f.severity === "error" && f.rule === "frontmatter")).toBe(true);
  });

  test("an extra key on a known type is a warning", () => {
    const raw = `---
type: Reference
summary: A short summary.
made_up_key: 1
---

# R
`;
    const report = validateConceptText("docs/reference/r.md", raw);
    expect(report.ok).toBe(true);
    expect(report.findings.some((f) => f.severity === "warning" && /unknown key "made_up_key"/.test(f.message))).toBe(
      true,
    );
  });

  test("a non-concept file (no frontmatter) is skipped, not failed", () => {
    const report = validateConceptText("docs/index.md", "# Just a heading\n\nNo frontmatter here.\n");
    expect(report.skipped).toBe(true);
    expect(report.ok).toBe(true);
    expect(report.findings).toEqual([]);
    expect(report.type).toBeUndefined();
  });

  test("LCLI-372 AC2: a hand-planted double-frontmatter file is flagged as an error, not silently passed", () => {
    // Mirrors the exact scaffold-time shape `lore new` rejects at write time (new.test.ts's
    // LCLI-372 AC1 test): the real frontmatter closes, and the template's own frontmatter fence
    // lands immediately after it as literal body text, with no heading in between.
    const raw =
      "---\ntype: Reference\ntitle: Orders table\nsummary: A ref.\n---\n" +
      "---\ntype: Reference\ntitle: PLACEHOLDER\nsummary: PLACEHOLDER\ntags: []\n---\n# Orders table\n\nbody\n";
    const report = validateConceptText("docs/reference/orders-table.md", raw);
    expect(report.ok).toBe(false);
    expect(
      report.findings.some(
        (f) => f.severity === "error" && f.rule === "frontmatter" && /second frontmatter fence/.test(f.message),
      ),
    ).toBe(true);
  });

  test("a body that merely opens with a thematic-break `---` is not flagged as double frontmatter", () => {
    const raw =
      "---\ntype: Reference\ntitle: Orders\nsummary: A ref.\n---\n" +
      "---\n\nJust a horizontal rule, not a second frontmatter block.\n";
    const report = validateConceptText("docs/reference/orders.md", raw);
    expect(report.findings.some((f) => /second frontmatter fence/.test(f.message))).toBe(false);
  });
});

// ── Core engine: required body sections (tier 2) ───────────────────────────────

describe("validate (core) — required sections", () => {
  test("an ADR missing a required section is an error", () => {
    const raw = `---
type: ADR
summary: A short summary.
---

# X

## Status

## Context
`;
    const report = validateConceptText("docs/adr/x.md", raw);
    expect(report.ok).toBe(false);
    const sectionFindings = report.findings.filter((f) => f.rule === "required-section");
    expect(sectionFindings.map((f) => f.message)).toEqual([
      'ADR is missing the required "## Decision" section',
      'ADR is missing the required "## Consequences" section',
    ]);
  });

  test("section matching is case-insensitive on trimmed heading text", () => {
    const raw = `---
type: ADR
summary: A short summary.
---

# X

## status

## CONTEXT

##   Decision

## Consequences
`;
    const report = validateConceptText("docs/adr/x.md", raw);
    expect(report.findings.filter((f) => f.rule === "required-section")).toEqual([]);
  });

  test("an Arc needs an Acceptance criteria section (ADR-0007)", () => {
    const without = `---
type: Arc
summary: A short summary.
---

# S

## Goal
`;
    expect(validateConceptText("docs/arcs/s.md", without).ok).toBe(false);

    const withIt = `---
type: Arc
summary: A short summary.
---

# S

## Acceptance criteria
`;
    expect(validateConceptText("docs/arcs/s.md", withIt).findings.filter((f) => f.rule === "required-section")).toEqual(
      [],
    );
  });

  test("a DEPRECATED ALIAS carries its canonical type's required sections (LCLI-554 regression)", () => {
    // The rename shipped this broken once: requiredSectionsFor looked the document's own `type:`
    // spelling up RAW, so `type: Story` missed the map, yielded [], and every un-migrated
    // document was silently EXEMPT from the section contract while passing every other tier.
    // An alias must be neither stricter nor looser than the canonical name.
    const without = `---
type: Story
summary: A short summary.
---

# S

## Goal
`;
    const report = validateConceptText("docs/stories/s.md", without);
    expect(report.ok).toBe(false);
    expect(report.findings.filter((f) => f.rule === "required-section")).toHaveLength(1);

    const withIt = `---
type: Story
summary: A short summary.
---

# S

## Acceptance criteria
`;
    expect(
      validateConceptText("docs/stories/s.md", withIt).findings.filter((f) => f.rule === "required-section"),
    ).toEqual([]);

    // The OKF tolerance boundary is unmoved: an genuinely unknown type still imposes no
    // section shape, so the fix resolves aliases rather than tightening unknown types.
    const unknown = `---
type: Bogus
summary: A short summary.
---

# S

## Goal
`;
    expect(
      validateConceptText("docs/misc/s.md", unknown).findings.filter((f) => f.rule === "required-section"),
    ).toEqual([]);
  });

  test("Reference/Spec/Runbook/Epic impose no required sections (minimal policy)", () => {
    for (const type of ["Reference", "Spec", "Runbook", "Epic"]) {
      const raw = `---
type: ${type}
summary: A short summary.
---

# Only a title, no sections
`;
      const findings = validateConceptText("docs/x.md", raw).findings.filter((f) => f.rule === "required-section");
      expect(findings).toEqual([]);
    }
  });

  test("a `## ` inside a fenced code block is not a heading", () => {
    const raw = `---
type: ADR
summary: A short summary.
---

# X

## Status

## Context

## Decision

\`\`\`
## Consequences
\`\`\`
`;
    // The real `## Consequences` is inside a code fence, so it does not count.
    const report = validateConceptText("docs/adr/x.md", raw);
    expect(report.findings.some((f) => f.rule === "required-section" && /Consequences/.test(f.message))).toBe(true);
  });

  test("a `## ` heading nested inside a blockquote is not a top-level section", () => {
    const raw = `---
type: ADR
summary: A short summary.
---

# X

## Status

## Context

## Decision

> ## Consequences
`;
    // The only "## Consequences" is nested inside a blockquote, not a direct child of the
    // document root, so it does not satisfy the required section.
    const report = validateConceptText("docs/adr/x.md", raw);
    expect(report.findings.some((f) => f.rule === "required-section" && /Consequences/.test(f.message))).toBe(true);
  });

  test("a `## ` heading nested inside a list item is not a top-level section", () => {
    const raw = `---
type: ADR
summary: A short summary.
---

# X

## Status

## Context

## Decision

- ## Consequences
`;
    // The only "## Consequences" is nested inside a list item, not a direct child of the
    // document root, so it does not satisfy the required section.
    const report = validateConceptText("docs/adr/x.md", raw);
    expect(report.findings.some((f) => f.rule === "required-section" && /Consequences/.test(f.message))).toBe(true);
  });
});

// ── Core engine: quote-safety (cross-cutting) ──────────────────────────────────

describe("validate (core) — quote-safety", () => {
  const block = (line: string): string => `---\ntype: Reference\nsummary: A short summary.\n${line}\n---\n\n# R\n`;

  test("a YAML 1.1 boolean alias is an error", () => {
    expect(quoteSafetyFindings(block("flag: yes"))).toEqual([
      { severity: "error", rule: "quote-safety", message: expect.stringContaining("boolean to YAML 1.1") },
    ]);
    expect(quoteSafetyFindings(block("flag: OFF"))[0]?.severity).toBe("error");
  });

  test("a value starting with a YAML indicator is an error", () => {
    expect(quoteSafetyFindings(block("owner: @payments"))[0]).toMatchObject({
      severity: "error",
      rule: "quote-safety",
    });
    expect(quoteSafetyFindings(block("ref: *anchor"))[0]?.severity).toBe("error");
  });

  test("a value starting with a bare leading colon is an error (ADR-0007)", () => {
    // Distinct from the ": " mid-value colon-space check below: here the colon is the value's
    // *first* character with no trailing space (e.g. `label: :foo`), which only the
    // INDICATOR_CHARS branch catches.
    expect(quoteSafetyFindings(block("label: :foo"))[0]).toMatchObject({
      severity: "error",
      rule: "quote-safety",
    });
  });

  test("a colon-space inside an unquoted value is an error", () => {
    expect(quoteSafetyFindings(block("note: a: b"))[0]).toMatchObject({ severity: "error", rule: "quote-safety" });
  });

  test("a bare date is a warning", () => {
    expect(quoteSafetyFindings(block("due: 2026-06-21"))).toEqual([
      { severity: "warning", rule: "quote-safety", message: expect.stringContaining("date to YAML 1.1") },
    ]);
  });

  test("quoted, block-scalar, and flow values are safe", () => {
    expect(quoteSafetyFindings(block('flag: "yes"'))).toEqual([]);
    expect(quoteSafetyFindings(block("flag: 'yes'"))).toEqual([]);
    expect(quoteSafetyFindings(block("body: |"))).toEqual([]);
    expect(quoteSafetyFindings(block("body: >-"))).toEqual([]);
    expect(quoteSafetyFindings(block("list: [a, b]"))).toEqual([]);
  });

  test("a full ISO timestamp and a plain URL are not flagged", () => {
    expect(quoteSafetyFindings(block("timestamp: 2026-06-21T00:00:00Z"))).toEqual([]);
    expect(quoteSafetyFindings(block("resource: https://example.com/x"))).toEqual([]);
  });

  test("nested/indented and list lines are not analyzed", () => {
    expect(quoteSafetyFindings(`---\ntype: Story\ntasks:\n  - yes\n  - "@x"\n---\n\n# S\n`)).toEqual([]);
  });

  test("a file with no frontmatter fence yields no findings", () => {
    expect(quoteSafetyFindings("# Just a body\n")).toEqual([]);
  });
});

// ── Core engine: resource drift (AC#4) ─────────────────────────────────────────—

describe("validate (core) — resource drift", () => {
  /** A one-type profile with a `resource_base`, so `expectedResource` produces a value to compare. */
  function resourceProfile() {
    const doc = Bun.TOML.parse(
      [
        "[profile]",
        'name = "rp"',
        'okf_version = "0.1"',
        'resource_base = "https://docs.example.com/"',
        "[base.fields]",
        "type = { required = true }",
        "[[types]]",
        'name = "Reference"',
      ].join("\n"),
    ) as Record<string, unknown>;
    return compileProfile(parseProfile(doc, "rp"));
  }
  const profile = resourceProfile();
  const conceptWith = (resource: string) =>
    `---\ntype: Reference\ntitle: Orders\nsummary: The orders.\nresource: ${resource}\n---\n\n# Orders\n`;
  const resourceFindings = (path: string, raw: string, prof = profile) =>
    validateConceptText(path, raw, prof).findings.filter((f) => f.rule === "resource");

  test("a `resource` matching its path + resource_base yields no finding", () => {
    const raw = conceptWith("https://docs.example.com/docs/reference/orders.md");
    expect(resourceFindings("docs/reference/orders.md", raw)).toEqual([]);
  });

  test("a stale `resource` (path no longer matches) warns it drifted, but never fails the file", () => {
    const raw = conceptWith("https://docs.example.com/docs/reference/OLD-NAME.md");
    const report = validateConceptText("docs/reference/orders.md", raw, profile);
    const findings = report.findings.filter((f) => f.rule === "resource");
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({ severity: "warning", rule: "resource" });
    expect(findings[0]?.message).toContain("https://docs.example.com/docs/reference/orders.md");
    expect(report.ok).toBe(true); // advisory tier — a warning, not an error
  });

  test("a `resource` encoded the old way (literal `( ) ! ' *`) is not flagged after the encoder tightened", () => {
    // Before LORE-28, resourceFor used bare `encodeURIComponent`, which leaves `( ) ! ' *` raw; the
    // shared encoder now percent-escapes them. A resource stamped pre-upgrade is byte-different from
    // the freshly-encoded `expected` but an equivalent URL — drift must be judged decode-tolerantly,
    // or every such doc would falsely warn (and fail `lore validate --strict`) on upgrade.
    const raw = conceptWith("https://docs.example.com/docs/reference/orders(v2)!.md");
    expect(resourceFindings("docs/reference/orders(v2)!.md", raw)).toEqual([]);
  });

  test("without a resource_base (default profile) an authored `resource` is never judged", () => {
    const raw = conceptWith("https://anywhere.example/whatever.md");
    expect(resourceFindings("docs/reference/orders.md", raw, defaultProfile())).toEqual([]);
  });

  test("an index file's `resource` is not drift-checked (lore stamps none there)", () => {
    const raw = conceptWith("https://docs.example.com/docs/STALE.md");
    expect(resourceFindings("docs/index.md", raw)).toEqual([]);
  });

  test("a stale `resource` carrying an embedded newline/ANSI escape yields a single-line, control-byte-free message (LORE-161)", () => {
    // A YAML double-quoted scalar can smuggle a real newline (`\n`) and ESC-led ANSI sequence
    // (`\x1b[...`) without breaking the frontmatter's own line structure — an author-controlled
    // `resource` is not trustworthy input for a `Finding.message`, which the type documents as
    // "a single-line, actionable description".
    const raw = conceptWith('"https://docs.example.com/docs/reference/orders.md\\nEvil\\x1b[31m: injected\\x1b[0m"');
    const findings = resourceFindings("docs/reference/orders.md", raw);
    expect(findings).toHaveLength(1);
    const message = findings[0]?.message ?? "";
    // The offending bytes are gone...
    expect(message).not.toContain("\n");
    expect(message).not.toContain("\x1b");
    // biome-ignore lint/suspicious/noControlCharactersInRegex: asserting control bytes are absent.
    expect(message).not.toMatch(/[\x00-\x1f\x7f-\x9f]/);
    // ...but the finding is still legible and identifies the stale resource.
    expect(message).toContain("https://docs.example.com/docs/reference/orders.md");
    expect(message).toContain("is stale");
  });
});

// ── Core engine: aggregation + --type filter ───────────────────────────────────

describe("validate (core) — aggregation", () => {
  test("validateFiles tallies errors, warnings, and skips across files", () => {
    const report = validateFiles([
      { path: "docs/adr/ok.md", raw: CLEAN_ADR },
      { path: "docs/adr/bad.md", raw: "---\ntype: ADR\n---\n\n# X\n" }, // missing 4 sections + summary warning
      { path: "docs/index.md", raw: "# no frontmatter\n" }, // skipped
    ]);
    expect(report.files).toHaveLength(3);
    expect(report.errorCount).toBe(4); // four missing ADR sections
    expect(report.warningCount).toBe(1); // missing summary on bad.md
    expect(report.skippedCount).toBe(1);
  });

  test("--type narrows the report to one type and drops non-matching/skipped files", () => {
    const report = validateFiles(
      [
        { path: "docs/adr/a.md", raw: CLEAN_ADR },
        { path: "docs/reference/r.md", raw: "---\ntype: Reference\nsummary: A short summary.\n---\n\n# R\n" },
        { path: "docs/index.md", raw: "# no frontmatter\n" },
      ],
      "adr",
    );
    expect(report.files.map((f) => f.path)).toEqual(["docs/adr/a.md"]);
  });
});

// ── Required-sections × templates: the LORE-18 ⇄ LORE-19 invariant ──────────────

describe("validate — required sections never reject built-in templates", () => {
  test("every known type's required sections appear in its built-in template", () => {
    for (const type of KNOWN_TYPES) {
      const template = builtinTemplateFor(type);
      for (const section of requiredSectionsFor(type)) {
        expect(template).toContain(`## ${section}`);
      }
    }
  });

  test("requiredSectionsFor returns nothing for an unknown (producer-extension) type", () => {
    expect(requiredSectionsFor("Glossary")).toEqual([]);
  });
});

// ── Command layer: rendering (plain + pretty) ──────────────────────────────────

describe("validate (command) — rendering", () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "lore-validate-render-"));
    mkdirSync(join(root, "docs/adr"), { recursive: true });
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  /** Run `validate` in the given mode and return the captured stdout text + exit code. */
  function render(args: string[], output: OutputContext): { code: number; text: string } {
    const stdout = capture();
    const code = runValidate({ root, output, args, stdout });
    return { code, text: stdout.text() };
  }

  test("plain mode prints one line per finding plus an ok line and a summary", () => {
    writeFileSync(join(root, "docs/index.md"), '---\ntype: Reference\nokf_version: "0.2"\n---\n# Docs\n');
    writeFileSync(join(root, "docs/adr/ok.md"), CLEAN_ADR);
    writeFileSync(join(root, "docs/adr/bad.md"), "---\ntype: ADR\nsummary: A short summary.\n---\n\n# X\n");
    const { code, text } = render(["docs/adr"], { mode: "plain", color: false });
    expect(code).toBe(EXIT_CODES.validation);
    expect(text).toContain("ok docs/adr/ok.md");
    expect(text).toContain('error docs/adr/bad.md [required-section]: ADR is missing the required "## Status" section');
    expect(text).toMatch(/2 files, 4 errors, 0 warnings, 0 skipped/);
    expect(text).not.toContain("\x1b["); // no ANSI in plain mode
  });

  test("a skipped non-concept renders a `skip` line", () => {
    writeFileSync(join(root, "docs/adr/note.md"), "# Just a note, no frontmatter\n");
    const { text } = render(["docs/adr/note.md"], { mode: "plain", color: false });
    expect(text).toContain("skip docs/adr/note.md (not a concept)");
  });

  test("pretty mode with color paints the severity token", () => {
    writeFileSync(join(root, "docs/adr/bad.md"), "---\ntype: ADR\nsummary: A short summary.\n---\n\n# X\n");
    const { text } = render(["docs/adr/bad.md"], { mode: "pretty", color: true });
    expect(text).toContain("\x1b[31m"); // red error token
  });

  test("a `resource` finding carrying an embedded newline/ANSI escape stays one line in plain-mode text output (LORE-161)", () => {
    // A `resource_base`-bearing profile so `resourceDriftFindings` actually judges the value.
    mkdirSync(join(root, ".opum/context"), { recursive: true });
    writeFileSync(
      join(root, ".opum/context/profile.toml"),
      [
        "[profile]",
        'name = "rp"',
        'okf_version = "0.1"',
        'resource_base = "https://docs.example.com/"',
        "[base.fields]",
        "type = { required = true }",
        "title = {}",
        "summary = {}",
        "[[types]]",
        'name = "Reference"',
      ].join("\n"),
    );
    // Same YAML double-quoted-scalar trick as the core test: `\n` and `\x1b[...` decode to a real
    // newline and ANSI escape in the parsed `resource` string, though the frontmatter itself is
    // still one line on disk.
    writeFileSync(
      join(root, "docs/adr/orders.md"),
      '---\ntype: Reference\ntitle: Orders\nsummary: The orders.\nresource: "https://docs.example.com/docs/adr/orders.md\\nEvil\\x1b[31m: injected\\x1b[0m"\n---\n\n# Orders\n',
    );
    const { text } = render([], { mode: "plain", color: false });
    const lines = text.split("\n").filter((line) => line.length > 0);
    // One line per file's finding (the resource-drift warning) plus one summary line — an embedded
    // newline in the finding's message would inflate this count and split the finding mid-line.
    expect(lines).toHaveLength(2);
    const findingLine = lines[0] ?? "";
    expect(findingLine).toMatch(/^warning docs\/adr\/orders\.md \[resource\]: resource ".*" is stale/);
    expect(findingLine).not.toContain("\x1b["); // no ANSI smuggled through in plain mode
    // biome-ignore lint/suspicious/noControlCharactersInRegex: asserting control bytes are absent.
    expect(findingLine).not.toMatch(/[\x00-\x1f\x7f-\x9f]/);
  });
});

// ── Command layer: discovery, exit codes, AC#2 ─────────────────────────────────

describe("validate (command)", () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "lore-validate-"));
    runInit({ root, args: ["--allow-no-git"], output: JSON_CTX, stdout: capture(), clock: FIXED_CLOCK });
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  /** Run `validate` in JSON mode; return the exit code and the parsed `validate.report` payload. */
  function validateCmd(args: string[]): { code: number; report: ValidateReport } {
    const stdout = capture();
    const code = runValidate({ root, output: JSON_CTX, args, stdout } satisfies ValidateOptions);
    const envelope = JSON.parse(stdout.text()) as { kind: string; data: ValidateReport };
    expect(envelope.kind).toBe("validate.report");
    return { code, report: envelope.data };
  }

  test("a freshly initialized + scaffolded bundle validates clean (exit 0)", () => {
    runNew({ root, output: JSON_CTX, args: ["adr", "Use soft deletes"], clock: FIXED_CLOCK, stdout: capture() });
    const { code, report } = validateCmd([]);
    expect(code).toBe(0);
    expect(report.errorCount).toBe(0);
  });

  test("malformed OKF 0.2 sources return exit 6 and name the file and key", () => {
    mkdirSync(join(root, "docs/reference"), { recursive: true });
    writeFileSync(
      join(root, "docs/reference/bad-source.md"),
      "---\ntype: Reference\nsummary: Bad source.\nsources:\n  - title: Missing resource\n---\n# Bad source\n",
    );
    const { code, report } = validateCmd(["docs/reference/bad-source.md"]);
    expect(code).toBe(EXIT_CODES.validation);
    expect(report.errorCount).toBe(1);
    expect(report.files[0]?.path).toBe("docs/reference/bad-source.md");
    expect(report.files[0]?.findings[0]?.message).toContain("sources");
    expect(report.files[0]?.findings[0]?.message).toContain("resource");
  });

  test("malformed OKF 0.2 verification actors return exit 6", () => {
    mkdirSync(join(root, "docs/reference"), { recursive: true });
    writeFileSync(
      join(root, "docs/reference/bad-verifier.md"),
      "---\ntype: Reference\nsummary: Bad verifier.\nverified: { by: alice, at: 2026-06-25T09:00:00Z }\n---\n# Bad verifier\n",
    );
    const { code, report } = validateCmd(["docs/reference/bad-verifier.md"]);
    expect(code).toBe(EXIT_CODES.validation);
    expect(report.errorCount).toBe(1);
    expect(report.files[0]?.findings[0]?.message).toContain("verification evidence");
    expect(report.files[0]?.findings[0]?.message).toContain("human:<id>");
  });

  test("an Attested Computation missing runtime returns exit 6 and names the field", () => {
    mkdirSync(join(root, "docs/attested-computation"), { recursive: true });
    writeFileSync(
      join(root, "docs/attested-computation/missing-runtime.md"),
      "---\ntype: Attested Computation\nsummary: Missing runtime.\n---\n# Computation\n",
    );
    const { code, report } = validateCmd(["docs/attested-computation/missing-runtime.md"]);
    expect(code).toBe(EXIT_CODES.validation);
    expect(report.errorCount).toBe(1);
    expect(report.files[0]?.findings[0]?.message).toContain("runtime");
  });

  test("a fresh `lore new` of every known type validates clean (LORE-18 × LORE-19)", () => {
    for (const type of KNOWN_TYPES) {
      runNew({ root, output: JSON_CTX, args: [type, `A ${type} title`], clock: FIXED_CLOCK, stdout: capture() });
    }
    const { code, report } = validateCmd([]);
    expect(report.errorCount).toBe(0);
    expect(code).toBe(0);
  });

  test("an error-tier file makes the run exit 6 with the report on stdout", () => {
    mkdirSync(join(root, "docs/adr"), { recursive: true });
    writeFileSync(join(root, "docs/adr/bad.md"), "---\ntype: ADR\nsummary: A short summary.\n---\n\n# X\n");
    const { code, report } = validateCmd([]);
    expect(code).toBe(EXIT_CODES.validation); // 6
    expect(report.errorCount).toBeGreaterThan(0);
  });

  test("AC#2: an explicit path validates only that file (staged-only pre-commit)", () => {
    mkdirSync(join(root, "docs/adr"), { recursive: true });
    writeFileSync(join(root, "docs/adr/bad.md"), "---\ntype: ADR\nsummary: A short summary.\n---\n\n# X\n");
    runNew({ root, output: JSON_CTX, args: ["reference", "Good doc"], clock: FIXED_CLOCK, stdout: capture() });

    // Validate only the good file: the bad one is out of scope, so the run is clean.
    const good = validateCmd(["docs/reference/good-doc.md"]);
    expect(good.report.files.map((f) => f.path)).toEqual(["docs/reference/good-doc.md"]);
    expect(good.code).toBe(0);

    // Validate only the bad file: exit 6.
    const bad = validateCmd(["docs/adr/bad.md"]);
    expect(bad.report.files.map((f) => f.path)).toEqual(["docs/adr/bad.md"]);
    expect(bad.code).toBe(EXIT_CODES.validation);
  });

  test("--strict turns a warnings-only run into exit 6", () => {
    mkdirSync(join(root, "docs/reference"), { recursive: true });
    // No summary → a warning, but no error.
    writeFileSync(join(root, "docs/reference/r.md"), "---\ntype: Reference\n---\n\n# R\n");
    expect(validateCmd(["docs/reference/r.md"]).code).toBe(0);
    const strict = validateCmd(["docs/reference/r.md", "--strict"]);
    expect(strict.report.warningCount).toBeGreaterThan(0);
    expect(strict.code).toBe(EXIT_CODES.validation);
  });

  test("LCLI-538: `profile.strict_types` fails an unknown type at exit 6 with no `--strict` passed", () => {
    writeFileSync(
      join(root, ".opum/context/profile.toml"),
      [
        "[profile]",
        'name = "demo"',
        'okf_version = "0.1"',
        "strict_types = true",
        "[base.fields]",
        "type = { required = true }",
        "title = {}",
        "summary = {}",
        "[[types]]",
        'name = "ADR"',
      ].join("\n"),
    );
    mkdirSync(join(root, "docs/glossary"), { recursive: true });
    writeFileSync(
      join(root, "docs/glossary/term.md"),
      "---\ntype: Glossary\ntitle: Term\nsummary: A term.\n---\n\n# Term\n",
    );
    const { code, report } = validateCmd(["docs/glossary/term.md"]);
    expect(code).toBe(EXIT_CODES.validation);
    expect(report.errorCount).toBeGreaterThan(0);
    expect(report.files[0]?.findings).toContainEqual(
      expect.objectContaining({ severity: "error", rule: "unknown-type" }),
    );
  });

  test("--type limits a directory run to one type", () => {
    runNew({ root, output: JSON_CTX, args: ["adr", "An adr"], clock: FIXED_CLOCK, stdout: capture() });
    runNew({ root, output: JSON_CTX, args: ["reference", "A ref"], clock: FIXED_CLOCK, stdout: capture() });
    const { report } = validateCmd(["--type", "adr"]);
    expect(report.files.every((f) => f.type === "ADR")).toBe(true);
    expect(report.files.length).toBeGreaterThan(0);
  });

  test("a non-existent path is a not_found error", () => {
    try {
      runValidate({ root, output: JSON_CTX, args: ["docs/nope.md"], stdout: capture() });
      throw new Error("expected a LoreError");
    } catch (err) {
      expect(err).toBeInstanceOf(LoreError);
      expect((err as LoreError).type).toBe("not_found");
    }
  });

  test("an unknown flag is a usage error", () => {
    try {
      runValidate({ root, output: JSON_CTX, args: ["--bogus"], stdout: capture() });
      throw new Error("expected a LoreError");
    } catch (err) {
      expect((err as LoreError).type).toBe("usage");
    }
  });

  test("the `--type=ADR` inline form is accepted", () => {
    runNew({ root, output: JSON_CTX, args: ["adr", "An adr"], clock: FIXED_CLOCK, stdout: capture() });
    const { report } = validateCmd(["--type=ADR"]);
    expect(report.files.every((f) => f.type === "ADR")).toBe(true);
  });

  test("`--type` with no value is a usage error", () => {
    for (const args of [["--type"], ["--type="], ["-x"]]) {
      try {
        runValidate({ root, output: JSON_CTX, args, stdout: capture() });
        throw new Error(`expected a LoreError for ${JSON.stringify(args)}`);
      } catch (err) {
        expect(err).toBeInstanceOf(LoreError);
        expect((err as LoreError).type).toBe("usage");
      }
    }
  });

  test("--strict=<value> (an inline value on a boolean flag) is a usage error (LORE-228)", () => {
    try {
      runValidate({ root, output: JSON_CTX, args: ["--strict=false"], stdout: capture() });
      throw new Error("expected a LoreError");
    } catch (err) {
      expect(err).toBeInstanceOf(LoreError);
      expect((err as LoreError).type).toBe("usage");
      expect((err as LoreError).message).toContain("--strict takes no value");
    }
  });

  test("repeated `--strict` (LORE-237) is a usage error", () => {
    try {
      runValidate({ root, output: JSON_CTX, args: ["--strict", "--strict"], stdout: capture() });
      throw new Error("expected a LoreError");
    } catch (err) {
      expect(err).toBeInstanceOf(LoreError);
      expect((err as LoreError).type).toBe("usage");
      expect((err as LoreError).message).toContain("--strict given more than once");
    }
  });

  test("repeated `--type` (LORE-237) is a usage error, not last-value-wins", () => {
    try {
      runValidate({ root, output: JSON_CTX, args: ["--type", "ADR", "--type", "Story"], stdout: capture() });
      throw new Error("expected a LoreError");
    } catch (err) {
      expect(err).toBeInstanceOf(LoreError);
      expect((err as LoreError).type).toBe("usage");
      expect((err as LoreError).message).toContain("--type given more than once");
    }
  });

  test("a single `--strict` and a single `--type ADR` are still accepted (LORE-237)", () => {
    mkdirSync(join(root, "docs/adr"), { recursive: true });
    writeFileSync(join(root, "docs/adr/x.md"), CLEAN_ADR);
    expect(validateCmd(["--strict"]).code).toBe(0);
    const { report } = validateCmd(["--type", "ADR"]);
    expect(report.files.every((f) => f.type === "ADR")).toBe(true);
  });

  test("`--` ends option parsing so a dash-leading path is a positional", () => {
    // After `--`, `--strict` would be a path; it does not exist, so discovery fails not_found
    // (proving it was treated as a path, not the flag).
    try {
      runValidate({ root, output: JSON_CTX, args: ["--", "--strict"], stdout: capture() });
      throw new Error("expected a LoreError");
    } catch (err) {
      expect((err as LoreError).type).toBe("not_found");
    }
  });
});

// ── LORE-144: reserved root index vs. a custom profile ─────────────────────────

describe("validate (command) — LORE-144 reserved root index under a custom profile", () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "lore-validate-lore144-"));
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  /**
   * A custom `.opum/context/profile.toml` that redefines `Reference` with an `owner` field required —
   * the scaffolded root index (whose frontmatter carries only lore's own fixed fields) never sets
   * it, so this is the AC's "active profile adds a required field to Reference".
   */
  const CUSTOM_PROFILE_TOML = [
    "[profile]",
    'name = "custom"',
    'okf_version = "0.1"',
    "",
    "[base.fields]",
    "type = { required = true }",
    "",
    "[[types]]",
    'name = "Reference"',
    "fields = { owner = { required = true } }",
  ].join("\n");

  test("AC#1: `lore init` then `lore validate` succeeds under a profile requiring an extra Reference field", () => {
    // The custom profile is already active (as it would be for a real project) *before* `lore
    // init` scaffolds the root index — mirroring `runInit`'s own `loadProfile({ root })` read.
    mkdirSync(join(root, ".opum/context"), { recursive: true });
    writeFileSync(join(root, ".opum/context", "profile.toml"), CUSTOM_PROFILE_TOML);

    runInit({ root, args: ["--allow-no-git"], output: JSON_CTX, stdout: capture(), clock: FIXED_CLOCK });

    const stdout = capture();
    const code = runValidate({ root, output: JSON_CTX, args: [], stdout } satisfies ValidateOptions);
    const envelope = JSON.parse(stdout.text()) as { kind: string; data: ValidateReport };

    expect(code).toBe(0);
    expect(envelope.data.errorCount).toBe(0);
    const indexReport = envelope.data.files.find((f) => f.path === "docs/index.md");
    expect(indexReport).toBeDefined();
    expect(indexReport?.skipped).toBe(false);
    expect(indexReport?.ok).toBe(true);
    expect(indexReport?.findings.some((f) => /owner/.test(f.message))).toBe(false);
  });

  test("AC#2 (core): the scaffolded root index validates clean against defaultProfile() even when handed the custom profile", () => {
    const custom = compileProfile(parseProfile(Bun.TOML.parse(CUSTOM_PROFILE_TOML) as Record<string, unknown>, "rp"));
    const rootIndexRaw =
      "---\n" +
      "type: Reference\n" +
      "title: Documentation\n" +
      "summary: Root index of this OKF documentation bundle, created by `lore init`.\n" +
      `timestamp: ${FIXED_CLOCK().toISOString()}\n` +
      'okf_version: "0.1"\n' +
      "---\n\n# Documentation\n";

    const report = validateConceptText("docs/index.md", rootIndexRaw, custom);
    expect(report.skipped).toBe(false);
    expect(report.ok).toBe(true);
    expect(report.findings.filter((f) => f.severity === "error")).toEqual([]);
  });

  test("the same custom profile still enforces `owner` on an ordinary Reference concept (the exemption is root-index-only)", () => {
    const custom = compileProfile(parseProfile(Bun.TOML.parse(CUSTOM_PROFILE_TOML) as Record<string, unknown>, "rp"));
    const raw = "---\ntype: Reference\ntitle: Orders\nsummary: The orders.\n---\n\n# Orders\n";
    const report = validateConceptText("docs/reference/orders.md", raw, custom);
    expect(report.ok).toBe(false);
    expect(report.findings.some((f) => f.severity === "error" && /owner/.test(f.message))).toBe(true);
  });
});

// ── Review hardening (LORE-19 /code-review max) ────────────────────────────────

describe("validate — --type never silently drops a broken file", () => {
  // The dominant review finding: `--type` filtered on report.type, but error/unparseable files
  // have no confirmed type and were dropped — turning a per-type gate green over malformed concepts.
  const brokenOfEveryShape: Array<[string, string]> = [
    ["a schema-invalid known type", "---\ntype: ADR\ntags: not-a-list\n---\n\n# X\n"],
    ["unparseable YAML", "---\ntype: [unclosed\n---\n\n# X\n"],
    ["a missing type", "---\ntitle: no type here\n---\n\n# X\n"],
  ];
  for (const [label, raw] of brokenOfEveryShape) {
    test(`--type ADR keeps and counts ${label}`, () => {
      const report = validateFiles([{ path: "docs/adr/broken.md", raw }], "ADR");
      expect(report.files).toHaveLength(1);
      expect(report.errorCount).toBeGreaterThan(0);
    });
  }

  test("--type still drops a clean concept of another type", () => {
    const report = validateFiles(
      [
        { path: "docs/reference/r.md", raw: "---\ntype: Reference\nsummary: A short summary.\n---\n\n# R\n" },
        { path: "docs/adr/a.md", raw: CLEAN_ADR },
      ],
      "ADR",
    );
    expect(report.files.map((f) => f.path)).toEqual(["docs/adr/a.md"]);
  });
});

describe("validate — quote-safety ignores trailing YAML comments", () => {
  const block = (line: string): string => `---\ntype: Reference\nsummary: A short summary.\n${line}\n---\n\n# R\n`;

  test("a colon-space inside a trailing comment is not a false error", () => {
    expect(quoteSafetyFindings(block("owner: alice # see: the notes"))).toEqual([]);
    expect(quoteSafetyFindings(block("title: Release # v1: shipped"))).toEqual([]);
  });

  test("a real hazard before a trailing comment is still flagged", () => {
    const findings = quoteSafetyFindings(block("flag: yes # a note"));
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({ severity: "error", rule: "quote-safety" });
  });

  test("a comment-only value (YAML null) yields nothing", () => {
    expect(quoteSafetyFindings(block("note: # just a comment"))).toEqual([]);
  });

  test("a `#` with no leading space (a URL fragment) is part of the value, not a comment", () => {
    expect(quoteSafetyFindings(block("ref: docs/x.md#anchor"))).toEqual([]);
  });
});

describe("validate — error files surface quote-safety in the same pass", () => {
  test("a missing-type file still reports its YAML-1.1 hazard alongside the frontmatter error", () => {
    const raw = "---\ntitle: no type\nflag: yes\n---\n\n# X\n";
    const findings = validateConceptText("docs/x.md", raw).findings;
    expect(findings.some((f) => f.rule === "frontmatter" && f.severity === "error")).toBe(true);
    expect(findings.some((f) => f.rule === "quote-safety" && f.severity === "error")).toBe(true);
  });
});

describe("validate (command) — discovery hardening", () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "lore-validate-disc-"));
    mkdirSync(join(root, "docs"), { recursive: true });
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  test("the same physical file named twice is validated once (realpath de-dup)", () => {
    writeFileSync(join(root, "docs/r.md"), "---\ntype: Reference\nsummary: A short summary.\n---\n\n# R\n");
    const stdout = capture();
    runValidate({ root, output: JSON_CTX, args: ["docs/r.md", "docs/r.md"], stdout });
    const report = (JSON.parse(stdout.text()) as { data: ValidateReport }).data;
    expect(report.files).toHaveLength(1);
  });

  // POSIX-only, matching this codebase's existing symlink tests' own skip guard (e.g. init.test.ts).
  test.skipIf(process.platform === "win32")(
    "a real file and a symlink alias to it are validated once (realpath de-dup folds through canonicalIdentity)",
    () => {
      writeFileSync(join(root, "docs/real.md"), "---\ntype: Reference\nsummary: A short summary.\n---\n\n# R\n");
      symlinkSync(join(root, "docs/real.md"), join(root, "docs/link.md"));
      const stdout = capture();
      // Two distinct paths named explicitly — resolve() alone would NOT collapse these; only
      // canonicalIdentity's realpath fold (discover.ts:56) does, so this kills the mutant where
      // canonicalIdentity is degraded to return its input unchanged.
      runValidate({ root, output: JSON_CTX, args: ["docs/real.md", "docs/link.md"], stdout });
      const report = (JSON.parse(stdout.text()) as { data: ValidateReport }).data;
      expect(report.files).toHaveLength(1);
    },
  );

  test("a `.md` concept skipped behind a symlink is surfaced on stderr, not silently dropped", () => {
    writeFileSync(join(root, "docs/real.md"), "---\ntype: Reference\nsummary: A short summary.\n---\n\n# R\n");
    symlinkSync(join(root, "docs/real.md"), join(root, "docs/link.md"));
    const stdout = capture();
    const stderr = capture();
    runValidate({ root, output: { mode: "plain", color: false }, args: ["docs"], stdout, stderr });
    expect(stderr.text()).toContain("symlink");
    expect(stderr.text()).toContain("link.md");
  });

  test("a reserved-stem non-concept (index.md/log.md) is counted in `skippedCount`, with no stderr advisory (LORE-258 harmonization)", () => {
    // Unlike link/sync/tasks (which route their non-concept skip through loadBundle's own
    // advisories collector — the source of LORE-258's spurious per-file warning), `validate` never
    // calls loadBundle at all: it already counts every skip silently through `skippedCount` and
    // never prints an individual "no frontmatter mapping" line, reserved stem or not. This pins
    // that pre-existing behavior stays the reconciliation target: silent, counted, never a stderr
    // advisory — for the exact reserved files (log.md, a child index.md) the other commands were
    // harmonized towards.
    writeFileSync(join(root, "docs/real.md"), "---\ntype: Reference\nsummary: A short summary.\n---\n\n# R\n");
    mkdirSync(join(root, "docs/adr"), { recursive: true });
    writeFileSync(join(root, "docs/adr/index.md"), "# Generated hub, no frontmatter\n");
    writeFileSync(join(root, "docs/log.md"), "# Generated changelog, no frontmatter\n");
    const stdout = capture();
    const stderr = capture();
    const code = runValidate({ root, output: JSON_CTX, args: [], stdout, stderr });
    const report = (JSON.parse(stdout.text()) as { data: ValidateReport }).data;
    expect(code).toBe(EXIT_OK);
    expect(report.skippedCount).toBe(2);
    expect(stderr.text()).toBe("");
  });
});
