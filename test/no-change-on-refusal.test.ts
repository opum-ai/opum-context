/**
 * OCTX-961 slice 1: every command checks everything it can know before its first write.
 * A refusal must leave the repository byte-for-byte unchanged, including tracker files, git's
 * index and any new file or directory, and must not spawn a tracker edit.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { type BacklogAdapter, type BacklogSpawn, createBacklogAdapter } from "../src/adapters/backlog";
import { realGitPreflight } from "../src/adapters/git-preflight";
import {
  createQuestAdapter,
  type QuestAdapterOptions,
  type QuestSpawn,
  type QuestSpawnResult,
} from "../src/adapters/quest";
import { QUEST_LEGACY_DATA_DIRECTORY, QUEST_NEW_DATA_DIRECTORY } from "../src/adapters/quest-data-directory";
import { type LinkOptions, runLink, runUnlink } from "../src/commands/link";
import { runNew } from "../src/commands/new";
import { type RenameOptions, runRename } from "../src/commands/rename";
import { runScaffold } from "../src/commands/scaffold";
import { applySyncWritePlan, runSync } from "../src/commands/sync";
import { setStartedName } from "../src/core/command-name";
import { EXIT_CODES, EXIT_OK, LoreError } from "../src/errors";
import { VERSION } from "../src/meta";
import type { OutputContext } from "../src/output";
import { capture, cleanGitSpawn, fakeAdapter, gitRun, makeTask, storyDoc } from "./helpers";

const JSON_CTX: OutputContext = { mode: "json", color: false };
const FIXED_CLOCK = (): Date => new Date("2026-12-22T12:00:00.000Z");
const FIXED_SHA = "0000000000000000000000000000000000000000";

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "octx961-refusal-"));
  // OCTX-961: every snapshot compares a real git repository, so `.git/index` is included in the
  // byte-for-byte comparison rather than being absent from the tree. Outside-git suites delete it.
  gitRun(root, ["init", "-q"]);
  writeFileSync(join(root, "seed.txt"), "seed\n");
  gitRun(root, ["add", "seed.txt"]);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

/** Every path under `root` — directories, symlinks, and file bytes (base64, so `.git/index` compares). */
function snapshotTree(dir: string = root): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (current: string, prefix: string): void => {
    const entries = readdirSync(current, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const rel = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
      const abs = join(current, entry.name);
      if (entry.isSymbolicLink()) {
        out[rel] = `symlink:${readlinkSync(abs)}`;
      } else if (entry.isDirectory()) {
        out[`${rel}/`] = "dir";
        walk(abs, rel);
      } else if (entry.isFile()) {
        out[rel] = readFileSync(abs).toString("base64");
      } else {
        out[rel] = "other";
      }
    }
  };
  walk(dir, "");
  return out;
}

function writeFileRel(rel: string, contents: string): void {
  const abs = join(root, rel);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, contents);
}

function writeDoc(rel: string, contents: string): void {
  writeFileRel(`docs/${rel}`, contents);
}

function questWorkspace(layout: "new" | "legacy" | "both"): void {
  if (layout !== "legacy") {
    mkdirSync(join(root, QUEST_NEW_DATA_DIRECTORY), { recursive: true });
    writeFileSync(join(root, QUEST_NEW_DATA_DIRECTORY, "workspace.toml"), "schemaVersion = 1\n");
  }
  if (layout !== "new") {
    mkdirSync(join(root, QUEST_LEGACY_DATA_DIRECTORY), { recursive: true });
    writeFileSync(join(root, QUEST_LEGACY_DATA_DIRECTORY, "workspace.toml"), "schemaVersion = 1\n");
  }
}

function okQuest(kind: string, data: unknown): QuestSpawnResult {
  return { exitCode: 0, stdout: JSON.stringify({ schemaVersion: 1, kind, data }), stderr: "" };
}

function questManifest(): Record<string, unknown> {
  return {
    commands: [
      ["manifest", "manifest.registry", false],
      ["version", null, false],
      ["init", "workspace.initialized", true],
      ["migration backlog preview", "migration.backlog-preview", false],
      ["migration backlog apply", "migration.backlog-applied", true],
      ["migration backlog status", "migration.backlog-status", false],
      ["migration backlog rollback", "migration.backlog-rolled-back", true],
      ["task status-flow", "task.status-flow", false],
      ["task list", "task.list", false],
      ["task view", "task.view", false],
      ["search", "task.search", false],
      ["task create", "task.created", true],
      ["task edit", "task.updated", true],
    ].map(([name, kind, mutates]) => ({ name, schemaVersion: 1, kind, mutates })),
  };
}

function questTaskData(id: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id,
    title: `Title for ${id}`,
    status: "To Do",
    labels: [],
    documentation: [],
    file: `${QUEST_NEW_DATA_DIRECTORY}/${id}.json`,
    ...overrides,
  };
}

interface QuestStub {
  readonly spawn: QuestSpawn;
  readonly calls: readonly (readonly string[])[];
  readonly edits: readonly (readonly string[])[];
}

function questStub(
  options: {
    version?: string;
    task?: Record<string, unknown> | null;
    missing?: boolean;
    disappearOnView?: boolean;
  } = {},
): QuestStub {
  const calls: string[][] = [];
  const edits: string[][] = [];
  const task = options.task === undefined ? questTaskData("Q-1") : options.task;
  const spawn: QuestSpawn = async (readonlyArgs) => {
    const args = [...readonlyArgs];
    calls.push(args);
    if (options.missing === true) {
      throw Object.assign(new Error("spawn opum-tasks ENOENT"), { code: "ENOENT" });
    }
    if (options.disappearOnView === true && args[0] === "task" && args[1] === "view") {
      throw Object.assign(new Error("spawn opum-tasks ENOENT"), { code: "ENOENT" });
    }
    if (args[0] === "--version") {
      return { exitCode: 0, stdout: `${options.version ?? VERSION}\n`, stderr: "" };
    }
    if (args.join(" ") === "manifest --json") return okQuest("manifest.registry", questManifest());
    if (args.join(" ") === "task status-flow --json")
      return okQuest("task.status-flow", {
        statuses: ["To Do", "In Progress", "Done"],
        terminalStatuses: ["Done"],
      });
    if (args[0] === "task" && args[1] === "view") {
      if (task === null) {
        return {
          exitCode: 3,
          stdout: "",
          stderr: JSON.stringify({ error_type: "not_found", message: "no such task", hint: "check id" }),
        };
      }
      return okQuest("task.view", task);
    }
    if (args[0] === "task" && args[1] === "edit") {
      edits.push(args);
      return okQuest("task.updated", { id: args[2] });
    }
    throw new Error(`unexpected quest call: ${args.join(" ")}`);
  };
  return { spawn, calls, edits };
}

