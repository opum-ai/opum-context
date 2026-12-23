import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import { fromMarkdown } from "mdast-util-from-markdown";
import { runCheck } from "../src/commands/check";
import { buildPostRenameGraph, runRename } from "../src/commands/rename";
import { type ReplaceReport, runReplace } from "../src/commands/replace";
import { runSupersede } from "../src/commands/supersede";
import { buildGraph, walkMdast } from "../src/core/bundle";
import { checkBundle } from "../src/core/check";
import { type Concept, parseConcept, splitRawConcept } from "../src/core/concept";
import { decodeTarget, isExternalTarget, pathPart } from "../src/core/links";
import { defaultProfile, profileForBundle } from "../src/core/profile";
import { repointIndexLinks, rewriteInbound } from "../src/core/rewrite";
import { EXIT_OK } from "../src/errors";
import type { OutputContext } from "../src/output";
import { capture } from "./helpers";

const V3 = { okfVersion: "0.3", source: "declared" } as const;
const V2 = { okfVersion: "0.2", source: "declared" } as const;
const PROFILE3 = profileForBundle(defaultProfile(), V3);
const JSON_CTX: OutputContext = { mode: "json", color: false };

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "lore-okf-rewrite-"));
  mkdirSync(join(root, "docs"), { recursive: true });
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function writeDoc(rel: string, contents: string): void {
  const abs = join(root, "docs", rel);
  mkdirSync(join(abs, ".."), { recursive: true });
  writeFileSync(abs, contents);
}

function readDoc(rel: string): string {
  return readFileSync(join(root, "docs", rel), "utf8");
}

function page3(path: string, frontmatter: string, body = ""): Concept {
  return parseConcept(path, `---\n${frontmatter}\n---\n${body}`, { bundleState: V3, profile: PROFILE3 });
}

function ref3(path: string): Concept {
  return page3(path, "type: Reference\nsummary: Reference page.");
}

function graph3(concepts: readonly Concept[]) {
  return buildGraph(concepts, V3, PROFILE3);
}

function writesByPath(plan: ReturnType<typeof rewriteInbound>): Map<string, string> {
  return new Map(plan.writes.map((write) => [write.path, write.bytes]));
}

async function renameCmd(args: string[]) {
  const stdout = capture();
  const stderr = capture();
  const code = await runRename({
    root,
    output: JSON_CTX,
    args,
    stdout,
    stderr,
    backend: "backlog" as const,
    bundleState: V3,
  });
  return { code, stdout, stderr };
}

function supersedeCmd(args: string[]) {
  const stdout = capture();
  const stderr = capture();
  const code = runSupersede({ root, output: JSON_CTX, args, stdout, stderr, bundleState: V3 });
  return { code, stdout, stderr };
}

function replaceCmd(args: string[], state: typeof V3 | typeof V2 = V3) {
  const stdout = capture();
  const stderr = capture();
  const code = runReplace({ root, output: JSON_CTX, args, stdout, stderr, bundleState: state });
  return { code, stdout, stderr };
}

function replaceCmdOnDisk(args: string[]) {
  const stdout = capture();
  const stderr = capture();
  const code = runReplace({ root, output: JSON_CTX, args, stdout, stderr });
  return { code, stdout, stderr };
}

function listFiles(dir: string, prefix = ""): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
    if (entry.isDirectory()) {
      files.push(...listFiles(join(dir, entry.name), rel));
    } else if (entry.isFile()) {
      files.push(rel);
    }
  }
  return files;
}

/**
 * Count body links (inline, reference, images) in docs whose target is a missing bundle file. In an
 * old bundle a used `[^…]` definition counts, as `check` counts it; in 0.3 it is a footnote.
 */
function unresolvedLinkCount(version: "0.2" | "0.3" = "0.3"): number {
  const docsRoot = join(root, "docs");
  const files = listFiles(docsRoot);
  const members = new Set(files);
  let unresolved = 0;
  for (const rel of files) {
    if (!rel.endsWith(".md")) {
      continue;
    }
    const body = splitRawConcept(readFileSync(join(docsRoot, rel), "utf8")).body;
    const tree = fromMarkdown(body);
    const definitions = new Map<string, string>();
    const events: Array<{ kind: "url" | "ref"; value: string }> = [];
    walkMdast(tree, (node) => {
      if (node.type === "definition") {
        const footnote = version === "0.3" && node.identifier.startsWith("^");
        if (!footnote && !definitions.has(node.identifier)) {
          definitions.set(node.identifier, node.url);
        }
      } else if (node.type === "link" || node.type === "image") {
        events.push({ kind: "url", value: node.url });
      } else if (node.type === "linkReference" || node.type === "imageReference") {
        events.push({ kind: "ref", value: node.identifier });
      }
    });
    for (const event of events) {
      const target = event.kind === "url" ? event.value : definitions.get(event.value);
      if (target === undefined) {
        continue;
      }
      const trimmed = target.trim();
      if (trimmed === "" || isExternalTarget(trimmed)) {
        continue;
      }
      const rawPath = pathPart(trimmed);
      if (rawPath === "" || isExternalTarget(rawPath)) {
        continue;
      }
      const decoded = decodeTarget(rawPath);
      if (decoded === "") {
        continue;
      }
      const resolved = decoded.startsWith("/")
        ? posix.normalize(decoded.slice(1))
        : posix.normalize(posix.join(posix.dirname(rel), decoded));
      if (resolved === ".." || resolved.startsWith("../")) {
        continue; // outside the bundle: never read from disk, not a broken link
      }
      const isFolder = resolved.endsWith("/") && files.some((file) => file.startsWith(resolved));
      if (!members.has(resolved) && !isFolder) {
        unresolved++;
      }
    }
  }
  return unresolved;
}

/** Resolve a destination authored in a docs-relative file to its repository path. */
function resolvedRepoTarget(fromRel: string, destination: string): string | null {
  const trimmed = destination.trim();
  if (trimmed === "" || isExternalTarget(trimmed)) {
    return null;
  }
  const rawPath = pathPart(trimmed);
  const decoded = decodeTarget(rawPath);
  if (decoded === "") {
    return null;
  }
  return decoded.startsWith("/")
    ? posix.normalize(`docs/${decoded.slice(1)}`)
    : posix.normalize(posix.join("docs", posix.dirname(fromRel), decoded));
}

function relativePath(fromDir: string, toPath: string): string {
  const from = fromDir.split("/").filter((part) => part !== "" && part !== ".");
  const to = toPath.split("/").filter((part) => part !== "" && part !== ".");
  let common = 0;
  while (common < from.length && common < to.length && from[common] === to[common]) {
    common++;
  }
  return [...Array.from({ length: from.length - common }, () => ".."), ...to.slice(common)].join("/");
}

