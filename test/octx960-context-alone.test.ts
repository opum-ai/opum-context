/**
 * OCTX-960: Context works alone. A repository with no Opum Tasks workspace has no tasks and every
 * reading command still works; a task folder whose tracker is missing, too old or broken costs only
 * the task links, with one warning naming the tracker's own reason. `check` stays red and says the
 * links were not checked, `sync` changes no task block or status, and a cached index or retained
 * snapshot built without tasks is never kept as if it were complete once the tracker answers.
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveQuestDataDirectory } from "../src/adapters/quest-data-directory";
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

function writeTaskWorkspaceAt(root: string): void {
  const tasks = join(root, ".opum", "tasks");
  mkdirSync(tasks, { recursive: true });
  writeFileSync(join(tasks, "workspace.toml"), "schemaVersion = 1\n");
}

function writeTaskWorkspace(fx: Fixture): void {
  writeTaskWorkspaceAt(fx.root);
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

function expectNamedQueryBackend(query: { readonly stdout: string; readonly stderr: string }): string {
  const envelope = JSON.parse(query.stdout) as { kind?: string; data: { backend: string } };
  if (envelope.kind !== undefined) expect(envelope.kind).toBe("query.results");
  if (query.stderr.includes("OpenSSL 3")) {
    expect(query.stderr).toContain("using the in-memory reference backend");
    expect(envelope.data.backend).toBe("reference");
  } else {
    expect(envelope.data.backend).toBe("indexed");
  }
  return envelope.data.backend;
}

function expectReadingCommandsWork(fx: Fixture, expectLinksWarning: boolean): void {
  const query = runCli(fx, ["query", "--json"]);
  expect(query.code).toBe(0);
  const queryEnvelope = JSON.parse(query.stdout) as { kind: string; data: { backend: string } };
  expect(queryEnvelope.kind).toBe("query.results");
  expectNamedQueryBackend(query);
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
    expectNamedQueryBackend(query);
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
    expect(check.stderr).toContain("opum-tasks init");
    expect(check.stderr).not.toContain("run `quest init`");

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

posixDescribe("OCTX-960 — workspace of a member without Tasks and a member with a broken tracker", () => {
  interface WorkspaceScenario {
    readonly fx: Fixture;
    readonly alpha: string;
    readonly beta: string;
    readonly trackerReason: string;
  }

  function writeWorkspaceManifest(path: string, links: readonly Record<string, unknown>[]): void {
    writeFileSync(
      path,
      `${JSON.stringify(
        {
          schemaVersion: "lore-workspace-manifest/1",
          workspaceId: "fixture",
          members: [
            { memberId: "alpha", locator: "members/alpha", displayName: "Alpha", expectedRef: null },
            { memberId: "beta", locator: "members/beta", displayName: "Beta", expectedRef: null },
          ],
          links,
        },
        null,
        2,
      )}\n`,
    );
  }

  function workspaceScenario(): WorkspaceScenario {
    const fx = fixture();
    initBare(fx);
    const alpha = join(fx.root, "members", "alpha");
    const beta = join(fx.root, "members", "beta");
    for (const root of [alpha, beta]) {
      mkdirSync(join(root, "docs", "stories"), { recursive: true });
      gitRun(root, ["init", "-q"]);
    }
    writeFileSync(join(alpha, "docs", "stories", "work.md"), arcDoc(["A-1"], "in-progress"));
    writeFileSync(join(beta, "docs", "stories", "work.md"), arcDoc(["T-1"], "in-progress"));
    writeTaskWorkspaceAt(beta);
    writeWrongVersionTracker(fx.bin);
    writeWorkspaceManifest(join(fx.root, "workspace.json"), [
      {
        linkId: "alpha-concept-to-alpha-task",
        kind: "blocks",
        from: { memberId: "alpha", kind: "concept", id: "stories/work" },
        to: { memberId: "alpha", kind: "task", id: "A-1" },
      },
      {
        linkId: "alpha-concept-to-beta-task",
        kind: "blocks",
        from: { memberId: "alpha", kind: "concept", id: "stories/work" },
        to: { memberId: "beta", kind: "task", id: "T-1" },
      },
    ]);
    const agents = join(fx.root, ".opum", "context", "agents");
    mkdirSync(agents, { recursive: true });
    writeFileSync(
      join(agents, "workspace.toml"),
      'schema_version = 1\nname = "workspace"\ndescription = "Workspace test."\nkind = "specialist"\nmax_tokens = 4000\npinned = ["alpha::stories/work"]\nsources = ["beta::stories/work"]\n',
    );
    return { fx, alpha, beta, trackerReason: "pair version requirement is not met" };
  }

  function healTracker(scenario: WorkspaceScenario): void {
    writeHealthyTracker(scenario.fx.bin, [
      healthyTask("A-1", "Alpha task", "In Progress"),
      healthyTask("T-1", "Beta task", "In Progress"),
    ]);
    writeTaskWorkspaceAt(scenario.alpha);
  }

  test("query, graph, impact, snapshot and agent context all work; links name the tracker's reason", () => {
    const scenario = workspaceScenario();
    const { fx, trackerReason } = scenario;

    const query = runCli(fx, ["query", "work", "--workspace", "workspace.json", "--json"]);
    expect(query.code).toBe(0);
    const queryEnvelope = JSON.parse(query.stdout) as {
      kind: string;
      data: { backend: string; hits: Array<{ id: string }> };
    };
    expect(queryEnvelope.kind).toBe("query.results");
    expectNamedQueryBackend(query);
    expect(queryEnvelope.data.hits.map((hit) => hit.id)).toContain("alpha::stories/work");
    expect(query.stderr).toContain("was not resolved");
    expect(query.stderr).toContain(trackerReason);
    expect(query.stderr).toContain("no Opum Tasks workspace is present");

    const graph = runCli(fx, ["graph", "--workspace", "workspace.json", "--json"]);
    expect(graph.code).toBe(0);
    expect(JSON.parse(graph.stdout).kind).toBe("graph.export");
    expect(graph.stderr).toContain("was not resolved");
    expect(graph.stderr).toContain(trackerReason);

    const impact = runCli(fx, [
      "impact",
      "alpha::stories/work",
      "--kind",
      "concept",
      "--direction",
      "either",
      "--workspace",
      "workspace.json",
      "--json",
    ]);
    expect(impact.code).toBe(0);
    expect(JSON.parse(impact.stdout).kind).toBe("impact.result");
    expect(impact.stderr).toContain("was not resolved");

    const agent = runCli(fx, [
      "agent",
      "context",
      "workspace",
      "--task",
      "work",
      "--workspace",
      "workspace.json",
      "--json",
    ]);
    expect(agent.code).toBe(0);
    expect(JSON.parse(agent.stdout).kind).toBe("agent.context.export");
    expect(agent.stderr).toContain("was not resolved");
    expect(agent.stderr).toContain(trackerReason);

    const retained = runCli(fx, ["snapshot", "retain", "--workspace", "workspace.json", "--json"]);
    expect(retained.code).toBe(0);
    const retainedEnvelope = JSON.parse(retained.stdout) as {
      kind: string;
      data: {
        action: string;
        snapshot: {
          snapshotKey: string;
          scopeKind: string;
          tasksUnavailable?: boolean;
          tasksUnavailableReason?: string;
        };
      };
    };
    expect(retainedEnvelope.kind).toBe("snapshot.result");
    expect(retainedEnvelope.data.action).toBe("retained");
    expect(retainedEnvelope.data.snapshot.scopeKind).toBe("workspace");
    expect(retainedEnvelope.data.snapshot.tasksUnavailable).toBe(true);
    expect(retainedEnvelope.data.snapshot.tasksUnavailableReason).toContain(trackerReason);
    expect(retainedEnvelope.data.snapshot.tasksUnavailableReason).toContain("no Opum Tasks workspace is present");
    const markedKey = retainedEnvelope.data.snapshot.snapshotKey;

    const listMarked = runCli(fx, ["snapshot", "list", "--workspace", "workspace.json"]);
    expect(listMarked.code).toBe(0);
    expect(listMarked.stdout).toContain("tasks could not be compared");
    expect(listMarked.stdout).toContain(trackerReason);

    healTracker(scenario);
    const healed = runCli(fx, ["snapshot", "retain", "--workspace", "workspace.json", "--json"]);
    expect(healed.code).toBe(0);
    const healedSnapshot = JSON.parse(healed.stdout).data.snapshot as {
      snapshotKey: string;
      tasksUnavailable?: boolean;
    };
    expect(healedSnapshot.snapshotKey).not.toBe(markedKey);
    expect(healedSnapshot.tasksUnavailable).toBeUndefined();
    const completeKey = healedSnapshot.snapshotKey;

    const changed = runCli(fx, ["changed", completeKey, markedKey, "--workspace", "workspace.json", "--json"]);
    expect(changed.code).toBe(0);
    const changedData = JSON.parse(changed.stdout).data as {
      changes: Array<{ change: string; recordKind: string }>;
      tasksComparison?: { status: string; reason: string; message: string };
    };
    expect(changedData.changes).toEqual([]);
    expect(changedData.tasksComparison?.status).toBe("unavailable");
    expect(changedData.tasksComparison?.reason).toContain(trackerReason);
    expect(changedData.tasksComparison?.message).toContain("tasks could not be compared");

    const changedText = runCli(fx, ["changed", completeKey, markedKey, "--workspace", "workspace.json"]);
    expect(changedText.code).toBe(0);
    expect(changedText.stdout).toContain("tasks could not be compared");
    expect(changedText.stdout).toContain(trackerReason);

    const reverse = runCli(fx, ["changed", markedKey, completeKey, "--workspace", "workspace.json", "--json"]);
    expect(reverse.code).toBe(0);
    const reverseData = JSON.parse(reverse.stdout).data as {
      changes: Array<{ recordKind: string }>;
      tasksComparison?: { status: string };
    };
    expect(reverseData.changes).toEqual([]);
    expect(reverseData.tasksComparison?.status).toBe("unavailable");

    const listAfter = runCli(fx, ["snapshot", "list", "--workspace", "workspace.json"]);
    expect(listAfter.code).toBe(0);
    expect(listAfter.stdout).toContain("tasks could not be compared");
    expect(listAfter.stdout).toContain(trackerReason);

    writeWorkspaceManifest(join(fx.root, "workspace-missing.json"), [
      {
        linkId: "bad-link",
        kind: "blocks",
        from: { memberId: "alpha", kind: "concept", id: "stories/work" },
        to: { memberId: "beta", kind: "task", id: "T-404" },
      },
    ]);
    const refused = runCli(fx, ["query", "--workspace", "workspace-missing.json", "--json"]);
    expect(refused.code).toBe(6);
    expect(refused.stderr).toContain("explicit link bad-link names an endpoint absent from the selected exports");
  }, 120_000);

  test("healthy to marked and back: manifest and page task links show as neither lost nor added", () => {
    const scenario = workspaceScenario();
    const { fx, trackerReason } = scenario;
    // Sorts after the two task links, so its ordinal moves when those are not resolved.
    writeWorkspaceManifest(join(fx.root, "workspace.json"), [
      {
        linkId: "alpha-concept-to-alpha-task",
        kind: "blocks",
        from: { memberId: "alpha", kind: "concept", id: "stories/work" },
        to: { memberId: "alpha", kind: "task", id: "A-1" },
      },
      {
        linkId: "beta-task-to-alpha-concept",
        kind: "blocks",
        from: { memberId: "beta", kind: "task", id: "T-1" },
        to: { memberId: "alpha", kind: "concept", id: "stories/work" },
      },
      {
        linkId: "zz-concept-to-concept",
        kind: "blocks",
        from: { memberId: "alpha", kind: "concept", id: "stories/work" },
        to: { memberId: "beta", kind: "concept", id: "stories/work" },
      },
    ]);

    healTracker(scenario);
    const good = retain(fx, ["--workspace", "workspace.json"]);
    writeWrongVersionTracker(fx.bin);
    const marked = retain(fx, ["--workspace", "workspace.json"]);
    expect(marked.tasksUnavailable).toBe(true);
    healTracker(scenario);

    for (const [from, to, out] of [
      [good.snapshotKey, marked.snapshotKey, "forward.html"],
      [marked.snapshotKey, good.snapshotKey, "reverse.html"],
    ] as const) {
      expectNoChanges(fx, from, to, ["--workspace", "workspace.json"]);
      expectExplorerSaysWhy(fx, from, to, ["--workspace", "workspace.json", "--out", out], out, trackerReason);
    }
  }, 120_000);

  test("a workspace snapshot with an unreadable tracker is marked and keyed apart even with zero tasks", () => {
    const fx = fixture();
    initBare(fx);
    const alpha = join(fx.root, "members", "alpha");
    const beta = join(fx.root, "members", "beta");
    for (const root of [alpha, beta]) {
      mkdirSync(join(root, "docs"), { recursive: true });
      gitRun(root, ["init", "-q"]);
      writeFileSync(
        join(root, "docs", "index.md"),
        "---\ntype: Reference\ntitle: Root\nsummary: Root.\n---\n# Root\n\nRoot.\n",
      );
    }
    writeTaskWorkspaceAt(beta);
    writeBrokenListTracker(fx.bin);
    writeWorkspaceManifest(join(fx.root, "workspace.json"), []);

    const markedResult = runCli(fx, ["snapshot", "retain", "--workspace", "workspace.json", "--json"]);
    expect(markedResult.code).toBe(0);
    const marked = JSON.parse(markedResult.stdout).data.snapshot as {
      snapshotKey: string;
      tasksUnavailable?: boolean;
      tasksUnavailableReason?: string;
    };
    expect(marked.tasksUnavailable).toBe(true);
    expect(marked.tasksUnavailableReason).toContain("did not print JSON");

    writeHealthyTracker(fx.bin, []);
    const healedResult = runCli(fx, ["snapshot", "retain", "--workspace", "workspace.json", "--json"]);
    expect(healedResult.code).toBe(0);
    const healed = JSON.parse(healedResult.stdout).data.snapshot as {
      snapshotKey: string;
      tasksUnavailable?: boolean;
    };
    expect(healed.tasksUnavailable).toBeUndefined();
    expect(healed.snapshotKey).not.toBe(marked.snapshotKey);

    const changed = runCli(fx, [
      "changed",
      healed.snapshotKey,
      marked.snapshotKey,
      "--workspace",
      "workspace.json",
      "--json",
    ]);
    expect(changed.code).toBe(0);
    const changedData = JSON.parse(changed.stdout).data as {
      changes: Array<{ recordKind: string }>;
      tasksComparison?: { status: string; reason: string };
    };
    expect(changedData.changes.some((change) => change.recordKind === "task")).toBe(false);
    expect(changedData.tasksComparison?.status).toBe("unavailable");
    expect(changedData.tasksComparison?.reason).toContain("did not print JSON");
  }, 60_000);
});

interface Retained {
  readonly snapshotKey: string;
  readonly tasksUnavailable?: boolean;
  readonly tasksUnavailableReason?: string;
}

function retain(fx: Fixture, extra: readonly string[] = []): Retained {
  const result = runCli(fx, ["snapshot", "retain", ...extra, "--json"]);
  expect(result.code).toBe(0);
  return JSON.parse(result.stdout).data.snapshot as Retained;
}

interface ComparedData {
  readonly changes: ReadonlyArray<{ change: string; recordKind: string }>;
  readonly totalChanges: number;
  readonly tasksComparison?: { status: string };
}

function compare(fx: Fixture, from: string, to: string, extra: readonly string[] = []): ComparedData {
  const result = runCli(fx, ["changed", from, to, ...extra, "--json"]);
  expect(result.code).toBe(0);
  return JSON.parse(result.stdout).data as ComparedData;
}

function expectNoChanges(fx: Fixture, from: string, to: string, extra: readonly string[] = []): void {
  const data = compare(fx, from, to, extra);
  expect(data.changes).toEqual([]);
  expect(data.totalChanges).toBe(0);
  expect(data.tasksComparison?.status).toBe("unavailable");
}

function expectExplorerSaysWhy(
  fx: Fixture,
  from: string,
  to: string,
  extra: readonly string[],
  out: string,
  reason: string,
): void {
  const result = runCli(fx, ["explorer", "--from", from, "--to", to, ...extra, "--json"]);
  expect(result.code).toBe(0);
  expect(countOccurrences(result.stderr, "tasks could not be compared")).toBe(1);
  expect(result.stderr).toContain(reason);
  const html = readFileSync(join(fx.root, out), "utf8");
  const sentence = /<p id="status"[^>]*><\/p><p id="tasks-comparison">([^<]*)<\/p>/u.exec(html)?.[1];
  expect(sentence).toContain("tasks could not be compared");
  expect(sentence).toContain(reason);
  const encoded = /atob\("([A-Za-z0-9+/=]+)"\)/u.exec(html)?.[1] ?? "";
  const embedded = JSON.parse(Buffer.from(encoded, "base64").toString("utf8"));
  expect(embedded.comparison.totalChanges).toBe(0);
}

posixDescribe("OCTX-960 — comparing with a snapshot retained without tasks", () => {
  test("healthy to marked and back: page task links show as neither lost nor added", () => {
    const fx = fixture();
    writeHealthyTracker(fx.bin, [healthyTask("T-1", "First task", "In Progress")]);
    initBare(fx);
    writeTaskWorkspace(fx);
    writeStory(fx, matchedStory());

    const good = retain(fx);
    writeWrongVersionTracker(fx.bin);
    const marked = retain(fx);
    expect(marked.tasksUnavailable).toBe(true);

    const task = runCli(fx, ["provenance", "T-1", "--kind", "task", "--snapshot", marked.snapshotKey]);
    expect(task.code).not.toBe(0);
    expect(task.stderr).toContain("tasks were not readable when it was made");
    expect(task.stderr).toContain("pair version requirement is not met");
    const page = runCli(fx, ["provenance", "stories/work", "--kind", "concept", "--snapshot", marked.snapshotKey]);
    expect(page.code).toBe(0);
    expect(page.stdout).toContain("tasks were not readable when this snapshot was made");

    writeHealthyTracker(fx.bin, [healthyTask("T-1", "First task", "In Progress")]);
    for (const [from, to, out] of [
      [good.snapshotKey, marked.snapshotKey, "forward.html"],
      [marked.snapshotKey, good.snapshotKey, "reverse.html"],
    ] as const) {
      expectNoChanges(fx, from, to);
      expectExplorerSaysWhy(fx, from, to, ["--out", out], out, "pair version requirement is not met");
    }
  }, 120_000);

  test("two complete snapshots still report a removed task and a removed task link", () => {
    const fx = fixture();
    writeHealthyTracker(fx.bin, [healthyTask("T-1", "First task", "In Progress")]);
    initBare(fx);
    writeTaskWorkspace(fx);
    writeStory(fx, matchedStory());
    const before = retain(fx);

    writeHealthyTracker(fx.bin, []);
    writeStory(fx, "---\ntype: Arc\ntitle: Work\nsummary: No tasks now.\n---\n# Work\n");
    const after = retain(fx);

    const data = compare(fx, before.snapshotKey, after.snapshotKey);
    expect(data.tasksComparison).toBeUndefined();
    expect(data.changes).toContainEqual(expect.objectContaining({ change: "removed", recordKind: "task" }));
    expect(data.changes).toContainEqual(expect.objectContaining({ change: "removed", recordKind: "edge" }));

    const explorer = runCli(fx, ["explorer", "--from", before.snapshotKey, "--to", after.snapshotKey, "--json"]);
    expect(explorer.code).toBe(0);
    expect(explorer.stderr).not.toContain("tasks could not be compared");
    const html = readFileSync(join(fx.root, JSON.parse(explorer.stdout).data.path), "utf8");
    expect(html).not.toContain('<p id="tasks-comparison">');
  }, 60_000);

  test("an unreadable task folder is stored relative to the repository, never as an absolute path", () => {
    const fx = fixture();
    initBare(fx);
    const locked = join(tempRoot("octx960-locked-"), "locked");
    mkdirSync(join(locked, "tasks"), { recursive: true });
    symlinkSync(join(locked, "tasks"), join(fx.root, ".opum", "tasks"));
    let marked: Retained;
    let artifact: string;
    chmodSync(locked, 0o000);
    try {
      marked = retain(fx);
      const explorer = runCli(fx, ["explorer", "--snapshot", marked.snapshotKey, "--json"]);
      expect(explorer.code).toBe(0);
      artifact = readFileSync(join(fx.root, JSON.parse(explorer.stdout).data.path), "utf8");
    } finally {
      chmodSync(locked, 0o700);
    }

    expect(marked.tasksUnavailableReason).toContain("the Quest data directory under . could not be read");
    const stored = [...new Bun.Glob("**/snapshots/**/*.json").scanSync({ cwd: fx.root, dot: true })];
    expect(stored).toHaveLength(1);
    const encoded = /atob\("([A-Za-z0-9+/=]+)"\)/u.exec(artifact)?.[1] ?? "";
    for (const bytes of [
      readFileSync(join(fx.root, stored[0] as string), "utf8"),
      Buffer.from(encoded, "base64").toString("utf8"),
    ]) {
      expect(bytes).toContain("could not be read");
      expect(bytes).not.toContain(fx.root);
      expect(bytes).not.toContain(realpathSync(fx.root));
    }
  }, 60_000);
});