function questAdapter(
  stub: QuestStub,
  options: { actor?: false; workspaceInitialized?: QuestAdapterOptions["workspaceInitialized"] } = {},
): BacklogAdapter {
  const opts: QuestAdapterOptions = {
    spawn: stub.spawn,
    binary: "opum-tasks",
    warn: () => {},
    ...(options.workspaceInitialized === undefined ? {} : { workspaceInitialized: options.workspaceInitialized }),
    ...(options.actor === false ? {} : { actor: { id: "tester", kind: "human" as const } }),
  };
  return createQuestAdapter(root, opts);
}

async function expectLoreError(fn: () => unknown): Promise<LoreError> {
  try {
    await fn();
  } catch (err) {
    expect(err).toBeInstanceOf(LoreError);
    return err as LoreError;
  }
  throw new Error("expected a LoreError, but the call returned");
}

async function withoutQuestActorEnv<T>(fn: () => Promise<T>): Promise<T> {
  const keys = new Set([
    "OPUM_CONTEXT_QUEST_ACTOR",
    "OPUM_CONTEXT_QUEST_ACTOR_KIND",
    "OPUM_CONTEXT_QUEST_ACCOUNTABLE_HUMAN",
    "LORE_QUEST_ACTOR",
    "LORE_QUEST_ACTOR_KIND",
    "LORE_QUEST_ACCOUNTABLE_HUMAN",
    ...Object.keys(process.env).filter((key) => key.startsWith("LORE_QUEST_ACTOR")),
  ]);
  const saved = [...keys].map((key) => [key, process.env[key]] as const);
  for (const [key] of saved) delete process.env[key];
  try {
    return await fn();
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

function linkOptions(args: string[], adapter: BacklogAdapter, backend: LinkOptions["backend"]): LinkOptions {
  return {
    root,
    output: JSON_CTX,
    args,
    stdout: capture(),
    stderr: capture(),
    adapter,
    gitSpawn: cleanGitSpawn(),
    backend,
  };
}

function renameOptions(
  args: string[],
  adapter: BacklogAdapter,
  backend: LinkOptions["backend"],
  stderr = capture(),
): RenameOptions {
  return {
    root,
    output: JSON_CTX,
    args,
    stdout: capture(),
    stderr,
    adapter,
    gitSpawn: cleanGitSpawn(),
    backend,
  };
}

/** Split one printed command into argv, honoring shell-style quotes and backslash escapes. */
function splitPrintedArgv(command: string): string[] {
  const args: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i] as string;
    if (quote !== null) {
      if (ch === quote) {
        quote = null;
      } else if (quote === '"' && ch === "\\" && i + 1 < command.length) {
        current += command[++i] as string;
      } else {
        current += ch;
      }
    } else if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (ch === "\\" && i + 1 < command.length) {
      current += command[++i] as string;
    } else if (/\s/.test(ch)) {
      if (current !== "") {
        args.push(current);
        current = "";
      }
    } else {
      current += ch;
    }
  }
  if (current !== "") args.push(current);
  return args;
}

/** Extract the `lore <verb> <args…>` commands rename printed after `Run:`/`run:` (OCTX-961). */
function printedCommands(stderrLine: string): string[][] {
  const start = stderrLine.search(/\b[Rr]un: /);
  if (start === -1) return [];
  const rest = stderrLine.slice(start).replace(/^[Rr]un: /, "");
  const body = rest.split("; ")[0] ?? "";
  return body
    .split(", then: ")
    .map((command) => splitPrintedArgv(command.trim()).slice(1))
    .filter((args) => args.length > 0);
}

/** Run each command exactly as rename printed it, with the same adapter the rename used. */
async function runPrintedCommands(stderrLine: string, adapter: BacklogAdapter): Promise<string[][]> {
  const commands = printedCommands(stderrLine);
  expect(commands.length).toBeGreaterThan(0);
  for (const args of commands) {
    const [verb, ...rest] = args as [string, ...string[]];
    const options = {
      root,
      output: JSON_CTX,
      args: rest,
      stdout: capture(),
      stderr: capture(),
      adapter,
      gitSpawn: cleanGitSpawn(),
      backend: "backlog" as const,
    };
    if (verb === "unlink") {
      expect(await runUnlink(options)).toBe(EXIT_OK);
    } else if (verb === "link") {
      expect(await runLink(options)).toBe(EXIT_OK);
    } else {
      throw new Error(`unexpected printed command: ${args.join(" ")}`);
    }
  }
  return commands;
}

function backlogStub(overrides: Record<string, unknown> = {}): {
  readonly spawn: BacklogSpawn;
  readonly calls: readonly (readonly string[])[];
  readonly edits: readonly (readonly string[])[];
} {
  const fixture = JSON.parse(
    readFileSync(join(import.meta.dir, "fixtures", "backlog-json", "task-view.json"), "utf8"),
  ) as { schemaVersion: number; kind: string; task: Record<string, unknown> };
  const task = { ...fixture.task, ...overrides };
  const taskList = readFileSync(join(import.meta.dir, "fixtures", "backlog-json", "task-list.json"), "utf8");
  const calls: string[][] = [];
  const edits: string[][] = [];
  const spawn: BacklogSpawn = async (readonlyArgs) => {
    const args = [...readonlyArgs];
    calls.push(args);
    if (args[0] === "--version") return { exitCode: 0, stdout: "1.49.0\n", stderr: "" };
    if (args[0] === "task" && args[1] === "list" && args[2] === "--json") {
      return { exitCode: 0, stdout: taskList, stderr: "" };
    }
    if (args[0] === "task" && args[1] === "view") {
      return { exitCode: 0, stdout: JSON.stringify({ schemaVersion: 1, kind: "task-view", task }), stderr: "" };
    }
    if (args[0] === "task" && args[1] === "edit") {
      edits.push(args);
      return { exitCode: 0, stdout: "", stderr: "" };
    }
    throw new Error(`unexpected backlog call: ${args.join(" ")}`);
  };
  return { spawn, calls, edits };
}