function encodeRelative(fromDir: string, toPath: string): string {
  return relativePath(fromDir, toPath)
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
}

describe("OKF 0.3 rename and supersede", () => {
  test("superseded_by is /x.md", () => {
    writeDoc("adr/a.md", "---\ntype: ADR\nsummary: Old.\n---\nOld.\n");
    writeDoc("adr/b.md", "---\ntype: ADR\nsummary: New.\n---\nNew.\n");
    const { code } = supersedeCmd(["adr/a", "adr/b"]);
    expect(code).toBe(EXIT_OK);
    const old = readDoc("adr/a.md");
    expect(old).toContain("status: deprecated");
    expect(old).toContain("superseded_by: /adr/b.md");
    expect(readDoc("adr/b.md")).toContain("supersedes: adr/a");
  });

  test("path with a space is encoded", () => {
    const inbound = page3("stories/s.md", "type: Story\nsummary: Uses orders.\nresource: ../reference/orders.md");
    const plan = rewriteInbound(
      graph3([ref3("reference/orders.md"), inbound]),
      "reference/orders",
      "reference/my page",
      {
        move: true,
        profile: PROFILE3,
      },
    );
    expect(writesByPath(plan).get("stories/s.md")).toContain("resource: /reference/my%20page.md");
  });

  test("moved computation path still resolves", () => {
    const moved = page3(
      "a/run.md",
      "type: Attested Computation\nsummary: Run.\nruntime: bigquery\ncomputation: q.sql",
      "Body.\n",
    );
    const plan = rewriteInbound(graph3([moved]), "a/run", "b/run", { move: true, profile: PROFILE3 });
    expect(writesByPath(plan).get("b/run.md")).toContain("computation: /a/q.sql");
  });

  test("each path field follows a renamed page", () => {
    const inbound = page3(
      "stories/source.md",
      [
        "type: Attested Computation",
        "summary: Uses the page.",
        "runtime: bigquery",
        "status: deprecated",
        "superseded_by: ../reference/orders.md",
        "resource: ../reference/orders.md",
        "sources:",
        "  - resource: ../reference/orders.md",
        "computation: ../reference/orders.md",
        "executor:",
        "  resource: ../reference/orders.md",
        "attester:",
        "  resource: ../reference/orders.md",
      ].join("\n"),
      "Body.\n",
    );
    const plan = rewriteInbound(
      graph3([ref3("reference/orders.md"), inbound]),
      "reference/orders",
      "reference/sales-orders",
      { move: true, profile: PROFILE3 },
    );
    const bytes = writesByPath(plan).get("stories/source.md") ?? "";
    const fm = parseConcept("stories/source.md", bytes, { bundleState: V3, profile: PROFILE3 }).frontmatter;
    expect(fm.superseded_by).toBe("/reference/sales-orders.md");
    expect(fm.resource).toBe("/reference/sales-orders.md");
    expect(fm.sources).toEqual([{ resource: "/reference/sales-orders.md" }]);
    expect(fm.computation).toBe("/reference/sales-orders.md");
    expect(fm.executor).toEqual({ resource: "/reference/sales-orders.md" });
    expect(fm.attester).toEqual({ resource: "/reference/sales-orders.md" });
  });

  test("a path that is still right keeps its bytes", () => {
    const original = "---\ntype: Reference\nsummary: X.\nresource: b.md\n---\nBody.\n";
    const moved = parseConcept("a/x.md", original, { bundleState: V3, profile: PROFILE3 });
    const plan = rewriteInbound(graph3([moved, ref3("a/b.md")]), "a/x", "a/y", { move: true, profile: PROFILE3 });
    expect(writesByPath(plan).get("a/y.md")).toBe(original);
  });

  test("an external value is never changed", () => {
    const original = [
      "---",
      "type: Reference",
      "summary: X.",
      "resource: https://example.com/a/x.md",
      "sources:",
      "  - resource: https://example.com/x.md",
      "  - resource: ../../out.md",
      "---",
      "Body.",
      "",
    ].join("\n");
    const moved = parseConcept("a/x.md", original, { bundleState: V3, profile: PROFILE3 });
    const plan = rewriteInbound(graph3([moved]), "a/x", "b/y", { move: true, profile: PROFILE3 });
    expect(writesByPath(plan).get("b/y.md")).toBe(original);
  });

  test("x-example and comments survive a rename", async () => {
    writeDoc("reference/orders.md", "---\ntype: Reference\nsummary: Orders.\n---\nOrders.\n");
    const original = [
      "---",
      "type: Story",
      "summary: Uses orders.",
      "# a comment between keys",
      "x-example:",
      "  odd:   value",
      "specs:  # keep this note",
      "  - reference/orders",
      "---",
      "See [orders](../reference/orders.md).",
      "",
    ].join("\n");
    writeDoc("stories/use.md", original);
    const { code } = await renameCmd(["reference/orders", "reference/sales-orders"]);
    expect(code).toBe(EXIT_OK);
    const after = readDoc("stories/use.md");
    expect(after).toContain("x-example:\n  odd:   value");
    expect(after).toContain("# a comment between keys");
    expect(after).toContain("specs:  # keep this note");
    expect(after).toContain("  - reference/sales-orders");
    expect(after).toContain("[orders](../reference/sales-orders.md)");
  });

  test("a CRLF body is spliced at the right place", () => {
    const raw =
      '---\r\ntype: Story\r\nsummary: Uses orders.\r\n---\r\nLine one.\r\nSee [orders](../reference/orders.md#Frag "title") here.\r\n';
    const use = parseConcept("stories/use.md", raw, { bundleState: V3, profile: PROFILE3 });
    const plan = rewriteInbound(
      graph3([ref3("reference/orders.md"), use]),
      "reference/orders",
      "reference/sales-orders",
      {
        move: true,
        profile: PROFILE3,
      },
    );
    const expected = raw.replace('../reference/orders.md#Frag "title"', '../reference/sales-orders.md#Frag "title"');
    expect(writesByPath(plan).get("stories/use.md")).toBe(expected);
  });

  test("an index without markers gets its link repointed", async () => {
    writeDoc("index.md", '---\nokf_version: "0.3"\n---\n# Docs\n');
    writeDoc("reference/orders.md", "---\ntype: Reference\nsummary: Orders.\n---\nOrders.\n");
    writeDoc("reference/index.md", "# Reference\n\nSee [the page](orders.md).\n");
    const { code } = await renameCmd(["reference/orders", "reference/sales-orders"]);
    expect(code).toBe(EXIT_OK);
    const after = readDoc("reference/index.md");
    expect(after).toContain("[the page](sales-orders.md)");
    expect(after).not.toContain("](orders.md)");
  });

  test("the graph after a rename keeps its version", () => {
    const graph = graph3([ref3("reference/orders.md")]);
    const plan = rewriteInbound(graph, "reference/orders", "reference/sales-orders", {
      move: true,
      profile: PROFILE3,
    });
    const post = buildPostRenameGraph(graph, plan, PROFILE3);
    expect(post.state).toEqual(V3);
    expect(post.concepts.has("reference/sales-orders")).toBe(true);
  });

  test("an empty superseded_by is not a successor", () => {
    writeDoc("adr/a.md", '---\ntype: ADR\nsummary: Old.\nsuperseded_by: ""\n---\nOld.\n');
    writeDoc("adr/b.md", "---\ntype: ADR\nsummary: New.\n---\nNew.\n");
    const { code } = supersedeCmd(["adr/a", "adr/b"]);
    expect(code).toBe(EXIT_OK);
    const old = readDoc("adr/a.md");
    expect(old).toContain("status: deprecated");
    expect(old).toContain("superseded_by: /adr/b.md");
  });
});

