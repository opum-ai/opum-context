/**
 * okf-sync-link.test.ts — OKF 0.3 `sync`, `link` and `unlink` change only the keys they edit.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { runCheck } from "../src/commands/check";
import { runLink, runUnlink } from "../src/commands/link";
import { runRename } from "../src/commands/rename";
import { runSupersede } from "../src/commands/supersede";
import { runSync, type SyncOptions, type SyncReport, withUpdatedTaskStatus } from "../src/commands/sync";
import { frontmatterCodec, parseConcept } from "../src/core/concept";
import { type EditCodec, editFrontmatter, type FrontmatterEdit } from "../src/core/frontmatter-edit";
import { type GitAdapter, type GitCommit, generateLog } from "../src/core/log";
import { defaultProfile, profileForBundle } from "../src/core/profile";
import { LoreError } from "../src/errors";
import type { OutputContext } from "../src/output";
import { capture, cleanGitSpawn, fakeAdapter, makeTask, storyDoc, supportOkf03 } from "./helpers";

const V3 = { okfVersion: "0.3", source: "declared" } as const;
const V3_PROFILE = profileForBundle(defaultProfile(), V3);
const JSON_CTX: OutputContext = { mode: "json", color: false };
const PLAIN_CTX: OutputContext = { mode: "plain", color: false };
const FIXED_SHA = "0000000000000000000000000000000000000000";

let root: string;
let restore: () => void;

beforeEach(() => {
  restore = supportOkf03();
  root = mkdtempSync(join(tmpdir(), "lore-okf-sync-link-"));
  mkdirSync(join(root, "docs"), { recursive: true });
});
afterEach(() => {
  restore();
  rmSync(root, { recursive: true, force: true });
});

function writeDoc(rel: string, contents: string): void {
  const abs = join(root, "docs", rel);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, contents);
}

function readDoc(rel: string): string {
  return readFileSync(join(root, "docs", rel), "utf8");
}

function writeIndex(version: "0.2" | "0.3" = "0.3"): void {
  writeDoc(
    "index.md",
    `---\ntype: Reference\ntitle: Root\ndescription: Root.\nsummary: Root.\nokf_version: "${version}"\n---\n# Root\n\n<!-- lore:index:begin -->\n<!-- lore:index:end -->\n`,
  );
}

function emptyGitAdapter(): GitAdapter {
  return { history: () => [] };
}

function syncOptions(overrides: Partial<SyncOptions> = {}): Omit<SyncOptions, "root" | "output" | "args"> {
  return {
    stdout: capture(),
    stderr: capture(),
    gitAdapter: emptyGitAdapter(),
    resolveHead: () => FIXED_SHA,
    gitSpawn: cleanGitSpawn(),
    backend: "backlog",
    ...overrides,
  };
}

async function syncJson(
  args: string[],
  adapter: ReturnType<typeof fakeAdapter>,
  overrides: Partial<SyncOptions> = {},
): Promise<{ code: number; report: SyncReport }> {
  const stdout = capture();
  const code = await runSync({
    root,
    output: JSON_CTX,
    args,
    adapter,
    ...syncOptions(overrides),
    stdout,
  });
  const envelope = JSON.parse(stdout.text()) as { kind: string; data: SyncReport };
  expect(envelope.kind).toBe("sync.result");
  return { code, report: envelope.data };
}

describe("OCTX-954 F2 — sync and link change only their keys", () => {
  test("old bundles record the quoted page", () => {
    const golden = JSON.parse(
      readFileSync(join(import.meta.dir, "fixtures", "okf-old-bundles", "golden.json"), "utf8"),
    ) as Record<string, { supersede: Record<string, string | null> }>;
    for (const bundle of ["0.2", "0.1", "none"]) {
      const quoted = golden[bundle]?.supersede["reference/quoted.md"] as string;
      expect(quoted).toContain("title: yes\n");
      expect(quoted).toContain('description: "a: b"\n');
    }
  });

  test("a status change keeps every other byte", () => {
    const raw = [
      "---",
      "# leading comment",
      "type: Story",
      'title: "yes"',
      "summary: 'a: b'",
      "status: draft",
      "tasks:",
      "  - lore-1",
      "lore_task_status: todo",
      "---",
      "# Bulk orders",
      "",
      "The body is untouched.",
      "",
    ].join("\n");
    const out = withUpdatedTaskStatus("stories/bulk.md", raw, "lore_task_status", "done", V3_PROFILE);
    expect(out).toBe(raw.replace("lore_task_status: todo", "lore_task_status: done"));
  });

  test("linking a task keeps comments and quotes", async () => {
    writeIndex("0.3");
    const raw = [
      "---",
      "type: Story",
      'title: "yes"',
      "description: 'a: b'",
      "summary: A story.",
      "status: draft",
      "# keep this comment",
      "tasks:",
      "  - lore-1",
      "x_unknown: kept # inline",
      "---",
      "# Bulk orders",
      "",
      "Body.",
      "",
    ].join("\n");
    writeDoc("stories/bulk.md", raw);
    const adapter = fakeAdapter([makeTask("LORE-1"), makeTask("LORE-2")]);
    const code = await runLink({
      root,
      output: JSON_CTX,
      args: ["stories/bulk", "lore-2", "--no-back-ref"],
      stdout: capture(),
      stderr: capture(),
      adapter,
      gitSpawn: cleanGitSpawn(),
      backend: "backlog",
    });
    expect(code).toBe(0);
    expect(readDoc("stories/bulk.md")).toBe(raw.replace("  - lore-1\n", "  - lore-1\n  - lore-2\n"));
  });

  test("linking the first task adds tasks last", async () => {
    writeIndex("0.3");
    const raw = [
      "---",
      "type: Story",
      "title: First task",
      "description: A story.",
      "summary: A story.",
      "status: draft",
      "---",
      "# First task",
      "",
      "Body.",
      "",
    ].join("\n");
    writeDoc("stories/first.md", raw);
    const adapter = fakeAdapter([makeTask("LORE-1")]);
    const code = await runLink({
      root,
      output: JSON_CTX,
      args: ["stories/first", "lore-1", "--no-back-ref"],
      stdout: capture(),
      stderr: capture(),
      adapter,
      gitSpawn: cleanGitSpawn(),
      backend: "backlog",
    });
    expect(code).toBe(0);
    expect(readDoc("stories/first.md")).toBe(raw.replace("---\n# First task", "tasks:\n  - lore-1\n---\n# First task"));
  });

  test("removing the last task removes only its lines", async () => {
    writeIndex("0.3");
    const raw = [
      "---",
      "type: Reference",
      'title: "Orders"',
      "description: 'a: b'",
      "summary: Orders.",
      "tasks:",
      "  - lore-1",
      "x_unknown: kept",
      "---",
      "# Orders",
      "",
      "Body.",
      "",
    ].join("\n");
    writeDoc("reference/orders.md", raw);
    const code = await runUnlink({
      root,
      output: JSON_CTX,
      args: ["reference/orders", "lore-1", "--no-back-ref"],
      stdout: capture(),
      stderr: capture(),
      adapter: fakeAdapter([]),
      gitSpawn: cleanGitSpawn(),
      backend: "backlog",
    });
    expect(code).toBe(0);
    expect(readDoc("reference/orders.md")).toBe(raw.replace("tasks:\n  - lore-1\n", ""));
  });

  test("a CRLF page stays CRLF", async () => {
    writeIndex("0.3");
    const lf = [
      "---",
      "type: Story",
      'title: "Crlf"',
      "description: CRLF page.",
      "summary: CRLF.",
      "status: draft",
      "lore_task_status: todo",
      "tasks:",
      "  - lore-1",
      "---",
      "# Crlf",
      "",
      "<!-- lore:tasks:begin -->",
      "<!-- lore:tasks:end -->",
      "",
    ].join("\n");
    writeDoc("stories/x.md", lf.replace(/\n/g, "\r\n"));
    const adapter = fakeAdapter([makeTask("LORE-1", { status: "Done", title: "Ship it" })]);
    const { code } = await syncJson(["--no-index"], adapter);
    expect(code).toBe(0);
    const out = readDoc("stories/x.md");
    expect(out).toContain("lore_task_status: done");
    expect(out).toContain("Ship it");
    expect(out.replace(/\r\n/g, "")).not.toContain("\n");
    expect(out.replace(/\r\n/g, "")).not.toContain("\r");
  });

  test("a CRLF 0.3 bundle syncs, checks --strict clean, and a second sync changes nothing", async () => {
    writeDoc("index.md", '---\r\nokf_version: "0.3"\r\ntitle: Root\r\ndescription: Root.\r\n---\r\n# Root\r\n');
    const lf = [
      "---",
      "type: Story",
      'title: "Crlf"',
      "description: CRLF page.",
      "summary: CRLF.",
      "status: draft",
      "lore_task_status: todo",
      "tasks:",
      "  - lore-1",
      "---",
      "# Crlf",
      "",
      "## Acceptance criteria",
      "",
      "- Ship it.",
      "",
      "<!-- lore:tasks:begin -->",
      "<!-- lore:tasks:end -->",
      "",
    ].join("\n");
    writeDoc("stories/x.md", lf.replace(/\n/g, "\r\n"));
    const adapter = fakeAdapter([makeTask("LORE-1", { status: "Done", title: "Ship it" })]);
    const first = await syncJson(["--no-index"], adapter);
    expect(first.code).toBe(0);
    const synced = readDoc("stories/x.md");
    expect(synced).toContain("lore_task_status: done");
    expect(synced).toContain("Ship it");
    expect(synced.replace(/\r\n/g, "")).not.toContain("\n");

    const stdout = capture();
    const stderr = capture();
    const checked = await runCheck({
      root,
      output: JSON_CTX,
      args: ["--strict", "--as-of", "2026-12-30T00:00:00Z"],
      stdout,
      stderr,
      adapter,
      headCommitDate: () => "2026-12-22",
    });
    expect(checked).toBe(0);
    expect(stderr.text()).toBe("");
    expect(stdout.text()).toContain('"findings":[]');

    const beforeIndex = readDoc("index.md");
    const second = await syncJson(["--no-index"], adapter);
    expect(second.code).toBe(0);
    expect(readDoc("stories/x.md")).toBe(synced);
    expect(readDoc("index.md")).toBe(beforeIndex);
  });

  test.skipIf(process.platform === "win32")("sync reads an in-bundle symlinked root index as 0.3", async () => {
    const rootIndex =
      '---\nokf_version: "0.3"\ntitle: Root\ndescription: Root.\n---\n# Root\n\n<!-- lore:index:begin -->\n<!-- lore:index:end -->\n';
    writeDoc("meta/root.md", rootIndex);
    symlinkSync("meta/root.md", join(root, "docs", "index.md"));
    writeDoc(
      "stories/x.md",
      "---\ntype: Story\ntitle: X\ndescription: X.\nsummary: X.\nstatus: draft\nlore_task_status: todo\ntasks:\n  - lore-1\n---\n# X\n\n## Acceptance criteria\n\n- Ship it.\n\n<!-- lore:tasks:begin -->\n<!-- lore:tasks:end -->\n",
    );
    const adapter = fakeAdapter([makeTask("LORE-1", { status: "Done", title: "Ship it" })]);
    const { code } = await syncJson(["--no-index"], adapter);
    expect(code).toBe(0);
    const story = readDoc("stories/x.md");
    expect(story).toContain("status: draft");
    expect(story).toContain("lore_task_status: done");
    expect(readDoc("meta/root.md")).toBe(rootIndex);
  });

  test("the report says the log was converted", async () => {
    writeIndex("0.3");
    writeDoc("stories/x.md", "---\ntype: Reference\ntitle: X\ndescription: X.\nsummary: X.\n---\n# X\n");
    const history: readonly GitCommit[] = [
      {
        hash: "abc1234",
        timestamp: "2026-06-25T12:00:00Z",
        subject: "Add story",
        files: ["docs/stories/x.md"],
      },
    ];
    writeDoc("log.md", generateLog(history, { root: "docs" }));
    const stdout = capture();
    const code = await runSync({
      root,
      output: PLAIN_CTX,
      args: [],
      adapter: fakeAdapter([]),
      ...syncOptions({ gitAdapter: { history: () => history } }),
      stdout,
    });
    expect(code).toBe(0);
    expect(stdout.text()).toContain(
      "docs/log.md: converted from folder headings to date headings (first sync in an OKF 0.3 bundle)",
    );
    expect(readDoc("log.md")).toContain("## 2026-06-25");
  });

  test("the report says the log was left unchanged", async () => {
    writeIndex("0.3");
    writeDoc("stories/x.md", "---\ntype: Reference\ntitle: X\ndescription: X.\nsummary: X.\n---\n# X\n");
    const history: readonly GitCommit[] = [
      {
        hash: "abc1234",
        timestamp: "2026-06-25T12:00:00Z",
        subject: "Add story",
        files: ["docs/stories/x.md"],
      },
    ];
    const existing = [
      "# Change log",
      "",
      "Hand-written prose.",
      "",
      "## 2026-06-01",
      "",
      "- 2026-06-01T10:00:00Z old0001 `docs/stories` Old entry",
      "",
      "## 2026-06-25",
      "",
      "- 2026-06-25T12:00:00Z abc1234 `docs/stories` Add story",
      "",
    ].join("\n");
    writeDoc("log.md", existing);
    const stdout = capture();
    const stderr = capture();
    const code = await runSync({
      root,
      output: PLAIN_CTX,
      args: [],
      adapter: fakeAdapter([]),
      ...syncOptions({ gitAdapter: { history: () => history }, stderr }),
      stdout,
    });
    expect(code).toBe(0);
    expect(readDoc("log.md")).toBe(existing);
    const text = stderr.text();
    expect(text).toContain("docs/log.md");
    expect(text).toContain("Hand-written prose.");
    expect(text).toContain("remove or move that line, then sync");
    expect(text.split("\n").filter((line) => line.startsWith("warning:"))).toHaveLength(1);
    expect(stdout.text()).toContain("docs/log.md: left unchanged");
    expect(stdout.text()).not.toContain("carried forward");

    const json = await syncJson([], fakeAdapter([]), { gitAdapter: { history: () => history } });
    expect(json.report.log?.leftAlone).toBe(true);
    expect(json.report.files.map((file) => file.path)).not.toContain("docs/log.md");
    expect(json.report.log).not.toHaveProperty("converted");
  });

  test("a 0.2 report has no new keys", async () => {
    writeIndex("0.2");
    writeDoc("stories/x.md", storyDoc("X", [], "draft"));
    const { code, report } = await syncJson([], fakeAdapter([]));
    expect(code).toBe(0);
    expect(Object.keys(report.log ?? {})).toEqual(["added", "carriedForward", "dropped"]);
    expect(report.log).not.toHaveProperty("converted");
    expect(report.log).not.toHaveProperty("leftAlone");
  });

  test("an unchanged key keeps its style and comments", () => {
    const codec: EditCodec = frontmatterCodec("0.3");
    const head = [
      "---",
      "type: Reference",
      'status: "draft" # keep this comment',
      "tags: ['a',   'b']",
      "---",
      "",
    ].join("\n");
    const out = editFrontmatter(
      "docs/x.md",
      head,
      [
        { path: ["status"], value: "draft" },
        { path: ["tags"], value: ["a", "b"] },
      ],
      codec,
    );
    expect(out).toBe(head);
  });

  test("an editor refusal names the page, line and what to do, and link writes neither page nor tracker", async () => {
    const codec: EditCodec = frontmatterCodec("0.3");
    const cases: Array<{ head: string; edits: FrontmatterEdit[]; line: number }> = [
      {
        head: "---\ntype: Story\ntasks:\n  - A-1 # note\n---\n",
        edits: [{ path: ["tasks"], value: ["A-1", "B-2"] }],
        line: 4,
      },
      {
        head: "---\ntype: Reference\ntags: [a,\n  b\n\n  ]\n---\n",
        edits: [{ path: ["tags"], value: ["x"] }],
        line: 5,
      },
      {
        head: "---\ntype: Reference\nsources:\n  - title: A\n---\n",
        edits: [{ path: ["sources", 0, "resource"], value: "/x.md" }],
        line: 4,
      },
    ];
    for (const { head, edits, line } of cases) {
      let caught: unknown;
      try {
        editFrontmatter("docs/stories/x.md", head, edits, codec);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(LoreError);
      const error = caught as LoreError;
      expect(error.message).toContain("docs/stories/x.md");
      expect(`${error.message} ${error.hint ?? ""}`).toContain(`line ${line}`);
      expect(error.hint).toContain("then run the command again");
      expect(error.input).toMatchObject({ path: "docs/stories/x.md", line });
    }

    writeIndex("0.3");
    const page = [
      "---",
      "type: Story",
      "description: Story.",
      "summary: Story.",
      "tasks:",
      "  - lore-1 # keep this note",
      "---",
      "# Bulk orders",
      "",
      "Body.",
      "",
    ].join("\n");
    writeDoc("stories/bulk.md", page);
    const adapter = fakeAdapter([makeTask("LORE-1"), makeTask("LORE-2")]);
    let caught: unknown;
    try {
      await runLink({
        root,
        output: JSON_CTX,
        args: ["stories/bulk", "lore-2"],
        stdout: capture(),
        stderr: capture(),
        adapter,
        gitSpawn: cleanGitSpawn(),
        backend: "backlog",
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(LoreError);
    const error = caught as LoreError;
    expect(error.message).toContain("docs/stories/bulk.md");
    expect(`${error.message} ${error.hint ?? ""}`).toMatch(/line 6/);
    expect(readDoc("stories/bulk.md")).toBe(page);
    expect(adapter.calls).toEqual([]);
  });

  test("an edit writes lookalike strings quoted in 0.3", () => {
    const codec = frontmatterCodec("0.3");
    const head = "---\ntype: Reference\ndescription: d\nsummary: s\n---\n";
    const values = ["True", "0x10", "1.10", "yes"];
    const edits: FrontmatterEdit[] = values.map((value, index) => ({
      path: [`x_value_${index}`],
      value,
    }));
    const out = editFrontmatter("docs/x.md", head, edits, codec);
    values.forEach((value, index) => {
      expect(out).toContain(`x_value_${index}: "${value}"\n`);
    });
    const parsed = parseConcept("docs/x.md", out, { bundleState: V3 });
    values.forEach((value, index) => {
      expect(parsed.frontmatter[`x_value_${index}`]).toBe(value);
    });
  });

  test("a page with title 1.10 and an unquoted date keeps those bytes", async () => {
    writeIndex("0.3");
    const raw = [
      "---",
      "type: Story",
      "title: 1.10",
      "description: A numeric title.",
      "summary: A numeric title.",
      "status: draft",
      "stale_after: 2026-06-30",
      "lore_task_status: todo",
      "tasks:",
      "  - lore-1",
      "---",
      "# Story",
      "",
      "<!-- lore:tasks:begin -->",
      "<!-- lore:tasks:end -->",
      "",
    ].join("\n");
    writeDoc("stories/x.md", raw);
    const adapter = fakeAdapter([makeTask("LORE-1", { status: "Done", title: "Ship it" }), makeTask("LORE-2")]);
    const linked = await runLink({
      root,
      output: JSON_CTX,
      args: ["stories/x", "lore-2", "--no-back-ref"],
      stdout: capture(),
      stderr: capture(),
      adapter,
      gitSpawn: cleanGitSpawn(),
      backend: "backlog",
    });
    expect(linked).toBe(0);
    const afterLink = readDoc("stories/x.md");
    expect(afterLink).toContain("title: 1.10\n");
    expect(afterLink).toContain("stale_after: 2026-06-30\n");
    expect(afterLink).toBe(raw.replace("  - lore-1\n", "  - lore-1\n  - lore-2\n"));

    const unlinked = await runUnlink({
      root,
      output: JSON_CTX,
      args: ["stories/x", "lore-2", "--no-back-ref"],
      stdout: capture(),
      stderr: capture(),
      adapter,
      gitSpawn: cleanGitSpawn(),
      backend: "backlog",
    });
    expect(unlinked).toBe(0);
    expect(readDoc("stories/x.md")).toBe(raw);

    const { code } = await syncJson(["--no-index"], adapter);
    expect(code).toBe(0);
    const afterSync = readDoc("stories/x.md");
    expect(afterSync).toContain("title: 1.10\n");
    expect(afterSync).toContain("stale_after: 2026-06-30\n");
    expect(afterSync).toContain("lore_task_status: done\n");
  });

  test("--fail-on-drop refuses a log left alone and changes nothing", async () => {
    writeIndex("0.3");
    const page = storyDoc("X", ["lore-1"], "todo");
    writeDoc("stories/x.md", page);
    const existing = [
      "# Change log",
      "",
      "A person wrote this.",
      "",
      "## 2026-06-25",
      "",
      "- 2026-06-25T12:00:00Z abc1234 `docs/stories` Add story",
      "",
    ].join("\n");
    writeDoc("log.md", existing);
    const adapter = fakeAdapter([makeTask("LORE-1", { status: "Done" })]);
    let caught: unknown;
    try {
      await runSync({
        root,
        output: JSON_CTX,
        args: ["--fail-on-drop"],
        adapter,
        ...syncOptions(),
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(LoreError);
    const error = caught as LoreError;
    expect(error.type).toBe("drift");
    expect(error.message).toContain("docs/log.md");
    expect(`${error.message} ${error.hint ?? ""}`).toContain("remove or move that line, then sync");
    expect(readDoc("log.md")).toBe(existing);
    expect(readDoc("stories/x.md")).toBe(page);
  });

  test("undatable commits are named and do not trip --fail-on-drop", async () => {
    writeIndex("0.3");
    writeDoc("stories/x.md", "---\ntype: Reference\ntitle: X\ndescription: X.\nsummary: X.\n---\n# X\n");
    const history: readonly GitCommit[] = [
      {
        hash: "bbb2222",
        timestamp: "2026-06-25T12:00:00Z",
        subject: "Good commit",
        files: ["docs/stories/x.md"],
      },
      {
        hash: "bad0001",
        timestamp: "2026-06-25T13:00:00",
        subject: "Undatable commit",
        files: ["docs/stories/x.md"],
      },
    ];
    const stderr = capture();
    const { code, report } = await syncJson(["--fail-on-drop"], fakeAdapter([]), {
      gitAdapter: { history: () => history },
      stderr,
    });
    expect(code).toBe(0);
    expect(report.log?.dropped).toBe(1);
    expect(report.log).not.toHaveProperty("leftAlone");
    expect(stderr.text()).toContain("docs/log.md");
    expect(stderr.text()).toContain("undatable");
    expect(stderr.text()).toContain("could not be dated");
    expect(readDoc("log.md")).not.toContain("Undatable commit");
    expect(readDoc("log.md")).toContain("Good commit");
  });

  test("a carried entry with nothing written is not printed as work done", async () => {
    writeIndex("0.3");
    writeDoc("stories/x.md", "---\ntype: Reference\ntitle: X\ndescription: X.\nsummary: X.\n---\n# X\n");
    const existing = [
      "# Change log",
      "",
      "## 2026-06-01",
      "",
      "- 2026-06-01T10:00:00Z old0001 `docs/stories` Old entry",
      "",
    ].join("\n");
    writeDoc("log.md", existing);
    const stdout = capture();
    const code = await runSync({
      root,
      output: PLAIN_CTX,
      args: [],
      adapter: fakeAdapter([]),
      ...syncOptions(),
      stdout,
    });
    expect(code).toBe(0);
    expect(readDoc("log.md")).toBe(existing);
    expect(stdout.text()).toContain("docs/log.md: unchanged");
    expect(stdout.text()).not.toContain("carried forward");
  });

  test("sync does not treat tasks: 5 as a link in 0.3", async () => {
    writeIndex("0.3");
    const raw =
      "---\ntype: Story\ntitle: Numeric tasks\ndescription: Story.\nsummary: Story.\ntasks: 5\n---\n# Numeric tasks\n";
    writeDoc("stories/x.md", raw);
    const adapter = fakeAdapter([], { poisonViews: ["5"] });
    const { code, report } = await syncJson(["--no-index"], adapter);
    expect(code).toBe(0);
    expect(report.files.map((file) => file.path)).not.toContain("docs/stories/x.md");
    expect(readDoc("stories/x.md")).toBe(raw);
    expect(adapter.calls).toEqual([]);
  });

  test("rename does not treat tasks: 5 as a link in 0.3", async () => {
    writeIndex("0.3");
    const raw =
      "---\ntype: Story\ntitle: Numeric tasks\ndescription: Story.\nsummary: Story.\ntasks: 5\n---\n# Numeric tasks\n";
    writeDoc("stories/x.md", raw);
    const code = await runRename({
      root,
      output: JSON_CTX,
      args: ["stories/x", "stories/y"],
      stdout: capture(),
      stderr: capture(),
      gitSpawn: cleanGitSpawn(),
      backend: "backlog",
    });
    expect(code).toBe(0);
    expect(existsSync(join(root, "docs", "stories", "x.md"))).toBe(false);
    expect(readDoc("stories/y.md")).toBe(raw);
  });

  test("supersede keeps tasks: 5 as written in 0.3", () => {
    writeIndex("0.3");
    const oldRaw =
      "---\ntype: ADR\ntitle: Old\ndescription: Old.\nsummary: Old.\nstatus: stable\ntasks: 5\n---\n# Old\n";
    const newRaw = "---\ntype: ADR\ntitle: New\ndescription: New.\nsummary: New.\nstatus: stable\n---\n# New\n";
    writeDoc("adr/old.md", oldRaw);
    writeDoc("adr/new.md", newRaw);
    const code = runSupersede({
      root,
      output: JSON_CTX,
      args: ["adr/old", "adr/new"],
      stdout: capture(),
      stderr: capture(),
    });
    expect(code).toBe(0);
    const oldOut = readDoc("adr/old.md");
    expect(oldOut).toContain("tasks: 5\n");
    expect(oldOut).toContain("status: deprecated\n");
    expect(oldOut).toContain("superseded_by: /adr/new.md\n");
  });

  test("link and sync name the space in a spaced opening fence and never write to the page", async () => {
    writeIndex("0.3");
    const spaced = "--- \ntype: Story\ndescription: Spaced.\nsummary: Spaced.\ntasks:\n  - lore-1\n---\n# Spaced\n";
    writeDoc("stories/padded.md", spaced);
    const adapter = fakeAdapter([makeTask("LORE-1"), makeTask("LORE-2")]);
    let caught: unknown;
    try {
      await runLink({
        root,
        output: JSON_CTX,
        args: ["stories/padded", "lore-2"],
        stdout: capture(),
        stderr: capture(),
        adapter,
        gitSpawn: cleanGitSpawn(),
        backend: "backlog",
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(LoreError);
    expect(`${(caught as LoreError).message} ${(caught as LoreError).hint ?? ""}`).toContain("space after");
    expect(readDoc("stories/padded.md")).toBe(spaced);
    expect(adapter.calls).toEqual([]);

    let syncCaught: unknown;
    try {
      await runSync({
        root,
        output: JSON_CTX,
        args: ["stories/padded"],
        adapter: fakeAdapter([]),
        ...syncOptions(),
      });
    } catch (error) {
      syncCaught = error;
    }
    expect(syncCaught).toBeInstanceOf(LoreError);
    expect(`${(syncCaught as LoreError).message} ${(syncCaught as LoreError).hint ?? ""}`).toContain("space after");
    expect(readDoc("stories/padded.md")).toBe(spaced);

    const stderr = capture();
    const { code } = await syncJson([], fakeAdapter([]), { stderr });
    expect(code).toBe(0);
    expect(stderr.text()).toContain("docs/stories/padded.md");
    expect(stderr.text()).toContain("space after");
    expect(readDoc("stories/padded.md")).toBe(spaced);
  });

  test("an authored index without markers is not an orphan in 0.3", async () => {
    writeIndex("0.3");
    writeDoc("stories/x.md", "---\ntype: Reference\ntitle: X\ndescription: X.\nsummary: X.\n---\n# X\n");
    const authored = "# Gone\n\nAuthored prose, not a lore index.\n";
    writeDoc("gone/index.md", authored);
    const { code, report } = await syncJson([], fakeAdapter([]));
    expect(code).toBe(0);
    expect(report.orphanedIndexes).toEqual([]);
    expect(readDoc("gone/index.md")).toBe(authored);
  });

  test("a decision link in 0.3 changes only the decisions key", async () => {
    writeIndex("0.3");
    const raw = [
      "---",
      "type: ADR",
      "title: One",
      "description: First decision.",
      "summary: First decision.",
      "status: stable",
      "# keep this comment",
      "x_unknown: kept # inline",
      "---",
      "# One",
      "",
      "Body.",
      "",
    ].join("\n");
    writeDoc("adr/0001-one.md", raw);
    const code = await runLink({
      root,
      output: JSON_CTX,
      args: ["adr/0001-one", "--decision", "DEC-9", "--repo", "demo"],
      stdout: capture(),
      stderr: capture(),
      adapter: fakeAdapter([]),
      gitSpawn: cleanGitSpawn(),
      backend: "backlog",
    });
    expect(code).toBe(0);
    expect(readDoc("adr/0001-one.md")).toBe(
      raw.replace("x_unknown: kept # inline\n---", "x_unknown: kept # inline\ndecisions:\n  - demo:DEC-9\n---"),
    );
  });

  test("a status change by sync keeps every other byte", async () => {
    writeIndex("0.3");
    const raw = [
      "---",
      "# leading comment",
      "type: Story",
      'title: "yes"',
      "description: 'a: b'",
      "summary: 'a: b'",
      "status: draft",
      "lore_task_status: todo",
      "tasks:",
      "  - lore-1",
      "x_unknown: kept # inline",
      "---",
      "# Bulk orders",
      "",
      "The body is untouched.",
      "",
      "<!-- lore:tasks:begin -->",
      "<!-- lore:tasks:end -->",
      "",
    ].join("\n");
    writeDoc("stories/bulk.md", raw);
    const adapter = fakeAdapter([makeTask("LORE-1", { status: "Done", title: "Ship it" })]);
    const { code, report } = await syncJson(["--no-index"], adapter);
    expect(code).toBe(0);
    expect(report.files.map((file) => file.path)).toEqual(["docs/stories/bulk.md"]);
    const after = readDoc("stories/bulk.md");
    const masked = (text: string): string =>
      text
        .replace(/lore_task_status: \w+/, "lore_task_status: <status>")
        .replace(/<!-- lore:tasks:begin -->[\s\S]*<!-- lore:tasks:end -->/, "<task block>");
    expect(masked(after)).toBe(masked(raw));
    expect(after).toContain("lore_task_status: done");
    expect(after).toContain("Ship it");
  });

  test("a left-alone log says only left unchanged, with the line number in the warning", async () => {
    writeIndex("0.3");
    const page = "---\ntype: Reference\ntitle: X\ndescription: X.\nsummary: X.\n---\n# X\n";
    writeDoc("stories/x.md", page);
    const history: readonly GitCommit[] = [
      {
        hash: "new0001",
        timestamp: "2026-06-25T12:00:00Z",
        subject: "New commit",
        files: ["docs/stories/x.md"],
      },
    ];
    const existing = [
      "# Change log",
      "",
      "## 2026-06-01",
      "",
      "Hand-written prose.",
      "",
      "- 2026-06-01T10:00:00Z old0001 `docs/stories` Old entry",
      "",
    ].join("\n");
    writeDoc("log.md", existing);
    const stdout = capture();
    const stderr = capture();
    const code = await runSync({
      root,
      output: PLAIN_CTX,
      args: [],
      adapter: fakeAdapter([]),
      ...syncOptions({ gitAdapter: { history: () => history }, stderr }),
      stdout,
    });
    expect(code).toBe(0);
    expect(readDoc("log.md")).toBe(existing);
    expect(stdout.text()).toContain("docs/log.md: left unchanged");
    expect(stdout.text()).not.toContain("added");
    expect(stdout.text()).not.toContain("carried forward");
    expect(stdout.text()).not.toContain("dropped");
    expect(stderr.text()).toContain("at line 5");
    expect(stderr.text()).toContain("Hand-written prose.");
    const json = await syncJson([], fakeAdapter([]), { gitAdapter: { history: () => history } });
    expect(json.report.log).toEqual({ added: 0, carriedForward: 0, dropped: 0, leftAlone: true });
  });

  test("an undatable commit is not printed as an unrecognized line dropped", async () => {
    writeIndex("0.3");
    writeDoc("stories/x.md", "---\ntype: Reference\ntitle: X\ndescription: X.\nsummary: X.\n---\n# X\n");
    const history: readonly GitCommit[] = [
      {
        hash: "bbb2222",
        timestamp: "2026-06-25T12:00:00Z",
        subject: "Good commit",
        files: ["docs/stories/x.md"],
      },
      {
        hash: "bad0001",
        timestamp: "2026-06-25T13:00:00",
        subject: "Undatable commit",
        files: ["docs/stories/x.md"],
      },
    ];
    const stdout = capture();
    const code = await runSync({
      root,
      output: PLAIN_CTX,
      args: ["--fail-on-drop"],
      adapter: fakeAdapter([]),
      ...syncOptions({ gitAdapter: { history: () => history } }),
      stdout,
    });
    expect(code).toBe(0);
    expect(stdout.text()).toContain("1 undatable commit not added");
    expect(stdout.text()).not.toContain("unrecognized");
  });

  test("a later conversion does not claim to be the first sync in an OKF 0.3 bundle", async () => {
    writeIndex("0.3");
    writeDoc("stories/x.md", "---\ntype: Reference\ntitle: X\ndescription: X.\nsummary: X.\n---\n# X\n");
    const history: readonly GitCommit[] = [
      {
        hash: "aaa1111",
        timestamp: "2026-06-20T10:00:00Z",
        subject: "Add ADR",
        files: ["docs/adr/0001.md"],
      },
      {
        hash: "bbb2222",
        timestamp: "2026-06-22T11:00:00Z",
        subject: "Add story",
        files: ["docs/stories/x.md"],
      },
    ];
    const existing = [
      "# Change log",
      "",
      "## 2026-06-22",
      "",
      "- 2026-06-22T11:00:00Z bbb2222 `docs/stories` Add story",
      "",
      "## docs/adr",
      "",
      "- 2026-06-20T10:00:00Z aaa1111 Add ADR",
      "",
    ].join("\n");
    writeDoc("log.md", existing);
    const stdout = capture();
    const code = await runSync({
      root,
      output: PLAIN_CTX,
      args: [],
      adapter: fakeAdapter([]),
      ...syncOptions({ gitAdapter: { history: () => history } }),
      stdout,
    });
    expect(code).toBe(0);
    expect(stdout.text()).toContain("docs/log.md: converted from folder headings to date headings");
    expect(stdout.text()).not.toContain("first sync in an OKF 0.3 bundle");
  });

  test("a sync refusal names the page with docs/", async () => {
    writeIndex("0.3");
    const raw = [
      "---",
      "type: Story",
      "title: Anchored",
      "description: Story.",
      "summary: Story.",
      "status: draft",
      "lore_task_status: &current todo",
      "x_unknown: *current",
      "tasks:",
      "  - lore-1",
      "---",
      "# Anchored",
      "",
      "<!-- lore:tasks:begin -->",
      "<!-- lore:tasks:end -->",
      "",
    ].join("\n");
    writeDoc("stories/anchored.md", raw);
    let caught: unknown;
    try {
      await runSync({
        root,
        output: JSON_CTX,
        args: ["--no-index"],
        adapter: fakeAdapter([makeTask("LORE-1", { status: "Done" })]),
        ...syncOptions(),
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(LoreError);
    expect((caught as LoreError).message).toContain("docs/stories/anchored.md");
    expect((caught as LoreError).message).not.toContain("in stories/anchored.md");
    expect(readDoc("stories/anchored.md")).toBe(raw);
  });

  test("a spaced folder index with markers does not claim sync leaves it unchanged", async () => {
    writeIndex("0.3");
    writeDoc("adr/one.md", "---\ntype: ADR\ntitle: One\ndescription: One.\nsummary: One.\n---\n# One\n");
    const spacedIndex =
      "--- \ntitle: ADR\n---\n# adr\n\n<!-- lore:index:begin -->\n- [stale](stale.md)\n<!-- lore:index:end -->\n";
    writeDoc("adr/index.md", spacedIndex);
    const stderr = capture();
    const stdout = capture();
    const code = await runSync({
      root,
      output: PLAIN_CTX,
      args: [],
      adapter: fakeAdapter([]),
      ...syncOptions({ stderr }),
      stdout,
    });
    expect(code).toBe(0);
    expect(stdout.text()).toContain("updated docs/adr/index.md");
    expect(stderr.text()).toContain("docs/adr/index.md");
    expect(stderr.text()).not.toContain("sync leaves it unchanged");
    expect(readDoc("adr/index.md")).not.toBe(spacedIndex);
  });
});
