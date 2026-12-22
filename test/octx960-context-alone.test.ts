/**
 * OCTX-960: Context works alone. A repository with no Opum Tasks workspace has no tasks and every
 * reading command still works; a task folder whose tracker is missing, too old or broken costs only
 * the task links, with one warning naming the tracker's own reason. `check` stays red and says the
 * links were not checked, `sync` changes no task block or status, and a cached index or retained
 * snapshot built without tasks is never kept as if it were complete once the tracker answers.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listTasksWithSource } from "../src/adapters/tracker";
import { buildGraph } from "../src/core/bundle";
import { parseConcept } from "../src/core/concept";
import { EXPECTED_LADYBUG_STORAGE_VERSION, EXPECTED_LADYBUG_VERSION } from "../src/core/ladybug-native";
import {
  loadLadybugProjectionFreshness,
  loadLadybugProjectionSource,
  prepareLadybugProjectionSource,
} from "../src/core/ladybug-source";
import { regenerateTaskBlock } from "../src/core/managed-block";
import { buildProjection } from "../src/core/projection";
import { buildRepositoryRetainedSnapshot, parseRetainedSnapshot } from "../src/core/snapshot";
import { listSnapshots, retainSnapshot } from "../src/core/snapshot-store";
import { VERSION } from "../src/meta";
import { fakeAdapter, gitRun, makeTask } from "./helpers";

const CLI_ENTRY = join(import.meta.dir, "..", "src", "cli.ts");
const posixDescribe = process.platform === "win32" ? describe.skip : describe;

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function tempRoot(prefix: string): string {
  const root = mkdtempSync(join(tmpdir(), prefix));
  roots.push(root);
  return root;
}

function writeExecutable(path: string, contents: string): void {
  writeFileSync(path, contents);
  chmodSync(path, 0o755);
}

function shQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

function countOccurrences(text: string, needle: string): number {
  let count = 0;
  let at = 0;
  for (;;) {
    const found = text.indexOf(needle, at);
    if (found === -1) return count;
    count += 1;
    at = found + needle.length;
  }
}

const MANIFEST_COMMANDS = [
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
] as const;

const MANIFEST_JSON = JSON.stringify({
  schemaVersion: 1,
  kind: "manifest.registry",
  data: {
    commands: MANIFEST_COMMANDS.map(([name, kind, mutates]) => ({ name, schemaVersion: 1, kind, mutates })),
  },
});
const STATUS_FLOW_JSON = JSON.stringify({
  schemaVersion: 1,
  kind: "task.status-flow",
  data: { statuses: ["To Do", "In Progress", "Done"], terminalStatuses: ["Done"] },
});

function taskListJson(tasks: readonly Record<string, unknown>[]): string {
  return JSON.stringify({ schemaVersion: 1, kind: "task.list", data: tasks });
}

function healthyTask(id: string, title: string, status: string): Record<string, unknown> {
  return {
    id,
    aliases: [],
    title,
    status,
    priority: null,
    ordinal: null,
    assignees: [],
    labels: [],
    milestone: null,
    parentId: null,
    dependencies: [],
    documentation: [],
    file: `tasks/${id}.json`,
  };
}

/** A healthy Opum Tasks stub: answers --version, manifest, status-flow and task list. */
function writeHealthyTracker(bin: string, tasks: readonly Record<string, unknown>[]): void {
  const list = taskListJson(tasks);
  writeExecutable(
    join(bin, "opum-tasks"),
    [
      "#!/bin/sh",
      'case "$*" in',
      `  "--version") printf '%s\\n' ${shQuote(VERSION)}; exit 0;;`,
      `  "manifest --json") printf '%s\\n' ${shQuote(MANIFEST_JSON)}; exit 0;;`,
      `  "task status-flow --json") printf '%s\\n' ${shQuote(STATUS_FLOW_JSON)}; exit 0;;`,
      `  "task list --json"|"task list --include-archived --json") printf '%s\\n' ${shQuote(list)}; exit 0;;`,
      "esac",
      "exit 2",
      "",
    ].join("\n"),
  );
}