describe("OCTX-954 slice G corrections", () => {
  test("a root-absolute body link is repaired as /new.md with encoding, fragment and title", () => {
    const raw = [
      "---",
      "type: Story",
      "summary: Links.",
      "---",
      'Root [old](/reference/orders.md#part "title") and [keep](/reference/other%20file.md#x).',
      "",
    ].join("\n");
    const inbound = parseConcept("stories/links.md", raw, { bundleState: V3, profile: PROFILE3 });
    const plan = rewriteInbound(
      graph3([ref3("reference/orders.md"), ref3("reference/other file.md"), inbound]),
      "reference/orders",
      "reference/sales page",
      { move: true, profile: PROFILE3 },
    );
    const bytes = writesByPath(plan).get("stories/links.md") ?? "";
    expect(bytes).toContain('[old](/reference/sales%20page.md#part "title")');
    expect(bytes).toContain("[keep](/reference/other%20file.md#x)");
  });

  test("a still-right root-absolute body link keeps its bytes on a move", () => {
    const original = [
      "---",
      "type: Story",
      "summary: Mover.",
      "---",
      'See [keep](/reference/other%20file.md#x "t").',
      "",
    ].join("\n");
    const mover = parseConcept("sub/mover.md", original, { bundleState: V3, profile: PROFILE3 });
    const plan = rewriteInbound(graph3([ref3("reference/other file.md"), mover]), "sub/mover", "moved/mover", {
      move: true,
      profile: PROFILE3,
    });
    expect(writesByPath(plan).get("moved/mover.md")).toBe(original);
  });

  test("a sources resource that is a description is never touched", () => {
    const original = [
      "---",
      "type: Reference",
      "summary: Scope.",
      "sources:",
      "  - resource: all tables in catalog.md",
      "---",
      "Body.",
      "",
    ].join("\n");
    const scope = parseConcept("a/scope.md", original, { bundleState: V3, profile: PROFILE3 });
    const plan = rewriteInbound(graph3([scope]), "a/scope", "b/scope", { move: true, profile: PROFILE3 });
    expect(writesByPath(plan).get("b/scope.md")).toBe(original);
  });

  test("supersede writes status and superseded_by together and rename leaves no stub page", async () => {
    writeDoc(
      "reference/old.md",
      "---\ntype: Reference\nsummary: Old.\nstatus: deprecated\nsuperseded_by: /reference/new.md\n---\nOld.\n",
    );
    writeDoc("reference/new.md", "---\ntype: Reference\nsummary: New.\n---\nNew.\n");
    const { code } = await renameCmd(["reference/old", "reference/old-renamed"]);
    expect(code).toBe(EXIT_OK);
    expect(existsSync(join(root, "docs/reference/old.md"))).toBe(false);
    expect(existsSync(join(root, "docs/reference/old-renamed.md"))).toBe(true);
    expect(readDoc("reference/old-renamed.md")).toContain("status: deprecated");
    expect(readDoc("reference/old-renamed.md")).toContain("superseded_by: /reference/new.md");

    writeDoc("adr/a.md", "---\ntype: ADR\nsummary: Old.\n---\nOld.\n");
    writeDoc("adr/b.md", "---\ntype: ADR\nsummary: New.\n---\nNew.\n");
    const superseded = supersedeCmd(["adr/a", "adr/b"]);
    expect(superseded.code).toBe(EXIT_OK);
    expect(readDoc("adr/a.md")).toContain("status: deprecated");
    expect(readDoc("adr/a.md")).toContain("superseded_by: /adr/b.md");
  });

  test("an unchanged key keeps its bytes", () => {
    writeDoc("adr/a.md", '---\ntype: ADR\nsummary: Old.\nstatus: "deprecated"\n---\nOld.\n');
    writeDoc("adr/b.md", "---\ntype: ADR\nsummary: New.\n---\nNew.\n");
    const { code } = supersedeCmd(["adr/a", "adr/b"]);
    expect(code).toBe(EXIT_OK);
    const old = readDoc("adr/a.md");
    expect(old).toContain('status: "deprecated"');
    expect(old).toContain("superseded_by: /adr/b.md");
  });

  test("specs entries are edited one by one, so an entry comment stays", async () => {
    writeDoc("reference/old.md", "---\ntype: Reference\nsummary: Old.\n---\nOld.\n");
    writeDoc("stories/first.md", "---\ntype: Story\nsummary: First.\nspecs:\n  - reference/old\n---\nFirst.\n");
    writeDoc(
      "stories/second.md",
      "---\ntype: Story\nsummary: Second.\nspecs:\n  - reference/old # note\n---\nSecond.\n",
    );
    const { code } = await renameCmd(["reference/old", "reference/new"]);
    expect(code).toBe(EXIT_OK);
    expect(readDoc("stories/first.md")).toContain("  - reference/new\n");
    expect(readDoc("stories/second.md")).toContain("  - reference/new # note\n");
  });

  test("replace skips dot-paths in a 0.3 bundle", () => {
    writeDoc("visible.md", "token");
    writeDoc(".hidden/page.md", "token");
    writeDoc(".dot.md", "token");
    const first = replaceCmd(["token", "X"]);
    expect(first.code).toBe(EXIT_OK);
    const report = JSON.parse(first.stdout.text()) as { data: ReplaceReport };
    expect(report.data.files.map((file) => file.path)).toEqual(["docs/visible.md"]);
    expect(readDoc("visible.md")).toBe("X");
    expect(readDoc(".hidden/page.md")).toBe("token");
    expect(readDoc(".dot.md")).toBe("token");
    const second = replaceCmd(["token", "X", "--in", "docs/.hidden/**"]);
    expect(second.code).toBe(EXIT_OK);
    const secondReport = JSON.parse(second.stdout.text()) as { data: ReplaceReport };
    expect(secondReport.data.filesChanged).toBe(0);
    expect(readDoc(".hidden/page.md")).toBe("token");
  });

  test("replace still edits dot-paths on a 0.2 bundle", () => {
    writeDoc("visible.md", "token");
    writeDoc(".hidden/page.md", "token");
    const { code } = replaceCmd(["token", "X"], V2);
    expect(code).toBe(EXIT_OK);
    expect(readDoc("visible.md")).toBe("X");
    expect(readDoc(".hidden/page.md")).toBe("X");
  });

  test("log files are never rewritten by rename or supersede", async () => {
    writeDoc("reference/orders.md", "---\ntype: Reference\nsummary: Orders.\n---\nOrders.\n");
    const logBytes = "---\ntype: Reference\nsummary: History.\n---\nSee [orders](orders.md).\n";
    writeDoc("reference/log.md", logBytes);
    const renamed = await renameCmd(["reference/orders", "reference/sales-orders"]);
    expect(renamed.code).toBe(EXIT_OK);
    expect(readDoc("reference/log.md")).toBe(logBytes);

    writeDoc("adr/a.md", "---\ntype: ADR\nsummary: Old.\n---\nOld.\n");
    writeDoc("adr/b.md", "---\ntype: ADR\nsummary: New.\n---\nNew.\n");
    const rootLogBytes = "---\ntype: Reference\nsummary: History.\n---\nSee [a](adr/a.md).\n";
    writeDoc("log.md", rootLogBytes);
    const superseded = supersedeCmd(["adr/a", "adr/b", "--rewrite-links"]);
    expect(superseded.code).toBe(EXIT_OK);
    expect(readDoc("log.md")).toBe(rootLogBytes);
  });

  test("specs, supersedes and relations keep bare ids", () => {
    const inbound = page3(
      "stories/refs.md",
      [
        "type: Reference",
        "summary: Refs.",
        "specs:",
        "  - reference/orders",
        "supersedes:",
        "  - reference/orders",
        "relations:",
        "  - kind: requires",
        "    target: reference/orders",
      ].join("\n"),
      "Body.\n",
    );
    const plan = rewriteInbound(
      graph3([ref3("reference/orders.md"), inbound]),
      "reference/orders",
      "reference/sales-orders",
      { move: true, profile: PROFILE3 },
    );
    const bytes = writesByPath(plan).get("stories/refs.md") ?? "";
    const fm = parseConcept("stories/refs.md", bytes, { bundleState: V3, profile: PROFILE3 }).frontmatter;
    expect(fm.specs).toEqual(["reference/sales-orders"]);
    expect(fm.supersedes).toEqual(["reference/sales-orders"]);
    expect(fm.relations).toEqual([{ kind: "requires", target: "reference/sales-orders" }]);
  });

  test("repointIndexLinks repoints a root-absolute link as /new.md and keeps other bytes", () => {
    const graph = graph3([ref3("reference/orders.md"), ref3("reference/other file.md")]);
    const raw =
      "---\ntype: Reference\nsummary: Hub.\n---\n# Reference\n\n[old](/reference/orders.md#f) and [keep](/reference/other%20file.md).\n";
    const result = repointIndexLinks(raw, "reference/index.md", graph, "reference/orders", "reference/sales-orders");
    expect(result?.bytes).toBe(
      "---\ntype: Reference\nsummary: Hub.\n---\n# Reference\n\n[old](/reference/sales-orders.md#f) and [keep](/reference/other%20file.md).\n",
    );
  });
});

