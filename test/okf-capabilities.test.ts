import { describe, expect, test } from "bun:test";
import { buildGraph } from "../src/core/bundle";
import {
  type CheckInputFile,
  checkBundle,
  hasDateSensitiveCheckRules,
  taskStatusEnumInheritedFindings,
} from "../src/core/check";
import { parseConcept } from "../src/core/concept";
import { type BundleState, taskRollupFieldFor } from "../src/core/okf-version";
import {
  compileProfile,
  defaultProfile,
  isBuiltinTypeDeclaration,
  parseProfile,
  profileForBundle,
} from "../src/core/profile";
import { rewriteInbound } from "../src/core/rewrite";
import { schemaForVersion, validateFrontmatter } from "../src/core/schema";
import { buildNewConcept, builtinTemplateFor, versionedProvenance } from "../src/core/template";
import { WarningCollector } from "../src/errors";
import { VERSION } from "../src/meta";

const TIMESTAMP = "2026-06-25T12:00:00Z";
const V01: BundleState = { okfVersion: "0.1", source: "declared" };
const V03: BundleState = { okfVersion: "0.3", source: "declared" };

describe("OKF capabilities — each OKF version selects its own rules", () => {
  test("0.3 rollup uses lore_task_status", () => {
    expect(taskRollupFieldFor("0.3")).toBe("lore_task_status");
  });

  test("0.3 has no rollup enum warning", () => {
    const closedStatusProfile = compileProfile(
      parseProfile(
        {
          profile: { name: "demo", okf_version: "0.1" },
          base: { fields: { type: { required: true }, status: { enum: ["draft", "approved"] } } },
          types: [{ name: "Story", fields: { tasks: { kind: "list" } } }],
        },
        "test-profile",
      ),
    );
    expect(taskStatusEnumInheritedFindings(closedStatusProfile, [V01], "test-profile.toml")).toHaveLength(1);
    expect(taskStatusEnumInheritedFindings(closedStatusProfile, [V03], "test-profile.toml")).toEqual([]);
  });

  test("0.3 sources give edges, are rewritten and are checked", () => {
    const sourceBacked = parseConcept(
      "stories/s.md",
      "---\ntype: Story\nsources:\n  - resource: ../reference/orders.md\n---\nBody.\n",
      { bundleState: V03 },
    );
    const target = parseConcept("reference/orders.md", "---\ntype: Reference\n---\nOrders.\n", { bundleState: V03 });
    const graph = buildGraph([sourceBacked, target], V03);
    expect(graph.edges.filter((edge) => edge.kind === "sources")).toEqual([
      { from: "stories/s", to: "reference/orders", target: "../reference/orders.md", kind: "sources" },
    ]);

    const plan = rewriteInbound(graph, "reference/orders", "reference/sales-orders", { move: true });
    const rewritten = plan.writes.find((write) => write.path === "stories/s.md")?.bytes ?? "";
    expect(rewritten).toContain("resource: /reference/sales-orders.md");

    const report = checkBundle(
      [
        {
          path: "stories/s.md",
          raw: "---\ntype: Story\nsources:\n  - resource: ../reference/missing.md\n---\n# S\n",
        },
      ],
      V03,
    );
    expect(report.findings.some((finding) => finding.rule === "broken-source")).toBe(true);
  });

  test("0.3 default profile has Attested Computation, its stub and its path check", () => {
    const profile = profileForBundle(defaultProfile(), V03);
    expect(profile.okfVersion).toBe("0.3");
    expect([...profile.types.keys()]).toContain("Attested Computation");

    const built = buildNewConcept({
      docPath: "docs/attested-computation/revenue.md",
      type: "Attested Computation",
      title: "Revenue",
      summary: "A computation.",
      timestamp: TIMESTAMP,
      bodyTemplate: builtinTemplateFor("Attested Computation"),
      vars: Object.create(null),
      bundleState: V03,
    });
    expect(built.contents).toContain("type: Attested Computation\n");
    expect(built.contents).toContain("runtime: TODO\n");

    const computation: CheckInputFile = {
      path: "attested-computation/revenue.md",
      raw: "---\ntype: Attested Computation\nruntime: bigquery\ncomputation: ./revenue.sql\n---\n# Computation\n",
    };
    const report = checkBundle([computation], V03, { availablePaths: new Set([computation.path]) });
    expect(report.findings).toContainEqual({
      severity: "warning",
      rule: "broken-computation",
      file: "attested-computation/revenue.md",
      message:
        'computation path "./revenue.sql" points at "attested-computation/revenue.sql", which is not in the bundle',
    });
  });

  test("0.3 stale_after is date sensitive and reported", () => {
    const lifecycle: CheckInputFile = {
      path: "reference/lifecycle.md",
      raw: "---\ntype: Reference\nstatus: stable\nsummary: A lifecycle reference.\nstale_after: 2026-08-05\n---\n\n# Lifecycle\n",
    };
    expect(hasDateSensitiveCheckRules([lifecycle], V03)).toBe(true);
    const report = checkBundle([lifecycle], V03, { asOf: "2026-08-05" });
    expect(report.findings).toContainEqual({
      severity: "warning",
      rule: "stale-after",
      file: "reference/lifecycle.md",
      message: "content is stale: stale_after 2026-08-05 has elapsed as of 2026-08-05",
    });
  });

  test("0.3 provenance fields are validated and exported", () => {
    const sourceWarnings = new WarningCollector();
    expect(() =>
      validateFrontmatter(
        { type: "Reference", sources: [{ title: "Missing resource" }] },
        { warnings: sourceWarnings, path: "docs/reference/orders.md", bundleState: V03 },
      ),
    ).not.toThrow();
    expect(sourceWarnings.list()).toContain("`sources[0]` in docs/reference/orders.md is ignored: resource is missing");

    const warnings = new WarningCollector();
    validateFrontmatter(
      {
        type: "Reference",
        summary: "All provenance fields.",
        generated: { by: `lore/${VERSION}`, at: TIMESTAMP },
        sources: [{ resource: "../reference/orders.md", title: "Orders" }],
        usage_window: { from: "2026-06-01", to: "2026-06-30" },
        verified: { by: "human:alice", at: TIMESTAMP },
        status: "stable",
        stale_after: "2026-12-31",
        lore_task_status: "todo",
      },
      { warnings, path: "docs/reference/orders.md", bundleState: V03 },
    );
    expect(warnings.list().filter((warning) => warning.includes("unknown key"))).toEqual([]);

    const profile = profileForBundle(defaultProfile(), V03);
    const reference = profile.types.get("Reference");
    expect(reference).toBeDefined();
    if (reference === undefined) return;
    const schema = schemaForVersion(reference, profile);
    const properties = schema.properties as Record<string, unknown>;
    for (const field of [
      "generated",
      "sources",
      "usage_window",
      "verified",
      "status",
      "stale_after",
      "lore_task_status",
    ]) {
      expect(properties).toHaveProperty(field);
    }
  });

  test("0.3 lifecycle status holds on every type", () => {
    for (const [type, path] of [
      ["Reference", "docs/reference/x.md"],
      ["Story", "docs/stories/x.md"],
    ] as const) {
      const warnings = new WarningCollector();
      expect(() => validateFrontmatter({ type, status: "done" }, { warnings, path, bundleState: V03 })).not.toThrow();
      expect(warnings.list()).toContain(
        `unknown \`status\` "done" in ${path}; kept as written, expected draft, stable or deprecated`,
      );
    }
    expect(() =>
      validateFrontmatter({ type: "Reference", status: "stable" }, { path: "docs/reference/x.md", bundleState: V03 }),
    ).not.toThrow();
  });

  test("0.3 writes generated provenance", () => {
    expect(versionedProvenance(TIMESTAMP, "0.3")).toEqual({ generated: { by: `lore/${VERSION}`, at: TIMESTAMP } });
    const built = buildNewConcept({
      docPath: "docs/reference/sample.md",
      type: "Reference",
      title: "Sample Title",
      summary: "A one-line summary.",
      timestamp: TIMESTAMP,
      bodyTemplate: builtinTemplateFor("Reference"),
      vars: Object.create(null),
      bundleState: V03,
    });
    const parsed = parseConcept("docs/reference/sample.md", built.contents, { bundleState: V03 });
    expect(parsed.frontmatter.generated).toEqual({ by: `lore/${VERSION}`, at: TIMESTAMP });
    expect(parsed.frontmatter.timestamp).toBeUndefined();
  });

  test("built-in types are recognised for every version", () => {
    for (const version of ["0.1", "0.2", "0.3"] as const) {
      const state: BundleState = { okfVersion: version, source: "declared" };
      const profile = profileForBundle(defaultProfile(), state);
      expect(profile.okfVersion).toBe(version);
      for (const compiled of profile.types.values()) {
        expect(isBuiltinTypeDeclaration(compiled)).toBe(true);
      }
      expect(profileForBundle(defaultProfile(), state)).toBe(profile);
    }
    const custom = compileProfile(
      parseProfile(
        {
          profile: { name: "custom", okf_version: "0.1" },
          base: { fields: { type: { required: true } } },
          types: [{ name: "Reference" }],
        },
        "test-profile",
      ),
    );
    expect(isBuiltinTypeDeclaration(custom.types.get("Reference"))).toBe(false);
    expect(isBuiltinTypeDeclaration(undefined)).toBe(false);
  });

  test("0.1 malformed generated and usage_window stay unknown extension keys", () => {
    const warnings = new WarningCollector();
    expect(() =>
      validateFrontmatter(
        { type: "Reference", generated: { by: "nobody" }, usage_window: { from: "soon" } },
        { warnings, path: "docs/reference/legacy.md", bundleState: V01 },
      ),
    ).not.toThrow();
    expect(warnings.list()).toEqual([
      'unknown key "generated" in docs/reference/legacy.md; preserved but not validated',
      'unknown key "usage_window" in docs/reference/legacy.md; preserved but not validated',
      "missing `summary` in docs/reference/legacy.md; add a one-line summary for indexes and query snippets",
    ]);
  });

  test("0.1 new for Attested Computation writes timestamp and warns unknown type", () => {
    const built = buildNewConcept({
      docPath: "docs/attested-computation/revenue.md",
      type: "Attested Computation",
      title: "Revenue",
      summary: "A computation.",
      timestamp: TIMESTAMP,
      bodyTemplate: builtinTemplateFor("Attested Computation"),
      vars: Object.create(null),
      bundleState: V01,
    });
    expect(built.contents).toContain("timestamp: 2026-06-25T12:00:00Z\n");
    expect(built.contents).not.toContain("runtime:");
    expect(built.contents).not.toContain("generated:");
    expect(built.warnings).toEqual([
      'unknown type "Attested Computation" in docs/attested-computation/revenue.md; validated on `type` only ' +
        "(known types: Epic, Arc, Spec, ADR, Runbook, Reference, Constitution, Constants, Standard)",
    ]);
  });
});
