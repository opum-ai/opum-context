import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { buildGraph } from "../src/core/bundle";
import { parseConcept, serializeConcept } from "../src/core/concept";
import { isAbsent, listOf } from "../src/core/okf-fields";
import { okfInstant } from "../src/core/okf-time";
import { compileProfile, defaultProfile, type Profile, parseProfile, profileForBundle } from "../src/core/profile";
import { LORE_TASK_ROLLUP_KIND, schemaForVersion, validateFrontmatter } from "../src/core/schema";
import { validateConceptText } from "../src/core/validate";
import { LoreError, WarningCollector } from "../src/errors";

const V3 = { okfVersion: "0.3", source: "declared" } as const;
const V2 = { okfVersion: "0.2", source: "declared" } as const;
const PATH = "docs/a.md";
const TS = "2026-06-30T10:00:00Z";

interface JsonSchemaNode {
  type?: string;
  pattern?: string;
  anyOf?: JsonSchemaNode[];
  required?: string[];
  properties?: Record<string, JsonSchemaNode>;
}

function warningsFor(
  fm: Record<string, unknown>,
  profile = profileForBundle(defaultProfile(), V3),
  path = PATH,
): string[] {
  const warnings = new WarningCollector();
  validateFrontmatter(fm, { warnings, path, profile, bundleState: V3 });
  return [...warnings.list()];
}

type Outcome =
  | { readonly ok: true; readonly type: string; readonly warnings: string[] }
  | { readonly ok: false; readonly error: string };

function validateFor(fm: Record<string, unknown>, version: "0.2" | "0.3" = "0.3", profile?: Profile): Outcome {
  const state = version === "0.3" ? V3 : V2;
  const active = profile ?? profileForBundle(defaultProfile(), state);
  const warnings = new WarningCollector();
  try {
    const type = validateFrontmatter(fm, { warnings, path: PATH, profile: active, bundleState: state });
    return { ok: true, type, warnings: [...warnings.list()] };
  } catch (err) {
    if (!(err instanceof LoreError)) throw err;
    return { ok: false, error: err.message };
  }
}

function customProfile(doc: Record<string, unknown>): Profile {
  return compileProfile(parseProfile(doc, "test-profile"));
}

function nestedSchemaKeywords(value: unknown, path = "root", found: string[] = []): string[] {
  if (Array.isArray(value)) {
    for (const [index, item] of value.entries()) {
      nestedSchemaKeywords(item, `${path}[${index}]`, found);
    }
  } else if (value !== null && typeof value === "object") {
    for (const [key, member] of Object.entries(value as Record<string, unknown>)) {
      if (key === "$schema" && path !== "root") {
        found.push(`${path}.${key}`);
      } else {
        nestedSchemaKeywords(member, `${path}.${key}`, found);
      }
    }
  }
  return found;
}

