/**
 * frontmatter-rewrite.test.ts — a rewrite must keep block text that ends in a colon (OCTX-955).
 *
 * Every mutating command re-serializes a concept's frontmatter through `serializeConcept` and
 * parses it back through `parseConcept`. The old text-level normalizer rewrote `Note:` lines inside
 * block scalars to `Note: null`; these tests drive each rewrite path on a document with a literal
 * and a folded block field, each carrying `Note:` in the middle and on the last line, and assert
 * the parsed values survive and the bytes never gain `Note: null`.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runLink, runUnlink } from "../src/commands/link";
import { runRename } from "../src/commands/rename";
import { runSupersede } from "../src/commands/supersede";
import { runSync } from "../src/commands/sync";
import { parseConcept } from "../src/core/concept";
import type { GitAdapter } from "../src/core/log";
import { EXIT_OK } from "../src/errors";
import type { OutputContext } from "../src/output";
import { capture, cleanGitSpawn, fakeAdapter, makeTask } from "./helpers";

const JSON_CTX: OutputContext = { mode: "json", color: false };
const FIXED_SHA = "0000000000000000000000000000000000000000";

const LITERAL = "Literal start\nNote:\nLiteral middle\nNote:\n";
const FOLDED = "Folded start Note: Folded middle Note:\n";

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "lore-frontmatter-rewrite-"));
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

/** Frontmatter carrying a literal and a folded block field, each with `Note:` middle and last. */
function blockFields(): string {
  return [
    "description: |",
    "  Literal start",
    "  Note:",
    "  Literal middle",
    "  Note:",
    "summary: >",
    "  Folded start",
    "  Note:",
    "  Folded middle",
    "  Note:",
    "",
  ].join("\n");
}

/** Parse the block document and check its two fields hold the authored values. */
function blockBefore(rel: string, raw: string): Record<string, unknown> {
  const frontmatter = parseConcept(rel, raw).frontmatter;
  expect(frontmatter.description).toBe(LITERAL);
  expect(frontmatter.summary).toBe(FOLDED);
  return frontmatter;
}

/** Assert the rewritten bytes kept both block values and never gained a literal `Note: null`. */
function expectBlockKept(rel: string, bytes: string, before: Record<string, unknown>): void {
  expect(bytes).not.toContain("Note: null");
  const after = parseConcept(rel, bytes).frontmatter;
  expect(after.description).toBe(before.description);
  expect(after.summary).toBe(before.summary);
}

function emptyGitAdapter(): GitAdapter {
  return { history: () => [] };
}

describe("frontmatter rewrite keeps block text ending in a colon (OCTX-955)", () => {
  test("rename keeps block text", async () => {
    writeDoc("reference/orders.md", "---\ntype: Reference\n---\nOrders.\n");
    const raw = `---\ntype: Reference\n${blockFields()}---\nUses [orders](../reference/orders.md).\n`;
    writeDoc("stories/doc.md", raw);
    const before = blockBefore("stories/doc.md", raw);

    const code = await runRename({
      root,
      output: JSON_CTX,
      args: ["reference/orders", "reference/sales-orders"],
      stdout: capture(),
      stderr: capture(),
      backend: "backlog",
    });
    expect(code).toBe(EXIT_OK);
    const bytes = readDoc("stories/doc.md");
    expect(bytes).toContain("../reference/sales-orders.md");
    expectBlockKept("stories/doc.md", bytes, before);
  });

  test("supersede keeps block text", () => {
    const oldRaw = `---\ntype: ADR\n${blockFields()}---\nOld.\n`;
    const newRaw = `---\ntype: ADR\n${blockFields()}---\nNew.\n`;
    writeDoc("adr/0007-old.md", oldRaw);
    writeDoc("adr/0012-new.md", newRaw);
    const oldBefore = blockBefore("adr/0007-old.md", oldRaw);
    const newBefore = blockBefore("adr/0012-new.md", newRaw);

    const code = runSupersede({
      root,
      output: JSON_CTX,
      args: ["adr/0007-old", "adr/0012-new"],
      stdout: capture(),
      stderr: capture(),
    });
    expect(code).toBe(EXIT_OK);
    const oldBytes = readDoc("adr/0007-old.md");
    expect(oldBytes).toContain("status: deprecated");
    expectBlockKept("adr/0007-old.md", oldBytes, oldBefore);
    const newBytes = readDoc("adr/0012-new.md");
    expect(newBytes).toContain("supersedes: adr/0007-old");
    expectBlockKept("adr/0012-new.md", newBytes, newBefore);
  });

  test("link keeps block text", async () => {
    const raw = `---\ntype: Story\n${blockFields()}---\nBody.\n`;
    writeDoc("stories/doc.md", raw);
    const before = blockBefore("stories/doc.md", raw);

    const code = await runLink({
      root,
      output: JSON_CTX,
      args: ["stories/doc", "lore-42", "--no-back-ref"],
      stdout: capture(),
      stderr: capture(),
      adapter: fakeAdapter([makeTask("LORE-42")]),
      gitSpawn: cleanGitSpawn(),
      backend: "backlog",
    });
    expect(code).toBe(EXIT_OK);
    const bytes = readDoc("stories/doc.md");
    expect(parseConcept("stories/doc.md", bytes).frontmatter.tasks).toEqual(["lore-42"]);
    expectBlockKept("stories/doc.md", bytes, before);
  });

  test("unlink keeps block text", async () => {
    const raw = `---\ntype: Story\n${blockFields()}tasks:\n  - lore-42\n---\nBody.\n`;
    writeDoc("stories/doc.md", raw);
    const before = blockBefore("stories/doc.md", raw);

    const code = await runUnlink({
      root,
      output: JSON_CTX,
      args: ["stories/doc", "lore-42", "--no-back-ref"],
      stdout: capture(),
      stderr: capture(),
      adapter: fakeAdapter([
        makeTask("LORE-42", { labels: ["doc:stories/doc"], documentation: ["docs/stories/doc.md"] }),
      ]),
      gitSpawn: cleanGitSpawn(),
      backend: "backlog",
    });
    expect(code).toBe(EXIT_OK);
    const bytes = readDoc("stories/doc.md");
    expect(parseConcept("stories/doc.md", bytes).frontmatter.tasks).toEqual([]);
    expectBlockKept("stories/doc.md", bytes, before);
  });

  test("sync keeps block text", async () => {
    writeDoc("index.md", '---\ntype: Reference\nokf_version: "0.2"\n---\n# Docs\n');
    const raw = `---\ntype: Story\n${blockFields()}lore_task_status: todo\ntasks:\n  - lore-1\n---\n# Doc\n\n<!-- lore:tasks:begin -->\n<!-- lore:tasks:end -->\n`;
    writeDoc("stories/doc.md", raw);
    const before = blockBefore("stories/doc.md", raw);

    const code = await runSync({
      root,
      output: JSON_CTX,
      args: ["--no-index"],
      stdout: capture(),
      stderr: capture(),
      adapter: fakeAdapter([makeTask("LORE-1", { status: "Done", title: "Ship it" })]),
      gitAdapter: emptyGitAdapter(),
      resolveHead: () => FIXED_SHA,
      gitSpawn: cleanGitSpawn(),
      backend: "backlog",
    });
    expect(code).toBe(EXIT_OK);
    const bytes = readDoc("stories/doc.md");
    expect(bytes).toContain("lore_task_status: done");
    expectBlockKept("stories/doc.md", bytes, before);
  });
});