describe("Quest adapter viewTask distinguishes the four answers", () => {
  test("not installed rejects with tracker.unavailable, never null", async () => {
    const stub = questStub({ missing: true });
    const adapter = createQuestAdapter(root, {
      spawn: stub.spawn,
      binary: "opum-tasks",
      workspaceInitialized: () => true,
    });
    const err = await expectLoreError(() => adapter.viewTask("T-1"));
    expect(err.type).toBe("not_found");
    expect(err.input).toMatchObject({ code: "tracker.unavailable" });
    expect(err.message).toContain("tracker CLI is not installed or not on PATH");
  });

  test("wrong version rejects as validation, never null", async () => {
    const stub = questStub({ version: "0.0.1" });
    const adapter = createQuestAdapter(root, {
      spawn: stub.spawn,
      binary: "opum-tasks",
      workspaceInitialized: () => true,
    });
    const err = await expectLoreError(() => adapter.viewTask("T-1"));
    expect(err.type).toBe("validation");
    expect(err.input).toMatchObject({ code: "quest.version-pair-mismatch" });
  });

  test("unreadable rejects as denied, never null", async () => {
    const stub = questStub();
    const adapter = createQuestAdapter(root, {
      spawn: stub.spawn,
      binary: "opum-tasks",
      workspaceInitialized: () => {
        throw Object.assign(new Error("permission denied"), { code: "EACCES" });
      },
    });
    const err = await expectLoreError(() => adapter.viewTask("T-1"));
    expect(err.type).toBe("denied");
    expect(err.message).toContain("could not be read");
  });

  test("no such task is null", async () => {
    const stub = questStub({ task: null });
    const adapter = createQuestAdapter(root, {
      spawn: stub.spawn,
      binary: "opum-tasks",
      workspaceInitialized: () => true,
    });
    expect(await adapter.viewTask("T-1")).toBeNull();
  });

  test("a tracker that disappears after the probe rejects as tracker.unavailable, never null", async () => {
    const stub = questStub({ disappearOnView: true });
    const adapter = createQuestAdapter(root, {
      spawn: stub.spawn,
      binary: "opum-tasks",
      workspaceInitialized: () => true,
    });
    const err = await expectLoreError(() => adapter.viewTask("T-1"));
    expect(err.type).toBe("not_found");
    expect(err.input).toMatchObject({ code: "tracker.unavailable" });
    expect(stub.calls.some((args) => args[0] === "task" && args[1] === "view")).toBe(true);
  });

  test("a refused start of the read rejects with its own sentence, never null", async () => {
    const stub = questStub({ task: null });
    const refusal = Object.assign(new Error("cannot start tool.cmd. Nothing was started."), { code: "START_REFUSED" });
    const adapter = createQuestAdapter(root, {
      spawn: (args) => (args[0] === "task" && args[1] === "view" ? Promise.reject(refusal) : stub.spawn(args)),
      binary: "opum-tasks",
      workspaceInitialized: () => true,
    });
    const err = await expectLoreError(() => adapter.viewTask("T-1"));
    expect(err.type).toBe("not_found");
    expect(err.message).toBe("cannot start tool.cmd. Nothing was started.");
  });
});

describe("unlink checks before the page is written", () => {
  test("wrong version leaves every byte unchanged", async () => {
    questWorkspace("new");
    writeDoc("stories/x.md", "---\ntype: Story\ntasks:\n  - q-1\n---\nBody.\n");
    const stub = questStub({ version: "0.0.1" });
    const before = snapshotTree();

    const err = await expectLoreError(() => runUnlink(linkOptions(["stories/x", "q-1"], questAdapter(stub), "quest")));
    expect(err.type).toBe("validation");
    expect(err.input).toMatchObject({ code: "quest.version-pair-mismatch" });
    expect(snapshotTree()).toEqual(before);
    expect(stub.edits).toEqual([]);
  });

  test("missing tracker exits 3 with the tracker's own message, page untouched", async () => {
    questWorkspace("new");
    writeDoc("stories/x.md", "---\ntype: Story\ntasks:\n  - q-1\n---\nBody.\n");
    const stub = questStub({ missing: true });
    const before = snapshotTree();

    const err = await expectLoreError(() => runUnlink(linkOptions(["stories/x", "q-1"], questAdapter(stub), "quest")));
    expect(err.type).toBe("not_found");
    expect(err.input).toMatchObject({ code: "tracker.unavailable" });
    expect(err.message).toContain("tracker CLI is not installed or not on PATH");
    expect(snapshotTree()).toEqual(before);
    expect(stub.edits).toEqual([]);
  });

  test("legacy .quest/ refuses before the page is written, hinting migrate", async () => {
    questWorkspace("legacy");
    writeDoc("stories/x.md", "---\ntype: Story\ntasks:\n  - q-1\n---\nBody.\n");
    const stub = questStub({
      task: questTaskData("Q-1", {
        labels: ["doc:stories/x"],
        documentation: ["docs/stories/x.md"],
      }),
    });
    const before = snapshotTree();

    const err = await expectLoreError(() => runUnlink(linkOptions(["stories/x", "q-1"], questAdapter(stub), "quest")));
    expect(err.type).toBe("drift");
    expect(err.message).toContain("still uses the legacy .quest/ directory");
    expect(err.hint).toContain("migrate");
    expect(snapshotTree()).toEqual(before);
    expect(stub.edits).toEqual([]);
  });
});

describe("link checks before the page is written", () => {
  test("wrong version leaves every byte unchanged", async () => {
    questWorkspace("new");
    writeDoc("stories/x.md", "---\ntype: Story\ntitle: X\n---\nBody.\n");
    const stub = questStub({ version: "0.0.1" });
    const before = snapshotTree();

    const err = await expectLoreError(() => runLink(linkOptions(["stories/x", "q-1"], questAdapter(stub), "quest")));
    expect(err.type).toBe("validation");
    expect(err.input).toMatchObject({ code: "quest.version-pair-mismatch" });
    expect(snapshotTree()).toEqual(before);
    expect(stub.edits).toEqual([]);
  });

  test("missing tracker exits 3 with the tracker's own message, page untouched", async () => {
    questWorkspace("new");
    writeDoc("stories/x.md", "---\ntype: Story\ntitle: X\n---\nBody.\n");
    const stub = questStub({ missing: true });
    const before = snapshotTree();

    const err = await expectLoreError(() => runLink(linkOptions(["stories/x", "q-1"], questAdapter(stub), "quest")));
    expect(err.type).toBe("not_found");
    expect(err.input).toMatchObject({ code: "tracker.unavailable" });
    expect(snapshotTree()).toEqual(before);
    expect(stub.edits).toEqual([]);
  });

  test("both .quest/ and .opum/tasks/ refuses before the page is written", async () => {
    questWorkspace("both");
    writeDoc("stories/x.md", "---\ntype: Story\ntitle: X\n---\nBody.\n");
    const stub = questStub();
    const before = snapshotTree();

    const err = await expectLoreError(() => runLink(linkOptions(["stories/x", "q-1"], questAdapter(stub), "quest")));
    expect(err.type).toBe("drift");
    expect(err.message).toContain("both .quest/ and .opum/tasks/");
    expect(err.hint).toContain("reconcile");
    expect(snapshotTree()).toEqual(before);
    expect(stub.edits).toEqual([]);
  });

  test("legacy .quest/ refuses before the page is written, hinting migrate", async () => {
    questWorkspace("legacy");
    writeDoc("stories/x.md", "---\ntype: Story\ntitle: X\n---\nBody.\n");
    const stub = questStub();
    const before = snapshotTree();

    const err = await expectLoreError(() => runLink(linkOptions(["stories/x", "q-1"], questAdapter(stub), "quest")));
    expect(err.type).toBe("drift");
    expect(err.message).toContain("still uses the legacy .quest/ directory");
    expect(err.hint).toContain("migrate");
    expect(snapshotTree()).toEqual(before);
    expect(stub.edits).toEqual([]);
  });
});