const REPAIR_MOVES = [
  { label: "same folder", from: "reference/page.md", to: "reference/renamed.md" },
  { label: "deeper", from: "reference/page.md", to: "reference/nested/renamed.md" },
  { label: "higher", from: "reference/nested/page.md", to: "reference/renamed.md" },
  { label: "another branch", from: "reference/page.md", to: "other/place/renamed.md" },
] as const;

describe("OCTX-954 slice G repair", () => {
  for (const move of REPAIR_MOVES) {
    test(`a rename leaves no broken link and repairs every relative path (${move.label})`, async () => {
      writeDoc("reference/orders.md", "---\ntype: Reference\nsummary: Orders.\n---\n# Orders\n\n## Part\n\nOrders.\n");
      writeDoc("reference/my page.md", "---\ntype: Reference\nsummary: Spaced.\n---\nBody.\n");
      writeDoc("assets/q.sql", "select 1;\n");
      writeDoc("assets/d.png", "png\n");
      const page = "docs/reference/orders.md";
      const spaced = "docs/reference/my page.md";
      const sql = "docs/assets/q.sql";
      const img = "docs/assets/d.png";
      const out = "backlog/tasks/task-1.md";
      const oldDir = posix.dirname(`docs/${move.from}`);
      const oldDest = (repoTarget: string, suffix = "") => `${encodeRelative(oldDir, repoTarget)}${suffix}`;
      const body = [
        "# Mover",
        "",
        `Page [page](${oldDest(page)}).`,
        `Space [sp](${oldDest(spaced)}).`,
        `SQL [sql](${oldDest(sql)}).`,
        `Image ![d](${oldDest(img)}).`,
        `Fragment [frag](${oldDest(page, "#part")}).`,
        "Reference [ref][r] and image ![imgref][i].",
        "Claim.[^n]",
        `Folder [dir](${oldDest("docs/assets")}/).`,
        "",
        "[^n]: Note",
        `[r]: ${oldDest(page, "#part")}`,
        `[i]: ${oldDest(img)}`,
        "",
        "Root [root](/reference/orders.md#part).",
        "",
        "```md",
        `[stay](${oldDest(page)})`,
        "```",
        "",
        `Out [t](${oldDest(out)}).`,
        "",
      ].join("\n");
      writeDoc(move.from, `---\ntype: Story\nsummary: Mover.\n---\n${body}`);
      writeDoc(
        "other/links.md",
        `---\ntype: Story\nsummary: Inbound.\n---\nSee [moved](${encodeRelative("docs/other", `docs/${move.from}`)}).\n`,
      );
      expect(unresolvedLinkCount()).toBe(0);

      const { code } = await renameCmd([move.from.slice(0, -3), move.to.slice(0, -3)]);
      expect(code).toBe(EXIT_OK);
      expect(unresolvedLinkCount()).toBe(0);

      const after = readDoc(move.to);
      const newDir = posix.dirname(`docs/${move.to}`);
      const newDest = (repoTarget: string, suffix = "") => `${encodeRelative(newDir, repoTarget)}${suffix}`;
      expect(after).toContain(`[page](${newDest(page)})`);
      expect(after).toContain(`[sp](${newDest(spaced)})`);
      expect(after).toContain(`[sql](${newDest(sql)})`);
      expect(after).toContain(`![d](${newDest(img)})`);
      expect(after).toContain(`[frag](${newDest(page)}#part)`);
      expect(after).toContain(`[r]: ${newDest(page)}#part`);
      expect(after).toContain(`[i]: ${newDest(img)}`);
      expect(after).toContain("[^n]: Note\n");
      expect(after).toContain(`[dir](${newDest("docs/assets")}/)`);
      expect(after).toContain("[root](/reference/orders.md#part)");
      expect(after).toContain(`[stay](${oldDest(page)})`);
      expect(after).toContain(`[t](${newDest(out)})`);
      expect(resolvedRepoTarget(move.to, newDest(out))).toBe(out);
      expect(resolvedRepoTarget(move.to, newDest(page))).toBe(page);
      expect(resolvedRepoTarget(move.to, newDest(sql))).toBe(sql);

      const inbound = readDoc("other/links.md");
      const inboundDest = encodeRelative("docs/other", `docs/${move.to}`);
      expect(inbound).toContain(`[moved](${inboundDest})`);
      expect(resolvedRepoTarget("other/links.md", inboundDest)).toBe(`docs/${move.to}`);
    });
  }

  test("a frontmatter-free index with a BOM is repointed at the right offsets", () => {
    const graph = graph3([ref3("orders.md")]);
    const raw = "\uFEFF[o]\n\n[o]: orders.md\n";
    const result = repointIndexLinks(raw, "index.md", graph, "orders", "sales-orders");
    expect(result?.bytes).toBe("\uFEFF[o]\n\n[o]: sales-orders.md\n");
    const crlf = "\uFEFF[o]\r\n\r\n[o]: orders.md\r\n";
    const crlfResult = repointIndexLinks(crlf, "index.md", graph, "orders", "sales-orders");
    expect(crlfResult?.bytes).toBe("\uFEFF[o]\r\n\r\n[o]: sales-orders.md\r\n");
  });

  test("specs and supersedes entries keep flow style and their comments", async () => {
    writeDoc("reference/orders.md", "---\ntype: Reference\nsummary: Orders.\n---\nOrders.\n");
    const original = [
      "---",
      "type: Story",
      "summary: Refs.",
      "specs: [reference/orders]  # flow note",
      "supersedes:",
      "  - reference/orders # item note",
      "---",
      "Body.",
      "",
    ].join("\n");
    writeDoc("stories/use.md", original);
    const { code } = await renameCmd(["reference/orders", "reference/sales-orders"]);
    expect(code).toBe(EXIT_OK);
    const after = readDoc("stories/use.md");
    expect(after).toContain('specs: ["reference/sales-orders"]  # flow note');
    expect(after).toContain("  - reference/sales-orders # item note");
  });

  test("a resource that is prose is left alone on a move", () => {
    const original = "---\ntype: Reference\nsummary: Scope.\nresource: Sales table\n---\nBody.\n";
    const moved = parseConcept("a/x.md", original, { bundleState: V3, profile: PROFILE3 });
    const plan = rewriteInbound(graph3([moved]), "a/x", "b/y", { move: true, profile: PROFILE3 });
    expect(writesByPath(plan).get("b/y.md")).toBe(original);
  });

  test("an empty supersedes counts as absent", () => {
    writeDoc("adr/a.md", "---\ntype: ADR\nsummary: Old.\n---\nOld.\n");
    writeDoc("adr/b.md", '---\ntype: ADR\nsummary: New.\nsupersedes: ""\n---\nNew.\n');
    const { code } = supersedeCmd(["adr/a", "adr/b"]);
    expect(code).toBe(EXIT_OK);
    expect(readDoc("adr/b.md")).toContain("supersedes: adr/a");
    expect(readDoc("adr/b.md")).not.toContain('supersedes: ""');
  });

  test("generated index entries do not warn to review the prose", async () => {
    writeDoc("reference/orders.md", "---\ntype: Reference\nsummary: Orders.\n---\nOrders.\n");
    writeDoc(
      "reference/index.md",
      "# Reference\n\n<!-- lore:index:begin -->\n- [orders](orders.md)\n<!-- lore:index:end -->\n",
    );
    const { code, stderr } = await renameCmd(["reference/orders", "reference/sales-orders"]);
    expect(code).toBe(EXIT_OK);
    expect(stderr.text()).not.toContain("review the prose");
  });

  test("replace still works on old bundles with a malformed root index", () => {
    writeDoc("index.md", "---\nokf_version: 0.2\n---\n# Docs\n\nold\n");
    writeDoc("page.md", "old\n");
    const first = replaceCmdOnDisk(["old", "new"]);
    expect(first.code).toBe(EXIT_OK);
    expect(readDoc("page.md")).toBe("new\n");
    expect(readDoc("index.md")).toContain("new\n");
    const second = replaceCmdOnDisk(["okf_version: 0.2", 'okf_version: "0.2"']);
    expect(second.code).toBe(EXIT_OK);
    expect(readDoc("index.md")).toContain('okf_version: "0.2"');

    writeDoc("index.md", "---\nokf_version: [\n---\nbroken\n");
    writeDoc("page.md", "broken\n");
    const third = replaceCmdOnDisk(["broken", "fixed"]);
    expect(third.code).toBe(EXIT_OK);
    expect(readDoc("page.md")).toBe("fixed\n");
    expect(readDoc("index.md")).toContain("fixed");
  });

  test("supersede with --rewrite-links leaves no broken link", () => {
    writeDoc("adr/old.md", "---\ntype: ADR\nsummary: Old.\n---\n# Old\n\n## Part\n\nOld.\n");
    writeDoc("adr/new.md", "---\ntype: ADR\nsummary: New.\n---\n# New\n\n## Part\n\nNew.\n");
    writeDoc("stories/use.md", "---\ntype: Story\nsummary: Uses old.\n---\nSee [old](../adr/old.md#part).\n");
    expect(unresolvedLinkCount()).toBe(0);
    const { code } = supersedeCmd(["adr/old", "adr/new", "--rewrite-links"]);
    expect(code).toBe(EXIT_OK);
    expect(unresolvedLinkCount()).toBe(0);
    expect(readDoc("stories/use.md")).toContain("[old](../adr/new.md#part)");
  });
});