posixDescribe("OCTX-960 — repository snapshots and broken data directories", () => {
  test("a repository snapshot with task links but no task folder is marked and keyed apart", () => {
    const fx = fixture();
    initBare(fx);
    writeStory(fx, arcDoc(["T-1"]));

    const first = runCli(fx, ["snapshot", "retain", "--json"]);
    expect(first.code).toBe(0);
    const marked = JSON.parse(first.stdout).data.snapshot as {
      snapshotKey: string;
      tasksUnavailable?: boolean;
      tasksUnavailableReason?: string;
    };
    expect(marked.tasksUnavailable).toBe(true);
    expect(marked.tasksUnavailableReason).toContain("no Opum Tasks workspace is present");

    writeTaskWorkspace(fx);
    writeHealthyTracker(fx.bin, []);
    const second = runCli(fx, ["snapshot", "retain", "--json"]);
    expect(second.code).toBe(0);
    const complete = JSON.parse(second.stdout).data.snapshot as {
      snapshotKey: string;
      tasksUnavailable?: boolean;
    };
    expect(complete.tasksUnavailable).toBeUndefined();
    expect(complete.snapshotKey).not.toBe(marked.snapshotKey);

    const list = runCli(fx, ["snapshot", "list"]);
    expect(list.code).toBe(0);
    expect(list.stdout).toContain("tasks could not be compared");
    expect(list.stdout).toContain("no Opum Tasks workspace is present");
  }, 60_000);

  test("a dangling .opum/tasks symlink or a plain .quest file is broken, not none, and warns", () => {
    const fx = fixture();
    initBare(fx);
    symlinkSync(join(fx.root, "missing-tasks-target"), join(fx.root, ".opum", "tasks"));
    expect(resolveQuestDataDirectory(fx.root)).toBe("broken");
    const dangling = runCli(fx, ["export", "--json"]);
    expect(dangling.code).toBe(0);
    expect(dangling.stderr).toContain("the Quest data directory is broken");

    rmSync(join(fx.root, ".opum", "tasks"), { force: true });
    writeFileSync(join(fx.root, ".quest"), "not a directory\n");
    expect(resolveQuestDataDirectory(fx.root)).toBe("broken");
    const plainFile = runCli(fx, ["export", "--json"]);
    expect(plainFile.code).toBe(0);
    expect(plainFile.stderr).toContain("the Quest data directory is broken");
  }, 60_000);

  test("a bad [reconcile.overrides] is not prefixed as unchecked task links", () => {
    const fx = fixture();
    writeHealthyTracker(fx.bin, [healthyTask("T-1", "First task", "In Progress")]);
    initBare(fx);
    writeTaskWorkspace(fx);
    writeStory(fx, matchedStory());
    const configPath = join(fx.root, ".opum", "context", "config.toml");
    writeFileSync(configPath, `${readFileSync(configPath, "utf8")}\n[reconcile.overrides]\nCancelled = "bogus"\n`);

    const check = runCli(fx, ["check", "--json"]);
    expect(check.code).toBe(6);
    expect(check.stderr).toContain("cannot reconcile status: [reconcile.overrides]");
    expect(check.stderr).not.toContain("task links were not checked");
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
