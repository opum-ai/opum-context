import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { tryConceptsForBundle } from "../src/commands/check";
import { assertListWritable } from "../src/commands/link";
import { declaresTasks } from "../src/commands/reconcile-shared";
import { buildGraph } from "../src/core/bundle";
import type { Concept } from "../src/core/concept";
import { buildContext } from "../src/core/context";
import { buildGraphExport } from "../src/core/graph";
import { generateIndexes } from "../src/core/indexes";
import { compileProfile, defaultProfile, type Profile, parseProfile, profileForBundle } from "../src/core/profile";
import { query, searchableConceptFields } from "../src/core/query";
import { isGenericSpelling, schemaForVersion, validateFrontmatter } from "../src/core/schema";
import { validateConceptText } from "../src/core/validate";
import { LoreError, WarningCollector } from "../src/errors";

const V2 = { okfVersion: "0.2", source: "declared" } as const;
const V3 = { okfVersion: "0.3", source: "declared" } as const;
const PATH = "docs/a.md";

type Version = "0.2" | "0.3";

function project(types: Record<string, unknown>[]): Profile {
  return compileProfile(
    parseProfile(
      { profile: { name: "p", okf_version: "0.2" }, base: { fields: { type: { required: true } } }, types },
      "test-profile",
    ),
  );
}

function job(fields: Record<string, unknown> = {}): Profile {
  return project([{ name: "Job", fields }]);
}

function outcome(fm: Record<string, unknown>, version: Version, profile: Profile = defaultProfile()) {
  const state = version === "0.3" ? V3 : V2;
  const warnings = new WarningCollector();
  try {
    validateFrontmatter(fm, { warnings, path: PATH, profile: profileForBundle(profile, state), bundleState: state });
    return { error: undefined, warnings: [...warnings.list()] };
  } catch (err) {
    if (!(err instanceof LoreError)) throw err;
    return { error: err.message, warnings: [...warnings.list()] };
  }
}

describe("who wrote the rule", () => {
  // key, a value that breaks the rule, the rule a project writes for it, the type that carries Lore's rule
  const table: readonly (readonly [string, unknown, Record<string, unknown>, "Reference" | "Job"])[] = [
    ["title", 5, { kind: "string" }, "Reference"],
    ["description", 5, { kind: "string" }, "Reference"],
    ["tags", 5, { kind: "list" }, "Reference"],
    ["summary", 5, { kind: "string" }, "Reference"],
    ["timestamp", "x", { kind: "datetime" }, "Reference"],
    ["status", "archived", { enum: ["draft"] }, "Reference"],
    ["supersedes", 5, { kind: "string" }, "Job"],
    ["superseded_by", 5, { kind: "string" }, "Job"],
    ["relations", "x", { kind: "list" }, "Job"],
    ["claim_outcome", true, { kind: "string" }, "Job"],
    ["claim_evidence_level", true, { kind: "string" }, "Job"],
    ["claim_version", true, { kind: "string" }, "Job"],
  ];

  // Two keys that other warnings name too (an RFC 3339 "timestamp", "`superseded_by` has a meaning only
  // with ..."), so only the exact warning proves that this defect was reported.
  const EXACT: Readonly<Record<string, string>> = {
    timestamp: "`timestamp` in docs/a.md is malformed: Invalid ISO datetime; the value is kept as written",
    superseded_by:
      "`superseded_by` in docs/a.md is malformed: Invalid input: expected string, received number; the value is kept as written",
  };

  for (const [key, value, rule, type] of table) {
    test(`${key}: Lore's rule advises in 0.3, a project's rule is an error in both`, () => {
      const lore = { type, description: "d", [key]: value };
      const loreProfile = type === "Job" ? job() : defaultProfile();
      expect(outcome(lore, "0.2", loreProfile).error).toContain(key);
      const three = outcome(lore, "0.3", loreProfile);
      expect(three.error).toBeUndefined();
      const about = three.warnings.filter((warning) => warning.includes(`\`${key}\``));
      const exact = EXACT[key];
      if (exact === undefined) expect(about).toHaveLength(1);
      else expect(about).toEqual([exact]);

      const own = job({ [key]: rule });
      const page = { type: "Job", description: "d", [key]: value };
      expect(outcome(page, "0.2", own).error).toContain(key);
      expect(outcome(page, "0.3", own).error).toContain(key);
    });
  }

  test("a lower-case project type is a generic concept in 0.3 and refused in 0.2", () => {
    const profile = job({ runtime: { required: true } });
    const page = { type: "job", description: "d" };
    const three = outcome(page, "0.3", profile);
    expect(three.error).toBeUndefined();
    expect(three.warnings).toHaveLength(1);
    expect(three.warnings[0]).toContain('did you mean "Job"');
    expect(outcome(page, "0.2", profile).error).toContain("invalid job frontmatter");
    expect(isGenericSpelling("job", profileForBundle(profile, V3))).toBe(true);
    expect(isGenericSpelling("job", profileForBundle(profile, V2))).toBe(false);
    expect(isGenericSpelling("Job", profileForBundle(profile, V3))).toBe(false);
    expect(isGenericSpelling("constitution", profileForBundle(defaultProfile(), V3))).toBe(true);
    expect(isGenericSpelling("Story", profileForBundle(defaultProfile(), V3))).toBe(false);
  });

  test("a project's tags rule and required runtime are reported beside the OKF warning", () => {
    const tagged = job({ tags: { kind: "list", items: { enum: ["a"] } } });
    for (const version of ["0.2", "0.3"] as const) {
      expect(outcome({ type: "Job", description: "d", tags: "zzz" }, version, tagged).error).toContain("tags");
    }
    const computation = project([{ name: "Attested Computation", fields: { runtime: { required: true } } }]);
    for (const version of ["0.2", "0.3"] as const) {
      expect(outcome({ type: "Attested Computation", description: "d" }, version, computation).error).toContain(
        "runtime",
      );
    }
  });
});