describe("rename checks before the page is written", () => {
  test("wrong version leaves every byte unchanged", async () => {
    questWorkspace("new");
    writeDoc("reference/orders.md", "---\ntype: Reference\ntasks:\n  - q-1\n---\nOrders.\n");
    const stub = questStub({
      version: "0.0.1",
      task: questTaskData("Q-1", {
        labels: ["doc:reference/orders"],
        documentation: ["docs/reference/orders.md"],
      }),
    });
    const before = snapshotTree();

    const err = await expectLoreError(() =>
      runRename(renameOptions(["reference/orders", "reference/sales-orders"], questAdapter(stub), "quest")),
    );
    expect(err.type).toBe("validation");
    expect(err.input).toMatchObject({ code: "quest.version-pair-mismatch" });
    expect(snapshotTree()).toEqual(before);
    expect(stub.edits).toEqual([]);
  });

  test("missing tracker exits 3 with the tracker's own message, page untouched", async () => {
    questWorkspace("new");
    writeDoc("reference/orders.md", "---\ntype: Reference\ntasks:\n  - q-1\n---\nOrders.\n");
    const stub = questStub({ missing: true });
    const before = snapshotTree();

    const err = await expectLoreError(() =>
      runRename(renameOptions(["reference/orders", "reference/sales-orders"], questAdapter(stub), "quest")),
    );
    expect(err.type).toBe("not_found");
    expect(err.input).toMatchObject({ code: "tracker.unavailable" });
    expect(snapshotTree()).toEqual(before);
    expect(stub.edits).toEqual([]);
  });

  test("missing Quest actor refuses before the page is written", async () => {
    questWorkspace("new");
    writeDoc("reference/orders.md", "---\ntype: Reference\ntasks:\n  - q-1\n---\nOrders.\n");
    const stub = questStub({
      task: questTaskData("Q-1", {
        labels: ["doc:reference/orders"],
        documentation: ["docs/reference/orders.md"],
      }),
    });
    const before = snapshotTree();

    const err = await withoutQuestActorEnv(() =>
      expectLoreError(() =>
        runRename(
          renameOptions(["reference/orders", "reference/sales-orders"], questAdapter(stub, { actor: false }), "quest"),
        ),
      ),
    );
    expect(err.type).toBe("validation");
    expect(err.input).toMatchObject({ code: "quest.actor-context-required" });
    expect(snapshotTree()).toEqual(before);
    expect(stub.edits).toEqual([]);
  });

  test("legacy .quest/ refuses before the page is written, hinting migrate", async () => {
    questWorkspace("legacy");
    writeDoc("reference/orders.md", "---\ntype: Reference\ntasks:\n  - q-1\n---\nOrders.\n");
    const stub = questStub({
      task: questTaskData("Q-1", {
        labels: ["doc:reference/orders"],
        documentation: ["docs/reference/orders.md"],
      }),
    });
    const before = snapshotTree();

    const err = await expectLoreError(() =>
      runRename(renameOptions(["reference/orders", "reference/sales-orders"], questAdapter(stub), "quest")),
    );
    expect(err.type).toBe("drift");
    expect(err.message).toContain("still uses the legacy .quest/ directory");
    expect(err.hint).toContain("migrate");
    expect(snapshotTree()).toEqual(before);
    expect(stub.edits).toEqual([]);
  });

  test("tracker none renames the page, leaves tasks alone, and prints the repair command", async () => {
    writeFileRel(".opum/context/config.toml", '[tracker]\nbackend = "none"\n');
    writeDoc(
      "reference/orders.md",
      "---\ntype: Story\ntitle: Orders\nsummary: Orders.\ntasks:\n  - lore-1\n---\nOrders.\n",
    );
    const adapter = fakeAdapter([
      makeTask("LORE-1", {
        labels: ["doc:reference/orders"],
        documentation: ["docs/reference/orders.md"],
      }),
    ]);
    const stderr = capture();

    const code = await runRename({
      root,
      output: JSON_CTX,
      args: ["reference/orders", "reference/sales-orders"],
      stdout: capture(),
      stderr,
      adapter,
      gitSpawn: cleanGitSpawn(),
    });

    expect(code).toBe(EXIT_OK);
    expect(adapter.calls).toEqual([]);
    expect(readFileSync(join(root, "docs/reference/sales-orders.md"), "utf8")).toContain("Orders.");
    expect(readFileSync(join(root, "docs/reference/sales-orders.md"), "utf8")).toContain("  - lore-1");
    expect((await adapter.viewTask("LORE-1"))?.labels).toEqual(["doc:reference/orders"]);
    const lines = stderr.lines();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("lore-1");
    expect(lines[0]).toContain("none");
    expect(lines[0]).toContain("opum-context unlink reference/orders lore-1 --allow-missing");
    expect(lines[0]).toContain("opum-context link reference/sales-orders lore-1");
  });

  test("a failed back-reference prints the repair command naming only the failed tasks", async () => {
    writeDoc(
      "reference/orders.md",
      "---\ntype: Story\ntitle: Orders\nsummary: Orders.\ntasks:\n  - lore-1\n  - lore-2\n---\nOrders.\n",
    );
    const adapter = fakeAdapter(
      [
        makeTask("LORE-1", { labels: ["doc:reference/orders"], documentation: ["docs/reference/orders.md"] }),
        makeTask("LORE-2", { labels: ["doc:reference/orders"], documentation: ["docs/reference/orders.md"] }),
      ],
      { poisonEdits: ["lore-2"] },
    );
    const stderr = capture();

    const code = await runRename({
      root,
      output: JSON_CTX,
      args: ["reference/orders", "reference/sales-orders"],
      stdout: capture(),
      stderr,
      adapter,
      gitSpawn: cleanGitSpawn(),
      backend: "backlog",
    });

    expect(code).toBe(EXIT_CODES.drift);
    expect(stderr.lines()).toEqual([
      "the page was renamed, but some tasks still name the old id. Do not run rename again. Run: opum-context unlink reference/orders lore-2 --allow-missing, then: opum-context link reference/sales-orders lore-2",
    ]);
  });

  test("the repair commands follow the started name, the JSON does not, and ids are never renamed", async () => {
    writeFileRel(".opum/context/config.toml", '[tracker]\nbackend = "none"\n');
    const page = "---\ntype: Story\ntitle: T\nsummary: T.\ntasks:\n  - lore-1\n---\nT.\n";
    const adapter = fakeAdapter([makeTask("LORE-1")]);
    const rename = async (legacy: boolean, from: string, to: string) => {
      writeDoc(`${from}.md`, page);
      const stdout = capture();
      const stderr = capture();
      setStartedName(legacy);
      try {
        await runRename({
          root,
          output: JSON_CTX,
          args: [from, to],
          stdout,
          stderr,
          adapter,
          gitSpawn: cleanGitSpawn(),
        });
        return { json: stdout.text(), line: stderr.lines().join("\n") };
      } finally {
        setStartedName(false);
        // Both runs start from the same tree, so their JSON may differ only by the started name.
        for (const rel of [`${to}.md`, "index.md", "reference/index.md"])
          rmSync(join(root, "docs", rel), { force: true });
      }
    };

    const modern = await rename(false, "reference/opum-context", "reference/next");
    const legacy = await rename(true, "reference/opum-context", "reference/next");

    expect(modern.line).toContain("opum-context unlink reference/opum-context lore-1 --allow-missing");
    expect(legacy.line).toContain("lore unlink reference/opum-context lore-1 --allow-missing");
    expect(legacy.line).toContain("lore link reference/next lore-1");
    expect(legacy.json).toBe(modern.json);
  });

  test("tracker none repair omits link when the page type does not declare tasks, and the printed unlink runs", async () => {
    writeFileRel(".opum/context/config.toml", '[tracker]\nbackend = "none"\n');
    writeDoc(
      "reference/orders.md",
      "---\ntype: Reference\ntitle: Orders\nsummary: Orders.\ntasks:\n  - lore-1\n---\nOrders.\n",
    );
    const adapter = fakeAdapter([
      makeTask("LORE-1", { labels: ["doc:reference/orders"], documentation: ["docs/reference/orders.md"] }),
    ]);
    const stderr = capture();

    const code = await runRename({
      root,
      output: JSON_CTX,
      args: ["reference/orders", "reference/sales-orders"],
      stdout: capture(),
      stderr,
      adapter,
      gitSpawn: cleanGitSpawn(),
    });

    expect(code).toBe(EXIT_OK);
    const line = stderr.lines().find((entry) => entry.includes("page was renamed")) ?? "";
    expect(line).toContain("does not declare");
    const commands = await runPrintedCommands(line, adapter);
    expect(commands).toHaveLength(1);
    expect((await adapter.viewTask("LORE-1"))?.labels).not.toContain("doc:reference/orders");
  });

  test("case-only rename prints repair commands that use the new id, and both run", async () => {
    writeFileRel(".opum/context/config.toml", '[tracker]\nbackend = "none"\n');
    writeDoc("stories/Foo.md", "---\ntype: Story\ntitle: Foo\nsummary: Foo.\ntasks:\n  - lore-1\n---\nFoo.\n");
    const adapter = fakeAdapter([
      makeTask("LORE-1", { labels: ["doc:stories/Foo"], documentation: ["docs/stories/Foo.md"] }),
    ]);
    const stderr = capture();

    const code = await runRename({
      root,
      output: JSON_CTX,
      args: ["stories/Foo", "stories/foo"],
      stdout: capture(),
      stderr,
      adapter,
      gitSpawn: cleanGitSpawn(),
    });

    expect(code).toBe(EXIT_OK);
    const commands = await runPrintedCommands(stderr.lines()[0] ?? "", adapter);
    expect(commands).toHaveLength(2);
    const task = await adapter.viewTask("LORE-1");
    expect(task?.labels).toContain("doc:stories/foo");
    expect(task?.labels).not.toContain("doc:stories/Foo");
    expect(task?.documentation).toEqual(["docs/stories/foo.md"]);
    expect(readFileSync(join(root, "docs/stories/foo.md"), "utf8")).toContain("- lore-1");
  });

  test("ids with spaces are quoted so the printed repair commands run literally", async () => {
    writeFileRel(".opum/context/config.toml", '[tracker]\nbackend = "none"\n');
    writeDoc(
      "stories/my page.md",
      "---\ntype: Story\ntitle: My page\nsummary: My page.\ntasks:\n  - lore-1\n---\nMy page.\n",
    );
    const adapter = fakeAdapter([
      makeTask("LORE-1", { labels: ["doc:stories/my page"], documentation: ["docs/stories/my page.md"] }),
    ]);
    const stderr = capture();

    const code = await runRename({
      root,
      output: JSON_CTX,
      args: ["stories/my page", "stories/My page"],
      stdout: capture(),
      stderr,
      adapter,
      gitSpawn: cleanGitSpawn(),
    });

    expect(code).toBe(EXIT_OK);
    const commands = await runPrintedCommands(stderr.lines()[0] ?? "", adapter);
    expect(commands).toHaveLength(2);
    const task = await adapter.viewTask("LORE-1");
    expect(task?.labels).toContain("doc:stories/My page");
    expect(task?.labels).not.toContain("doc:stories/my page");
    expect(task?.documentation).toEqual(["docs/stories/My page.md"]);
    expect(readFileSync(join(root, "docs/stories/My page.md"), "utf8")).toContain("- lore-1");
  });

  test("comma in the new id prints only the runnable unlink and says why no link is printed", async () => {
    writeFileRel(".opum/context/config.toml", '[tracker]\nbackend = "none"\n');
    writeDoc(
      "reference/orders.md",
      "---\ntype: Story\ntitle: Orders\nsummary: Orders.\ntasks:\n  - lore-1\n---\nOrders.\n",
    );
    const adapter = fakeAdapter([
      makeTask("LORE-1", { labels: ["doc:reference/orders"], documentation: ["docs/reference/orders.md"] }),
    ]);
    const stderr = capture();

    const code = await runRename({
      root,
      output: JSON_CTX,
      args: ["reference/orders", "reference/orders,v2"],
      stdout: capture(),
      stderr,
      adapter,
      gitSpawn: cleanGitSpawn(),
    });

    expect(code).toBe(EXIT_OK);
    const line = stderr.lines()[0] ?? "";
    expect(line).toContain("comma");
    expect(line).not.toContain("opum-context link");
    const commands = await runPrintedCommands(line, adapter);
    expect(commands).toHaveLength(1);
    expect((await adapter.viewTask("LORE-1"))?.labels).not.toContain("doc:reference/orders");
  });

  test("comma in the old id prints no repair command and says what to do in words", async () => {
    writeFileRel(".opum/context/config.toml", '[tracker]\nbackend = "none"\n');
    writeDoc(
      "reference/orders,v1.md",
      "---\ntype: Story\ntitle: Orders\nsummary: Orders.\ntasks:\n  - lore-1\n---\nOrders.\n",
    );
    const adapter = fakeAdapter([
      makeTask("LORE-1", { labels: ["doc:reference/orders,v1"], documentation: ["docs/reference/orders,v1.md"] }),
    ]);
    const stderr = capture();

    const code = await runRename({
      root,
      output: JSON_CTX,
      args: ["reference/orders,v1", "reference/orders"],
      stdout: capture(),
      stderr,
      adapter,
      gitSpawn: cleanGitSpawn(),
    });

    expect(code).toBe(EXIT_OK);
    const line = stderr.lines()[0] ?? "";
    expect(printedCommands(line)).toEqual([]);
    expect(line).toContain("by hand");
  });

  test("old id with a comma and a clean new Reference id never advises renaming away a comma the new id lacks", async () => {
    writeFileRel(".opum/context/config.toml", '[tracker]\nbackend = "none"\n');
    writeDoc(
      "reference/orders,v1.md",
      "---\ntype: Reference\ntitle: Orders\nsummary: Orders.\ntasks:\n  - lore-1\n---\nOrders.\n",
    );
    const adapter = fakeAdapter([
      makeTask("LORE-1", { labels: ["doc:reference/orders,v1"], documentation: ["docs/reference/orders,v1.md"] }),
    ]);
    const stderr = capture();

    const code = await runRename({
      root,
      output: JSON_CTX,
      args: ["reference/orders,v1", "reference/orders"],
      stdout: capture(),
      stderr,
      adapter,
      gitSpawn: cleanGitSpawn(),
    });

    expect(code).toBe(EXIT_OK);
    const line = stderr.lines().find((entry) => entry.includes("by hand")) ?? "";
    expect(line).toContain("by hand");
    expect(line).not.toContain("rename the concept to an id without a comma");
  });

  test("tracker none names the tasks still carrying the old id in a new JSON field", async () => {
    writeFileRel(".opum/context/config.toml", '[tracker]\nbackend = "none"\n');
    writeDoc(
      "reference/orders.md",
      "---\ntype: Story\ntitle: Orders\nsummary: Orders.\ntasks:\n  - lore-1\n---\nOrders.\n",
    );
    const adapter = fakeAdapter([
      makeTask("LORE-1", { labels: ["doc:reference/orders"], documentation: ["docs/reference/orders.md"] }),
    ]);
    const stdout = capture();

    const code = await runRename({
      root,
      output: JSON_CTX,
      args: ["reference/orders", "reference/sales-orders"],
      stdout,
      stderr: capture(),
      adapter,
      gitSpawn: cleanGitSpawn(),
    });
    const envelope = JSON.parse(stdout.text()) as {
      data: {
        backRefs: unknown[];
        backlogCommit: unknown;
        tasksStillNamingOldId: string[];
        filesChanged: number;
      };
    };

    expect(code).toBe(EXIT_OK);
    expect(envelope.data.tasksStillNamingOldId).toEqual(["lore-1"]);
    expect(envelope.data.backRefs).toEqual([]);
    expect(envelope.data.backlogCommit).toEqual({ committed: false, files: [] });
    expect(envelope.data.filesChanged).toBeGreaterThan(0);
  });
});