describe("OKF 0.3 field shapes", () => {
  test("team: and other schemes are accepted", () => {
    for (const by of ["team:docs", "human:alice", "process:nightly", "lore/1.0.0", "a/b/c", "human:Jane Doe"]) {
      expect(warningsFor({ type: "Reference", description: "d", generated: { by, at: TS } })).toEqual([]);
    }
    expect(warningsFor({ type: "Reference", description: "d", generated: { by: " team:docs " } })).toEqual([]);
    expect(warningsFor({ type: "Reference", description: "d", generated: { by: "nobody" } })).toEqual([
      "`generated.by` in docs/a.md is malformed: must be producer/version or <scheme>:<id>; the value is kept as written",
    ]);
    expect(
      warningsFor({
        type: "Reference",
        description: "d",
        sources: [{ resource: "/a.md" }, { resource: "/b.md", author: "nobody" }],
      }),
    ).toEqual([
      "`sources[1].author` in docs/a.md is malformed: must be producer/version or <scheme>:<id>; the value is kept as written",
    ]);
  });

  test("both timestamp forms are accepted", () => {
    expect(
      warningsFor({
        type: "Reference",
        description: "d",
        generated: { by: "lore/1.0.0", at: "2026-12-30" },
        stale_after: "2026-12-30T10:00:00Z",
      }),
    ).toEqual([]);
    expect(
      warningsFor({
        type: "Reference",
        description: "d",
        sources: { resource: "/a.md" },
      }),
    ).toEqual([]);
    expect(
      warningsFor({
        type: "Reference",
        description: "d",
        sources: [{ resource: "/a.md", last_modified: "2026-12-30T10:00:00Z" }],
        generated: { by: "lore/1.0.0", at: "2026-06-30t10:00:00z" },
      }),
    ).toEqual([]);
    expect(
      warningsFor({
        type: "Reference",
        description: "d",
        generated: { by: "lore/1.0.0", at: "2026-06-30t14:00:00.5z" },
      }),
    ).toEqual([]);
    for (const at of ["2026-06-30T14:00Z", "tomorrow"]) {
      expect(warningsFor({ type: "Reference", description: "d", generated: { by: "lore/1.0.0", at } })).toEqual([
        "`generated.at` in docs/a.md is malformed: must be a YYYY-MM-DD date or an RFC 3339 timestamp; the value is kept as written",
      ]);
    }
    expect(
      warningsFor({ type: "Reference", description: "d", generated: { by: "lore/1.0.0", at: "2026-12-31T23:59:60Z" } }),
    ).toEqual([
      "`generated.at` in docs/a.md is malformed: must be a YYYY-MM-DD date or an RFC 3339 timestamp; the value is kept as written",
    ]);
  });

  test("null, empty string and empty list are absent", () => {
    expect(isAbsent(undefined)).toBe(true);
    expect(isAbsent(null)).toBe(true);
    expect(isAbsent("")).toBe(true);
    expect(isAbsent([])).toBe(true);
    expect(isAbsent(" ")).toBe(false);
    for (const status of [null, "", []]) {
      expect(warningsFor({ type: "Reference", description: "d", status })).toEqual([]);
    }
  });

  test("scalar tags is one tag", () => {
    expect(warningsFor({ type: "Reference", description: "d", tags: "a, b" })).toEqual([
      "`tags` in docs/a.md is one value; write a list",
    ]);
    expect(listOf("a, b")).toEqual(["a, b"]);
    const titleWarnings = warningsFor({ type: "Reference", description: "d", title: 2026 });
    expect(titleWarnings).toHaveLength(1);
    expect(titleWarnings[0]).toContain("`title` in docs/a.md is malformed:");
    expect(titleWarnings[0]).toContain("; the value is kept as written");
  });

  test("parameter without required is valid", () => {
    expect(
      warningsFor({
        type: "Attested Computation",
        description: "d",
        runtime: "bigquery",
        parameters: [{ name: "year", type: "integer" }],
      }),
    ).toEqual([]);
    expect(warningsFor({ type: "Attested Computation", description: "d" })).toEqual([
      "`runtime` in docs/a.md is missing; this computation cannot be shown as attested",
    ]);
    expect(
      warningsFor({
        type: "Attested Computation",
        description: "d",
        runtime: "bigquery",
        parameters: [{ name: "year" }],
      }),
    ).toEqual(["`parameters[0]` in docs/a.md is ignored: type is missing"]);
    expect(warningsFor({ type: "Reference", description: "d", sources: ["just text"] })).toEqual([
      "`sources[0]` in docs/a.md is ignored: resource is missing",
    ]);
  });

  test("unknown status warns and is kept", () => {
    expect(warningsFor({ type: "Reference", description: "d", status: "archived" })).toEqual([
      'unknown `status` "archived" in docs/a.md; kept as written, expected draft, stable or deprecated',
    ]);
    expect(warningsFor({ type: "Reference", description: "d", superseded_by: "docs/b.md" })).toEqual([
      "`superseded_by` in docs/a.md has a meaning only with `status: deprecated`",
    ]);
    expect(
      warningsFor({ type: "Reference", description: "d", status: "deprecated", superseded_by: "docs/b.md" }),
    ).toEqual([]);
    expect(
      warningsFor({
        type: "Reference",
        description: "d",
        status: "deprecated",
        superseded_by: ["docs/a.md", "docs/b.md"],
      }),
    ).toEqual(["`superseded_by` in docs/a.md must be one path"]);
    expect(warningsFor({ type: "Reference", description: "d", lore_task_status: "maybe" })).toEqual([
      'invalid Lore task rollup in docs/a.md: (root): Invalid option: expected one of "todo"|"in-progress"|"done"',
    ]);
  });

  test("a bad verified event warns and the good one stays", () => {
    expect(
      warningsFor({
        type: "Reference",
        description: "d",
        verified: [{ by: "human:alice", at: TS }, { by: "x/1" }],
      }),
    ).toEqual(["`verified[1]` in docs/a.md is ignored: at is missing"]);
    expect(warningsFor({ type: "Reference", description: "d", verified: { by: "human:alice", at: TS } })).toEqual([]);
    expect(
      warningsFor({
        type: "Reference",
        description: "d",
        verified: [{ by: "nobody", at: TS }],
      }),
    ).toEqual([
      "`verified[0].by` in docs/a.md is malformed: must be producer/version or <scheme>:<id>; the value is kept as written",
    ]);
  });

  test("a verified event with a malformed timestamp warns and stays in the frontmatter", () => {
    const fm = {
      type: "Reference",
      description: "d",
      verified: [{ by: "x/1", at: "tomorrow" }],
    };
    expect(warningsFor(fm)).toEqual([
      "`verified[0].at` in docs/a.md is malformed: must be a YYYY-MM-DD date or an RFC 3339 timestamp; the value is kept as written",
    ]);
    // The malformed event is kept in the frontmatter object, but such an event must never make a
    // page look verified (no verification tier is computed today).
    expect(fm.verified).toEqual([{ by: "x/1", at: "tomorrow" }]);
  });

  test("malformed stale_after is never fresh", () => {
    const warnings = warningsFor({ type: "Reference", description: "d", stale_after: "soon" });
    expect(warnings).toEqual([
      "`stale_after` in docs/a.md is malformed: must be a YYYY-MM-DD date or an RFC 3339 timestamp; the value is kept as written; this page is never treated as fresh",
    ]);
    expect(warnings[0]?.endsWith("; this page is never treated as fresh")).toBe(true);
    expect(warningsFor({ type: "Reference", description: "d", stale_after: "2026-12-30" })).toEqual([]);
  });

  test("a field the project requires is still an error", () => {
    const profile = profileForBundle(
      compileProfile(
        parseProfile(
          {
            profile: { name: "required-demo", okf_version: "0.2" },
            base: { fields: { type: { required: true }, title: { required: true } } },
            types: [{ name: "Reference" }],
          },
          "test-profile",
        ),
      ),
      V3,
    );
    expect(() =>
      validateFrontmatter({ type: "Reference", description: "d" }, { path: PATH, profile, bundleState: V3 }),
    ).toThrow(LoreError);
    expect(() =>
      validateFrontmatter(
        { type: "Reference", title: "T", description: "d" },
        { path: PATH, profile, bundleState: V3 },
      ),
    ).not.toThrow();
  });

  test("the frontmatter object is never changed", () => {
    const fm = {
      type: "Reference",
      description: "d",
      generated: { by: "nobody", at: "" },
      sources: [{ resource: "/a.md", author: null }, { title: "missing resource" }],
      usage_window: { from: "", to: "2026-06-30" },
      tags: "a, b",
      status: "archived",
      superseded_by: "docs/b.md",
    };
    const before = JSON.stringify(fm);
    const warnings = warningsFor(fm);
    expect(warnings.length).toBeGreaterThan(0);
    expect(JSON.stringify(fm)).toBe(before);
  });

  test("okfInstant rejects 2026-02-30 and a date-time without offset", () => {
    expect(okfInstant("2026-02-30")).toBeNull();
    expect(okfInstant("2026-02-30T10:00:00Z")).toBeNull();
    expect(okfInstant("2026-06-30T14:00:00")).toBeNull();
    expect(okfInstant("2026-06-30T14:00Z")).toBeNull();
    expect(okfInstant(42)).toBeNull();
    expect(okfInstant("2026-06-30")).toBe(Date.parse("2026-06-30T00:00:00Z"));
    expect(okfInstant("2026-06-30t14:00:00z")).toBe(Date.parse("2026-06-30T14:00:00Z"));
    expect(okfInstant("2026-06-30t14:00:00.5z")).toBe(Date.parse("2026-06-30T14:00:00.5Z"));
  });

  test("lower-case type is a generic concept in 0.3 and refused in 0.2", () => {
    const fm = { type: "reference", description: "d" };
    const three = validateFor(fm, "0.3");
    expect(three.ok).toBe(true);
    if (!three.ok) return;
    expect(three.type).toBe("reference");
    expect(three.warnings).toHaveLength(1);
    expect(three.warnings[0]).toContain('did you mean "Reference"');
    expect(three.warnings[0]).toContain("generic concept");
    expect(fm.type).toBe("reference");

    const adr = validateFor({ type: "adr", description: "d", decisions: 5 }, "0.3");
    expect(adr.ok).toBe(true);
    if (!adr.ok) return;
    expect(adr.warnings).toHaveLength(1);
    expect(adr.warnings[0]).toContain('did you mean "ADR"');

    const two = validateFor(fm, "0.2");
    expect(two.ok).toBe(false);
    if (two.ok) return;
    expect(two.error).toContain("invalid reference frontmatter");
  });

  test("Constitution and Constants without Lore's fields warn once in 0.3 and error in 0.2", () => {
    for (const [type, fields] of [
      ["Constitution", ["version", "ratified", "last_amended", "amendment_authority"]],
      ["Constants", ["version", "last_reviewed", "owner"]],
    ] as const) {
      const fm = { type, description: "d" };
      const three = validateFor(fm, "0.3");
      expect(three.ok).toBe(true);
      if (!three.ok) return;
      expect(three.warnings).toHaveLength(1);
      expect(three.warnings[0]).toContain(`${type} in docs/a.md is missing required field`);
      for (const field of fields) {
        expect(three.warnings[0]).toContain(field);
      }

      const two = validateFor(fm, "0.2");
      expect(two.ok).toBe(false);
      if (two.ok) return;
      expect(two.error).toContain(`invalid ${type} frontmatter`);
      for (const field of fields) {
        expect(two.error).toContain(field);
      }
    }
  });

  test("a wrong-kind Lore key stays as written with one warning", () => {
    const fm = { type: "Reference", summary: 2026 };
    const three = validateFor(fm, "0.3");
    expect(three.ok).toBe(true);
    if (!three.ok) return;
    expect(three.warnings).toEqual([
      "`summary` in docs/a.md is malformed: Invalid input: expected string, received number; the value is kept as written",
    ]);
    expect(fm).toEqual({ type: "Reference", summary: 2026 });

    const raw = "---\ntype: Reference\nsummary: 2026\n---\nBody.\n";
    const profile = profileForBundle(defaultProfile(), V3);
    const concept = parseConcept(PATH, raw, { profile, bundleState: V3 });
    expect(concept.frontmatter.summary).toBe(2026);
    expect(serializeConcept(concept, { profile, bundleState: V3 })).toBe(raw);

    expect(validateFor({ type: "Reference", description: "d", summary: 2026 }, "0.3").ok).toBe(true);
    const withDescription = validateFor({ type: "Reference", description: "d", summary: 2026 }, "0.3");
    if (withDescription.ok) expect(withDescription.warnings).toHaveLength(1);

    const two = validateFor(fm, "0.2");
    expect(two.ok).toBe(false);
    if (two.ok) return;
    expect(two.error).toContain("summary: Invalid input: expected string, received number");
  });

  test("lore_task_status of the wrong kind errors in check and the page still loads", () => {
    const raw = "---\ntype: Reference\ndescription: d\nlore_task_status: maybe\n---\nBody.\n";
    const profile = profileForBundle(defaultProfile(), V3);
    const warnings = new WarningCollector();
    const concept = parseConcept(PATH, raw, { warnings, profile, bundleState: V3 });
    expect(concept.frontmatter.lore_task_status).toBe("maybe");
    expect(warnings.entries()).toEqual([expect.objectContaining({ kind: LORE_TASK_ROLLUP_KIND })]);
    expect(warnings.list()[0]).toContain("invalid Lore task rollup");

    const report = validateConceptText(PATH, raw, profile, V3);
    const finding = report.findings.find((item) => item.message.includes("invalid Lore task rollup"));
    expect(finding).toMatchObject({ severity: "error", rule: "frontmatter" });
    expect(report.ok).toBe(false);

    const profile2 = profileForBundle(defaultProfile(), V2);
    expect(() => parseConcept(PATH, raw, { profile: profile2, bundleState: V2 })).toThrow(LoreError);
    const report2 = validateConceptText(PATH, raw, profile2, V2);
    expect(report2.findings.find((item) => item.message.includes("invalid Lore task rollup"))).toMatchObject({
      severity: "error",
      rule: "frontmatter",
    });
  });

  test("a project's own rule stays an error in 0.3 and 0.2", () => {
    const job = customProfile({
      profile: { name: "job-demo", okf_version: "0.2" },
      base: { fields: { type: { required: true } } },
      types: [{ name: "Job", fields: { runtime: { kind: "string" } } }],
    });
    const jobPage = { type: "Job", description: "d", runtime: 5 };
    const jobThree = validateFor(jobPage, "0.3", job);
    expect(jobThree.ok).toBe(false);
    if (!jobThree.ok) expect(jobThree.error).toContain("runtime");
    const jobTwo = validateFor(jobPage, "0.2", job);
    expect(jobTwo.ok).toBe(false);
    if (!jobTwo.ok) expect(jobTwo.error).toContain("runtime");

    const computation = customProfile({
      profile: { name: "computation-demo", okf_version: "0.2" },
      base: { fields: { type: { required: true } } },
      types: [
        {
          name: "Attested Computation",
          fields: { runtime: { kind: "string", enum: ["bigquery", "duckdb"] } },
        },
      ],
    });
    const computationPage = { type: "Attested Computation", description: "d", runtime: "spark" };
    const compThree = validateFor(computationPage, "0.3", computation);
    expect(compThree.ok).toBe(false);
    if (!compThree.ok) expect(compThree.error).toContain("runtime");
    const compTwo = validateFor(computationPage, "0.2", computation);
    expect(compTwo.ok).toBe(false);
    if (!compTwo.ok) expect(compTwo.error).toContain("runtime");
  });

  test("unknown types warn on wrong-kind OKF fields and resource warns on every type", () => {
    const metric = { type: "Metric", title: 2026, description: ["x"], tags: 42, resource: 42 };
    const three = validateFor(metric, "0.3");
    expect(three.ok).toBe(true);
    if (!three.ok) return;
    expect(three.warnings).toHaveLength(5);
    for (const key of ["title", "description", "tags", "resource"]) {
      expect(
        three.warnings.some((warning) => warning.startsWith(`\`${key}\``) && warning.includes("is malformed")),
      ).toBe(true);
    }
    expect(three.warnings.some((warning) => warning.includes('unknown type "Metric"'))).toBe(true);
    const two = validateFor(metric, "0.2");
    expect(two.ok).toBe(true);
    if (two.ok) {
      expect(two.warnings).toHaveLength(1);
      expect(two.warnings[0]).toContain('unknown type "Metric"');
    }

    const known = { type: "Reference", description: "d", summary: "d", resource: 42 };
    const knownThree = validateFor(known, "0.3");
    expect(knownThree.ok).toBe(true);
    if (knownThree.ok) {
      expect(knownThree.warnings).toHaveLength(1);
      expect(knownThree.warnings[0]).toContain("`resource` in docs/a.md is malformed:");
    }
    const knownTwo = validateFor(known, "0.2");
    expect(knownTwo.ok).toBe(true);
    if (knownTwo.ok) expect(knownTwo.warnings).toEqual([]);

    const jobOnly = customProfile({
      profile: { name: "job-only", okf_version: "0.2" },
      base: { fields: { type: { required: true } } },
      types: [{ name: "Job", fields: {} }],
    });
    const missing = { type: "Attested Computation", description: "d" };
    const missingThree = validateFor(missing, "0.3", jobOnly);
    expect(missingThree.ok).toBe(true);
    if (!missingThree.ok) return;
    expect(missingThree.warnings).toContain(
      "`runtime` in docs/a.md is missing; this computation cannot be shown as attested",
    );
    const missingTwo = validateFor(missing, "0.2", jobOnly);
    expect(missingTwo.ok).toBe(true);
    if (missingTwo.ok) {
      expect(missingTwo.warnings).toHaveLength(1);
      expect(missingTwo.warnings[0]).toContain('unknown type "Attested Computation"');
    }
  });

  test("the 0.3 summary falls back to summary and names description when absent", () => {
    expect(validateFor({ type: "Reference", summary: "A summary." }, "0.3")).toEqual({
      ok: true,
      type: "Reference",
      warnings: [],
    });
    expect(validateFor({ type: "Reference", description: "", summary: "A summary." }, "0.3")).toEqual({
      ok: true,
      type: "Reference",
      warnings: [],
    });
    expect(validateFor({ type: "Reference" }, "0.3")).toEqual({
      ok: true,
      type: "Reference",
      warnings: ["missing `description` in docs/a.md; add a one-line summary for indexes and query snippets"],
    });
    expect(validateFor({ type: "Reference", summary: "A summary." }, "0.2")).toEqual({
      ok: true,
      type: "Reference",
      warnings: [],
    });
    expect(validateFor({ type: "Reference" }, "0.2")).toEqual({
      ok: true,
      type: "Reference",
      warnings: ["missing `summary` in docs/a.md; add a one-line summary for indexes and query snippets"],
    });
  });

  test("a top-level usage_window missing a bound is malformed and kept", () => {
    const fm = { type: "Reference", description: "d", usage_window: { to: "2026-06-30" } };
    const three = validateFor(fm, "0.3");
    expect(three.ok).toBe(true);
    if (!three.ok) return;
    expect(three.warnings).toEqual([
      "`usage_window.from` in docs/a.md is malformed: Invalid input: expected string, received undefined; the value is kept as written",
    ]);
    expect(three.warnings[0]).not.toContain("ignored");
    expect(fm.usage_window).toEqual({ to: "2026-06-30" });

    const two = validateFor(fm, "0.2");
    expect(two.ok).toBe(false);
    if (two.ok) return;
    expect(two.error).toContain("invalid sources usage_window");
  });

  test("the 0.3 editor schema accepts what the reader accepts and carries no nested $schema", () => {
    const profile = profileForBundle(defaultProfile(), V3);
    const pages = [
      { type: "Reference", description: "d", generated: null, stale_after: "", status: null },
      { type: "Reference", description: "d", generated: [], stale_after: [], status: [] },
      { type: "Reference", description: "d", generated: { by: " team:docs ", at: "" } },
      {
        type: "Reference",
        description: "d",
        status: "deprecated",
        tags: ["a"],
        superseded_by: "docs/b.md",
      },
      {
        type: "Attested Computation",
        description: "d",
        runtime: "bigquery",
        parameters: [{ name: "n", type: "t" }],
        executor: { resource: "/e.sh", receipt: [] },
        attester: { resource: "/a" },
      },
      {
        type: "Reference",
        description: "d",
        sources: {
          resource: "/a.md",
          author: "human:alice",
          last_modified: "2026-12-30T10:00:00Z",
          usage_window: { from: "2026-12-01", to: "2026-12-30" },
        },
        verified: { by: "lore/1.0.0", at: "2026-12-30T10:00:00Z" },
      },
    ];
    for (const fm of pages) {
      expect(warningsFor(fm, profile)).toEqual([]);
      const compiled = profile.types.get(String(fm.type));
      expect(compiled).toBeDefined();
      if (compiled === undefined) continue;
      const schema = schemaForVersion(compiled, profile);
      expect(nestedSchemaKeywords(schema)).toEqual([]);
      const validator = z.fromJSONSchema(schema);
      expect(validator.safeParse(fm).success).toBe(true);
    }
    const computation = profile.types.get("Attested Computation");
    expect(computation).toBeDefined();
    if (computation === undefined) return;
    const computationSchema = schemaForVersion(computation, profile);
    const computationValidator = z.fromJSONSchema(computationSchema);
    for (const runtime of [null, "", []]) {
      expect(computationValidator.safeParse({ type: "Attested Computation", description: "d", runtime }).success).toBe(
        true,
      );
    }
    expect(computationSchema.required as string[]).not.toContain("runtime");
    const props = computationSchema.properties as Record<string, JsonSchemaNode>;
    expect(props.runtime?.anyOf?.map((branch) => branch.type)).toContain("null");
    expect(props.runtime?.anyOf?.map((branch) => branch.type)).toContain("string");

    const two = validateFor(
      { type: "Reference", description: "d", generated: null, stale_after: "", status: null },
      "0.2",
    );
    expect(two.ok).toBe(false);
    if (!two.ok) expect(two.error).toContain("invalid stale_after lifecycle date");
  });

  test("real pages validate against the exported editor schema", () => {
    const profile = profileForBundle(defaultProfile(), V3);
    const pages: Readonly<Record<string, string>> = {
      "reference/orders.md":
        "---\ntype: Reference\ntitle: Orders\ndescription: How orders are processed.\ngenerated:\n  by: lore/1.0.0\n  at: 2026-12-30\ntags:\n  - orders\nstatus: stable\n---\n# Orders\n",
      "attested-computation/revenue.md":
        "---\ntype: Attested Computation\ndescription: Revenue computation.\nruntime: bigquery\nparameters:\n  - name: year\n    type: integer\ncomputation: /revenue.sql\nexecutor:\n  resource: /exec.sh\nattester:\n  resource: /attest.py\n---\n# Computation\n",
    };
    for (const [path, raw] of Object.entries(pages)) {
      const concept = parseConcept(path, raw, { profile, bundleState: V3 });
      const compiled = profile.types.get(concept.type);
      expect(compiled).toBeDefined();
      if (compiled === undefined) continue;
      const validator = z.fromJSONSchema(schemaForVersion(compiled, profile));
      expect(validator.safeParse(concept.frontmatter).success).toBe(true);
    }
  });

  test("loading a bundle of five 0.3 pages keeps all five", () => {
    const profile = profileForBundle(defaultProfile(), V3);
    const pages = [
      ["reference/generic.md", "---\ntype: reference\ndescription: Generic.\n---\n# Generic\n"],
      [
        "constitution.md",
        "---\ntype: Constitution\ndescription: Rules.\n---\n# Constitution\n## Principles\nP\n## Governance\nG\n## Amendment log\nA\n",
      ],
      ["reference/summary.md", "---\ntype: Reference\nsummary: 2026\n---\n# Summary\n"],
      [
        "attested-computation/revenue.md",
        "---\ntype: Attested Computation\ndescription: Numbers.\nlore_task_status: maybe\n---\n# Computation\n",
      ],
      ["metric.md", "---\ntype: Metric\ntitle: 2026\ndescription: [x]\ntags: 42\nresource: 42\n---\n# Metric\n"],
    ] as const;
    const concepts = pages.map(([path, raw]) => parseConcept(path, raw, { profile, bundleState: V3 }));
    const graph = buildGraph(concepts, V3);
    expect([...graph.concepts.keys()]).toEqual([
      "attested-computation/revenue",
      "constitution",
      "metric",
      "reference/generic",
      "reference/summary",
    ]);
  });
});