describe("a project's rule sees the page's own value", () => {
  // The rule the project wrote for `tags`, a value it accepts and, where it has one, a value it refuses.
  const rules: readonly (readonly [string, Record<string, unknown>, unknown, unknown?])[] = [
    ["text", {}, "a"],
    ["an enum", { enum: ["a"] }, "a", "zzz"],
    ["required text", { kind: "string", required: true }, "a", ["a"]],
    ["a list, given one item", { kind: "list" }, "a"],
    ["a list, given a list", { kind: "list" }, ["a"]],
    ["a list of an enum, given one item", { kind: "list", items: { enum: ["a"] } }, "a", "zzz"],
    ["a list of an enum, given a list", { kind: "list", items: { enum: ["a"] } }, ["a"], ["zzz"]],
  ];
  for (const [name, rule, good, bad] of rules) {
    test(`tags: ${name}`, () => {
      const profile = job({ tags: rule });
      expect(outcome({ type: "Job", description: "d", tags: good }, "0.3", profile).error).toBeUndefined();
      if (bad !== undefined) {
        expect(outcome({ type: "Job", description: "d", tags: bad }, "0.3", profile).error).toContain("tags");
      }
    });
  }

  test("a refused item is named as the item, not as a missing list", () => {
    const profile = job({ tags: { kind: "list", items: { enum: ["a"] } } });
    const { error } = outcome({ type: "Job", description: "d", tags: "zzz" }, "0.3", profile);
    expect(error).not.toContain("expected array");
  });

  // A profile's list holds scalars only, so a rule for a list of text still refuses a mapping.
  test("one item under a rule for a list is judged as a list of that item", () => {
    for (const key of ["sources", "verified", "parameters"]) {
      const profile = job({ [key]: { kind: "list" } });
      const error = (value: unknown) => outcome({ type: "Job", description: "d", [key]: value }, "0.3", profile).error;
      expect(error("a")).toBeUndefined();
      expect(error({ name: "n" })).toContain(`${key}.0`);
      expect(error({ name: "n" })).toBe(error([{ name: "n" }]));
    }
  });

  test("an absent value passes an optional rule and fails a required one", () => {
    expect(
      outcome({ type: "Job", description: "d", tags: null }, "0.3", job({ tags: { kind: "list" } })).error,
    ).toBeUndefined();
    const required = job({ title: { kind: "string", required: true } });
    expect(outcome({ type: "Job", description: "d", title: null }, "0.3", required).error).toContain("title");
  });
});

