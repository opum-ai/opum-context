/**
 * OCTX-954 H3 repair: a root index whose fence is `---` followed by blanks hides its declared
 * version from the OKF 0.3 reader. A writer must refuse before its first write rather than read the
 * bundle as legacy 0.1, while a bundle whose reading does not change behaves as before.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { runCheck } from "../src/commands/check";
import { runLink, runUnlink } from "../src/commands/link";
import { runNew } from "../src/commands/new";
import { runRename } from "../src/commands/rename";
import { runReplace } from "../src/commands/replace";
import { runScaffold } from "../src/commands/scaffold";
import { runSupersede } from "../src/commands/supersede";
import { runSync } from "../src/commands/sync";
import { loadBundleState } from "../src/core/bundle";
import { EXIT_CODES, exitCodeFor, LoreError } from "../src/errors";
import type { OutputContext } from "../src/output";
import { capture, cleanGitSpawn, fakeAdapter, gitRun, makeTask } from "./helpers";

const JSON_CTX: OutputContext = { mode: "json", color: false };
const FIXED_CLOCK = (): Date => new Date("2026-12-22T12:00:00.000Z");

const HIDDEN_OPEN = '--- \nokf_version: "0.3"\ntype: Reference\ntitle: Root\nsummary: Root.\n---\n# Root\n';
const HIDDEN_CLOSE = '---\nokf_version: "0.3"\ntype: Reference\ntitle: Root\nsummary: Root.\n--- \n# Root\n';

const STORY = [
  "---",
  "type: Story",
  "title: Story",
  "description: A story.",
  "summary: A story.",
  "status: draft",
  "tasks:",
  "  - LORE-1",
  "---",
  "# Story",
  "",
  "## Acceptance criteria",
  "",
  "- It works.",
  "",
  "<!-- lore:tasks:begin -->",
  "<!-- lore:tasks:end -->",
  "",
].join("\n");

const OTHER = [
  "---",
  "type: Story",
  "title: Other",
  "description: Another story.",
  "summary: Another story.",
  "status: draft",
  "---",
  "# Other",
  "",
  "## Acceptance criteria",
  "",
  "- It works.",
  "",
].join("\n");

const DATED_LOG = [
  "# Log",
  "",
  "## 2026-06-25",
  "",
  "- 2026-06-25T12:00:00Z 0000000 A note",
  "",
  "A hand-written line.",
  "",
].join("\n");

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "octx954-hidden-version-"));
  gitRun(root, ["init", "-q"]);
  gitRun(root, ["config", "user.name", "Test"]);
  gitRun(root, ["config", "user.email", "test@example.invalid"]);
  gitRun(root, ["config", "commit.gpgsign", "false"]);
  gitRun(root, ["config", "core.autocrlf", "false"]);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function writeFileRel(rel: string, text: string): void {
  const abs = join(root, rel);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, text);
}

function writeBundle(fence: string): void {
  writeFileRel("docs/index.md", fence);
  writeFileRel("docs/stories/story.md", STORY);
  writeFileRel("docs/stories/other.md", OTHER);
  writeFileRel("docs/log.md", DATED_LOG);
}

function commitAll(): void {
  gitRun(root, ["add", "-A"]);
  gitRun(root, ["commit", "-q", "--allow-empty", "-m", "start"]);
}

/** Every file outside `.git`, with its bytes base64-encoded, sorted by path. */
function snapshot(): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (dir: string, prefix: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (prefix === "" && entry.name === ".git") continue;
      const rel = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
      const abs = join(dir, entry.name);
      if (entry.isDirectory()) {
        out[`${rel}/`] = "dir";
        walk(abs, rel);
      } else if (entry.isFile()) {
        out[rel] = readFileSync(abs).toString("base64");
      }
    }
  };
  walk(root, "");
  return out;
}