describe("Backlog outside a git work tree is checked before writing", () => {
  beforeEach(() => {
    rmSync(join(root, ".git"), { recursive: true, force: true });
  });

  test("link refuses before the page is written", async () => {
    writeDoc("stories/x.md", "---\ntype: Story\ntitle: X\n---\nBody.\n");
    const stub = backlogStub();
    const adapter = createBacklogAdapter(stub.spawn, root);
    const before = snapshotTree();

    const err = await expectLoreError(() => runLink(linkOptions(["stories/x", "lore-33"], adapter, "backlog")));
    expect(err.type).toBe("drift");
    expect(err.message).toContain("not inside a git work tree");
    expect(snapshotTree()).toEqual(before);
    expect(stub.edits).toEqual([]);
  });

  test("unlink refuses before the page is written", async () => {
    writeDoc("stories/x.md", "---\ntype: Story\ntasks:\n  - lore-33\n---\nBody.\n");
    const stub = backlogStub({
      labels: ["doc:stories/x"],
      documentation: ["docs/stories/x.md"],
    });
    const adapter = createBacklogAdapter(stub.spawn, root);
    const before = snapshotTree();

    const err = await expectLoreError(() => runUnlink(linkOptions(["stories/x", "lore-33"], adapter, "backlog")));
    expect(err.type).toBe("drift");
    expect(err.message).toContain("not inside a git work tree");
    expect(snapshotTree()).toEqual(before);
    expect(stub.edits).toEqual([]);
  });

  test("rename refuses before the page is written", async () => {
    writeDoc("reference/orders.md", "---\ntype: Reference\ntasks:\n  - lore-33\n---\nOrders.\n");
    const stub = backlogStub({
      labels: ["doc:reference/orders"],
      documentation: ["docs/reference/orders.md"],
    });
    const adapter = createBacklogAdapter(stub.spawn, root);
    const before = snapshotTree();

    const err = await expectLoreError(() =>
      runRename(renameOptions(["reference/orders", "reference/sales-orders"], adapter, "backlog")),
    );
    expect(err.type).toBe("drift");
    expect(err.message).toContain("not inside a git work tree");
    expect(snapshotTree()).toEqual(before);
    expect(stub.edits).toEqual([]);
  });

  test("link refuses before writing even when the task already carries the label and doc path", async () => {
    writeDoc("stories/x.md", "---\ntype: Story\ntitle: X\n---\nBody.\n");
    const stub = backlogStub({
      labels: ["doc:stories/x"],
      documentation: ["docs/stories/x.md"],
    });
    const adapter = createBacklogAdapter(stub.spawn, root);
    const before = snapshotTree();

    const err = await expectLoreError(() => runLink(linkOptions(["stories/x", "lore-33"], adapter, "backlog")));
    expect(err.type).toBe("drift");
    expect(err.message).toContain("not inside a git work tree");
    expect(snapshotTree()).toEqual(before);
    expect(stub.edits).toEqual([]);
  });

  test("unlink refuses before writing even when the label is already gone", async () => {
    writeDoc("stories/x.md", "---\ntype: Story\ntasks:\n  - lore-33\n---\nBody.\n");
    const stub = backlogStub({ labels: [], documentation: [] });
    const adapter = createBacklogAdapter(stub.spawn, root);
    const before = snapshotTree();

    const err = await expectLoreError(() => runUnlink(linkOptions(["stories/x", "lore-33"], adapter, "backlog")));
    expect(err.type).toBe("drift");
    expect(err.message).toContain("not inside a git work tree");
    expect(snapshotTree()).toEqual(before);
    expect(stub.edits).toEqual([]);
  });

  test("rename refuses before writing even when the task already carries the new id", async () => {
    writeDoc("reference/orders.md", "---\ntype: Reference\ntasks:\n  - lore-33\n---\nOrders.\n");
    const stub = backlogStub({
      labels: ["doc:reference/sales-orders"],
      documentation: ["docs/reference/sales-orders.md"],
    });
    const adapter = createBacklogAdapter(stub.spawn, root);
    const before = snapshotTree();

    const err = await expectLoreError(() =>
      runRename(renameOptions(["reference/orders", "reference/sales-orders"], adapter, "backlog")),
    );
    expect(err.type).toBe("drift");
    expect(err.message).toContain("not inside a git work tree");
    expect(snapshotTree()).toEqual(before);
    expect(stub.edits).toEqual([]);
  });
});