describe("another spelling of a profile type", () => {
  const sections = (strict: boolean): Profile =>
    compileProfile(
      parseProfile(
        {
          profile: { name: "p", okf_version: "0.2", strict_types: strict },
          base: { fields: { type: { required: true }, description: {} } },
          types: [{ name: "Job", sections: ["Steps"] }],
        },
        "test-profile",
      ),
    );
  const judge = (type: string, strict: boolean) =>
    validateConceptText(
      PATH,
      `---\ntype: ${type}\ndescription: d\n---\nBody.\n`,
      profileForBundle(sections(strict), V3),
      V3,
    ).findings;

  test("strict_types makes it an error, like any type the profile does not declare", () => {
    for (const type of ["job", "Metric"]) {
      expect(judge(type, true).map((finding) => [finding.severity, finding.rule])).toEqual([["error", "unknown-type"]]);
      expect(judge(type, false).map((finding) => [finding.severity, finding.rule])).toEqual([
        ["warning", "unknown-type"],
      ]);
    }
  });

  test("whitespace around the declared name is no other spelling: the type's sections still hold", () => {
    for (const strict of [true, false]) {
      expect(judge("Job", strict).map((finding) => [finding.severity, finding.rule])).toEqual([
        ["error", "required-section"],
      ]);
      expect(judge('"Job "', strict).map((finding) => [finding.severity, finding.rule])).toEqual([
        ["warning", "frontmatter"],
        ["error", "required-section"],
      ]);
    }
    const profile = profileForBundle(job(), V3);
    expect(isGenericSpelling("Job ", profile)).toBe(false);
    expect(isGenericSpelling(" job ", profile)).toBe(true);
  });
});

function scan(raw: string, judgeState: typeof V2 | typeof V3, paths: readonly string[] = ["a.md"]) {
  return tryConceptsForBundle(
    {
      label: "docs/x",
      files: paths.map((path) => ({ path, raw })),
      availablePaths: new Set(paths),
      filenameFindings: [],
      state: { okfVersion: "0.1", source: "legacy-missing" },
    } as never,
    defaultProfile(),
    { root: "/repo", profile: defaultProfile(), state: judgeState },
  );
}

describe("lore check, scoped root judged by the docs root's version", () => {
  test("unsupported task coupling is a warning in 0.3 and an error in 0.2", () => {
    for (const type of ["Reference", "Metric"]) {
      const raw = `---\ntype: ${type}\ndescription: d\nsummary: d\ntasks: [weekly]\n---\nBody.\n`;
      const severity = (state: typeof V2 | typeof V3) =>
        scan(raw, state).findings.find((finding) => finding.rule === "unsupported-task-coupling")?.severity;
      expect(severity(V3)).toBe("warning");
      expect(severity(V2)).toBe("error");
    }
  });

  test("lore_task_status of the wrong kind stays an error", () => {
    const raw = "---\ntype: Reference\ndescription: d\nlore_task_status: maybe\n---\nBody.\n";
    const errors = scan(raw, V3).findings.filter((finding) => finding.severity === "error");
    expect(errors.map((finding) => finding.message).join()).toContain("invalid Lore task rollup");
  });

  test("a lower-case constants page has no singleton or bundle rules in 0.3", () => {
    const raw = "---\ntype: constants\ndescription: d\n---\nBody.\n";
    expect(scan(raw, V3).bundleRuleDocs).toEqual([]);
    expect(scan(raw, V2).bundleRuleDocs).toHaveLength(1);
    const second = (text: string, state: typeof V2 | typeof V3) =>
      scan(text, state, ["a.md", "b.md"]).findings.filter((finding) => finding.message.includes("a.md is already one"));
    expect(second(raw, V3)).toEqual([]);
    expect(second(raw, V2).map((finding) => [finding.file, finding.severity])).toEqual([["b.md", "error"]]);
    const declared = raw.replace("constants", "Constants");
    expect(second(declared, V3).map((finding) => [finding.file, finding.severity])).toEqual([["b.md", "warning"]]);
  });

  test("a wrong-kind tasks value links nothing in 0.3", () => {
    expect(declaresTasks({ tasks: 5 }, "0.3")).toBe(false);
    expect(declaresTasks({ tasks: [5] }, "0.3")).toBe(false);
    expect(declaresTasks({}, "0.3")).toBe(false);
    for (const tasks of [[], null, "x-1", ["x-1", 5]]) expect(declaresTasks({ tasks }, "0.3")).toBe(true);
    for (const version of ["0.2", undefined] as const) expect(declaresTasks({ tasks: 5 }, version)).toBe(true);
  });
});

function concept(id: string, frontmatter: Record<string, unknown>, body = "Body.\n"): Concept {
  return { id, path: `${id}.md`, type: String(frontmatter.type), frontmatter, body };
}