/** A tracker whose probe answers correctly and whose task list prints broken output. */
function writeBrokenListTracker(bin: string): void {
  writeExecutable(
    join(bin, "opum-tasks"),
    [
      "#!/bin/sh",
      'case "$*" in',
      `  "--version") printf '%s\\n' ${shQuote(VERSION)}; exit 0;;`,
      `  "manifest --json") printf '%s\\n' ${shQuote(MANIFEST_JSON)}; exit 0;;`,
      `  "task status-flow --json") printf '%s\\n' ${shQuote(STATUS_FLOW_JSON)}; exit 0;;`,
      "esac",
      "printf 'not-json\\n'",
      "exit 0",
      "",
    ].join("\n"),
  );
}

function writeWrongVersionTracker(bin: string): void {
  writeExecutable(join(bin, "opum-tasks"), "#!/bin/sh\nprintf '0.0.1\\n'\nexit 0\n");
}

interface Fixture {
  readonly root: string;
  readonly bin: string;
}

/** A git repository plus a PATH directory holding only a git shim (and whatever tracker the test adds). */
function fixture(): Fixture {
  const base = tempRoot("octx960-context-alone-");
  const root = join(base, "repo");
  const bin = join(base, "bin");
  mkdirSync(root);
  mkdirSync(bin);
  const realGit = Bun.which("git");
  if (realGit === null) throw new Error("git is required for the OCTX-960 tests");
  writeExecutable(join(bin, "git"), `#!/bin/sh\nexec ${shQuote(realGit)} "$@"\n`);
  gitRun(root, ["init", "-q"]);
  gitRun(root, [
    "-c",
    "user.email=octx960@example.test",
    "-c",
    "user.name=OCTX 960",
    "commit",
    "--allow-empty",
    "-m",
    "init",
  ]);
  return { root, bin };
}