describe("missing git names git, not lore init, for link, unlink and rename", () => {
  function missingGitAdapter(stub: ReturnType<typeof backlogStub>): BacklogAdapter {
    return createBacklogAdapter(stub.spawn, root, {
      gitPreflight: realGitPreflight(root, () => {
        throw Object.assign(new Error("spawn git ENOENT"), { code: "ENOENT" });
      }),
    });
  }

  test("link names git and never suggests lore init", async () => {
    writeDoc("stories/x.md", "---\ntype: Story\ntitle: X\n---\nBody.\n");
    const stub = backlogStub();
    const before = snapshotTree();
    const err = await expectLoreError(() =>
      runLink(linkOptions(["stories/x", "lore-33"], missingGitAdapter(stub), "backlog")),
    );
    expect(err.type).toBe("not_found");
    expect(`${err.message} ${err.hint ?? ""}`).toContain("git");
    expect(`${err.message} ${err.hint ?? ""}`).not.toMatch(/lore init|--allow-no-git/);
    expect(snapshotTree()).toEqual(before);
    expect(stub.edits).toEqual([]);
  });

  test("unlink names git and never suggests lore init", async () => {
    writeDoc("stories/x.md", "---\ntype: Story\ntasks:\n  - lore-33\n---\nBody.\n");
    const stub = backlogStub({
      labels: ["doc:stories/x"],
      documentation: ["docs/stories/x.md"],
    });
    const before = snapshotTree();
    const err = await expectLoreError(() =>
      runUnlink(linkOptions(["stories/x", "lore-33"], missingGitAdapter(stub), "backlog")),
    );
    expect(err.type).toBe("not_found");
    expect(`${err.message} ${err.hint ?? ""}`).toContain("git");
    expect(`${err.message} ${err.hint ?? ""}`).not.toMatch(/lore init|--allow-no-git/);
    expect(snapshotTree()).toEqual(before);
    expect(stub.edits).toEqual([]);
  });

  test("rename names git and never suggests lore init", async () => {
    writeDoc("reference/orders.md", "---\ntype: Reference\ntasks:\n  - lore-33\n---\nOrders.\n");
    const stub = backlogStub({
      labels: ["doc:reference/orders"],
      documentation: ["docs/reference/orders.md"],
    });
    const before = snapshotTree();
    const err = await expectLoreError(() =>
      runRename(renameOptions(["reference/orders", "reference/sales-orders"], missingGitAdapter(stub), "backlog")),
    );
    expect(err.type).toBe("not_found");
    expect(`${err.message} ${err.hint ?? ""}`).toContain("git");
    expect(`${err.message} ${err.hint ?? ""}`).not.toMatch(/lore init|--allow-no-git/);
    expect(snapshotTree()).toEqual(before);
    expect(stub.edits).toEqual([]);
  });
});