describe("text readers", () => {
  const numeric = { type: "Metric", title: 2026, summary: 2027, description: 2028 };
  const pages = [concept("root", { type: "Metric" }, "[n](n.md)\n"), concept("n", numeric)];

  test("0.3 treats a number as absent and never converts it", () => {
    const graph = buildGraph(pages, V3);
    const hit = query(graph, {}).hits.find((item) => item.id === "n");
    expect(hit?.title).toBeUndefined();
    expect(hit?.snippet).toBeUndefined();
    expect(query(graph, { text: "2026" }).hits).toEqual([]);
    expect(buildGraphExport(graph).nodes.find((node) => node.id === "n")?.title).toBeUndefined();
    const neighbor = buildContext(graph, "root").neighbors[0];
    expect(neighbor?.title).toBeUndefined();
    expect(neighbor?.summary).toBeUndefined();
    expect(buildContext(graph, "n").target.title).toBeUndefined();
    expect(generateIndexes(graph).get("index.md")).toContain("[n](n.md)");
    expect(searchableConceptFields(pages[1] as Concept, "0.3").slice(1, 4)).toEqual(["", "", ""]);
  });

  test("0.2 keeps the converted text", () => {
    const graph = buildGraph(pages, V2);
    const hit = query(graph, {}).hits.find((item) => item.id === "n");
    expect(hit?.title).toBe("2026");
    expect(hit?.snippet).toBe("2027");
    expect(buildGraphExport(graph).nodes.find((node) => node.id === "n")?.title).toBe("2026");
    expect(buildContext(graph, "root").neighbors[0]?.summary).toBe("2027");
    expect(generateIndexes(graph).get("index.md")).toContain("[2026](n.md)");
    expect(searchableConceptFields(pages[1] as Concept, "0.2").slice(1, 4)).toEqual(["2026", "2027", "2028"]);
  });
});

describe("lore link never writes a converted value", () => {
  const three = profileForBundle(defaultProfile(), V3);
  const two = profileForBundle(defaultProfile(), V2);

  test("0.3 refuses, names the key and says what to write", () => {
    for (const key of ["tasks", "decisions"] as const) {
      for (const value of [5, [5], "x-1"]) {
        const page = concept("a", { type: "Arc", [key]: value });
        expect(() => assertListWritable(page, key, three)).toThrow(`\`${key}\` in docs/a.md is not a list of strings`);
        expect(page.frontmatter[key]).toEqual(value);
        expect(() => assertListWritable(page, key, two)).not.toThrow();
      }
    }
    // The hint names only text the page holds: YAML read `1.10` as `1.1`, which nobody wrote.
    const hint = (tasks: unknown): string | undefined => {
      try {
        assertListWritable(concept("a", { type: "Arc", tasks }), "tasks", three);
      } catch (err) {
        return (err as LoreError).hint;
      }
      return undefined;
    };
    expect(hint("x-1")).toContain('`tasks: ["x-1"]`');
    expect(hint(["x-1", 1.1])).toContain('`tasks: ["x-1"]`');
    expect(hint(1.1)).toContain('`tasks: ["<id>"]`');
    for (const value of [undefined, null, "", [], ["x-1"]]) {
      expect(() => assertListWritable(concept("a", { type: "Arc", tasks: value }), "tasks", three)).not.toThrow();
    }
  });
});

describe("0.3 editor schema", () => {
  function accepts(profile: Profile, fm: Record<string, unknown>): boolean {
    const compiled = profile.types.get(String(fm.type));
    if (compiled === undefined) throw new Error("unknown type");
    // Zod's reader ignores `maxItems`, so the "empty list is absent" branch would admit every list.
    const schema = JSON.parse(JSON.stringify(schemaForVersion(compiled, profile)), (_key, value) =>
      Array.isArray(value) ? value.filter((branch) => branch?.maxItems !== 0) : value,
    );
    return z.fromJSONSchema(schema).safeParse(fm).success;
  }

  test("refuses pages the reader reports", () => {
    const profile = profileForBundle(defaultProfile(), V3);
    for (const fm of [
      { type: "Reference", generated: { by: "nobody" } },
      { type: "Reference", stale_after: "soon" },
      { type: "Reference", tags: 5 },
      { type: "Attested Computation", parameters: [{ name: "n" }] },
    ]) {
      expect(accepts(profile, fm)).toBe(false);
    }
  });

  test("keeps a project's own tags rule", () => {
    const profile = profileForBundle(job({ tags: { kind: "list", items: { enum: ["a"] } } }), V3);
    expect(accepts(profile, { type: "Job", tags: ["a"] })).toBe(true);
    expect(accepts(profile, { type: "Job", tags: null })).toBe(true);
    expect(accepts(profile, { type: "Job", tags: ["zzz"] })).toBe(false);
    expect(accepts(profile, { type: "Job", tags: "a" })).toBe(true);
    expect(accepts(profile, { type: "Job", tags: "zzz" })).toBe(false);
  });
});
