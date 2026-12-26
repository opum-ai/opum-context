/**
 * OCTX-991 with OCTX-993: a project with both data folders AND one unreadable page. Each answer
 * keeps both facts: the page is reported, and the warning names what is only in `.lore/`.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { run } from "../src/cli";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function write(root: string, rel: string, contents: string): void {
  const path = join(root, rel);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, contents);
}

async function invoke(root: string, args: readonly string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await run(["bun", "opum-context", ...args], {
    cwd: root,
    stdout: { write: (s: string) => void out.push(s) },
    stderr: { write: (s: string) => void err.push(s) },
    isTTY: false,
  });
  return { code, stdout: out.join(""), stderr: err.join("") };
}

const WARNING = "1 file is only in .lore/ and is not used: agents/x.toml.";

describe("both folders and one unreadable page", () => {
  test("query, read and check each report both, in text and --json", async () => {
    const root = mkdtempSync(join(tmpdir(), "octx991-page-"));
    roots.push(root);
    mkdirSync(join(root, ".opum/context"), { recursive: true });
    write(root, ".lore/agents/x.toml", "a\n");
    write(root, "docs/index.md", '---\ntype: Reference\ntitle: Root\nsummary: root\nokf_version: "0.2"\n---\nRoot.\n');
    write(root, "docs/a.md", "---\ntype: Reference\ntitle: A\nsummary: zephyr.\n---\nZephyr.\n");
    write(root, "docs/broken.md", '---\ntype: Reference\ntitle: B\nsummary: b\ntags: "text"\n---\nBody.\n');
    const both = { count: 1, onlyInOld: ["agents/x.toml"] };

    const query = await invoke(root, ["query", "zephyr"]);
    expect(query.code).toBe(6);
    expect(query.stdout).toContain("Incomplete: 1 page can't be read.");
    expect(query.stderr).toContain("docs/broken.md");
    expect(query.stderr).toContain(WARNING);

    const queryJson = await invoke(root, ["query", "zephyr", "--json"]);
    expect(queryJson.code).toBe(6);
    const hits = JSON.parse(queryJson.stdout);
    expect(hits.bothFolders).toEqual(both);
    expect(hits.recordProblems.unreadable.map((r: { file: string }) => r.file)).toEqual(["docs/broken.md"]);
    expect(JSON.parse(queryJson.stderr).input.reason).toBe("record_unreadable");

    const read = await invoke(root, ["read", "a"]);
    expect(read.code).toBe(0);
    expect(read.stderr).toContain("docs/broken.md");
    expect(read.stderr).toContain(WARNING);

    const readJson = await invoke(root, ["read", "a", "--json"]);
    expect(readJson.code).toBe(0);
    const page = JSON.parse(readJson.stdout);
    expect(page.bothFolders).toEqual(both);
    expect(page.recordProblems.incomplete).toBe(false);

    const check = await invoke(root, ["check"]);
    expect(check.code).toBe(6);
    expect(`${check.stdout}${check.stderr}`).toContain("broken.md");
    expect(check.stderr).toContain(WARNING);

    const checkJson = await invoke(root, ["check", "--json"]);
    expect(checkJson.code).toBe(6);
    expect(`${checkJson.stdout}${checkJson.stderr}`).toContain("broken.md");
    expect(checkJson.stdout).not.toBe("");
    expect(JSON.parse(checkJson.stdout).bothFolders).toEqual(both);
  });
});