describe("sync resolves the backend before writing", () => {
  test("malformed config leaves a stale index and every byte unchanged", async () => {
    writeFileRel(".opum/context/config.toml", "a = = 1\n");
    writeDoc("index.md", "stale index\n");
    writeDoc("stories/x.md", "---\ntype: Reference\ntitle: X\n---\nBody.\n");
    const before = snapshotTree();

    const err = await expectLoreError(() =>
      runSync({
        root,
        output: JSON_CTX,
        args: [],
        stdout: capture(),
        stderr: capture(),
        gitAdapter: { history: () => [] },
        resolveHead: () => FIXED_SHA,
        gitSpawn: cleanGitSpawn(),
      }),
    );
    expect(err.type).toBe("validation");
    expect(snapshotTree()).toEqual(before);
  });

  test("applySyncWritePlan resolves the backend before writing or creating directories", async () => {
    writeFileRel(".opum/context/config.toml", "a = = 1\n");
    const before = snapshotTree();

    const err = await expectLoreError(() =>
      applySyncWritePlan(root, {
        writes: [
          {
            path: "stories/x.md",
            after: "---\ntype: Reference\ntitle: X\n---\nBody.\n",
            beforeDigest: null,
          },
        ],
      }),
    );
    expect(err.type).toBe("validation");
    expect(snapshotTree()).toEqual(before);
  });
});

describe("sync checks Backlog's git work tree before writing", () => {
  beforeEach(() => {
    rmSync(join(root, ".git"), { recursive: true, force: true });
  });

  function setupStaleBacklogSync(): BacklogAdapter {
    writeFileRel(".opum/context/config.toml", '[tracker]\nbackend = "backlog"\n');
    writeDoc("stories/x.md", storyDoc("X", ["lore-1"], "todo"));
    return fakeAdapter([makeTask("LORE-1", { status: "Done", title: "Ship it" })]);
  }

  test("refuses before writing when --no-index skips log regeneration", async () => {
    const adapter = setupStaleBacklogSync();
    const before = snapshotTree();

    const err = await expectLoreError(() =>
      runSync({
        root,
        output: JSON_CTX,
        args: ["--no-index"],
        stdout: capture(),
        stderr: capture(),
        adapter,
        gitAdapter: { history: () => [] },
        resolveHead: () => FIXED_SHA,
      }),
    );
    expect(err.type).toBe("drift");
    expect(err.message).toContain("not inside a git work tree");
    expect(snapshotTree()).toEqual(before);
  });

  test("refuses before writing without --no-index", async () => {
    const adapter = setupStaleBacklogSync();
    const before = snapshotTree();

    const err = await expectLoreError(() =>
      runSync({
        root,
        output: JSON_CTX,
        args: [],
        stdout: capture(),
        stderr: capture(),
        adapter,
        gitAdapter: { history: () => [] },
        resolveHead: () => FIXED_SHA,
      }),
    );
    expect(err.type).toBe("drift");
    expect(err.message).toContain("not inside a git work tree");
    expect(snapshotTree()).toEqual(before);
  });

  test("applySyncWritePlan refuses before writing a page", async () => {
    writeFileRel(".opum/context/config.toml", '[tracker]\nbackend = "backlog"\n');
    const before = snapshotTree();

    const err = await expectLoreError(() =>
      applySyncWritePlan(root, {
        writes: [
          {
            path: "stories/x.md",
            after: "---\ntype: Reference\ntitle: X\n---\nBody.\n",
            beforeDigest: null,
          },
        ],
      }),
    );
    expect(err.type).toBe("drift");
    expect(err.message).toContain("not inside a git work tree");
    expect(snapshotTree()).toEqual(before);
  });
});

