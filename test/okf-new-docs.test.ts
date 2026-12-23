import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { runExport } from "../src/commands/export";
import { runNew } from "../src/commands/new";
import { runScaffold } from "../src/commands/scaffold";
import { compileAgentContext } from "../src/core/agent-context";
import { loadAgentProfiles } from "../src/core/agent-profile";
import { buildGraph, loadBundle, profileForWrittenFile, readRootIndexFrontmatter } from "../src/core/bundle";
import { checkBundle } from "../src/core/check";
import { conceptSummary } from "../src/core/concept-summary";
import { buildContext } from "../src/core/context";
import { buildExplorerSnapshot } from "../src/core/explorer";
import { generateIndexes, INDEX_BLOCK_BEGIN, INDEX_BLOCK_END } from "../src/core/indexes";
import { loadLadybugProjectionSource } from "../src/core/ladybug-source";
import { defaultProfile, profileForBundle } from "../src/core/profile";
import { buildProjection } from "../src/core/projection";
import { query } from "../src/core/query";
import { buildScaffold } from "../src/core/scaffold";
import { buildNewConcept, builtinTemplateFor } from "../src/core/template";
import { validateFiles } from "../src/core/validate";
import { VERSION } from "../src/meta";
import type { OutputContext } from "../src/output";
import { capture, concept, fakeAdapter, supportOkf03 } from "./helpers";

const V3 = { okfVersion: "0.3", source: "declared" } as const;
const V2 = { okfVersion: "0.2", source: "declared" } as const;
const V3_PROFILE = profileForBundle(defaultProfile(), V3);
const V2_PROFILE = profileForBundle(defaultProfile(), V2);
const TS = "2026-12-22T10:00:00.000Z";
const JSON_CTX: OutputContext = { mode: "json", color: false };
const PLAIN_CTX: OutputContext = { mode: "plain", color: false };

let root: string;
let restore: () => void;

beforeEach(() => {
  restore = supportOkf03();
  root = mkdtempSync(join(tmpdir(), "lore-okf-new-docs-"));
});
afterEach(() => {
  restore();
  rmSync(root, { recursive: true, force: true });
});