function runCli(
  fx: Fixture,
  args: readonly string[],
): { readonly code: number; readonly stdout: string; readonly stderr: string } {
  const result = Bun.spawnSync([process.execPath, CLI_ENTRY, ...args], {
    cwd: fx.root,
    env: { ...process.env, PATH: fx.bin },
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    code: result.exitCode,
    stdout: result.stdout.toString("utf8"),
    stderr: result.stderr.toString("utf8"),
  };
}

function arcDoc(tasks: readonly string[], loreTaskStatus?: string): string {
  const statusLine = loreTaskStatus === undefined ? "" : `lore_task_status: ${loreTaskStatus}\n`;
  return (
    "---\n" +
    "type: Arc\n" +
    "title: Work\n" +
    "summary: Work tracked by tasks.\n" +
    statusLine +
    "tasks:\n" +
    tasks.map((task) => `  - ${task}\n`).join("") +
    "---\n" +
    "# Work\n\n" +
    "## Acceptance criteria\n\n" +
    "- It works.\n\n" +
    "<!-- lore:tasks:begin -->\n" +
    "<!-- lore:tasks:end -->\n"
  );
}

function writeStory(fx: Fixture, contents: string): string {
  const path = join(fx.root, "docs", "stories", "work.md");
  mkdirSync(join(fx.root, "docs", "stories"), { recursive: true });
  writeFileSync(path, contents);
  return path;
}

function writeTaskWorkspace(fx: Fixture): void {
  const tasks = join(fx.root, ".opum", "tasks");
  mkdirSync(tasks, { recursive: true });
  writeFileSync(join(tasks, "workspace.toml"), "schemaVersion = 1\n");
}

function initBare(fx: Fixture): void {
  const init = runCli(fx, ["init", "--yes"]);
  expect(init.code).toBe(0);
}

function matchedStory(): string {
  return regenerateTaskBlock(
    arcDoc(["T-1"], "in-progress"),
    [{ id: "T-1", title: "First task", status: "In Progress", file: "tasks/T-1.json" }],
    { docPath: "docs/stories/work.md" },
  );
}

function expectWarningWithReason(stderr: string, reason: string): void {
  expect(stderr).toContain("Opum Tasks could not be read");
  expect(stderr).toContain(reason);
  expect(countOccurrences(stderr, "Opum Tasks could not be read")).toBe(1);
}

function expectReadingCommandsWork(fx: Fixture, expectLinksWarning: boolean): void {
  const query = runCli(fx, ["query", "--json"]);
  expect(query.code).toBe(0);
  const queryEnvelope = JSON.parse(query.stdout) as { kind: string; data: { backend: string } };
  expect(queryEnvelope.kind).toBe("query.results");
  expect(["indexed", "reference"]).toContain(queryEnvelope.data.backend);
  if (queryEnvelope.data.backend === "reference") {
    expect(query.stderr).toContain("using the in-memory reference backend");
    expect(query.stderr).not.toContain("indexed retrieval failed before it could start");
  }
  if (expectLinksWarning) expect(query.stderr).toContain("task links could not be resolved");

  for (const args of [
    ["graph", "--json"],
    ["pack", "index", "--json"],
    ["impact", "index", "--kind", "concept", "--direction", "either", "--json"],
    ["export", "--json"],
    ["snapshot", "retain", "--json"],
    ["explorer", "--json"],
  ] as const) {
    const result = runCli(fx, args);
    expect(`${args.join(" ")}: ${result.code}\n${result.stderr}`).toBe(`${args.join(" ")}: 0\n${result.stderr}`);
    expect(result.code).toBe(0);
    if (expectLinksWarning) expect(result.stderr).toContain("task links could not be resolved");
  }
}

posixDescribe("OCTX-960 — Context alone, with no task folder and no tracker", () => {
  test("init, new, check and every reading command succeed, and init names how to connect Tasks later", () => {
    const fx = fixture();
    const init = runCli(fx, ["init", "--yes"]);
    expect(init.code).toBe(0);
    expect(init.stdout).toContain("Tasks: none connected yet");
    expect(init.stdout).toContain("opum-tasks init");
    expect(init.stdout).toContain("no config edit needed");
    expect(countOccurrences(init.stdout, "Tasks: none connected yet")).toBe(1);
    expect(readFileSync(join(fx.root, ".opum", "context", "config.toml"), "utf8")).toContain('backend = "quest"');

    const created = runCli(fx, ["new", "adr", "First decision"]);
    expect(created.code).toBe(0);

    const check = runCli(fx, ["check", "--json"]);
    expect(check.code).toBe(0);
    expect(JSON.parse(check.stdout).data.complete).toBe(true);

    expectReadingCommandsWork(fx, false);
    const exportResult = runCli(fx, ["export", "--json"]);
    const records = JSON.parse(exportResult.stdout).data.records as Array<{ record: string }>;
    expect(records.some((record) => record.record === "task")).toBe(false);
    expect(exportResult.stderr).not.toContain("Opum Tasks");
    expect(exportResult.stderr).not.toContain("task links");

    const q = runCli(fx, ["query", "--json"]);
    expect(q.stderr).not.toContain("Opum Tasks");
    expect(q.stderr).not.toContain("task links");
    const explorer = runCli(fx, ["explorer", "--json"]);
    expect(JSON.parse(explorer.stdout).data.counts.tasks).toBe(0);
  }, 60_000);

  test("listTasksWithSource returns the backend-none shape for a quest backend with no task folder", async () => {
    const root = tempRoot("octx960-listing-");
    mkdirSync(join(root, ".opum", "context"), { recursive: true });
    writeFileSync(join(root, ".opum", "context", "config.toml"), '[tracker]\nbackend = "quest"\n');
    expect(await listTasksWithSource(root)).toEqual({
      tasks: [],
      sourceAdapterVersion: null,
      taskRead: { status: "not-configured" },
    });
  });
});

posixDescribe("OCTX-960 — with Tasks", () => {
  test("every reading command works, check is green and sees the task, sync writes nothing", () => {
    const fx = fixture();
    writeHealthyTracker(fx.bin, [healthyTask("T-1", "First task", "In Progress")]);
    initBare(fx);
    writeTaskWorkspace(fx);
    const storyPath = writeStory(fx, matchedStory());

    const exported = runCli(fx, ["export", "--json"]);
    expect(exported.code).toBe(0);
    expect(exported.stderr).toBe("");
    const records = JSON.parse(exported.stdout).data.records as Array<Record<string, unknown>>;
    const task = records.find((record) => record.record === "task");
    expect(task).toMatchObject({ id: "T-1", sourceAdapterVersion: "quest-json/1" });
    expect(exported.stderr).not.toContain("Opum Tasks could not be read");

    const query = runCli(fx, ["query", "--json"]);
    expect(query.code).toBe(0);
    expect(["indexed", "reference"]).toContain(JSON.parse(query.stdout).data.backend);
    expect(query.stderr).not.toContain("task links could not be resolved");

    for (const args of [
      ["graph", "--json"],
      ["pack", "index", "--json"],
      ["impact", "T-1", "--kind", "task", "--direction", "either", "--json"],
      ["snapshot", "retain", "--json"],
      ["explorer", "--json"],
    ] as const) {
      const result = runCli(fx, args);
      expect(result.code).toBe(0);
    }
    const explorer = runCli(fx, ["explorer", "--json"]);
    expect(JSON.parse(explorer.stdout).data.counts.tasks).toBe(1);

    const before = readFileSync(storyPath, "utf8");
    const check = runCli(fx, ["check", "--json"]);
    expect(check.code).toBe(0);
    expect(JSON.parse(check.stdout).data.complete).toBe(true);
    const sync = runCli(fx, ["sync", "--json"]);
    expect(sync.code).toBe(0);
    expect(readFileSync(storyPath, "utf8")).toBe(before);
  }, 60_000);

  test("Tasks added later connects without editing the config", () => {
    const fx = fixture();
    initBare(fx);
    const configPath = join(fx.root, ".opum", "context", "config.toml");
    const configBefore = readFileSync(configPath, "utf8");
    writeStory(fx, arcDoc(["T-1"]));

    const before = runCli(fx, ["export", "--json"]);
    expect(before.code).toBe(0);
    expect((JSON.parse(before.stdout).data.records as Array<{ record: string }>).some((r) => r.record === "task")).toBe(
      false,
    );
    expect(before.stderr).toContain("task links could not be resolved");

    writeTaskWorkspace(fx);
    writeHealthyTracker(fx.bin, [healthyTask("T-1", "First task", "In Progress")]);
    expect(readFileSync(configPath, "utf8")).toBe(configBefore);

    const after = runCli(fx, ["export", "--json"]);
    expect(after.code).toBe(0);
    const records = JSON.parse(after.stdout).data.records as Array<Record<string, unknown>>;
    expect(records.find((record) => record.record === "task")).toMatchObject({ id: "T-1" });
    expect(after.stderr).not.toContain("task links could not be resolved");
    expect(readFileSync(configPath, "utf8")).toBe(configBefore);
  }, 60_000);
});

posixDescribe("OCTX-960 — links with no tracker", () => {
  test("reading commands warn once, check is red saying the links were not checked, sync and task commands refuse", () => {
    const fx = fixture();
    initBare(fx);
    const storyPath = writeStory(fx, arcDoc(["T-1"]));

    expectReadingCommandsWork(fx, true);
    const exported = runCli(fx, ["export", "--json"]);
    expect(exported.code).toBe(0);
    expect(countOccurrences(exported.stderr, "task links could not be resolved")).toBe(1);
    expect(exported.stderr).toContain("no Opum Tasks workspace");

    const check = runCli(fx, ["check", "--json"]);
    expect(check.code).toBe(6);
    expect(JSON.parse(check.stdout).data.complete).toBe(false);
    expect(check.stderr).toContain("task links were not checked");
    expect(check.stderr).toContain("Quest workspace is not initialized");

    const bytes = readFileSync(storyPath, "utf8");
    const sync = runCli(fx, ["sync", "--json"]);
    expect(sync.code).toBe(6);
    expect(readFileSync(storyPath, "utf8")).toBe(bytes);

    for (const args of [
      ["link", "stories/work", "T-1", "--json"],
      ["rollup", "--json"],
      ["orphans", "--json"],
    ] as const) {
      const result = runCli(fx, args);
      expect(result.code).not.toBe(0);
    }
  }, 60_000);

  test("a task folder with a missing tracker: reading commands warn once with its reason, link refuses truthfully", () => {
    const fx = fixture();
    initBare(fx);
    writeTaskWorkspace(fx);
    const storyPath = writeStory(fx, matchedStory());

    expectReadingCommandsWork(fx, true);
    const exported = runCli(fx, ["export", "--json"]);
    expect(exported.code).toBe(0);
    expectWarningWithReason(exported.stderr, "not installed or not on PATH");
    expect(exported.stderr).toContain("task links could not be resolved");
    expect(countOccurrences(exported.stderr, "Opum Tasks could not be read")).toBe(1);

    const check = runCli(fx, ["check", "--json"]);
    expect(check.code).toBe(3);
    expect(JSON.parse(check.stdout).data.complete).toBe(false);
    expect(check.stderr).toContain("task links were not checked");
    expect(check.stderr).toContain("not installed or not on PATH");

    const bytes = readFileSync(storyPath, "utf8");
    const sync = runCli(fx, ["sync", "--json"]);
    expect(sync.code).toBe(3);
    expect(readFileSync(storyPath, "utf8")).toBe(bytes);

    const link = runCli(fx, ["link", "stories/work", "T-1", "--json"]);
    expect(link.code).toBe(3);
    expect(link.stderr).toContain("not installed or not on PATH");
    expect(link.stderr).not.toContain("does not exist");
  }, 60_000);
});

posixDescribe("OCTX-960 — a task folder with a broken tracker", () => {
  test("wrong version: reading commands warn once with the true cause; check and sync stay red", () => {
    const fx = fixture();
    initBare(fx);
    writeTaskWorkspace(fx);
    writeWrongVersionTracker(fx.bin);
    const storyPath = writeStory(fx, matchedStory());

    expectReadingCommandsWork(fx, true);
    const exported = runCli(fx, ["export", "--json"]);
    expect(exported.code).toBe(0);
    expectWarningWithReason(exported.stderr, "pair version requirement is not met");
    expect(countOccurrences(exported.stderr, "Opum Tasks could not be read")).toBe(1);

    const check = runCli(fx, ["check", "--json"]);
    expect(check.code).toBe(6);
    expect(JSON.parse(check.stdout).data.complete).toBe(false);
    expect(check.stderr).toContain("task links were not checked");
    expect(check.stderr).toContain("pair version requirement is not met");

    const bytes = readFileSync(storyPath, "utf8");
    const sync = runCli(fx, ["sync", "--json"]);
    expect(sync.code).toBe(6);
    expect(readFileSync(storyPath, "utf8")).toBe(bytes);
  }, 60_000);

  test("broken output: warning names the tracker's reason, check is red, sync leaves the block bytes", () => {
    const fx = fixture();
    initBare(fx);
    writeTaskWorkspace(fx);
    writeBrokenListTracker(fx.bin);
    const storyPath = writeStory(fx, matchedStory());

    expectReadingCommandsWork(fx, true);
    const exported = runCli(fx, ["export", "--json"]);
    expect(exported.code).toBe(0);
    expectWarningWithReason(exported.stderr, "did not print JSON");

    const check = runCli(fx, ["check", "--json"]);
    expect(check.code).toBe(6);
    expect(JSON.parse(check.stdout).data.complete).toBe(false);
    expect(check.stderr).toContain("task links were not checked");
    expect(check.stderr).toContain("did not print JSON");

    const bytes = readFileSync(storyPath, "utf8");
    const sync = runCli(fx, ["sync", "--json"]);
    expect(sync.code).toBe(6);
    expect(readFileSync(storyPath, "utf8")).toBe(bytes);
  }, 60_000);

  test("a task folder with a broken tracker and no links still warns once with the reason", () => {
    const fx = fixture();
    initBare(fx);
    writeTaskWorkspace(fx);
    writeWrongVersionTracker(fx.bin);
    const exported = runCli(fx, ["export", "--json"]);
    expect(exported.code).toBe(0);
    expectWarningWithReason(exported.stderr, "pair version requirement is not met");
    expect(exported.stderr).not.toContain("task links could not be resolved");
  }, 60_000);
});

describe("OCTX-960 — caches and snapshots built without tasks are never kept as complete", () => {
  function projectionSource(taskRead: Parameters<typeof prepareLadybugProjectionSource>[0]["taskRead"]) {
    const graph = buildGraph([
      parseConcept("index.md", '---\ntype: Reference\ntitle: Root\nokf_version: "0.2"\n---\nRoot.\n'),
      parseConcept("stories/work.md", "---\ntype: Arc\ntitle: Work\ntasks:\n  - T-1\n---\n# Work\n"),
    ]);
    const projection = buildProjection({
      graph,
      tasks: [],
      sourceAdapterVersion: null,
      docsRoot: "docs",
      okfVersion: "0.2",
      exporterVersion: VERSION,
      gitCommit: null,
      generatedAt: null,
    });
    return prepareLadybugProjectionSource({
      projection,
      inventory: [],
      profileInventory: [],
      ladybugVersion: EXPECTED_LADYBUG_VERSION,
      ladybugStorageVersion: EXPECTED_LADYBUG_STORAGE_VERSION,
      loreVersion: VERSION,
      taskRead,
    });
  }

  test("fingerprints name the task-read state, so an index is rebuilt when the tracker answers or its reason changes", () => {
    const complete = projectionSource({ status: "complete" });
    const notConfigured = projectionSource({ status: "not-configured" });
    const missing = projectionSource({ status: "unavailable", reason: "not installed" });
    const wrongVersion = projectionSource({ status: "unavailable", reason: "wrong version" });

    expect(complete.taskRead?.status).toBe("complete");
    expect(missing.taskRead).toEqual({ status: "unavailable", reason: "not installed" });
    expect(missing.inputFingerprint).not.toBe(complete.inputFingerprint);
    expect(missing.sourceFingerprint).not.toBe(complete.sourceFingerprint);
    expect(missing.generationKey).not.toBe(complete.generationKey);
    expect(notConfigured.inputFingerprint).not.toBe(complete.inputFingerprint);
    expect(wrongVersion.inputFingerprint).not.toBe(missing.inputFingerprint);
  });

  test("loadLadybugProjectionSource and loadLadybugProjectionFreshness agree on the input fingerprint", async () => {
    const root = tempRoot("octx960-freshness-");
    mkdirSync(join(root, "docs"), { recursive: true });
    writeFileSync(
      join(root, "docs", "index.md"),
      '---\ntype: Reference\ntitle: Root\nokf_version: "0.2"\n---\nRoot.\n',
    );
    const adapter = fakeAdapter([makeTask("T-1")], { listTasks: "ok" });
    const options = {
      root,
      ladybugVersion: EXPECTED_LADYBUG_VERSION,
      ladybugStorageVersion: EXPECTED_LADYBUG_STORAGE_VERSION,
      adapter,
      resolveGitCommit: () => null,
    };
    const source = await loadLadybugProjectionSource(options);
    const freshness = await loadLadybugProjectionFreshness(options);
    expect(source.taskRead).toEqual({ status: "complete" });
    expect(freshness.inputFingerprint).toBe(source.inputFingerprint);
  });

  test("an incomplete retained snapshot is marked and never collides with the complete snapshot", () => {
    const unavailable = projectionSource({ status: "unavailable", reason: "not installed" });
    const complete = projectionSource({ status: "complete" });
    expect(unavailable.snapshotKey).not.toBe(complete.snapshotKey);

    const incompleteSnapshot = buildRepositoryRetainedSnapshot(unavailable);
    expect(incompleteSnapshot.tasksUnavailable).toBe(true);
    const completeSnapshot = buildRepositoryRetainedSnapshot(complete);
    expect(completeSnapshot.tasksUnavailable).toBeUndefined();
    expect(parseRetainedSnapshot(JSON.parse(JSON.stringify(incompleteSnapshot))).tasksUnavailable).toBe(true);

    const root = tempRoot("octx960-snapshot-");
    const scope = { kind: "repository" as const, scopeKey: unavailable.repositoryScopeKey };
    expect(retainSnapshot(root, incompleteSnapshot).action).toBe("retained");
    const second = retainSnapshot(root, completeSnapshot);
    expect(second.action).toBe("retained");
    expect(second.retained).toBe(2);
    expect(retainSnapshot(root, completeSnapshot).action).toBe("unchanged");
    const listed = listSnapshots(root, scope);
    expect(listed).toHaveLength(2);
    expect(listed.find((entry) => entry.snapshotKey === incompleteSnapshot.snapshotKey)?.tasksUnavailable).toBe(true);
    expect(
      listed.find((entry) => entry.snapshotKey === completeSnapshot.snapshotKey)?.tasksUnavailable,
    ).toBeUndefined();
  });
});