describe("sync checks Backlog's work tree in a bare repository before writing", () => {
  function setupBareBacklogSync(): BacklogAdapter {
    gitRun(root, ["config", "core.bare", "true"]);
    writeFileRel(".opum/context/config.toml", '[tracker]\nbackend = "backlog"\n');
    writeDoc("stories/x.md", storyDoc("X", ["lore-1"], "todo"));
    return fakeAdapter([makeTask("LORE-1", { status: "Done", title: "Ship it" })]);
  }

  for (const args of [[], ["--no-index"]]) {
    test(`refuses before writing (${args.join(" ") || "with index"})`, async () => {
      const adapter = setupBareBacklogSync();
      const before = snapshotTree();
      const err = await expectLoreError(() =>
        runSync({
          root,
          output: JSON_CTX,
          args,
          stdout: capture(),
          stderr: capture(),
          adapter,
          gitAdapter: { history: () => [] },
          resolveHead: () => FIXED_SHA,
        }),
      );
      expect(err.type).toBe("drift");
      expect(err.message).toContain("not inside a git work tree");
      expect(snapshotTree()).toEqual(before);
    });
  }

  test("applySyncWritePlan refuses before writing a page in a bare repository", async () => {
    gitRun(root, ["config", "core.bare", "true"]);
    writeFileRel(".opum/context/config.toml", '[tracker]\nbackend = "backlog"\n');
    const before = snapshotTree();
    const err = await expectLoreError(() =>
      applySyncWritePlan(root, {
        writes: [
          {
            path: "stories/x.md",
            after: "---\ntype: Reference\ntitle: X\n---\nBody.\n",
            beforeDigest: null,
          },
        ],
      }),
    );
    expect(err.type).toBe("drift");
    expect(err.message).toContain("not inside a git work tree");
    expect(snapshotTree()).toEqual(before);
  });
});

describe("sync checks a corrupt git index before writing", () => {
  function setupCorruptIndexBacklogSync(): BacklogAdapter {
    writeFileRel(".opum/context/config.toml", '[tracker]\nbackend = "backlog"\n');
    writeDoc("stories/x.md", storyDoc("X", ["lore-1"], "todo"));
    writeFileSync(join(root, ".git", "index"), "this is not a git index\n");
    return fakeAdapter([makeTask("LORE-1", { status: "Done", title: "Ship it" })]);
  }

  for (const args of [[], ["--no-index"]]) {
    test(`sync refuses before writing (${args.join(" ") || "with index"})`, async () => {
      const adapter = setupCorruptIndexBacklogSync();
      const before = snapshotTree();
      const err = await expectLoreError(() =>
        runSync({
          root,
          output: JSON_CTX,
          args,
          stdout: capture(),
          stderr: capture(),
          adapter,
          gitAdapter: { history: () => [] },
          resolveHead: () => FIXED_SHA,
        }),
      );
      expect(err.type).toBe("drift");
      expect(snapshotTree()).toEqual(before);
    });
  }

  test("applySyncWritePlan refuses before writing a page", async () => {
    writeFileRel(".opum/context/config.toml", '[tracker]\nbackend = "backlog"\n');
    writeFileSync(join(root, ".git", "index"), "this is not a git index\n");
    const before = snapshotTree();
    const err = await expectLoreError(() =>
      applySyncWritePlan(root, {
        writes: [
          {
            path: "stories/x.md",
            after: "---\ntype: Reference\ntitle: X\n---\nBody.\n",
            beforeDigest: null,
          },
        ],
      }),
    );
    expect(err.type).toBe("drift");
    expect(snapshotTree()).toEqual(before);
  });
});

describe("link, unlink and rename check a corrupt git index before writing", () => {
  function corruptIndex(): void {
    writeFileSync(join(root, ".git", "index"), "this is not a git index\n");
  }

  test("link refuses before the page is written", async () => {
    corruptIndex();
    writeDoc("stories/x.md", "---\ntype: Story\ntitle: X\n---\nBody.\n");
    const stub = backlogStub();
    const adapter = createBacklogAdapter(stub.spawn, root);
    const before = snapshotTree();
    const err = await expectLoreError(() => runLink(linkOptions(["stories/x", "lore-33"], adapter, "backlog")));
    expect(err.type).toBe("drift");
    expect(snapshotTree()).toEqual(before);
    expect(stub.edits).toEqual([]);
  });

  test("unlink refuses before the page is written", async () => {
    corruptIndex();
    writeDoc("stories/x.md", "---\ntype: Story\ntasks:\n  - lore-33\n---\nBody.\n");
    const stub = backlogStub({ labels: ["doc:stories/x"], documentation: ["docs/stories/x.md"] });
    const adapter = createBacklogAdapter(stub.spawn, root);
    const before = snapshotTree();
    const err = await expectLoreError(() => runUnlink(linkOptions(["stories/x", "lore-33"], adapter, "backlog")));
    expect(err.type).toBe("drift");
    expect(snapshotTree()).toEqual(before);
    expect(stub.edits).toEqual([]);
  });

  test("rename refuses before the page is written", async () => {
    corruptIndex();
    writeDoc("reference/orders.md", "---\ntype: Reference\ntasks:\n  - lore-33\n---\nOrders.\n");
    const stub = backlogStub({ labels: ["doc:reference/orders"], documentation: ["docs/reference/orders.md"] });
    const adapter = createBacklogAdapter(stub.spawn, root);
    const before = snapshotTree();
    const err = await expectLoreError(() =>
      runRename(renameOptions(["reference/orders", "reference/sales-orders"], adapter, "backlog")),
    );
    expect(err.type).toBe("drift");
    expect(snapshotTree()).toEqual(before);
    expect(stub.edits).toEqual([]);
  });
});

describe("new and scaffold refuse without changing bytes", () => {
  test("new: an existing target is a conflict and leaves the tree unchanged", async () => {
    writeDoc("reference/orders-table.md", "---\ntype: Reference\ntitle: Existing\n---\nBody.\n");
    const before = snapshotTree();

    const err = await expectLoreError(() =>
      runNew({
        root,
        output: JSON_CTX,
        args: ["reference", "Orders table"],
        clock: FIXED_CLOCK,
        stdout: capture(),
        stderr: capture(),
      }),
    );
    expect(err.type).toBe("conflict");
    expect(snapshotTree()).toEqual(before);
  });

  test("scaffold: a differing file is a conflict and leaves the tree unchanged", async () => {
    writeFileRel("mkdocs.yml", "site_name: hand-edited\n");
    const before = snapshotTree();

    const err = await expectLoreError(() =>
      runScaffold({
        root,
        output: JSON_CTX,
        args: ["mkdocs"],
        stdout: capture(),
        clock: FIXED_CLOCK,
      }),
    );
    expect(err.type).toBe("conflict");
    expect(snapshotTree()).toEqual(before);
  });
});
