import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readIndexBytes } from "../src/commands/discover";
import { buildGraph, type Edge, loadBundle } from "../src/core/bundle";
import { parseConcept } from "../src/core/concept";
import { okfPathFields, okfPathTarget } from "../src/core/okf-paths";
import { defaultProfile, profileForBundle } from "../src/core/profile";
import { WarningCollector } from "../src/errors";

const V3 = { okfVersion: "0.3", source: "declared" } as const;
const V2 = { okfVersion: "0.2", source: "declared" } as const;
const PROFILE3 = profileForBundle(defaultProfile(), V3);
const PROFILE2 = profileForBundle(defaultProfile(), V2);

const roots: string[] = [];

afterAll(() => {
  for (const root of roots) {
    rmSync(root, { recursive: true, force: true });
  }
});

function makeRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "lore-okf-paths-"));
  roots.push(root);
  return root;
}

function fixture(files: Record<string, string>): string {
  const root = makeRoot();
  for (const [rel, contents] of Object.entries(files)) {
    const abs = join(root, rel);
    mkdirSync(join(abs, ".."), { recursive: true });
    writeFileSync(abs, contents);
  }
  return root;
}

function page3(path: string, frontmatter: string, body = ""): ReturnType<typeof parseConcept> {
  return parseConcept(path, `---\n${frontmatter}\n---\n${body}`, { bundleState: V3, profile: PROFILE3 });
}

function reference3(path: string): ReturnType<typeof parseConcept> {
  return page3(path, "type: Reference\nsummary: Reference page.");
}

function edgesFrom(edges: readonly Edge[], from: string): Edge[] {
  return edges.filter((edge) => edge.from === from);
}