const V1 = { okfVersion: "0.1", source: "declared" } as const;

/** The bytes a move of one page (plus `others`) writes to `to`, in a bundle of the given version. */
function movedBytes(
  state: typeof V1 | typeof V2 | typeof V3,
  from: string,
  to: string,
  raw: string,
  others: readonly string[] = [],
): string {
  const profile = profileForBundle(defaultProfile(), state);
  const parse = (path: string, bytes: string) => parseConcept(path, bytes, { bundleState: state, profile });
  const concepts = [
    parse(`${from}.md`, raw),
    ...others.map((path) => parse(path, "---\ntype: Reference\nsummary: Other.\n---\nOther.\n")),
  ];
  const plan = rewriteInbound(buildGraph(concepts, state, profile), from, to, { move: true, profile });
  return writesByPath(plan).get(`${to}.md`) ?? "";
}

const doc = (...lines: string[]) => `---\ntype: Reference\nsummary: X.\n---\n${lines.join("\n")}\n`;

describe("OCTX-954 slice G second repair", () => {
  for (const state of [V1, V2, V3]) {
    // Only 0.3 reads a footnote as a footnote; 0.1 and 0.2 repair its definition as they always did.
    test(`a footnote definition on a move (${state.okfVersion})`, () => {
      const review = doc("Claim.[^policy]", "", "[^policy]: Policy");
      expect(movedBytes(state, "a/x", "b/x", review)).toBe(review);
      const own = doc("Unused and a page-like word.", "", "[^src]: notes.md");
      const expected = state.okfVersion === "0.3" ? own : own.replace("notes.md", "../a/notes.md");
      expect(movedBytes(state, "a/x", "b/x", own)).toBe(expected);
    });

    test(`a footnote definition on an inbound page (${state.okfVersion})`, () => {
      const profile = profileForBundle(defaultProfile(), state);
      const parse = (path: string, bytes: string) => parseConcept(path, bytes, { bundleState: state, profile });
      const use = parse("a/use.md", doc("See [o](orders.md).[^1]", "", "[^1]: orders.md"));
      const orders = parse("a/orders.md", doc("Orders."));
      const plan = rewriteInbound(buildGraph([use, orders], state, profile), "a/orders", "a/sales", {
        move: true,
        profile,
      });
      const definition = state.okfVersion === "0.3" ? "orders.md" : "sales.md";
      expect(writesByPath(plan).get("a/use.md")).toContain(`See [o](sales.md).[^1]\n\n[^1]: ${definition}\n`);
    });
  }

  test("a rename in a 0.2 bundle moves a footnote definition and check finds no broken link", async () => {
    writeDoc("index.md", '---\ntype: Reference\nsummary: Docs.\nokf_version: "0.2"\n---\n# Docs\n');
    writeDoc("orders.md", "---\ntype: Reference\nsummary: Orders.\n---\nOrders.\n");
    writeDoc("use.md", doc("Claim.[^1]", "", "[^1]: orders.md"));
    expect(unresolvedLinkCount("0.2")).toBe(0);
    const code = await runRename({
      root,
      output: JSON_CTX,
      args: ["orders", "sales"],
      stdout: capture(),
      stderr: capture(),
      backend: "backlog" as const,
    });
    expect(code).toBe(EXIT_OK);
    expect(readDoc("use.md")).toContain("[^1]: sales.md\n");
    expect(unresolvedLinkCount("0.2")).toBe(0);
    const stdout = capture();
    await runCheck({ root, output: JSON_CTX, args: [], stdout, stderr: capture() });
    expect(stdout.text()).toContain("check.report");
    expect(stdout.text()).not.toContain("broken-link");
  });

  test("a move into a folder the page links to writes ./", () => {
    const review = doc("[all](guide/) and [bare](guide).");
    expect(movedBytes(V3, "guide", "guide/overview", review)).toBe(doc("[all](./) and [bare](./)."));
    const own = doc("[a](area#top), [b](area/?q=1) and [c][r].", "", "[r]: area/");
    expect(movedBytes(V3, "area", "area/start", own)).toBe(doc("[a](./#top), [b](./?q=1) and [c][r].", "", "[r]: ./"));
  });

  test("images in old bundles keep their bytes on a move", () => {
    const review = doc("![e](notes.md)");
    expect(movedBytes(V2, "a/x", "b/x", review)).toBe(review);
    const own = doc('Two ![s](sub/other.md#f "t") and ![u](../top.md).');
    expect(movedBytes(V1, "a/x", "b/deep/x", own)).toBe(own);
    expect(movedBytes(V3, "a/x", "b/x", review)).toBe(doc("![e](../a/notes.md)"));
  });

  // Each expected page is what the base commit a2ba4f4 writes: its old-bundle code path is unchanged.
  for (const state of [V1, V2]) {
    test(`an empty supersedes keeps the old-bundle bytes (${state.okfVersion})`, () => {
      for (const [authored, item] of [
        ['""', "  -"],
        ['"  "', '  - "  "'],
      ]) {
        writeDoc("adr/a.md", "---\ntype: ADR\nsummary: Old.\n---\nOld.\n");
        writeDoc("adr/b.md", `---\ntype: ADR\nsummary: New.\nsupersedes: ${authored}\n---\nNew.\n`);
        const code = runSupersede({
          root,
          output: JSON_CTX,
          args: ["adr/a", "adr/b"],
          stdout: capture(),
          stderr: capture(),
          bundleState: state,
        });
        expect(code).toBe(EXIT_OK);
        expect(readDoc("adr/b.md")).toBe(`---\ntype: ADR\nsummary: New.\nsupersedes:\n${item}\n  - adr/a\n---\nNew.\n`);
      }
    });
  }

  test("a path field leading outside the bundle is repaired on a move like a body link", () => {
    const review = "---\ntype: Reference\nsummary: X.\nresource: ../../src/x.ts\n---\n[x](../../src/x.ts)\n";
    expect(movedBytes(V3, "stories/x", "stories/nested/x", review)).toBe(
      "---\ntype: Reference\nsummary: X.\nresource: ../../../src/x.ts\n---\n[x](../../../src/x.ts)\n",
    );
    const own = [
      "---",
      "type: Reference",
      "summary: X.",
      "resource: all of ../../lib",
      "sources:",
      "  - resource: ../../../lib/my%20file.ts#L3",
      "  - resource: https://example.com/a/b.ts",
      "  - resource: urn:x:y",
      "---",
      "Body.",
      "",
    ].join("\n");
    expect(movedBytes(V3, "a/b/x", "c/x", own)).toBe(own.replace("../../../lib/", "../../lib/"));
  });

  test("a path field leading outside the bundle keeps its bytes in old bundles", () => {
    const original = "---\ntype: Reference\nsummary: X.\nresource: ../../src/x.ts\n---\nBody.\n";
    for (const state of [V1, V2]) {
      expect(movedBytes(state, "stories/x", "stories/nested/x", original)).toBe(original);
    }
  });

  const unclearLine = (page: string, field: string, value: string) =>
    `warning: docs/${page}: ${field} "${value}" not changed: it is not clear whether this is a path\n`;

  test("a move names the resource values it cannot judge and repairs the clear ones", async () => {
    writeDoc("reference/orders.md", "---\ntype: Reference\nsummary: Orders.\n---\nOrders.\n");
    writeDoc("assets/q.sql", "select 1;\n");
    const original = [
      "---",
      "type: Reference",
      "summary: X.",
      "resource: crm-system",
      "sources:",
      "  - resource: github.com/acme/repo",
      "  - resource: ../../src/**",
      "  - resource: all tables in sales",
      "  - resource: ../../src/x.ts",
      "  - resource: ../reference/orders.md",
      "  - resource: ../assets/q.sql",
      "  - resource: ../reference",
      "  - resource: https://example.com/a/*",
      "  - resource: /reference/no such thing",
      "---",
      "Body.",
      "",
    ].join("\n");
    writeDoc("stories/x.md", original);
    const { code, stdout, stderr } = await renameCmd(["stories/x", "stories/nested/x"]);
    expect(code).toBe(EXIT_OK);
    expect(readDoc("stories/nested/x.md")).toBe(
      original
        .replace("../../src/x.ts", "../../../src/x.ts")
        .replace("../reference/orders.md", "/reference/orders.md")
        .replace("../assets/q.sql", "/assets/q.sql")
        .replace("resource: ../reference\n", "resource: /reference\n"),
    );
    const page = "stories/nested/x.md";
    expect(stderr.text()).toBe(
      unclearLine(page, "resource", "crm-system") +
        unclearLine(page, "sources[0].resource", "github.com/acme/repo") +
        unclearLine(page, "sources[1].resource", "../../src/**") +
        unclearLine(page, "sources[2].resource", "all tables in sales"),
    );
    // JSON mode: stdout stays the one result envelope, warnings are `warning:` lines on stderr.
    expect((JSON.parse(stdout.text()) as { kind: string }).kind).toBe("rename.result");
  });

  test("a move names an executor or attester resource holding white space", async () => {
    const original = [
      "---",
      "type: Attested Computation",
      "summary: Run.",
      "runtime: bigquery",
      "executor:",
      "  resource: the warehouse job",
      "attester:",
      "  resource: a reviewer",
      "---",
      "Body.",
      "",
    ].join("\n");
    writeDoc("a/run.md", original);
    const { code, stderr } = await renameCmd(["a/run", "b/run"]);
    expect(code).toBe(EXIT_OK);
    expect(readDoc("b/run.md")).toBe(original);
    expect(stderr.text()).toBe(
      unclearLine("b/run.md", "executor.resource", "the warehouse job") +
        unclearLine("b/run.md", "attester.resource", "a reviewer"),
    );
  });

  test("an inbound page is named only for an unclear value pointing at the renamed page", async () => {
    writeDoc("reference/my orders.md", "---\ntype: Reference\nsummary: Orders.\n---\nOrders.\n");
    const original = [
      "---",
      "type: Reference",
      "summary: Uses.",
      "resource: ../reference/my orders.md",
      "sources:",
      "  - resource: crm-system",
      "---",
      "Body.",
      "",
    ].join("\n");
    writeDoc("stories/use.md", original);
    const { code, stderr } = await renameCmd(["reference/my orders", "reference/orders"]);
    expect(code).toBe(EXIT_OK);
    expect(readDoc("stories/use.md")).toBe(original);
    expect(stderr.text()).toBe(unclearLine("stories/use.md", "resource", "../reference/my orders.md"));
  });

  test("a rename refused over an anchored specs entry changes no byte", async () => {
    writeDoc("reference/orders.md", "---\ntype: Reference\nsummary: Orders.\n---\nOrders.\n");
    writeDoc("reference/index.md", "# Reference\n\nSee [the page](orders.md).\n");
    writeDoc("stories/plain.md", "---\ntype: Story\nsummary: Plain.\n---\nSee [o](../reference/orders.md).\n");
    writeDoc("stories/use.md", "---\ntype: Story\nsummary: Uses.\nspecs:\n  - &first reference/orders\n---\nBody.\n");
    const snapshot = () =>
      listFiles(join(root, "docs"))
        .sort()
        .map((file) => [file, readDoc(file)]);
    const before = snapshot();
    await expect(renameCmd(["reference/orders", "reference/sales-orders"])).rejects.toThrow();
    expect(snapshot()).toEqual(before);
  });
});