async function expectHiddenRefusal(run: () => number | Promise<number>): Promise<void> {
  const before = snapshot();
  let caught: unknown;
  try {
    await run();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(LoreError);
  const error = caught as LoreError;
  expect(error.type).toBe("validation");
  expect(exitCodeFor(error)).toBe(EXIT_CODES.validation);
  const text = `${error.message} ${error.hint ?? ""}`;
  expect(text).toContain("docs/index.md");
  expect(text).toContain("space after `---`");
  expect(text).toContain("hides the declared version");
  expect(text).toContain("remove the space after `---`");
  expect(snapshot()).toEqual(before);
}

describe("a root index whose fence hides its declared version refuses every writer", () => {
  test("sync refuses the review's bundle before writing", async () => {
    writeBundle(HIDDEN_OPEN);
    commitAll();
    await expectHiddenRefusal(() =>
      runSync({
        root,
        output: JSON_CTX,
        args: [],
        stdout: capture(),
        stderr: capture(),
        adapter: fakeAdapter([makeTask("LORE-1", { status: "Done" })]),
        gitSpawn: cleanGitSpawn(),
        backend: "backlog",
      }),
    );
  });

  test("sync refuses a closing fence with a space before writing", async () => {
    writeBundle(HIDDEN_CLOSE);
    commitAll();
    await expectHiddenRefusal(() =>
      runSync({
        root,
        output: JSON_CTX,
        args: [],
        stdout: capture(),
        stderr: capture(),
        adapter: fakeAdapter([makeTask("LORE-1", { status: "Done" })]),
        gitSpawn: cleanGitSpawn(),
        backend: "backlog",
      }),
    );
  });

  test("new refuses before creating a file", async () => {
    writeBundle(HIDDEN_OPEN);
    await expectHiddenRefusal(() =>
      runNew({
        root,
        output: JSON_CTX,
        args: ["Reference", "A new page"],
        stdout: capture(),
        stderr: capture(),
        clock: FIXED_CLOCK,
      }),
    );
  });

  test("link refuses before editing tasks", async () => {
    writeBundle(HIDDEN_OPEN);
    await expectHiddenRefusal(() =>
      runLink({
        root,
        output: JSON_CTX,
        args: ["stories/story", "LORE-2", "--no-back-ref"],
        stdout: capture(),
        stderr: capture(),
        adapter: fakeAdapter([makeTask("LORE-2")]),
        gitSpawn: cleanGitSpawn(),
        backend: "backlog",
      }),
    );
  });

  test("unlink refuses before editing tasks", async () => {
    writeBundle(HIDDEN_OPEN);
    await expectHiddenRefusal(() =>
      runUnlink({
        root,
        output: JSON_CTX,
        args: ["stories/story", "LORE-1", "--no-back-ref"],
        stdout: capture(),
        stderr: capture(),
        adapter: fakeAdapter([makeTask("LORE-1")]),
        gitSpawn: cleanGitSpawn(),
        backend: "backlog",
      }),
    );
  });

  test("rename refuses before moving a page", async () => {
    writeBundle(HIDDEN_OPEN);
    await expectHiddenRefusal(() =>
      runRename({
        root,
        output: JSON_CTX,
        args: ["stories/story", "stories/renamed"],
        stdout: capture(),
        stderr: capture(),
        gitSpawn: cleanGitSpawn(),
        backend: "none",
      }),
    );
  });

  test("supersede refuses before editing pages", async () => {
    writeBundle(HIDDEN_OPEN);
    await expectHiddenRefusal(() =>
      runSupersede({
        root,
        output: JSON_CTX,
        args: ["stories/story", "stories/other"],
        stdout: capture(),
        stderr: capture(),
      }),
    );
  });

  test("replace refuses before rewriting matching text", async () => {
    writeBundle(HIDDEN_OPEN);
    await expectHiddenRefusal(() =>
      runReplace({
        root,
        output: JSON_CTX,
        args: ["draft", "stable"],
        stdout: capture(),
        stderr: capture(),
      }),
    );
  });

  for (const target of ["mkdocs", "docusaurus", "obsidian"] as const) {
    test(`scaffold ${target} refuses before writing`, async () => {
      writeBundle(HIDDEN_OPEN);
      await expectHiddenRefusal(() =>
        runScaffold({
          root,
          output: JSON_CTX,
          args: [target],
          stdout: capture(),
          clock: FIXED_CLOCK,
        }),
      );
    });
  }

  test("check keeps its opening-fence finding", async () => {
    writeFileRel("docs/index.md", HIDDEN_OPEN);
    writeFileRel(
      "docs/reference/page.md",
      "---\ntype: Reference\ndescription: A page.\nsummary: A page.\n---\n# Page\n",
    );
    const stdout = capture();
    const code = await runCheck({
      root,
      output: JSON_CTX,
      args: [],
      stdout,
      stderr: capture(),
      headCommitDate: () => "2026-12-22",
    });
    expect(code).toBe(0);
    const parsed = JSON.parse(stdout.text()) as {
      data: { findings: Array<{ severity: string; rule: string; message: string }> };
    };
    expect(parsed.data.findings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ severity: "warning", rule: "opening-fence" }),
        expect.objectContaining({ message: expect.stringContaining("space after the opening ---") }),
      ]),
    );
  });
});

describe("a bundle whose reading does not change behaves as before", () => {
  test("a spaced fence without a declaration stays legacy 0.1", () => {
    writeFileRel("docs/index.md", "--- \ntype: Reference\ntitle: Root\nsummary: Root.\n---\n# Root\n");
    expect(loadBundleState(join(root, "docs"))).toEqual({ okfVersion: "0.1", source: "legacy-missing" });
  });

  test("a spaced fence declaring 0.2 is still declared 0.2", () => {
    writeFileRel(
      "docs/index.md",
      '--- \nokf_version: "0.2"\ntype: Reference\ntitle: Root\nsummary: Root.\n---\n# Root\n',
    );
    expect(loadBundleState(join(root, "docs"))).toEqual({ okfVersion: "0.2", source: "declared" });
  });

  test("a spaced fence declaring 0.2.0 reads by 0.2 rules without a refusal", () => {
    writeFileRel(
      "docs/index.md",
      '--- \nokf_version: "0.2.0"\ntype: Reference\ntitle: Root\nsummary: Root.\n---\n# Root\n',
    );
    expect(loadBundleState(join(root, "docs"))).toEqual({
      okfVersion: "0.2",
      source: "future-best-effort",
      declaredVersion: "0.2.0",
    });
  });

  test("a closing fence with a space declaring 0.2 keeps its malformed-closing error", () => {
    writeFileRel(
      "docs/index.md",
      '---\nokf_version: "0.2"\ntype: Reference\ntitle: Root\nsummary: Root.\n--- \n# Root\n',
    );
    let caught: unknown;
    try {
      loadBundleState(join(root, "docs"));
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(LoreError);
    expect((caught as LoreError).message).toContain("malformed closing fence");
    expect((caught as LoreError).message).not.toContain("hides the declared version");
  });
});