describe("OKF 0.3 paths", () => {
  test("root index with only okf_version loads", () => {
    const root = fixture({
      "index.md": '---\nokf_version: "0.3"\n---\n',
    });
    const warnings = new WarningCollector();
    const graph = loadBundle(root, { state: V3, profile: PROFILE3, warnings });
    expect(graph.state).toEqual(V3);
    expect([...graph.concepts.keys()]).toEqual([]);
    expect(warnings.list()).toEqual([]);
  });

  test("index.md and log.md at any level are never concepts", () => {
    const root = fixture({
      "index.md": '---\nokf_version: "0.3"\n---\n',
      "log.md": "---\ntype: Reference\nsummary: Root log.\n---\nbody\n",
      "adr/index.md": "---\ntype: Reference\nsummary: Sub index.\n---\nbody\n",
      "adr/log.md": "---\ntype: Reference\nsummary: Sub log.\n---\nbody\n",
      "other/Index.md": "---\ntype: Reference\nsummary: Ordinary page.\n---\nbody\n",
      "adr/a.md": "---\ntype: Reference\nsummary: A page.\n---\nbody\n",
    });
    const graph = loadBundle(root, { state: V3, profile: PROFILE3 });
    expect([...graph.concepts.keys()]).toEqual(["adr/a", "other/Index"]);
  });

  test("dot-paths are outside a 0.3 bundle", () => {
    const root = fixture({
      ".obsidian/x.md": "---\ntype: Reference\nsummary: Hidden.\n---\nbody\n",
      ".hidden/a.md": "---\ntype: Reference\nsummary: Hidden dir.\n---\nbody\n",
      "visible/.dot.md": "---\ntype: Reference\nsummary: Hidden file.\n---\nbody\n",
      "visible/page.md": "---\ntype: Reference\nsummary: Visible.\n---\nbody\n",
    });
    const graph = loadBundle(root, { state: V3, profile: PROFILE3 });
    expect([...graph.concepts.keys()]).toEqual(["visible/page"]);
  });

  test.skipIf(process.platform === "win32")("a symlink out of the bundle root is not read", () => {
    const outside = makeRoot();
    mkdirSync(join(outside, "nested"), { recursive: true });
    writeFileSync(join(outside, "nested", "hidden.md"), "---\ntype: Reference\nsummary: Outside.\n---\nOutside.\n");
    const root = fixture({
      "page.md": "---\ntype: Reference\nsummary: Inside.\n---\nInside.\n",
    });
    symlinkSync(outside, join(root, "external"), "dir");
    const warnings = new WarningCollector();
    const graph = loadBundle(root, { state: V3, profile: PROFILE3, warnings });
    expect([...graph.concepts.keys()]).toEqual(["page"]);
    expect(warnings.list().some((warning) => warning.includes("external") && warning.includes("symlink"))).toBe(true);
  });

  test.skipIf(process.platform === "win32")("a file symlink inside the root is not followed", () => {
    const root = fixture({
      "real.md": "---\ntype: Reference\nsummary: Real.\n---\nReal.\n",
    });
    symlinkSync("real.md", join(root, "alias.md"), "file");
    const warnings = new WarningCollector();
    const graph = loadBundle(root, { state: V3, profile: PROFILE3, warnings });
    expect([...graph.concepts.keys()]).toEqual(["real"]);
    expect(warnings.list()).toEqual(["skipping symlink alias.md: symlinks are not followed"]);
  });

  test.skipIf(process.platform === "win32")("a file symlink that leaves the root is not read", () => {
    const outside = fixture({
      "outside.md": "---\ntype: Reference\nsummary: Outside.\n---\nOutside.\n",
    });
    const root = fixture({
      "inside.md": "---\ntype: Reference\nsummary: Inside.\n---\nInside.\n",
    });
    symlinkSync(join(outside, "outside.md"), join(root, "leak.md"), "file");
    const warnings = new WarningCollector();
    const graph = loadBundle(root, { state: V3, profile: PROFILE3, warnings });
    expect([...graph.concepts.keys()]).toEqual(["inside"]);
    expect(warnings.list()).toEqual(["skipping symlink leak.md: symlinks are not followed"]);
  });

  test.skipIf(process.platform === "win32")("a dot-named symlink gives no warning in 0.3", () => {
    const root = fixture({
      "page.md": "---\ntype: Reference\nsummary: Inside.\n---\nInside.\n",
    });
    symlinkSync("page.md", join(root, ".link.md"), "file");
    const warnings3 = new WarningCollector();
    const graph = loadBundle(root, { state: V3, profile: PROFILE3, warnings: warnings3 });
    expect([...graph.concepts.keys()]).toEqual(["page"]);
    expect(warnings3.list()).toEqual([]);
    const warnings2 = new WarningCollector();
    loadBundle(root, { state: V2, profile: PROFILE2, warnings: warnings2 });
    expect(warnings2.list()).toEqual(["skipping symlink .link.md: symlinks are not followed"]);
  });

  test("bare path does not resolve from root", () => {
    const source = page3(
      "adr/a.md",
      "type: Reference\nsummary: Source.\nresource: adr/b\nsuperseded_by: adr/b\nsources:\n  - resource: adr/b.md",
    );
    const target = reference3("adr/b.md");
    const graph = buildGraph([source, target], V3, PROFILE3);
    expect(edgesFrom(graph.edges, "adr/a")).toEqual([{ from: "adr/a", to: null, target: "adr/b.md", kind: "sources" }]);
  });

  test("a path starting with / resolves from the root", () => {
    const graph = buildGraph(
      [
        page3(
          "adr/a.md",
          "type: Reference\nsummary: A.\nresource: /adr/b.md",
          "[inline](/adr/b.md) and [ref][b]\n\n[b]: /adr/b.md\n",
        ),
        page3("adr/encoded.md", "type: Reference\nsummary: Encoded.\nsources:\n  - resource: /my%20page.md"),
        page3("adr/bad.md", 'type: Reference\nsummary: Bad.\nresource: "/a%zz.md"'),
        page3("adr/fragment.md", 'type: Reference\nsummary: Fragment.\nresource: "#x"'),
        page3("adr/protocol.md", 'type: Reference\nsummary: Protocol.\nresource: "//host/x.md"'),
        reference3("adr/b.md"),
        reference3("my page.md"),
      ],
      V3,
      PROFILE3,
    );
    expect(edgesFrom(graph.edges, "adr/a")).toEqual([
      { from: "adr/a", to: "adr/b", target: "/adr/b.md", kind: "sources" },
      { from: "adr/a", to: "adr/b", target: "/adr/b.md", kind: "link" },
      { from: "adr/a", to: "adr/b", target: "/adr/b.md", kind: "link" },
    ]);
    expect(edgesFrom(graph.edges, "adr/encoded")).toEqual([
      { from: "adr/encoded", to: "my page", target: "/my%20page.md", kind: "sources" },
    ]);
    expect(edgesFrom(graph.edges, "adr/bad")).toEqual([
      { from: "adr/bad", to: null, target: "/a%zz.md", kind: "sources" },
    ]);
    expect(edgesFrom(graph.edges, "adr/fragment")).toEqual([]);
    expect(edgesFrom(graph.edges, "adr/protocol")).toEqual([]);
  });

  test("each path field gives an edge", () => {
    const source = page3(
      "adr/a.md",
      [
        "type: Attested Computation",
        "summary: A computation.",
        "runtime: bigquery",
        "superseded_by: /adr/sup.md",
        "resource: b.md",
        "sources:",
        "  - resource: /adr/src.md",
        "computation: /adr/comp.md",
        "executor:",
        "  resource: /adr/exec.md",
        "attester:",
        "  resource: /adr/att.md",
      ].join("\n"),
    );
    const descriptor = page3(
      "adr/desc.md",
      "type: Reference\nsummary: Descriptor.\nsources:\n  - resource: orders table",
    );
    const graph = buildGraph(
      [
        source,
        descriptor,
        reference3("adr/sup.md"),
        reference3("adr/b.md"),
        reference3("adr/src.md"),
        reference3("adr/comp.md"),
        reference3("adr/exec.md"),
        reference3("adr/att.md"),
      ],
      V3,
      PROFILE3,
    );
    expect(edgesFrom(graph.edges, "adr/a")).toEqual([
      { from: "adr/a", to: "adr/sup", target: "/adr/sup.md", kind: "superseded_by" },
      { from: "adr/a", to: "adr/b", target: "b.md", kind: "sources" },
      { from: "adr/a", to: "adr/src", target: "/adr/src.md", kind: "sources" },
      { from: "adr/a", to: "adr/comp", target: "/adr/comp.md", kind: "sources" },
      { from: "adr/a", to: "adr/exec", target: "/adr/exec.md", kind: "sources" },
      { from: "adr/a", to: "adr/att", target: "/adr/att.md", kind: "sources" },
    ]);
    expect(edgesFrom(graph.edges, "adr/desc")).toEqual([]);

    const single = okfPathFields({ type: "Reference", sources: { resource: "/adr/src.md" } });
    expect(single).toHaveLength(1);
    expect(single[0]?.path).toEqual(["sources", "resource"]);
    expect(single[0]?.value).toBe("/adr/src.md");
    expect(
      okfPathFields({
        type: "Attested Computation",
        computation: "/adr/comp.md",
        executor: { resource: "/adr/exec.md" },
        attester: { resource: "/adr/att.md" },
      }).map((field) => field.path),
    ).toEqual([["computation"], ["executor", "resource"], ["attester", "resource"]]);
    expect(
      okfPathFields({
        type: "attested computation",
        computation: "/adr/comp.md",
        executor: { resource: "/adr/exec.md" },
        attester: { resource: "/adr/att.md" },
      }),
    ).toEqual([]);
  });

  test("paths are case-sensitive", () => {
    const source = page3("adr/a.md", "type: Reference\nsummary: Case.\nresource: /adr/B.md");
    const target = reference3("adr/b.md");
    const graph = buildGraph([source, target], V3, PROFILE3);
    expect(edgesFrom(graph.edges, "adr/a")).toEqual([
      { from: "adr/a", to: null, target: "/adr/B.md", kind: "sources" },
    ]);
  });

  test("a path that leaves the bundle is external", () => {
    const source = page3("adr/a.md", "type: Reference\nsummary: Escape.\nresource: ../../x.md", "[up](../../x.md)\n");
    const graph = buildGraph([source], V3, PROFILE3);
    expect(edgesFrom(graph.edges, "adr/a")).toEqual([]);
    expect(okfPathTarget("../../x.md", "adr")).toBeNull();
  });

  test("a link to index.md or log.md gives no edge", () => {
    const graph = buildGraph(
      [
        page3(
          "adr/a.md",
          "type: Reference\nsummary: Links.",
          "[i](../index.md) [l](../log.md) [ri](/index.md) [rl](/adr/log.md)\n",
        ),
        reference3("index.md"),
        reference3("log.md"),
        reference3("adr/index.md"),
        reference3("adr/log.md"),
      ],
      V3,
      PROFILE3,
    );
    expect(graph.edges).toEqual([]);
  });

  test("specs and supersedes keep bare ids", () => {
    const source = page3(
      "adr/a.md",
      [
        "type: Reference",
        "summary: Refs.",
        "specs:",
        "  - specs/s",
        "supersedes:",
        "  - specs/s",
        "relations:",
        "  - kind: requires",
        "    target: specs/s",
      ].join("\n"),
    );
    const target = reference3("specs/s.md");
    const graph = buildGraph([source, target], V3, PROFILE3);
    expect(edgesFrom(graph.edges, "adr/a")).toEqual([
      { from: "adr/a", to: "specs/s", target: "specs/s", kind: "specs" },
      { from: "adr/a", to: "specs/s", target: "specs/s", kind: "supersedes" },
      { from: "adr/a", to: "specs/s", target: "specs/s", kind: "requires", relationOrdinal: 0 },
    ]);
  });

  test("0.2 keeps the root fallback", () => {
    const source = parseConcept(
      "adr/a.md",
      "---\ntype: Reference\nsummary: Source.\nsources:\n  - resource: adr/b.md\n---\nBody.\n",
      { bundleState: V2, profile: PROFILE2 },
    );
    const target = parseConcept("adr/b.md", "---\ntype: Reference\nsummary: Target.\n---\nBody.\n", {
      bundleState: V2,
      profile: PROFILE2,
    });
    const graph = buildGraph([source, target], V2, PROFILE2);
    expect(edgesFrom(graph.edges, "adr/a")).toEqual([
      { from: "adr/a", to: "adr/b", target: "adr/b.md", kind: "sources" },
    ]);
  });

  test("0.2 keeps a case-insensitive .md body link", () => {
    const source = parseConcept("adr/a.md", "---\ntype: Reference\nsummary: Link.\n---\n[b](b.MD)\n", {
      bundleState: V2,
      profile: PROFILE2,
    });
    const target = parseConcept("adr/b.md", "---\ntype: Reference\nsummary: Target.\n---\nBody.\n", {
      bundleState: V2,
      profile: PROFILE2,
    });
    const graph = buildGraph([source, target], V2, PROFILE2);
    expect(edgesFrom(graph.edges, "adr/a")).toEqual([{ from: "adr/a", to: "adr/b", target: "b.MD", kind: "link" }]);
  });

  test("a 0.3 body link needs the exact .md suffix", () => {
    const source = page3(
      "adr/a.md",
      "type: Reference\nsummary: Case.\nresource: /adr/b.MD",
      "[inline](b.MD) [ref][r]\n\n[r]: b.MD\n[exact](b.md)\n",
    );
    const target = reference3("adr/b.md");
    const graph = buildGraph([source, target], V3, PROFILE3);
    expect(edgesFrom(graph.edges, "adr/a")).toEqual([{ from: "adr/a", to: "adr/b", target: "b.md", kind: "link" }]);
  });

  test("a sources resource with whitespace is a scope description", () => {
    const source = page3(
      "adr/a.md",
      "type: Reference\nsummary: Scope.\nsources:\n  - resource: all tables in catalog.md",
    );
    const graph = buildGraph([source, reference3("adr/catalog.md")], V3, PROFILE3);
    expect(edgesFrom(graph.edges, "adr/a")).toEqual([]);
  });

  test("a path from the page's place in the repository may leave and re-enter the root", () => {
    const source = page3(
      "adr/a.md",
      "type: Reference\nsummary: Out and back.\nresource: ../../docs/adr/b.md",
      "[b](../../docs/adr/b.md)\n",
    );
    const graph = buildGraph([source, reference3("adr/b.md")], V3, PROFILE3);
    expect(edgesFrom(graph.edges, "adr/a")).toEqual([
      { from: "adr/a", to: "adr/b", target: "../../docs/adr/b.md", kind: "sources" },
      { from: "adr/a", to: "adr/b", target: "../../docs/adr/b.md", kind: "link" },
    ]);
    expect(okfPathTarget("../../docs/adr/b.md", "adr")).toBe("adr/b.md");
    expect(okfPathTarget("../../../docs/adr/b.md", "adr")).toBeNull();
  });

  test("two fields naming one page with the same kind give one edge", () => {
    const source = page3(
      "adr/a.md",
      [
        "type: Reference",
        "summary: Duplicate fields.",
        "resource: /adr/b.md",
        "sources:",
        "  - resource: b.md",
        "  - resource: /adr/b.md",
      ].join("\n"),
      "[b](b.md)\n",
    );
    const graph = buildGraph([source, reference3("adr/b.md")], V3, PROFILE3);
    expect(edgesFrom(graph.edges, "adr/a")).toEqual([
      { from: "adr/a", to: "adr/b", target: "/adr/b.md", kind: "sources" },
      { from: "adr/a", to: "adr/b", target: "b.md", kind: "link" },
    ]);
  });

  test("fields pointing to reserved files give no edge", () => {
    const source = page3(
      "adr/a.md",
      [
        "type: Attested Computation",
        "summary: Reserved targets.",
        "runtime: bigquery",
        "superseded_by: /log.md",
        "resource: /adr/index.md",
        "sources:",
        "  - resource: index.md",
        "computation: /adr/log.md",
        "executor:",
        "  resource: /index.md",
        "attester:",
        "  resource: log.md",
      ].join("\n"),
    );
    const graph = buildGraph(
      [source, reference3("index.md"), reference3("log.md"), reference3("adr/index.md"), reference3("adr/log.md")],
      V3,
      PROFILE3,
    );
    expect(edgesFrom(graph.edges, "adr/a")).toEqual([]);
  });

  test("readIndexBytes takes includeDotPaths", () => {
    const root = fixture({
      "index.md": "root",
      "adr/index.md": "adr",
      ".hidden/index.md": "hidden",
    });
    expect([...readIndexBytes(root).keys()]).toEqual([".hidden/index.md", "adr/index.md", "index.md"]);
    expect([...readIndexBytes(root, false).keys()]).toEqual(["adr/index.md", "index.md"]);
  });
});