describe("OCTX-954 footnotes in OKF 0.3", () => {
  const inlinePage = (body: string): string => `---\ntype: Reference\nsummary: X.\n---\n${body}\n`;

  const FORMS: Array<{ name: string; raw: string; renamed: string }> = [
    {
      name: "an inline link",
      raw: inlinePage("Claim.[^t]\n\n[^t]: [b](a/b.md)"),
      renamed: inlinePage("Claim.[^t]\n\n[^t]: [b](a/bb.md)"),
    },
    {
      name: "an inline link with a title",
      raw: inlinePage('Claim.[^t]\n\n[^t]: [b](a/b.md "Title")'),
      renamed: inlinePage('Claim.[^t]\n\n[^t]: [b](a/bb.md "Title")'),
    },
    {
      name: "an angle-bracket link",
      raw: inlinePage("Claim.[^t]\n\n[^t]: [b](<a/b.md>)"),
      renamed: inlinePage("Claim.[^t]\n\n[^t]: [b](a/bb.md)"),
    },
    {
      name: "an angle-bracket link with a title",
      raw: inlinePage('Claim.[^t]\n\n[^t]: [b](<a/b.md> "Angle title")'),
      renamed: inlinePage('Claim.[^t]\n\n[^t]: [b](a/bb.md "Angle title")'),
    },
    {
      name: "a reference link inside a footnote",
      raw: inlinePage("Claim.[^t]\n\n[^t]: [b][r]\n\n[r]: a/b.md"),
      renamed: inlinePage("Claim.[^t]\n\n[^t]: [b][r]\n\n[r]: a/bb.md"),
    },
    {
      name: "an image inside a footnote (left alone inbound)",
      raw: inlinePage("Claim.[^t]\n\n[^t]: ![i](a/b.md)"),
      renamed: inlinePage("Claim.[^t]\n\n[^t]: ![i](a/b.md)"),
    },
    {
      name: "several footnotes",
      raw: inlinePage("One[^a] two[^b].\n\n[^a]: [x](a/b.md)\n\n[^b]: [y](a/b.md) and [keep](a/other.md)"),
      renamed: inlinePage("One[^a] two[^b].\n\n[^a]: [x](a/bb.md)\n\n[^b]: [y](a/bb.md) and [keep](a/other.md)"),
    },
    {
      name: "two links inside one footnote",
      raw: inlinePage("Claim.[^t]\n\n[^t]: [b](a/b.md)[c](a/c.md)"),
      renamed: inlinePage("Claim.[^t]\n\n[^t]: [b](a/bb.md)[c](a/c.md)"),
    },
    {
      name: "CRLF line endings",
      raw: "---\r\ntype: Reference\r\nsummary: X.\r\n---\r\nClaim.[^t]\r\n\r\n[^t]: [b](a/b.md)\r\n",
      renamed: "---\r\ntype: Reference\r\nsummary: X.\r\n---\r\nClaim.[^t]\r\n\r\n[^t]: [b](a/bb.md)\r\n",
    },
    {
      name: "a footnote whose text is only a path (untouched)",
      raw: inlinePage("Claim.[^s]\n\n[^s]: a/b.md"),
      renamed: inlinePage("Claim.[^s]\n\n[^s]: a/b.md"),
    },
  ];

  function writeFootnoteBundle(raw: string, withSuccessor = false): void {
    writeDoc("index.md", '---\nokf_version: "0.3"\n---\n# Docs\n');
    writeDoc("a/b.md", "---\ntype: Reference\nsummary: B.\n---\nB.\n");
    writeDoc("a/c.md", "---\ntype: Reference\nsummary: C.\n---\nC.\n");
    writeDoc("a/other.md", "---\ntype: Reference\nsummary: Other.\n---\nOther.\n");
    if (withSuccessor) {
      writeDoc("a/bb.md", "---\ntype: Reference\nsummary: BB.\n---\nBB.\n");
    }
    writeDoc("use.md", raw);
  }

  async function brokenLinkMessages(): Promise<string[]> {
    const stdout = capture();
    const stderr = capture();
    await runCheck({ root, output: JSON_CTX, args: [], stdout, stderr });
    const report = JSON.parse(stdout.text()) as {
      data: { findings: Array<{ rule: string; message: string }> };
    };
    return report.data.findings.filter((finding) => finding.rule === "broken-link").map((finding) => finding.message);
  }

  for (const form of FORMS) {
    test(`rename rewrites ${form.name} and check finds no broken link`, async () => {
      writeFootnoteBundle(form.raw);
      const { code } = await renameCmd(["a/b", "a/bb"]);
      expect(code).toBe(EXIT_OK);
      expect(readDoc("use.md")).toBe(form.renamed);
      expect(await brokenLinkMessages()).toEqual([]);
    });

    test(`supersede rewrites ${form.name} and check finds no broken link`, async () => {
      writeFootnoteBundle(form.raw, true);
      const { code } = supersedeCmd(["a/b", "a/bb", "--rewrite-links"]);
      expect(code).toBe(EXIT_OK);
      expect(readDoc("use.md")).toBe(form.renamed);
      expect(await brokenLinkMessages()).toEqual([]);
    });
  }

  test("a moved page recomputes links and images inside its footnotes, leaving prose alone", () => {
    const review = doc(
      "Claim.[^t] and [^i] and [^s].",
      "",
      "[^t]: [b](b.md)",
      "",
      "[^i]: ![pic](img.png)",
      "",
      "[^s]: notes.md",
    );
    expect(movedBytes(V3, "a/x", "b/x", review)).toBe(
      doc(
        "Claim.[^t] and [^i] and [^s].",
        "",
        "[^t]: [b](../a/b.md)",
        "",
        "[^i]: ![pic](../a/img.png)",
        "",
        "[^s]: notes.md",
      ),
    );
  });

  test("a moved page recomputes a reference link used inside a footnote through its definition", () => {
    const review = doc("Claim.[^t].", "", "[^t]: [b][r]", "", "[r]: b.md");
    expect(movedBytes(V3, "a/x", "b/x", review)).toBe(doc("Claim.[^t].", "", "[^t]: [b][r]", "", "[r]: ../a/b.md"));
  });

  test("graph and check agree on the same page's footnote links", () => {
    const pageRaw =
      "---\ntype: Reference\ndescription: Page.\n---\nClaim.[^s] and [^t] and [^u].\n\n" +
      "[^s]: prose.md\n\n[^t]: [b](target.md)\n\n[^u]: [d][r]\n\n[r]: missing.md\n";
    const targetRaw = "---\ntype: Reference\ndescription: Target.\n---\n# Target\n";
    const report = checkBundle(
      [
        { path: "a/page.md", raw: pageRaw },
        { path: "a/target.md", raw: targetRaw },
      ],
      V3,
    );
    const broken = report.findings.filter((finding) => finding.rule === "broken-link");
    expect(broken).toHaveLength(1);
    expect(broken[0]?.message).toContain('link "missing.md"');
    expect(broken[0]?.message).not.toContain("prose.md");

    const page = parseConcept("a/page.md", pageRaw, { bundleState: V3, profile: PROFILE3 });
    const target = parseConcept("a/target.md", targetRaw, { bundleState: V3, profile: PROFILE3 });
    const graph = graph3([page, target]);
    const targets = graph.edges
      .filter((edge) => edge.from === "a/page" && edge.kind === "link")
      .map((edge) => edge.target);
    expect(targets).toEqual(["target.md", "missing.md"]);
  });

  test("the 0.2 twin keeps its recorded answers and bytes", () => {
    const inline = doc("Claim.[^t]", "", "[^t]: [b](b.md)");
    expect(movedBytes(V2, "a/x", "b/x", inline)).toBe(inline);
    const pathOnly = doc("Claim.[^s]", "", "[^s]: b.md");
    expect(movedBytes(V2, "a/x", "b/x", pathOnly)).toBe(doc("Claim.[^s]", "", "[^s]: ../a/b.md"));
    const profile2 = profileForBundle(defaultProfile(), V2);
    const target = parseConcept("a/b.md", doc("B."), { bundleState: V2, profile: profile2 });
    const page = parseConcept("a/x.md", pathOnly, { bundleState: V2, profile: profile2 });
    const graph2 = buildGraph([page, target], V2, profile2);
    expect(graph2.edges.filter((edge) => edge.from === "a/x").map((edge) => edge.target)).toEqual(["b.md"]);
    const inlinePage = parseConcept("a/x.md", inline, { bundleState: V2, profile: profile2 });
    const inlineGraph = buildGraph([inlinePage, target], V2, profile2);
    expect(inlineGraph.edges.filter((edge) => edge.from === "a/x")).toEqual([]);
  });
});