function write(rel: string, text: string): void {
  const path = join(root, rel);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

function rootIndex03(title = "Documentation", resource?: string): string {
  const resourceLine = resource === undefined ? "" : `resource: "${resource}"\n`;
  return `---\nokf_version: "0.3"\ntitle: "${title}"\ndescription: "Root index."\n${resourceLine}---\n# ${title}\n`;
}

function freshRoot03(): string {
  const plan = buildScaffold({ timestamp: TS, profile: V3_PROFILE });
  const file = plan.files.find((candidate) => candidate.path === "docs/index.md");
  if (file === undefined) throw new Error("scaffold plan has no root index");
  return file.contents;
}

describe("OKF 0.3 new documents", () => {
  test("a 0.3 root index has a quoted version, no type, and markers", () => {
    const rootIndex = freshRoot03();
    expect(rootIndex).toContain('okf_version: "0.3"\n');
    expect(rootIndex).not.toMatch(/^type:/m);
    expect(rootIndex).toContain(`title: "Documentation"`);
    expect(rootIndex).toContain('description: "Root index of this OKF documentation bundle."');
    expect(rootIndex).toContain(INDEX_BLOCK_BEGIN);
    expect(rootIndex).toContain(INDEX_BLOCK_END);

    // The validator accepts the new root index and check reports no finding on a fresh 0.3 bundle.
    const report = validateFiles([{ path: "docs/index.md", raw: rootIndex }], undefined, V3_PROFILE, V3);
    expect(report.errorCount).toBe(0);
    expect(report.warningCount).toBe(0);
    expect(report.files[0]?.findings).toEqual([]);
    expect(checkBundle([{ path: "index.md", raw: rootIndex }], V3).findings).toEqual([]);
  });

  test("sync can fill a fresh 0.3 root index", () => {
    const fresh = freshRoot03();
    expect(fresh).toContain(`${INDEX_BLOCK_BEGIN}\n\n${INDEX_BLOCK_END}`);
    const graph = buildGraph(
      [
        concept("guide.md", { title: "Guide", description: "Start here." }),
        concept("reference/orders.md", { title: "Orders", description: "How orders are processed." }),
      ],
      V3,
      V3_PROFILE,
    );
    const out = generateIndexes(graph, { existing: new Map([["index.md", fresh]]) });
    const filled = out.get("index.md") ?? "";
    expect(filled).toBe(
      fresh.replace(
        `${INDEX_BLOCK_BEGIN}\n\n${INDEX_BLOCK_END}`,
        `${INDEX_BLOCK_BEGIN}\n- [Guide](guide.md) - Start here.\n- [reference](reference/index.md)\n${INDEX_BLOCK_END}`,
      ),
    );
    expect(generateIndexes(graph, { existing: new Map([["index.md", filled]]) }).get("index.md")).toBe(filled);
  });

  test("a new 0.3 page writes description", () => {
    write("docs/index.md", freshRoot03());
    const stdout = capture();
    const stderr = capture();
    const code = runNew({
      root,
      output: JSON_CTX,
      args: ["reference", "Storage", "--summary", "How storage works."],
      clock: () => new Date(TS),
      stdout,
      stderr,
    });
    expect(code).toBe(0);
    const raw = readFileSync(join(root, "docs/reference/storage.md"), "utf8");
    expect(raw).toContain("description: How storage works.\n");
    expect(raw).not.toContain("summary:");
  });

  test("a new 0.3 page has no warnings", () => {
    const builtInTypes = [...V3_PROFILE.types.keys()];
    expect(builtInTypes.length).toBeGreaterThan(0);
    for (const type of builtInTypes) {
      const built = buildNewConcept({
        docPath: "docs/reference/sample.md",
        type,
        title: "Sample",
        summary: "A one-line summary.",
        timestamp: TS,
        bodyTemplate: builtinTemplateFor(type),
        vars: Object.create(null),
        bundleState: V3,
      });
      expect(built.warnings).toEqual([]);
      expect(built.contents).toContain("description: A one-line summary.\n");
      expect(built.contents).not.toContain("summary:");
      if (type === "Attested Computation") {
        expect(built.contents).toContain("runtime: TODO\n");
      }
    }
  });

  test("description wins, summary is the fallback", () => {
    expect(conceptSummary({ description: "From description.", summary: "From summary." }, "0.3")).toBe(
      "From description.",
    );
    expect(conceptSummary({ summary: "From summary." }, "0.3")).toBe("From summary.");
    expect(conceptSummary({ description: "From description." }, "0.2")).toBeUndefined();
    expect(conceptSummary({ description: "From description.", summary: "From summary." }, "0.2")).toBe("From summary.");

    const graph = buildGraph(
      [
        concept("a.md", { title: "A", description: "From description.", summary: "From summary." }),
        concept("b.md", { title: "B", summary: "From summary." }),
      ],
      V3,
      V3_PROFILE,
    );
    const hits = query(graph).hits;
    expect(hits.find((hit) => hit.id === "a")?.snippet).toBe("From description.");
    expect(hits.find((hit) => hit.id === "b")?.snippet).toBe("From summary.");
  });

  test("0.2 ignores description in snippets", () => {
    const graph = buildGraph(
      [
        concept("a.md", { title: "A", description: "From description.", summary: "From summary." }),
        concept("b.md", { title: "B", description: "From description." }),
      ],
      V2,
      V2_PROFILE,
    );
    const hits = query(graph).hits;
    expect(hits.find((hit) => hit.id === "a")?.snippet).toBe("From summary.");
    expect(hits.find((hit) => hit.id === "b")?.snippet).toBe("B");
  });

  test("init without a profile stays 0.2", () => {
    const plan = buildScaffold({ timestamp: TS });
    const rootIndex = plan.files.find((file) => file.path === "docs/index.md")?.contents ?? "";
    const golden = `---
# yaml-language-server: $schema=../.lore/schemas/reference.schema.json
type: Reference
title: Documentation
summary: Root index of this OKF documentation bundle, created by \`opum-context init\`.
generated:
  by: lore/${VERSION}
  at: ${TS}
okf_version: "0.2"
---

# Documentation

This is the root index of an OKF documentation bundle, created by \`opum-context init\`.
Add concepts under \`docs/\` and link them from here. This file is the bundle's
entry point and the only one that carries \`okf_version\`.
`;
    expect(rootIndex).toBe(golden);
    expect(
      buildScaffold({ timestamp: TS, profile: defaultProfile() }).files.find((f) => f.path === "docs/index.md")
        ?.contents,
    ).toBe(golden);
  });

  test("0.3 writes description and never summary; 0.2 still writes summary", () => {
    const input = {
      docPath: "docs/reference/sample.md",
      type: "Reference",
      title: "Sample",
      summary: "A one-line summary.",
      timestamp: TS,
      bodyTemplate: builtinTemplateFor("Reference"),
      vars: Object.create(null),
    };
    const three = buildNewConcept({ ...input, bundleState: V3 });
    expect(three.contents).toContain("description: A one-line summary.\n");
    expect(three.contents).not.toContain("summary:");
    const two = buildNewConcept({ ...input, bundleState: V2 });
    expect(two.contents).toContain("summary: A one-line summary.\n");
    expect(two.contents).not.toContain("description:");
  });

  test("a number is not shown as description or summary text in 0.3", () => {
    expect(conceptSummary({ description: 2026, summary: "Text." }, "0.3")).toBe("Text.");
    expect(conceptSummary({ description: 2026, summary: 2026 }, "0.3")).toBeUndefined();
    expect(conceptSummary({ description: 2026 }, "0.3")).toBeUndefined();
    expect(conceptSummary({ summary: 2026 }, "0.2")).toBe("2026");

    const linked = { ...concept("b.md", { title: "B", description: "d" }), body: "See [A](a.md).\n" };
    const graph = buildGraph(
      [
        concept("a.md", { title: "A", description: 2026, summary: "Text." }),
        concept("c.md", { title: "C", description: 2026, summary: 2026 }),
        linked,
      ],
      V3,
      V3_PROFILE,
    );
    const hits = query(graph).hits;
    expect(hits.find((hit) => hit.id === "a")?.snippet).toBe("Text.");
    expect(hits.find((hit) => hit.id === "c")?.snippet).toBe("C");
    const context = buildContext(graph, "b", { depth: 1 });
    expect(context.neighbors.find((neighbor) => neighbor.id === "a")?.summary).toBe("Text.");
  });

  test("new --summary with no value or a blank one writes no description", () => {
    write("docs/index.md", freshRoot03());
    for (const [title, summary] of [
      ["No summary", ""],
      ["Blank summary", " "],
    ] as const) {
      const stdout = capture();
      const stderr = capture();
      const code = runNew({
        root,
        output: JSON_CTX,
        args: ["reference", title, "--summary", summary],
        clock: () => new Date(TS),
        stdout,
        stderr,
      });
      expect(code).toBe(0);
      const slug = title.toLowerCase().replace(" ", "-");
      const raw = readFileSync(join(root, `docs/reference/${slug}.md`), "utf8");
      expect(raw).not.toContain("description:");
      expect(stderr.text()).toContain("missing `description`");
    }
  });

  test("query --tag and --status match text only in 0.3", () => {
    const numeric = buildGraph(
      [concept("a.md", { title: "A", tags: ["x", 2026], status: 2026, summary: "s" })],
      V3,
      V3_PROFILE,
    );
    expect(query(numeric, { tags: ["2026"] }).total).toBe(0);
    expect(query(numeric, { status: "2026" }).total).toBe(0);
    expect(query(numeric, { tags: ["x"] }).total).toBe(1);

    const text = buildGraph(
      [concept("a.md", { title: "A", tags: ["2026"], status: "2026", summary: "s" })],
      V3,
      V3_PROFILE,
    );
    expect(query(text, { tags: ["2026"] }).total).toBe(1);
    expect(query(text, { status: "2026" }).total).toBe(1);

    const old = buildGraph(
      [concept("a.md", { title: "A", tags: ["x", 2026], status: 2026, summary: "s" })],
      V2,
      V2_PROFILE,
    );
    expect(query(old, { tags: ["2026"] }).total).toBe(1);
    expect(query(old, { status: "2026" }).total).toBe(1);
  });

  test("two 0.3 bundles with the same docs folder name get different ids", async () => {
    const graph = buildGraph([concept("a.md", { title: "A", summary: "s" })], V3, V3_PROFILE);
    const projectionId = (rootIndex: Record<string, unknown>): string => {
      const projection = buildProjection({
        graph,
        tasks: [],
        sourceAdapterVersion: null,
        docsRoot: "docs",
        okfVersion: "0.3",
        exporterVersion: "1.0.0",
        gitCommit: null,
        generatedAt: null,
        rootIndex,
      });
      const manifest = projection.records.find((record) => record.record === "manifest");
      return (manifest?.bundle as { id: string }).id;
    };
    const alpha = projectionId({ title: "Alpha", okf_version: "0.3", resource: "https://example.test/alpha" });
    expect(projectionId({ title: "Alpha", okf_version: "0.3", resource: "https://example.test/alpha" })).toBe(alpha);
    expect(projectionId({ title: "Beta", okf_version: "0.3", resource: "https://example.test/alpha" })).not.toBe(alpha);
    expect(projectionId({ title: "Alpha", okf_version: "0.3.1", resource: "https://example.test/alpha" })).not.toBe(
      alpha,
    );
    expect(projectionId({ title: "Alpha", okf_version: "0.3", resource: "https://example.test/beta" })).not.toBe(alpha);

    // 0.1 and 0.2 ids stay exactly as they were: rootIndex is ignored for them.
    const oldGraph = buildGraph(
      [concept("index.md", { title: "Docs", summary: "s" }), concept("a.md", { title: "A", summary: "s" })],
      V2,
      V2_PROFILE,
    );
    const base = {
      graph: oldGraph,
      tasks: [],
      sourceAdapterVersion: null,
      docsRoot: "docs",
      okfVersion: "0.2",
      exporterVersion: "1.0.0",
      gitCommit: null,
      generatedAt: null,
    };
    const manifestOf = (input: typeof base & { rootIndex?: Record<string, unknown> }) =>
      buildProjection(input).records.find((record) => record.record === "manifest");
    expect(manifestOf({ ...base, rootIndex: { title: "Other", okf_version: "0.3" } })).toEqual(manifestOf(base));

    // The export command reads the 0.3 root index itself and gives the two bundles different ids.
    const exportId = async (title: string): Promise<string> => {
      const dir = mkdtempSync(join(tmpdir(), `lore-okf-new-docs-${title}-`));
      try {
        mkdirSync(join(dir, ".opum/context"), { recursive: true });
        writeFileSync(join(dir, ".opum/context/config.toml"), '[tracker]\nbackend = "none"\n');
        const path = join(dir, "docs/index.md");
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, rootIndex03(title, "https://example.test/repo"));
        const stdout = capture();
        expect(
          await runExport({
            root: dir,
            output: PLAIN_CTX,
            args: [],
            stdout,
            resolveGitCommit: () => null,
          }),
        ).toBe(0);
        const manifest = JSON.parse(stdout.text().split("\n")[0] as string) as { bundle: { id: string } };
        return manifest.bundle.id;
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    };
    expect(await exportId("Alpha")).not.toBe(await exportId("Beta"));
  });

  test("scaffold mkdocs writes docs/tags.md in the bundle's 0.3 form", () => {
    write("docs/index.md", freshRoot03());
    const code = runScaffold({
      root,
      output: JSON_CTX,
      args: ["mkdocs"],
      stdout: capture(),
      clock: () => new Date(TS),
    });
    expect(code).toBe(0);
    const raw = readFileSync(join(root, "docs/tags.md"), "utf8");
    expect(raw).toContain("description: Autogenerated tag index");
    expect(raw).not.toContain("summary:");
    // Written by the 0.3 profile, as `new` writes it: the time is quoted, so it stays text for every reader.
    expect(raw).toContain(`  at: "${TS}"\n`);
  });

  test("query --field keeps numbers and booleans in 0.3 and text keys stay text-only", () => {
    write("docs/index.md", freshRoot03());
    write(
      "docs/reference/numeric.md",
      "---\ntype: Widget\ntitle: Numeric\npriority: 1.10\nactive: true\nwhen: 2026-01-02\n---\nBody.\n",
    );
    write(
      "docs/reference/text.md",
      "---\ntype: Widget\ntitle: 2026\ndescription: 2026\nsummary: 2026\ntags:\n  - 2026\nstatus: 2026\n---\nBody.\n",
    );
    const graph = loadBundle(join(root, "docs"), { frontmatterLint: false });
    expect(graph.state.okfVersion).toBe("0.3");
    const hits = (fields: { key: string; value: string }[]) => query(graph, { fields }).hits.map((hit) => hit.id);
    expect(hits([{ key: "priority", value: "1.10" }])).toEqual(["reference/numeric"]);
    expect(hits([{ key: "priority", value: "1.1" }])).toEqual([]);
    expect(hits([{ key: "active", value: "true" }])).toEqual(["reference/numeric"]);
    expect(hits([{ key: "when", value: "2026-01-02" }])).toEqual(["reference/numeric"]);
    for (const key of ["title", "description", "summary", "tags", "status"]) {
      expect(hits([{ key, value: "2026" }])).toEqual([]);
    }
  });

  test("query --field finds no null in 0.3, and finds the quoted text null", () => {
    write("docs/index.md", freshRoot03());
    const page = (value: string): string => `---\ntype: Widget\ntitle: Nulls\nx-example:${value}\n---\nBody.\n`;
    const nulls = {
      word: " null",
      capital: " Null",
      upper: " NULL",
      tilde: " ~",
      empty: "",
      list: "\n  - null\n  - ~",
    };
    for (const [name, value] of Object.entries(nulls)) write(`docs/reference/${name}.md`, page(value));
    write("docs/reference/quoted.md", page(' "null"'));
    const graph = loadBundle(join(root, "docs"), { frontmatterLint: false });
    const hits = (value: string) =>
      query(graph, { fields: [{ key: "x-example", value }] })
        .hits.map((hit) => hit.id)
        .sort();
    expect(hits("null")).toEqual(["reference/quoted"]);
    expect(hits("~")).toEqual([]);
    expect(hits("")).toEqual([]);
  });

  /** Whether `query --field x-example=null` finds a 0.3 page whose `x-example` is written as `value`. */
  function findsNull(value: string): boolean {
    write("docs/index.md", freshRoot03());
    write("docs/reference/one.md", `---\ntype: Widget\ntitle: One\nx-example: ${value}\n---\nBody.\n`);
    const graph = loadBundle(join(root, "docs"), { frontmatterLint: false });
    expect(graph.concepts.has("reference/one")).toBe(true);
    return query(graph, { fields: [{ key: "x-example", value: "null" }] }).total === 1;
  }

  test("query --field finds no anchored null in 0.3, and finds anchored text", () => {
    expect(findsNull("&none null")).toBe(false);
    expect(findsNull("[&none null]")).toBe(false);
    expect(findsNull('&text "null"')).toBe(true);
  });

  test("query --field finds no null with a null tag in 0.3", () => {
    expect(findsNull("!!null null")).toBe(false);
    expect(findsNull("&none !!null null")).toBe(false);
    expect(findsNull('!!null "null"')).toBe(false);
    expect(findsNull("!<tag:yaml.org,2002:null> null")).toBe(false);
  });

  test("query --field finds null tagged as text in 0.3", () => {
    expect(findsNull("!!str null")).toBe(true);
    expect(findsNull("&text !!str null")).toBe(true);
    expect(findsNull("! null")).toBe(true);
    // With a second text in the list, the answer comes from the text in the file alone.
    expect(findsNull("[!!str null, other]")).toBe(true);
  });

  test("query --field finds list items that are aliases or block text in 0.3", () => {
    write("docs/index.md", freshRoot03());
    write(
      "docs/reference/mixed.md",
      [
        "---",
        "type: Widget",
        "title: Mixed",
        "x-number: &num 1.10",
        "x-mixed:",
        "  - plain",
        "  - *num",
        "x-block-source: &blocked |-",
        "  block text",
        "x-block-list:",
        "  - plain",
        "  - |-",
        "    block item",
        "x-block-alias:",
        "  - plain",
        "  - *blocked",
        "x-top-alias: *num",
        "---",
        "Body.",
        "",
      ].join("\n"),
    );
    const graph = loadBundle(join(root, "docs"), { frontmatterLint: false });
    const hits = (key: string, value: string) => query(graph, { fields: [{ key, value }] }).hits.map((hit) => hit.id);
    expect(hits("x-mixed", "plain")).toEqual(["reference/mixed"]);
    expect(hits("x-mixed", "1.10")).toEqual(["reference/mixed"]);
    expect(hits("x-mixed", "1.1")).toEqual([]);
    expect(hits("x-block-list", "block item")).toEqual(["reference/mixed"]);
    expect(hits("x-block-alias", "block text")).toEqual(["reference/mixed"]);
    expect(hits("x-top-alias", "1.10")).toEqual(["reference/mixed"]);
  });

  test("the root index frontmatter is not read through a symlink that leaves the bundle", () => {
    write("outside.md", rootIndex03("Outside title"));
    mkdirSync(join(root, "docs"), { recursive: true });
    symlinkSync(join(root, "outside.md"), join(root, "docs/index.md"));
    expect(readRootIndexFrontmatter(root, "0.3")).toBeNull();
  });

  test.skipIf(process.platform === "win32")(
    "an in-bundle root index symlink is read for 0.3 and ignored for 0.2",
    () => {
      write("docs/meta/root.md", rootIndex03("In-bundle title"));
      symlinkSync("meta/root.md", join(root, "docs/index.md"));
      expect(readRootIndexFrontmatter(root, "0.3")).toMatchObject({
        title: "In-bundle title",
        description: "Root index.",
      });
      expect(readRootIndexFrontmatter(root, "0.2")).toBeNull();
      expect(profileForWrittenFile(root, defaultProfile()).okfVersion).toBe("0.3");
      const stdout = capture();
      const stderr = capture();
      const code = runNew({
        root,
        output: JSON_CTX,
        args: ["reference", "Storage", "--summary", "How storage works."],
        clock: () => new Date(TS),
        stdout,
        stderr,
      });
      expect(code).toBe(0);
      expect(readFileSync(join(root, "docs/reference/storage.md"), "utf8")).toContain(
        "description: How storage works.\n",
      );
    },
  );

  test("ladybug-source reads the 0.3 root index and the explorer shows its title and description", async () => {
    write("docs/index.md", rootIndex03("Root Title", "https://example.test/repo"));
    write(
      "docs/reference/a.md",
      "---\ntype: Reference\ntitle: A\ndescription: From description.\nsummary: From summary.\n---\nBody.\n",
    );
    const source = await loadLadybugProjectionSource({
      root,
      ladybugVersion: "0.19.0",
      ladybugStorageVersion: "43",
      adapter: fakeAdapter([], { listTasks: "ok" }),
      resolveGitCommit: () => null,
    });
    expect(source.rootIndex?.title).toBe("Root Title");
    const snapshot = buildExplorerSnapshot(source);
    expect(snapshot.facts.repositories[0]?.displayName).toBe("Root Title");
    expect(snapshot.facts.concepts.find((record) => record.conceptId === "reference/a")?.summary).toBe(
      "From description.",
    );
  });

  test("agent context ranks a 0.3 source by its description", () => {
    write("docs/index.md", freshRoot03());
    write("docs/guides/a.md", "---\ntype: Reference\ntitle: A\ndescription: zebra\n---\n# A\n\nNothing else.\n");
    write(
      ".opum/context/agents/reader.toml",
      'schema_version = 1\nname = "reader"\ndescription = "Reads."\nkind = "specialist"\nmax_tokens = 4000\nsources = ["guides/a"]\n',
    );
    const pack = compileAgentContext(
      loadAgentProfiles(root),
      loadBundle(join(root, "docs"), { frontmatterLint: false }),
      "reader",
      "zebra",
    );
    expect(pack.sections.find((item) => item.conceptId === "guides/a")?.score).toBeGreaterThan(0);
  });

  test("the new 0.3 and 0.2 root indexes use opum-context, not lore init", () => {
    const rootIndex = freshRoot03();
    expect(rootIndex).toContain("opum-context");
    expect(rootIndex).not.toContain("lore init");
    const older = buildScaffold({ timestamp: TS }).files.find((file) => file.path === "docs/index.md")?.contents ?? "";
    expect(older).toContain("`opum-context init`");
    expect(older).not.toContain("lore init");
  });
});
