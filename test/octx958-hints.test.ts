/**
 * OCTX-958 (opum-doc ruling on F1 of diagnosis-OE2E-316-B): every printed hint that names
 * a path or a command names the folder really in use, and following it literally leaves the
 * repository writable.
 *
 * The table drives the same three repositories for every hint: a new repository (only
 * `.opum/context/`), a legacy repository (only `.lore/`, where reads keep working and a write
 * points at migrate), and one migrated with the real `migrate` command. A new hint is one more
 * row; a static scan of the source fails when the table has fewer rows than the hint sites found.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import * as ts from "typescript";
import { parseArgsTemplate, subcommandFailures } from "../scripts/new-name-install-proof.mjs";
import { createQuestAdapter, type QuestBacklogMigration } from "../src/adapters/quest.ts";
import { createConfiguredTrackerAdapter, createTrackerAdapter } from "../src/adapters/tracker.ts";
import { run } from "../src/cli.ts";
import { runAgents } from "../src/commands/agents.ts";
import { runCheck } from "../src/commands/check.ts";
import { runExplorer } from "../src/commands/explorer.ts";
import { type InitPrompter, runInit } from "../src/commands/init.ts";
import { resolveReconcileConfig } from "../src/commands/reconcile-shared.ts";
import { loadConfig } from "../src/config.ts";
import type { AgentPluginPort } from "../src/core/agent-plugins.ts";
import { PRINTED_COMMAND_VERBS, setStartedName, tasksName } from "../src/core/command-name.ts";
import { parseExplorerSnapshot } from "../src/core/explorer-contract.ts";
import { LEGACY_ALIAS_MARKER } from "../src/core/legacy-alias.ts";
import { buildManifest, findManifestCommand } from "../src/core/manifest.ts";
import { loadProfile } from "../src/core/profile.ts";
import { BACKLOG_STATUS_FLOW_HINTS } from "../src/core/reconcile.ts";
import { LoreError } from "../src/errors.ts";
import { VERSION } from "../src/meta.ts";
import type { OutputContext } from "../src/output.ts";
import { migrateBacklogTasksToQuest, type PendingMigrationStore } from "../src/tracker-migration.ts";
import { capture, fakeAdapter, makeTask } from "./helpers.ts";

type Layout = "new" | "legacy" | "migrated";

interface Repo {
  readonly root: string;
  readonly layout: Layout;
  readonly dataDir: string;
}

interface CliResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

interface HintRow {
  readonly id: string;
  /** A literal substring that anchors this hint site in src/. */
  readonly source: { readonly file: string; readonly marker: string };
  /** Run this row through the legacy alias marker, so every printed text names `lore`. */
  readonly underLore?: boolean;
  /** The trigger invokes a write command, which the legacy guard refuses before the hint. */
  readonly triggerIsWrite?: boolean;
  readonly prepare?: (repo: Repo) => void | Promise<void>;
  readonly trigger: (repo: Repo) => Promise<CliResult | { hint: string; code?: number }>;
  readonly pathPattern: RegExp;
  readonly extractHint: (result: CliResult | { hint: string; code?: number }) => string;
  readonly follow: (repo: Repo, path: string, hint: string) => void | Promise<void>;
  readonly effect?: (repo: Repo, path: string) => void | Promise<void>;
  readonly writeArgs?: readonly string[];
}

const roots: string[] = [];
afterEach(() => {
  setStartedName(false);
  activeRowLegacy = false;
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const JSON_OUTPUT: OutputContext = { mode: "json", color: false };
let activeRowLegacy = false;

function write(root: string, rel: string, text: string): void {
  const file = join(root, rel);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
}

function cli(root: string, args: readonly string[], legacy = activeRowLegacy): Promise<CliResult> {
  const out: string[] = [];
  const err: string[] = [];
  const argv = legacy ? ["node", "lore", LEGACY_ALIAS_MARKER, ...args] : ["node", "opum-context", ...args];
  const done = run(argv, {
    cwd: root,
    stdout: { write: (chunk: string) => void out.push(chunk) },
    stderr: { write: (chunk: string) => void err.push(chunk) },
    isTTY: false,
    env: {},
  });
  return Promise.resolve(done).then((code) => ({ code, stdout: out.join(""), stderr: err.join("") }));
}

/**
 * Put only `bins` on PATH for the duration of `body`, so the real PATH lookup sees exactly the
 * Tasks binaries a scenario names. `Bun.which` reads PATH explicitly in the lookup, so an in-process
 * override is enough.
 */
async function withPathBins<T>(bins: readonly string[], body: () => Promise<T> | T): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), "octx958-bin-"));
  roots.push(dir);
  for (const bin of bins) {
    const file = join(dir, bin);
    writeFileSync(file, "#!/bin/sh\nexit 0\n");
    chmodSync(file, 0o755);
    // Windows finds a program by extension, not by the execute bit; `Bun.which` resolves this one.
    if (process.platform === "win32") writeFileSync(`${file}.cmd`, "@exit /b 0\r\n");
  }
  const previous = process.env.PATH;
  process.env.PATH = dir;
  try {
    return await body();
  } finally {
    process.env.PATH = previous;
  }
}

/** Commands printed in backticks in a hint; the Context CLI ones are runnable in this test. */
function printedCommands(hint: string): string[] {
  return [...hint.matchAll(/`([^`]+)`/g)]
    .map((match) => match[1] ?? "")
    .filter((command) => /^(?:opum-context|lore)\s/.test(command));
}

/**
 * Follow every printed Context command literally. `jira init --yes` may also be printed (the
 * tracker row), but it configures a credential profile outside this hermetic test and is not run.
 */
async function followPrintedCommands(root: string, hint: string): Promise<void> {
  for (const command of printedCommands(hint)) {
    const [binary, ...args] = command.split(/\s+/);
    const result = await cli(root, args, binary === "lore");
    expect(result.code).toBe(0);
  }
}

function jsonHint(result: CliResult | { hint: string; code?: number }): string {
  if ("hint" in result && typeof result.hint === "string") return result.hint;
  const value = result as CliResult;
  try {
    const parsed = JSON.parse(value.stderr) as { message?: string; hint?: string };
    return `${parsed.message ?? ""}\n${parsed.hint ?? ""}`;
  } catch {
    return value.stderr + value.stdout;
  }
}

function loreHint(error: unknown): string {
  if (!(error instanceof LoreError)) throw error;
  return `${error.message}\n${error.hint ?? ""}`;
}

async function makeRepo(layout: Layout): Promise<Repo> {
  const root = mkdtempSync(join(tmpdir(), "octx958-hint-"));
  roots.push(root);
  mkdirSync(join(root, "docs/reference"), { recursive: true });
  write(
    root,
    "docs/reference/rules.md",
    "---\ntype: Reference\ntitle: Rules\nsummary: Rules for the fixture.\ntags: [evidence]\n---\n# Rules\n\nFollow these rules.\n",
  );
  if (layout === "legacy") {
    mkdirSync(join(root, ".lore"), { recursive: true });
  } else if (layout === "migrated") {
    mkdirSync(join(root, ".lore"), { recursive: true });
    write(root, ".lore/.keep", "legacy\n");
    const migrated = await cli(root, ["migrate", "--json"]);
    expect(migrated.code).toBe(0);
    expect(existsSync(join(root, ".opum/context"))).toBe(true);
    expect(existsSync(join(root, ".lore"))).toBe(false);
  }
  return { root, layout, dataDir: layout === "legacy" ? ".lore" : ".opum/context" };
}

const PROFILE = (name: string, extra = ""): string =>
  `schema_version = 1\nname = "${name}"\ndescription = "${name} profile"\nkind = "specialist"\npinned = ["reference/rules"]\n${extra}`;

const ROWS: readonly HintRow[] = [
  {
    id: "agent-profile-missing",
    source: { file: "src/core/agent-profile.ts", marker: "was not found" },
    underLore: true,
    trigger: (repo) => cli(repo.root, ["agent", "show", "ghost", "--json"]),
    pathPattern: /((?:\.opum\/context|\.lore)\/agents\/ghost\.toml)/,
    extractHint: jsonHint,
    follow: (repo, path) => write(repo.root, path, PROFILE("ghost")),
    effect: async (repo) => {
      const listed = await cli(repo.root, ["agent", "list", "--json"]);
      expect(listed.code).toBe(0);
      expect(listed.stdout).toContain("ghost");
    },
  },
  {
    id: "agent-profile-warning",
    source: { file: "src/core/agent-context.ts", marker: "this pack carries only" },
    trigger: async (repo) => {
      const result = await cli(repo.root, ["agent", "context", "ghost", "--task", "x", "--json"]);
      return { code: result.code, hint: result.stderr };
    },
    pathPattern: /((?:\.opum\/context|\.lore)\/agents\/ghost\.toml)/,
    extractHint: (result) => ("hint" in result ? result.hint : jsonHint(result)),
    follow: (repo, path) => write(repo.root, path, PROFILE("ghost")),
    effect: async (repo) => {
      const result = await cli(repo.root, ["agent", "context", "ghost", "--task", "x", "--json"]);
      expect(result.code).toBe(0);
      expect(result.stderr).not.toContain("was not found");
    },
  },
  {
    id: "agent-delegate-missing",
    source: { file: "src/core/agent-profile.ts", marker: "delegates to missing profile" },
    prepare: (repo) => {
      write(
        repo.root,
        `${repo.dataDir}/agents/lead.toml`,
        'schema_version = 1\nname = "lead"\ndescription = "lead"\nkind = "orchestrator"\npinned = ["reference/rules"]\ndelegates = ["missing"]\n',
      );
    },
    trigger: (repo) => cli(repo.root, ["agent", "list", "--json"]),
    pathPattern: /((?:\.opum\/context|\.lore)\/agents\/missing\.toml)/,
    extractHint: jsonHint,
    follow: (repo, path) => write(repo.root, path, PROFILE("missing")),
    effect: async (repo) => {
      const listed = await cli(repo.root, ["agent", "list", "--json"]);
      expect(listed.code).toBe(0);
      expect(listed.stdout).toContain("lead");
      expect(listed.stdout).toContain("missing");
    },
  },
  {
    id: "agent-profiles-dir",
    source: { file: "src/core/agent-profile.ts", marker: "must be a real directory" },
    prepare: (repo) => write(repo.root, `${repo.dataDir}/agents`, "not a directory\n"),
    trigger: (repo) => cli(repo.root, ["agent", "list", "--json"]),
    pathPattern: /((?:\.opum\/context|\.lore)\/agents)/,
    extractHint: jsonHint,
    follow: (repo, path) => {
      unlinkSync(join(repo.root, path));
      mkdirSync(join(repo.root, path), { recursive: true });
    },
    effect: async (repo) => {
      const listed = await cli(repo.root, ["agent", "list", "--json"]);
      expect(listed.code).toBe(0);
    },
  },
  {
    id: "explorer-artifact",
    source: { file: "src/commands/explorer.ts", marker: "write the derived artifact outside docs/" },
    trigger: (repo) => cli(repo.root, ["explorer", "--out", "docs/explorer.html", "--json"]),
    pathPattern: /((?:\.opum\/context|\.lore)\/explorer\/index\.html)/,
    extractHint: jsonHint,
    follow: async (repo, path) => {
      const fixture = parseExplorerSnapshot(
        JSON.parse(readFileSync(join(import.meta.dir, "fixtures/explorer/v1.json"), "utf8")),
      );
      const stdout = capture();
      const code = await runExplorer({
        root: repo.root,
        output: JSON_OUTPUT,
        args: ["--out", path],
        stdout,
        loadSnapshot: async () => fixture,
      });
      expect(code).toBe(0);
    },
    effect: (repo, path) => {
      const html = readFileSync(join(repo.root, path), "utf8");
      expect(html).toContain("Lore graph explorer");
    },
  },
  {
    id: "new-invalid-type",
    source: { file: "src/commands/new.ts", marker: "a type must start with a letter" },
    triggerIsWrite: true,
    trigger: (repo) => cli(repo.root, ["new", "Bad Type!", "Title", "--json"]),
    pathPattern: /((?:\.opum\/context|\.lore)\/profile\.toml)/,
    extractHint: jsonHint,
    follow: (repo, path) =>
      write(
        repo.root,
        path,
        '[profile]\nname = "p"\nokf_version = "0.2"\n[base.fields]\ntype = { required = true }\n[[types]]\nname = "Bad Type!"\n',
      ),
    effect: async (repo) => {
      const created = await cli(repo.root, ["new", "Bad Type!", "Declared type", "--json"]);
      expect(created.code).toBe(0);
      expect(existsSync(join(repo.root, JSON.parse(created.stdout).data.path))).toBe(true);
    },
  },
  {
    id: "new-strict-types",
    source: { file: "src/commands/new.ts", marker: "declare this type under [[types]]" },
    triggerIsWrite: true,
    prepare: (repo) =>
      write(
        repo.root,
        `${repo.dataDir}/profile.toml`,
        '[profile]\nname = "p"\nokf_version = "0.2"\nstrict_types = true\n[base.fields]\ntype = { required = true }\n[[types]]\nname = "Note"\n',
      ),
    trigger: (repo) => cli(repo.root, ["new", "Unknown", "Title", "--json"]),
    pathPattern: /((?:\.opum\/context|\.lore)\/profile\.toml)/,
    extractHint: jsonHint,
    follow: (repo, path) =>
      write(
        repo.root,
        path,
        '[profile]\nname = "p"\nokf_version = "0.2"\nstrict_types = true\n[base.fields]\ntype = { required = true }\n[[types]]\nname = "Note"\n[[types]]\nname = "Unknown"\n',
      ),
    effect: async (repo) => {
      const created = await cli(repo.root, ["new", "Unknown", "Declared type", "--json"]);
      expect(created.code).toBe(0);
      expect(existsSync(join(repo.root, JSON.parse(created.stdout).data.path))).toBe(true);
    },
    writeArgs: ["new", "Note", "After hint"],
  },
  {
    id: "new-template-escape",
    source: { file: "src/commands/new.ts", marker: "must not escape" },
    triggerIsWrite: true,
    trigger: (repo) => cli(repo.root, ["new", "adr", "Title", "--template", "../escape", "--json"]),
    pathPattern: /((?:\.opum\/context|\.lore)\/templates)/,
    extractHint: jsonHint,
    follow: (repo, path) => write(repo.root, `${path}/custom.md`, "\n# {{title}}\n\nCustom body.\n"),
    effect: async (repo, path) => {
      const created = await cli(repo.root, ["new", "adr", "Templated", "--template", "custom", "--json"]);
      expect(created.code).toBe(0);
      const body = readFileSync(join(repo.root, JSON.parse(created.stdout).data.path), "utf8");
      expect(body).toContain("Custom body.");
      if (!existsSync(join(repo.root, path))) throw new Error("hinted templates directory was not used");
    },
  },
  {
    id: "supersede-status",
    source: { file: "src/commands/supersede.ts", marker: "superseded_status = <one of" },
    triggerIsWrite: true,
    prepare: (repo) => {
      write(
        repo.root,
        `${repo.dataDir}/profile.toml`,
        '[profile]\nname = "p"\nokf_version = "0.2"\n[base.fields]\ntype = { required = true }\n[[types]]\nname = "Decision"\nfields = { status = { enum = ["draft", "approved"] } }\n',
      );
      write(repo.root, "docs/decision/old.md", "---\ntype: Decision\ntitle: Old\nstatus: draft\n---\n# Old\nbody\n");
      write(repo.root, "docs/decision/new.md", "---\ntype: Decision\ntitle: New\nstatus: draft\n---\n# New\nbody\n");
    },
    trigger: (repo) => cli(repo.root, ["supersede", "decision/old", "decision/new", "--json"]),
    pathPattern: /((?:\.opum\/context|\.lore)\/profile\.toml)/,
    extractHint: jsonHint,
    follow: (repo, path) => {
      const profile = readFileSync(join(repo.root, path), "utf8");
      write(repo.root, path, `${profile}superseded_status = "approved"\n`);
    },
    effect: async (repo) => {
      const superseded = await cli(repo.root, ["supersede", "decision/old", "decision/new", "--json"]);
      expect(superseded.code).toBe(0);
      expect(readFileSync(join(repo.root, "docs/decision/old.md"), "utf8")).toContain("superseded_by");
    },
  },
  {
    id: "profile-toml-path",
    source: { file: "src/core/profile.ts", marker: "is not valid TOML" },
    prepare: (repo) => write(repo.root, `${repo.dataDir}/profile.toml`, "this is = = not toml\n"),
    trigger: async (repo) => {
      try {
        loadProfile({ root: repo.root });
        return { hint: "" };
      } catch (error) {
        return { hint: loreHint(error) };
      }
    },
    pathPattern: /((?:\.opum\/context|\.lore)\/profile\.toml)/,
    extractHint: (result) => ("hint" in result ? result.hint : jsonHint(result)),
    follow: (repo, path) => write(repo.root, path, "# valid zero-config profile\n"),
    effect: (repo) => {
      expect(loadProfile({ root: repo.root }).name).toBe("story-convention");
    },
  },
  {
    id: "config-toml-path",
    source: { file: "src/config.ts", marker: "is not valid TOML" },
    prepare: (repo) => write(repo.root, `${repo.dataDir}/config.toml`, "this is = = not toml\n"),
    trigger: async (repo) => {
      try {
        loadConfig({ root: repo.root, env: {} });
        return { hint: "" };
      } catch (error) {
        return { hint: loreHint(error) };
      }
    },
    pathPattern: /((?:\.opum\/context|\.lore)\/config\.toml)/,
    extractHint: (result) => ("hint" in result ? result.hint : jsonHint(result)),
    follow: (repo, path) => write(repo.root, path, ""),
    effect: (repo) => {
      expect(() => loadConfig({ root: repo.root, env: {} })).not.toThrow();
    },
  },
  {
    id: "tracker-jira-config",
    source: { file: "src/adapters/tracker.ts", marker: "configure [tracker.jira] in" },
    trigger: async (repo) => {
      try {
        createTrackerAdapter(repo.root, { backend: "jira" });
        return { hint: "" };
      } catch (error) {
        return { hint: loreHint(error) };
      }
    },
    pathPattern: /((?:\.opum\/context|\.lore)\/config\.toml)/,
    extractHint: (result) => ("hint" in result ? result.hint : jsonHint(result)),
    follow: (repo, path) =>
      write(
        repo.root,
        path,
        '[tracker.jira]\nprofile = "work"\nproject = "JT"\nissue_type = "Task"\nstatus_flow = ["To Do", "Done"]\n',
      ),
    effect: (repo) => {
      expect(() => loadConfig({ root: repo.root, env: {} })).not.toThrow();
    },
  },
  {
    id: "jira-field-config",
    source: { file: "src/adapters/jira.ts", marker: "is required for the Jira tracker" },
    prepare: (repo) =>
      write(
        repo.root,
        `${repo.dataDir}/config.toml`,
        '[tracker]\nbackend = "jira"\n\n[tracker.jira]\nissue_type = "Task"\nstatus_flow = ["To Do", "Done"]\n',
      ),
    trigger: async (repo) => {
      try {
        createConfiguredTrackerAdapter(repo.root);
        return { hint: "" };
      } catch (error) {
        return { hint: loreHint(error) };
      }
    },
    pathPattern: /((?:\.opum\/context|\.lore)\/config\.toml)/,
    extractHint: (result) => ("hint" in result ? result.hint : jsonHint(result)),
    follow: (repo, path) => {
      const current = readFileSync(join(repo.root, path), "utf8");
      write(repo.root, path, `${current}project = "JT"\n`);
    },
    effect: (repo) => {
      expect(() => createConfiguredTrackerAdapter(repo.root)).not.toThrow();
    },
  },
  {
    id: "reconcile-config",
    source: { file: "src/core/reconcile.ts", marker: "reconcile.overrides" },
    prepare: (repo) => write(repo.root, `${repo.dataDir}/config.toml`, '[reconcile.overrides]\nBogus = "nope"\n'),
    trigger: async (repo) => {
      const adapter = {
        statusFlow: async () => ["To Do", "Done"],
        statusFlowHints: BACKLOG_STATUS_FLOW_HINTS,
      } as unknown as Parameters<typeof resolveReconcileConfig>[1];
      try {
        await resolveReconcileConfig(repo.root, adapter);
        return { hint: "" };
      } catch (error) {
        return { hint: loreHint(error) };
      }
    },
    pathPattern: /((?:\.opum\/context|\.lore)\/config\.toml)/,
    extractHint: (result) => ("hint" in result ? result.hint : jsonHint(result)),
    follow: (repo, path) => write(repo.root, path, ""),
    effect: async (repo) => {
      const adapter = {
        statusFlow: async () => ["To Do", "Done"],
        statusFlowHints: BACKLOG_STATUS_FLOW_HINTS,
      } as unknown as Parameters<typeof resolveReconcileConfig>[1];
      await expect(resolveReconcileConfig(repo.root, adapter)).resolves.toMatchObject({
        flow: ["To Do", "Done"],
      });
    },
  },
  {
    id: "cutover-state",
    source: { file: "src/cutover-state.ts", marker: "remove or repair" },
    prepare: (repo) => write(repo.root, `${repo.dataDir}/cutover/state.json`, "{ broken"),
    trigger: (repo) => cli(repo.root, ["backlog", "adopt", "apply", "--json"]),
    pathPattern: /((?:\.opum\/context|\.lore)\/cutover\/state\.json)/,
    extractHint: jsonHint,
    follow: (repo, path) => unlinkSync(join(repo.root, path)),
    effect: async (repo, path) => {
      expect(existsSync(join(repo.root, path))).toBe(false);
      const result = await cli(repo.root, ["backlog", "adopt", "apply", "--json"]);
      expect(result.stderr).not.toContain("cutover record is malformed");
    },
  },
];

async function runRow(row: HintRow, layout: Layout): Promise<void> {
  const previousLegacy = activeRowLegacy;
  activeRowLegacy = row.underLore === true;
  try {
    const repo = await makeRepo(layout);
    await row.prepare?.(repo);
    const result = await row.trigger(repo);
    if (layout === "legacy" && row.triggerIsWrite === true) {
      const text = "hint" in result ? result.hint : result.stderr + result.stdout;
      expect(text).toMatch(/migrate/);
      expect((await cli(repo.root, ["types", "--json"])).code).toBe(0);
      const writeResult = await cli(repo.root, [...(row.writeArgs ?? ["new", "adr", "After hint"]), "--json"]);
      expect(writeResult.code).toBe(6);
      expect(writeResult.stderr).toMatch(/migrate/);
      return;
    }
    const hint = row.extractHint(result);
    const match = row.pathPattern.exec(hint);
    expect(match).not.toBeNull();
    const path = match?.[1] ?? "";
    if (layout === "legacy") {
      expect(path.startsWith(".lore/") || hint.includes("migrate")).toBe(true);
    } else {
      expect(path.startsWith(".opum/context/")).toBe(true);
      expect(hint).not.toContain(".lore/");
    }
    await row.follow(repo, path, hint);
    await followPrintedCommands(repo.root, hint);
    if (layout === "legacy") {
      expect((await cli(repo.root, ["types", "--json"])).code).toBe(0);
      await row.effect?.(repo, path);
      const writeResult = await cli(repo.root, [...(row.writeArgs ?? ["new", "adr", "After hint"]), "--json"]);
      expect(writeResult.code).toBe(6);
      expect(writeResult.stderr).toMatch(/migrate/);
      // The refusal prints the migrate command; follow it literally and prove the repository is
      // writable afterwards rather than leaving the printed command untested.
      await followPrintedCommands(repo.root, writeResult.stderr);
      const migratedWrite = await cli(repo.root, [...(row.writeArgs ?? ["new", "adr", "After hint"]), "--json"]);
      expect(migratedWrite.code).toBe(0);
      return;
    }
    await row.effect?.(repo, path);
    const writeResult = await cli(repo.root, [...(row.writeArgs ?? ["new", "adr", "After hint"]), "--json"]);
    expect(writeResult.code).toBe(0);
    const data = JSON.parse(writeResult.stdout) as { data: { path: string } };
    expect(existsSync(join(repo.root, data.data.path))).toBe(true);
  } finally {
    activeRowLegacy = previousLegacy;
  }
}

describe("OCTX-958 hints follow literally in new, legacy, and migrated repositories", () => {
  for (const row of ROWS) {
    test(`${row.id}: new, legacy, migrated`, async () => {
      for (const layout of ["new", "legacy", "migrated"] as const) {
        await runRow(row, layout);
      }
    });
  }
});

/**
 * The source scan works the other way round: it finds EVERY string literal or template in src/
 * that still holds a legacy directory (`.lore/`, `.quest/`) or a legacy command spelling
 * (`lore <command>`, `quest <command>`), and compares the exact multiset with this allow-list.
 * Comments are not AST string nodes, so they do not count. An unlisted string fails, and an
 * allow-listed string that no longer appears fails too. Each entry names why its strings remain.
 */
/** The command list is shared with the print-time rename ({@link PRINTED_COMMAND_VERBS}). */
const SCAN_VERBS = PRINTED_COMMAND_VERBS;
const LEGACY_PRINTED = new RegExp(
  `\\.lore\\/|\\.quest\\/|\\b(?:lore|quest)\\s+(?:(?:${SCAN_VERBS.join("|")})\\b|\\$\\{)`,
);

/**
 * A command written with a fixed name: under the `lore` alias a person reads the wrong one unless
 * the text passes through `inStartedName`, so a literal that is an argument of that call is skipped.
 */
const FIXED_PRINTED = new RegExp(
  `\\bopum-(?:context|tasks)\\s+(?:(?:${[...SCAN_VERBS, "jira", "tracker", "version"].join("|")})\\b|\\$\\{|<|--[a-z])`,
);

function stringsIn(file: string, pattern: RegExp, skipRendered: boolean): string[] {
  const text = readFileSync(join(import.meta.dir, "..", file), "utf8");
  const sourceFile = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const found: string[] = [];
  const check = (value: string): void => {
    if (pattern.test(value)) found.push(value);
  };
  const visit = (node: ts.Node): void => {
    if (
      skipRendered &&
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === "inStartedName"
    ) {
      return;
    }
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      check(node.text);
      return;
    }
    if (ts.isTemplateExpression(node)) {
      let value = node.head.text;
      for (const span of node.templateSpans) value += `\${}${span.literal.text}`;
      check(value);
      for (const span of node.templateSpans) visit(span.expression);
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return found;
}

interface AllowEntry {
  readonly file: string;
  readonly reason: string;
  readonly hashes: readonly string[];
}

// src/core/log.ts has no matching string today; an entry is added only when one appears, and the
// scan catches that addition.
const ALLOWED_LEGACY_STRINGS: readonly AllowEntry[] = [
  {
    file: "src/adapters/quest-data-directory.ts",
    reason: "legacy detection",
    hashes: ["e1c9dcb4d6c98ea1"],
  },
  {
    file: "src/adapters/quest.ts",
    reason: "legacy detection and fixed legacy-relative cache path",
    hashes: [
      "00fc0c8f31d7823e",
      "9cf746d844b86be2",
      "2cd139565c9cc080",
      "49f1d3242039128c",
      "8b11c041106b2879",
      "47f8afbed44c736a",
      "e5153612f601c5a1",
      "413d34b2c4fd4177",
      // The write refusal names the legacy and new tracker folders it found; no command in it.
      "a8ef3ea92ebcf875",
      "6a03c9a7a326db91",
    ],
  },
  {
    file: "src/backlog-archive.ts",
    reason: "generated file with a fixed name (archive/cutover paths and archive .gitignore)",
    hashes: ["31f8fb2bb882ab75", "60d26c6c612a62ff", "21f7468efb12d58a"],
  },
  {
    file: "src/commands/agents.ts",
    reason: "printed bridge heading (not a command hint)",
    hashes: ["3a39529608b6f9c9", "7c22c4643df71fac"],
  },
  {
    file: "src/commands/backlog.ts",
    reason: "fixed legacy-relative path (adoptions ledger)",
    hashes: ["d80dd1955c8b1161"],
  },
  {
    file: "src/commands/explorer.ts",
    reason: "generated file with a fixed name (explorer artifact default path)",
    hashes: ["4181b8a5631316ad"],
  },
  {
    file: "src/commands/init.ts",
    reason: "legacy detection and fixed legacy-relative paths",
    hashes: ["31f8fb2bb882ab75", "31f8fb2bb882ab75", "08398e694cde35f3", "4f1019304c39b760", "f895a4d7cc63070d"],
  },
  {
    file: "src/commands/link.ts",
    reason: "generated commit messages (fixed text)",
    hashes: ["5a10ae217cb1d894", "a2cb67ab0b829257"],
  },
  {
    file: "src/commands/new.ts",
    reason: "fixed legacy-relative path (templates)",
    hashes: ["bbc4b4d24475e76c"],
  },
  {
    file: "src/commands/rename.ts",
    reason: "generated commit message (fixed text)",
    hashes: ["ce4a8935c62c9453"],
  },
  {
    file: "src/config.ts",
    reason: "fixed legacy-relative path (config)",
    hashes: ["bdba881a647dbbed"],
  },
  {
    file: "src/core/agent-profile.ts",
    reason: "fixed legacy-relative path (agent profiles)",
    hashes: ["3f6e4101226d373f"],
  },
  {
    file: "src/core/check.ts",
    reason:
      "stored check finding messages (kept fixed in JSON, rendered in the started name when printed) and the unattributable message's running-program name",
    hashes: [
      "45e98264b9ec1b71",
      "d8bab81b98e74a20",
      "f9228acdce83e8fd",
      "d829217ae1b100d2",
      "1da32370eb68b8e0",
      "afeeabc4020cca3e",
    ],
  },
  {
    file: "src/core/cross-ref.ts",
    reason: "fixed legacy-relative paths (profile files)",
    hashes: ["822e3be4905779d8", "cf983bd0bc7e7e39"],
  },
  {
    file: "src/core/data-directory.ts",
    reason: "legacy detection",
    hashes: ["031d8da2681694a6", "fcb9175262dd055e", "99a29e867bad976e"],
  },
  {
    file: "src/core/instructions.ts",
    reason: "fixed legacy-relative paths in printed guide text (guidance slice)",
    hashes: ["c2f0083d67b183d1", "e225b68c6cc53dab", "90ce5df1016cf420", "49ea1305739d909a", "f061ace323b42b6b"],
  },
  {
    file: "src/core/consumer-scaffold.ts",
    reason: "old scaffold header, matched so a file 0.15.1 wrote counts as unchanged",
    hashes: ["673bfb9b6e6bc3f7"],
  },
  {
    file: "src/core/ladybug-lifecycle.ts",
    reason: "legacy detection and fixed legacy-relative cache path",
    hashes: ["f8f0f49c735d24ac", "f8f0f49c735d24ac", "ca8be2d97040de88", "0968403fd87a25b2"],
  },
  {
    file: "src/core/ladybug-source.ts",
    reason: "fixed legacy-relative cache path",
    hashes: ["d640f23afbf766d7"],
  },
  {
    file: "src/core/manifest.ts",
    reason: "manifest/help command examples (help slice)",
    hashes: ["a8d112d37dc00584", "2dba24e046b9f42b", "2576a89ee5d24afb"],
  },
  {
    file: "src/core/migrate.ts",
    reason: "legacy detection (old generated markers kept beside the new ones)",
    hashes: ["62da91a98ad7bf59", "a733de63089e24fb"],
  },
  {
    file: "src/core/profile.ts",
    reason: "fixed legacy-relative paths and legacy template anchor detection",
    hashes: ["822e3be4905779d8", "cf983bd0bc7e7e39", "1a33ebfcded38bc4"],
  },
  {
    file: "src/core/scaffold.ts",
    reason: "generated scaffold templates that say lore as the product name; also fixed paths",
    hashes: [
      "525f6e43e7ca6aac",
      "3fc9a725ff1c774d",
      "bbc4b4d24475e76c",
      "f8f0f49c735d24ac",
      "87e1b96295387c89",
      "18e6f3cd3894ee6e",
    ],
  },
  {
    file: "src/core/schema.ts",
    reason:
      "recorded output-golden.json hint, printed message naming the historical supersede command, and fixed legacy-relative schema path",
    hashes: ["824e3d12cac62da4", "e8a7de4843b77823", "3fc9a725ff1c774d"],
  },
  {
    file: "src/core/snapshot-store.ts",
    reason: "fixed legacy-relative cache path",
    hashes: ["0302a6bf19655c02"],
  },
  {
    file: "src/core/workspace-retrieval.ts",
    reason: "fixed legacy-relative cache path",
    hashes: ["776f37f91a9916e3"],
  },
  {
    file: "src/cutover-state.ts",
    reason: "fixed legacy-relative path (cutover state)",
    hashes: ["60d26c6c612a62ff"],
  },
  {
    file: "src/tracker-cutover.ts",
    reason: "fixed legacy-relative path (cutover state)",
    hashes: ["ac180334143848c0", "ac180334143848c0"],
  },
  {
    file: "src/tracker-migration.ts",
    reason: "fixed legacy-relative paths (migration records)",
    hashes: ["31b678f46fdd8c5b", "ec22bcd9aecedef1"],
  },
];

function discoverStrings(pattern: RegExp, skipRendered: boolean): { readonly file: string; readonly text: string }[] {
  // `Bun.Glob` yields the platform's separator; the allow-lists are written with `/`.
  const files = [...new Bun.Glob("src/**/*.ts").scanSync({ cwd: join(import.meta.dir, "..") })]
    .map((file) => file.replaceAll("\\", "/"))
    .sort();
  return files.flatMap((file) => stringsIn(file, pattern, skipRendered).map((text) => ({ file, text })));
}

function digest(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 16);
}

/** Compare the strings found in src/ with an allow-list, as an exact multiset, both ways. */
function expectAllowListed(
  found: readonly { readonly file: string; readonly text: string }[],
  list: readonly AllowEntry[],
): void {
  const textsByKey = new Map<string, string>();
  const actual: string[] = [];
  for (const { file, text } of found) {
    const key = `${file}\0${digest(text)}`;
    textsByKey.set(key, text);
    actual.push(key);
  }
  const allowed = list.flatMap((entry) => entry.hashes.map((hash) => `${entry.file}\0${hash}`));
  const remaining = new Map<string, number>();
  for (const key of allowed) remaining.set(key, (remaining.get(key) ?? 0) + 1);
  const unexpected: string[] = [];
  for (const key of actual) {
    const count = remaining.get(key) ?? 0;
    if (count > 0) remaining.set(key, count - 1);
    else unexpected.push(key);
  }
  const stale: string[] = [];
  for (const [key, count] of remaining) {
    for (let index = 0; index < count; index += 1) stale.push(key);
  }
  const describeActual = (key: string): string => {
    const separator = key.indexOf("\0");
    return `${key.slice(0, separator)} ${key.slice(separator + 1)}: ${JSON.stringify((textsByKey.get(key) ?? "").slice(0, 200))}`;
  };
  expect(unexpected.map(describeActual)).toEqual([]);
  expect(
    stale.map((key) => {
      const separator = key.indexOf("\0");
      return `${key.slice(0, separator)}: allow-listed string ${key.slice(separator + 1)} no longer matches`;
    }),
  ).toEqual([]);
  expect(list.every((entry) => entry.reason.trim() !== "")).toBe(true);
}

test("every legacy directory or command string in the source is allow-listed with a reason", () => {
  expectAllowListed(discoverStrings(LEGACY_PRINTED, false), ALLOWED_LEGACY_STRINGS);
});

// Each entry says who reads the fixed name. Anything a person reads is passed through `inStartedName`.
const ALLOWED_FIXED_COMMANDS: readonly AllowEntry[] = [
  {
    file: "src/core/agent-bridge.ts",
    reason: "generated files (Claude skill and CLAUDE.md nudge), read by whoever opens them, whoever generated them",
    hashes: [
      "cd25153b3dafd79b",
      "b95b5f8503aff998",
      "45e94c291b290357",
      "cee8f11cf5b81d3a",
      "649fd9f94ca3fb7f",
      "25613b96a0d46a4c",
      "ad8bcd054916792d",
      "2023ae842e8ec454",
      "3a6953ffce33a3ea",
    ],
  },
  {
    file: "src/core/agent-context.ts",
    reason:
      "context pack text, read by the agent given the pack, so its digest never depends on the started name; " +
      "the stderr copy of the missing-profile warning passes the started command",
    hashes: ["0b4b83e6115fb9ca", "0ff99c06364b2a0b"],
  },
  {
    file: "src/core/agent-plugins.ts",
    reason: "JSON data (updateDetail), read by programs; plain and pretty rename it where printed",
    hashes: ["08d92c82ba045de1", "45734d7762c1b5d7", "60e9386371ee8a5b"],
  },
  {
    file: "src/core/antigravity-bridge.ts",
    reason: "generated file (GEMINI.md context), read by whoever opens it, whoever generated it",
    hashes: ["ff5d41dc8fc04094"],
  },
  {
    file: "src/core/command-name.ts",
    reason:
      "stored task-read advice (explorer HTML and digest, search index, JSON), fixed whoever wrote it; " +
      "inTasksName names the command in use on the printed copy",
    hashes: ["d9487e881b7ce51d"],
  },
  {
    file: "src/core/codex-bridge.ts",
    reason: "generated files (Codex skill and AGENTS.md nudge), read by whoever opens them, whoever generated them",
    hashes: ["3045509844fcec9e", "6240e6102690d820", "3781ff128c75594a"],
  },
  {
    file: "src/core/explorer.ts",
    reason: "generated file (the explorer HTML), read by whoever opens it, whoever generated it",
    hashes: ["f4e7b8b989c15352"],
  },
  {
    file: "src/core/instructions.ts",
    reason: "printed guide text; the instructions printer renders every title and body through inStartedName",
    hashes: [
      "30ad909d444e23db",
      "8482092081d9ad28",
      "992818661ed7b70c",
      "197340f581ecef98",
      "276ca69c33a0be11",
      "48738e09f5f5c8c8",
      "e4e6b796314e7db3",
      "c2f0083d67b183d1",
      "d72fabdaf2e82acf",
      "e225b68c6cc53dab",
      "aa15135ab2dd6a22",
      "90ce5df1016cf420",
      "49ea1305739d909a",
      "855eaf5340569770",
      "f061ace323b42b6b",
      "d65b3d9f8869c26c",
    ],
  },
  {
    file: "src/commands/help.ts",
    reason: "help text a person reads; the enclosing inStartedName call of the finished text renames it",
    hashes: ["53e4903ca03517af", "b505be2b31e894c6", "384209b4392b7b4b"],
  },
  {
    file: "src/core/hermes-bridge.ts",
    reason: "generated file (.hermes.md context), read by whoever opens it, whoever generated it",
    hashes: ["3805b15376dfae83"],
  },
  {
    file: "src/core/manifest.ts",
    reason: "command summaries and examples a person reads; renderCommandText renames them on the way out",
    hashes: [
      "411320dd24cc6158",
      "686f10e2466049e7",
      "d8181470656ef329",
      "ff249bf0cb2627d1",
      "11a86a9acc5bd0cd",
      "a1e6ae0f1829942e",
      "b2919806ddc530ea",
      "be40d4dcc5ed1849",
      "374b22147acbbd4f",
      "07a308a35038d01d",
      "ca1f65e0b737d70e",
      "a9e9a8e7d103cfa3",
      "10c74a61cfe2fb72",
      "b6323fba3a15112d",
      "c1d875983a3e8674",
      "2111531576804671",
      "8548d1ff5688aa43",
      "59243d1f863c41ee",
      "83a38c71550c4090",
      "42b4fa35b057d1d6",
      "c29c1c8fe5a2f016",
      "4dd76496b0262816",
      "68f53301c51c25f2",
      "93540cc56f1dd113",
      "6b04a241178a0ff4",
      "766011e8d146b2d3",
      "6b5f17a5ee6fcc88",
      "0a8f63213279b347",
      "7530f62b201b571d",
      "18ce948afce3f213",
      "f068cab21569a00d",
      "c34d417c7254c51d",
      "c18e739a2bc0cd27",
      "8b2332226a83c3ab",
      "26ebd10b95dc6e30",
      "c9ee52d1c0877c4d",
      "cd25153b3dafd79b",
      "8fdd15e5bf9d7aa2",
      "e402b207cdce0daa",
      "dd4694b0e4df5c03",
      "9883d8a18c4f5914",
      "f1e970893b874dec",
      "2092e2a17976f7f1",
      "a4d3500989fcb7fe",
      "7ec473a4d7b27a87",
      "b891dc1d3b09c585",
      "07c9f4d4f3bef901",
      "7803e3a4c28d4477",
      "0c4bf0979b8e4b0b",
      "9210ef3d32454888",
      "cbc4fe678336d086",
      "a1fd86a2ed271d18",
      "76821c2c9873f9a9",
      "36b3d4e4bd4d121b",
      "2ec0182a3b3a183e",
      "f14407eca5533d26",
      "11ea5a7491708578",
      "a457ebe84bb666fd",
      "733b06513b823cf3",
      "76ee36bd7588b7be",
      "570662e342cff410",
      "8e1ed5bcae70edc9",
      "e6b79fbb096c3135",
      "1fb0142876059d0a",
      "0b4b83e6115fb9ca",
      "1eb7338d26909a18",
      "278813aca7b85fed",
      "8563a8145c2117a4",
      "8bf4e5d4c21d10dd",
      "bdf2967be275074e",
      "6a7d2743e377aac0",
      "c1dd047dbcbd05f8",
      "99feba5c7393350a",
      "d6ff2a576c8cbe00",
      "ce065f7c06cd1d9c",
      "acfb92386734bee9",
      "566b9b1dba8a24e8",
      "79b27cb3c7a562ab",
      "79b27cb3c7a562ab",
      "da726d037c254983",
    ],
  },
  {
    file: "src/core/migrate.ts",
    reason: "generated marker prefix recognised when migrating a leftover skill (fixed text)",
    hashes: ["0c1ebe38f26184ac"],
  },
  {
    file: "src/core/scaffold.ts",
    reason:
      "generated files (root index, config.toml, profile.toml), read by whoever opens them, whoever generated them",
    hashes: ["c8a9d759fad4bbd9", "15132ae33ffe9949", "d2382197f0d95eb5", "525f6e43e7ca6aac"],
  },
  {
    file: "src/core/template.ts",
    reason: "generated file text (Constitution and Constants bodies)",
    hashes: ["9d11e7ed22c66918", "4baf1885d5f97a20"],
  },
];

test("every fixed command name not passed through inStartedName is allow-listed with its reader", () => {
  expectAllowListed(discoverStrings(FIXED_PRINTED, true), ALLOWED_FIXED_COMMANDS);
});

describe("OCTX-958 the found Tasks name is used, never a fixed one", () => {
  test("the not-initialized hint names whichever Tasks binary was found", async () => {
    const root = mkdtempSync(join(tmpdir(), "octx958-tasks-name-"));
    roots.push(root);
    const errorFor = async (present: readonly string[]): Promise<string> => {
      const adapter = createQuestAdapter(root, {
        which: (name) => (present.includes(name) ? `/bin/${name}` : null),
        spawn: async () => {
          throw new Error("spawn reached");
        },
      });
      const error = await adapter.probe().catch((cause: unknown) => cause);
      expect(error).toBeInstanceOf(LoreError);
      return (error as LoreError).hint ?? "";
    };
    expect(await errorFor(["opum-tasks"])).toBe("run `opum-tasks init`");
    expect(await errorFor(["quest"])).toBe("run `quest init`");
    setStartedName(true);
    expect(tasksName(null)).toBe("quest");
    expect(tasksName("opum-tasks")).toBe("opum-tasks");
    setStartedName(false);
    expect(tasksName(null)).toBe("opum-tasks");
    expect(tasksName("quest")).toBe("quest");
  });

  test("tasksName prefers the found binary, else the lookup, else the started name", async () => {
    await withPathBins([], () => {
      setStartedName(false);
      expect(tasksName()).toBe("opum-tasks");
      setStartedName(true);
      expect(tasksName()).toBe("quest");
    });
    await withPathBins(["quest"], () => {
      setStartedName(false);
      expect(tasksName()).toBe("quest");
      setStartedName(true);
      expect(tasksName()).toBe("quest");
    });
    await withPathBins(["opum-tasks"], () => {
      setStartedName(false);
      expect(tasksName()).toBe("opum-tasks");
      setStartedName(true);
      expect(tasksName()).toBe("opum-tasks");
    });
    // With both commands present the module name wins under either started name.
    await withPathBins(["opum-tasks", "quest"], () => {
      setStartedName(false);
      expect(tasksName()).toBe("opum-tasks");
      setStartedName(true);
      expect(tasksName()).toBe("opum-tasks");
    });
  });

  test("with neither Tasks command installed, init names one command in the git prompt and the readiness stop", async () => {
    for (const legacy of [false, true]) {
      const root = mkdtempSync(join(tmpdir(), "octx958-init-neither-"));
      roots.push(root);
      setStartedName(legacy);
      await withPathBins([], async () => {
        const questions: string[] = [];
        const prompter: InitPrompter = {
          confirm: async (question) => {
            questions.push(question);
            return true;
          },
          choose: async (_question, _choices, defaultValue) => defaultValue,
          ask: async (_question, defaultValue) => defaultValue,
          multiselect: async () => [],
          close: () => {},
        };
        let error: unknown;
        try {
          await runInit({
            root,
            git: { isRepository: () => false, initialize: () => {} },
            output: JSON_OUTPUT,
            stdout: capture(),
            stderr: capture(),
            clock: () => new Date("2026-06-25T12:00:00Z"),
            stdinIsTTY: true,
            stderrIsTTY: true,
            prompter,
          });
        } catch (cause) {
          error = cause;
        }
        expect(error).toBeInstanceOf(LoreError);
        const stop = `${(error as LoreError).message}\n${(error as LoreError).hint ?? ""}`;
        const prompt = questions.find((entry) => entry.includes("git repository")) ?? "";
        expect(prompt).toContain("`opum-tasks init`");
        expect(stop).toContain("`opum-tasks init`");
        expect(`${prompt}\n${stop}`).not.toContain("quest init");
      });
    }
  });

  test("agents prints the started name to a person and keeps the fixed name in JSON", async () => {
    const repo = await makeRepo("new");
    const port: AgentPluginPort = {
      list: () => ({
        kind: "listed",
        plugins: [{ id: "opum-context@opum", enabled: true, version: "1.0.0", scope: "user" }],
      }),
      update: async () => {
        throw new Error("a bare --force runs no update");
      },
    };
    const agents = async (mode: OutputContext["mode"], legacy: boolean): Promise<string> => {
      setStartedName(legacy);
      const stdout = capture();
      await runAgents({
        root: repo.root,
        output: { mode, color: false },
        args: ["--force"],
        stdout,
        agentPlugins: port,
      });
      return stdout.text();
    };
    await agents("json", false); // writes the bridge once, so the compared runs see one repository state

    const json = await agents("json", false);
    expect(await agents("json", true)).toBe(json);
    expect(json).toContain("`opum-context agents --target claude --force`");

    for (const mode of ["plain", "pretty"] as const) {
      expect(await agents(mode, false)).toContain("`opum-context agents --target claude --force` updates this one");
      const legacy = await agents(mode, true);
      expect(legacy).toContain("`lore agents --target claude --force` updates this one");
      expect(legacy).not.toContain("`opum-context agents");
    }
  });

  const startedRows = [
    {
      legacy: false,
      context: "opum-context",
      package: "@opum-ai/context",
      bin: "quest",
      tasksPackage: "@opum-ai/quest",
    },
    {
      legacy: true,
      context: "lore",
      package: "@opum-ai/lore",
      bin: "opum-tasks",
      tasksPackage: "@opum-ai/tasks",
    },
  ] as const;

  test("the migration divergence hint names the found Tasks binary under either started name", async () => {
    for (const row of startedRows) {
      setStartedName(row.legacy);
      await withPathBins([row.bin], async () => {
        const store: PendingMigrationStore = {
          read: () => undefined,
          write: () => {},
          clear: () => {},
          readApplied: () => "digest-a",
          writeApplied: () => {},
        };
        const migration: QuestBacklogMigration = {
          status: async () => ({
            schemaVersion: 1,
            kind: "migration.backlog.receipt",
            digest: "digest-a",
            sourceFingerprint: "fp",
            mappings: [],
            survivors: [],
            taskFingerprints: {},
            state: "applied",
          }),
          preview: async () => ({
            requiresApproval: true,
            digest: "digest-b",
            sourceFingerprint: "fp",
            mappings: [],
          }),
          apply: async () => {
            throw new Error("apply reached");
          },
          rollback: async () => {
            throw new Error("rollback reached");
          },
        };
        let error: unknown;
        try {
          await migrateBacklogTasksToQuest(migration, "/repo", store);
        } catch (cause) {
          error = cause;
        }
        expect(error).toBeInstanceOf(LoreError);
        const hint = (error as LoreError).hint ?? "";
        expect(hint).toContain(`Quest (\`${row.bin} migration backlog rollback --digest digest-a`);
        expect(hint).not.toContain(row.bin === "quest" ? "`opum-tasks migration" : "`quest migration");
      });
    }
  });

  test("the legacy-Backlog hint names the found Tasks binary and the started Context name", async () => {
    for (const row of startedRows) {
      const root = mkdtempSync(join(tmpdir(), "octx958-legacy-backlog-"));
      roots.push(root);
      write(root, "backlog/config.yml", "statuses:\n  - To Do\n  - Done\n");
      setStartedName(row.legacy);
      await withPathBins([row.bin], () => {
        let error: unknown;
        try {
          createConfiguredTrackerAdapter(root);
        } catch (cause) {
          error = cause;
        }
        expect(error).toBeInstanceOf(LoreError);
        const hint = (error as LoreError).hint ?? "";
        expect(hint).toContain(
          `run \`${row.bin} init\`, then \`${row.context} init --tracker quest --migrate-backlog\``,
        );
        expect(hint).toContain(`pin Backlog with \`${row.context} init --tracker backlog\``);
        expect(hint).not.toContain(row.bin === "quest" ? "`opum-tasks init`" : "`quest init`");
      });
    }
  });

  test("init's missing-git hint names the found Tasks binary and the started Context name", async () => {
    for (const row of startedRows) {
      const root = mkdtempSync(join(tmpdir(), "octx958-init-nogit-"));
      roots.push(root);
      setStartedName(row.legacy);
      await withPathBins([row.bin], async () => {
        let error: unknown;
        try {
          await runInit({
            root,
            git: { isRepository: () => false, initialize: () => {} },
            output: JSON_OUTPUT,
            stdout: capture(),
            stderr: capture(),
            clock: () => new Date("2026-06-25T12:00:00Z"),
          });
        } catch (cause) {
          error = cause;
        }
        expect(error).toBeInstanceOf(LoreError);
        const hint = (error as LoreError).hint ?? "";
        expect(hint).toContain(`\`${row.context} sync\` and \`${row.bin} init\` both require git`);
        expect(hint).toContain(`\`${row.context} check\``);
        expect(hint).not.toContain(row.bin === "quest" ? "`opum-tasks init`" : "`quest init`");
      });
    }
  });

  test("the init wizard's git prompt names the found Tasks binary and the started Context name", async () => {
    for (const row of startedRows) {
      const root = mkdtempSync(join(tmpdir(), "octx958-init-prompt-"));
      roots.push(root);
      setStartedName(row.legacy);
      await withPathBins([row.bin], async () => {
        const questions: string[] = [];
        const prompter: InitPrompter = {
          confirm: async (question) => {
            questions.push(question);
            return false;
          },
          choose: async (_question, _choices, defaultValue) => defaultValue,
          ask: async (_question, defaultValue) => defaultValue,
          multiselect: async () => [],
          close: () => {},
        };
        let error: unknown;
        try {
          await runInit({
            root,
            git: { isRepository: () => false, initialize: () => {} },
            output: JSON_OUTPUT,
            stdout: capture(),
            stderr: capture(),
            clock: () => new Date("2026-06-25T12:00:00Z"),
            stdinIsTTY: true,
            stderrIsTTY: true,
            prompter,
          });
        } catch (cause) {
          error = cause;
        }
        expect(error).toBeInstanceOf(LoreError);
        const question = questions.find((entry) => entry.includes("git repository")) ?? "";
        expect(question).toContain(`\`${row.context} sync\` and \`${row.bin} init\` both require`);
        expect(question).not.toContain(row.bin === "quest" ? "`opum-tasks init`" : "`quest init`");
        expect((error as LoreError).hint ?? "").toContain(
          `\`${row.context} sync\` and \`${row.bin} init\` both require git`,
        );
      });
    }
  });

  test("the status-flow shape drift hint names the found Tasks binary under either started name", async () => {
    const manifest = {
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
    for (const row of startedRows) {
      const root = mkdtempSync(join(tmpdir(), "octx958-status-flow-"));
      roots.push(root);
      setStartedName(row.legacy);
      await withPathBins([row.bin], async () => {
        const spawn = async (readonlyArgs: readonly string[]) => {
          const args = [...readonlyArgs];
          if (args[0] === "--version") return { exitCode: 0, stdout: `${VERSION}\n`, stderr: "" };
          if (args.join(" ") === "manifest --json")
            return {
              exitCode: 0,
              stdout: JSON.stringify({ schemaVersion: 1, kind: "manifest.registry", data: manifest }),
              stderr: "",
            };
          if (args.join(" ") === "task status-flow --json")
            return {
              exitCode: 0,
              stdout: JSON.stringify({
                schemaVersion: 1,
                kind: "task.status-flow",
                data: { statuses: ["To Do", "In Progress", "Done"], terminalStatuses: ["Done", "Closed"] },
              }),
              stderr: "",
            };
          throw new Error(`unexpected Quest call: ${args.join(" ")}`);
        };
        const adapter = createQuestAdapter(root, { spawn, workspaceInitialized: () => true });
        const error = await adapter.probe().catch((cause: unknown) => cause);
        expect(error).toBeInstanceOf(LoreError);
        const hint = (error as LoreError).hint ?? "";
        expect(hint).toContain(
          `update ${row.package} to a version qualified against this ${row.bin}'s status-flow shape, or install a version of ${row.tasksPackage} this ${row.context} is qualified against`,
        );
      });
    }
  });

  test("user input echoed in a usage error is never renamed", async () => {
    const repo = await makeRepo("new");
    const agents = await cli(repo.root, ["agents", "opum-context"], true);
    expect(agents.code).toBe(2);
    expect(agents.stderr).toContain('`lore agents` takes no arguments, got "opum-context"');
    const init = await cli(repo.root, ["init", "opum-context"], true);
    expect(init.code).toBe(2);
    expect(init.stderr).toContain('`lore init` takes no arguments, got "opum-context"');
  });

  test("agent context --json and --out give the same bytes under both started names", async () => {
    const repo = await makeRepo("new");
    const jsonModern = await cli(repo.root, ["agent", "context", "ghost", "--task", "rules", "--json"]);
    expect(jsonModern.code).toBe(0);
    const jsonLegacy = await cli(repo.root, ["agent", "context", "ghost", "--task", "rules", "--json"], true);
    expect(jsonLegacy.code).toBe(0);
    expect(jsonLegacy.stdout).toBe(jsonModern.stdout);
    // The data is fixed; the warning a person reads on stderr names the command they started.
    expect(jsonModern.stderr).toContain("`opum-context agent list`");
    expect(jsonLegacy.stderr).toContain("`lore agent list`");
    expect(jsonLegacy.stderr).not.toContain("`opum-context agent list`");

    // A profile name the user typed is never renamed, even when it spells the command.
    const typed = await cli(repo.root, ["agent", "context", "opum-context", "--task", "rules", "--json"], true);
    expect(typed.stderr).toContain('agent profile "opum-context" was not found');

    const outModern = await cli(repo.root, [
      "agent",
      "context",
      "ghost",
      "--task",
      "rules",
      "--out",
      "out-modern.md",
      "--json",
    ]);
    const outLegacy = await cli(
      repo.root,
      ["agent", "context", "ghost", "--task", "rules", "--out", "out-legacy.md", "--json"],
      true,
    );
    expect(outModern.code).toBe(0);
    expect(outLegacy.code).toBe(0);
    const modernBytes = readFileSync(join(repo.root, "out-modern.md"));
    const legacyBytes = readFileSync(join(repo.root, "out-legacy.md"));
    expect(legacyBytes.equals(modernBytes)).toBe(true);

    // The file written under one started name is unchanged when the other writes it again, not a conflict.
    const outAgain = await cli(
      repo.root,
      ["agent", "context", "ghost", "--task", "rules", "--out", "out-modern.md", "--json"],
      true,
    );
    expect(outAgain.code).toBe(0);
    expect((JSON.parse(outAgain.stdout) as { data: { write: { action: string } } }).data.write.action).toBe(
      "unchanged",
    );
  });

  test("two converted usage texts name the command the program was started with", async () => {
    const repo = await makeRepo("new");
    const rows = [
      {
        args: ["scaffold"],
        modern: "`opum-context scaffold` needs a target",
        legacy: "`lore scaffold` needs a target",
      },
      {
        args: ["link"],
        modern: "`opum-context link` needs a concept id",
        legacy: "`lore link` needs a concept id",
      },
    ] as const;
    for (const row of rows) {
      const modern = await cli(repo.root, row.args);
      expect(modern.code).toBe(2);
      expect(modern.stderr).toContain(row.modern);
      expect(modern.stderr).not.toContain(row.legacy);
      const legacy = await cli(repo.root, row.args, true);
      expect(legacy.code).toBe(2);
      expect(legacy.stderr).toContain(row.legacy);
      expect(legacy.stderr).not.toContain(row.modern);
    }
  });
});

describe("OCTX-958 a printed finding names the command the program was started with", () => {
  async function checkAs(
    root: string,
    legacy: boolean,
    mode: "plain" | "json",
  ): Promise<{ readonly code: number; readonly stdout: string; readonly stderr: string }> {
    setStartedName(legacy);
    const stdout: string[] = [];
    const stderr: string[] = [];
    const code = await runCheck({
      root,
      output: { mode, color: false },
      args: [],
      stdout: { write: (chunk: string) => void stdout.push(chunk) },
      stderr: { write: (chunk: string) => void stderr.push(chunk) },
      adapter: fakeAdapter([makeTask("LORE-1", { status: "Done" })]),
      headCommitDate: () => "2026-12-22",
    });
    return { code, stdout: stdout.join(""), stderr: stderr.join("") };
  }

  function fixture(name: string): string {
    const root = mkdtempSync(join(tmpdir(), `octx958-finding-${name}-`));
    roots.push(root);
    return root;
  }

  test("index-drift: printed text follows the started name, JSON keeps the stored bytes", async () => {
    const root = fixture("index");
    write(
      root,
      "docs/index.md",
      '---\ntype: Reference\nokf_version: "0.2"\ntitle: Docs\nsummary: Root.\n---\n# Docs\n\n<!-- lore:index:begin -->\n<!-- lore:index:end -->\n',
    );
    write(root, "docs/a.md", "---\ntype: Reference\ntitle: A\nsummary: Page.\n---\nBody.\n");
    const modern = await checkAs(root, false, "plain");
    expect(modern.code).toBe(6);
    expect(modern.stdout).toContain("run `opum-context sync` to regenerate it");
    expect(modern.stdout).not.toContain("run `lore sync`");
    const legacy = await checkAs(root, true, "plain");
    expect(legacy.stdout).toContain("run `lore sync` to regenerate it");
    expect(legacy.stdout).not.toContain("run `opum-context sync`");
    const modernJson = await checkAs(root, false, "json");
    const legacyJson = await checkAs(root, true, "json");
    expect(legacyJson.stdout).toBe(modernJson.stdout);
    expect(modernJson.stdout).toContain("run `lore sync` to regenerate it");
  });

  test("status-drift: printed text follows the started name, JSON keeps the stored bytes", async () => {
    const root = fixture("status");
    write(
      root,
      "docs/index.md",
      '---\ntype: Reference\nokf_version: "0.2"\ntitle: Docs\nsummary: Root.\n---\n# Docs\n',
    );
    write(
      root,
      "docs/stories/x.md",
      "---\ntype: Story\ntitle: X\nsummary: X.\nstatus: deprecated\nlore_task_status: todo\ntasks:\n  - lore-1\n---\n# X\n\n<!-- lore:tasks:begin -->\n<!-- lore:tasks:end -->\n",
    );
    const modern = await checkAs(root, false, "plain");
    expect(modern.code).toBe(6);
    expect(modern.stdout).toContain("run `opum-context sync` to reconcile");
    expect(modern.stdout).not.toContain("run `lore sync` to reconcile");
    const legacy = await checkAs(root, true, "plain");
    expect(legacy.stdout).toContain("run `lore sync` to reconcile");
    expect(legacy.stdout).not.toContain("run `opum-context sync` to reconcile");
    const modernJson = await checkAs(root, false, "json");
    const legacyJson = await checkAs(root, true, "json");
    expect(legacyJson.stdout).toBe(modernJson.stdout);
    expect(modernJson.stdout).toContain("run `lore sync` to reconcile");
  });

  test("managed-block-drift: printed text follows the started name, JSON keeps the stored bytes", async () => {
    const root = fixture("managed");
    write(
      root,
      "docs/index.md",
      '---\ntype: Reference\nokf_version: "0.2"\ntitle: Docs\nsummary: Root.\n---\n# Docs\n',
    );
    write(
      root,
      "docs/stories/x.md",
      "---\ntype: Story\ntitle: X\nsummary: X.\nstatus: deprecated\nlore_task_status: done\ntasks:\n  - lore-1\n---\n# X\n\n<!-- lore:tasks:begin -->\n<!-- lore:tasks:end -->\n",
    );
    const modern = await checkAs(root, false, "plain");
    expect(modern.stdout).toContain("run `opum-context sync` to regenerate it from live task data");
    expect(modern.stdout).not.toContain("run `lore sync` to regenerate it from live task data");
    const legacy = await checkAs(root, true, "plain");
    expect(legacy.stdout).toContain("run `lore sync` to regenerate it from live task data");
    expect(legacy.stdout).not.toContain("run `opum-context sync` to regenerate it from live task data");
    const modernJson = await checkAs(root, false, "json");
    const legacyJson = await checkAs(root, true, "json");
    expect(legacyJson.stdout).toBe(modernJson.stdout);
    expect(modernJson.stdout).toContain("run `lore sync` to regenerate it from live task data");
  });

  test("schema-drift: the printed remedy names the folder in use in both layouts, JSON keeps the stored bytes", async () => {
    for (const layout of ["new", "legacy"] as const) {
      const root = fixture(`schema-${layout}`);
      await runInit({
        root,
        args: ["--allow-no-git"],
        output: JSON_OUTPUT,
        stdout: capture(),
        clock: () => new Date("2026-06-25T12:00:00Z"),
      });
      if (layout === "legacy") {
        renameSync(join(root, ".opum/context"), join(root, ".lore"));
      }
      const schemasDir = layout === "legacy" ? ".lore/schemas" : ".opum/context/schemas";
      const storyPath = join(root, schemasDir, "story.schema.json");
      const schema = JSON.parse(readFileSync(storyPath, "utf8")) as { properties: Record<string, unknown> };
      const dropped = Object.keys(schema.properties).find((key) => key.startsWith("claim_") || key === "relations");
      expect(dropped).toBeDefined();
      delete schema.properties[dropped as string];
      writeFileSync(storyPath, `${JSON.stringify(schema, null, 2)}\n`);
      const modern = await checkAs(root, false, "plain");
      expect(modern.code).toBe(6);
      expect(modern.stdout).toContain(`run \`opum-context schema export\` and commit \`${schemasDir}/\``);
      expect(modern.stdout).not.toContain("run `lore schema export`");
      const legacy = await checkAs(root, true, "plain");
      expect(legacy.stdout).toContain(`run \`lore schema export\` and commit \`${schemasDir}/\``);
      expect(legacy.stdout).not.toContain("run `opum-context schema export`");
      const modernJson = await checkAs(root, false, "json");
      const legacyJson = await checkAs(root, true, "json");
      expect(legacyJson.stdout).toBe(modernJson.stdout);
      expect(modernJson.stdout).toContain(`run \`lore schema export\` and commit \`${schemasDir}/\``);
      expect(modernJson.stdout).toContain('"rule":"schema-drift"');
    }
  });

  test("schema-unattributable: the message names the profile file in use in both layouts", async () => {
    for (const layout of ["new", "legacy"] as const) {
      const root = fixture(`orphan-${layout}`);
      await runInit({
        root,
        args: ["--allow-no-git"],
        output: JSON_OUTPUT,
        stdout: capture(),
        clock: () => new Date("2026-06-25T12:00:00Z"),
      });
      if (layout === "legacy") {
        renameSync(join(root, ".opum/context"), join(root, ".lore"));
      }
      const dataDir = layout === "legacy" ? ".lore" : ".opum/context";
      writeFileSync(join(root, dataDir, "schemas", "gone.schema.json"), "{}\n");
      for (const mode of ["plain", "json"] as const) {
        const result = await checkAs(root, false, mode);
        expect(result.stdout).toContain(`on the profile (\`${dataDir}/profile.toml\`, or`);
        if (layout === "new") expect(result.stdout).not.toContain(".lore/");
        if (mode === "json") expect(result.stdout).toContain('"rule":"schema-unattributable"');
      }
    }
  });

  test("frontmatter refusal hint prints the started name and keeps the JSON hint fixed", async () => {
    const repo = await makeRepo("new");
    write(
      repo.root,
      "docs/reference/bad.md",
      "---\ntype: Reference\ntitle: Bad\nsummary: Bad.\ntags: not-a-list\n---\n# Bad\n",
    );
    const hint = "fix the field(s) named above to match the type's schema, or run";
    const modern = await cli(repo.root, ["sync"], false);
    expect(modern.code).toBe(6);
    expect(modern.stderr).toContain(`${hint} \`opum-context validate\``);
    expect(modern.stderr).not.toContain("run `lore validate`");
    const legacy = await cli(repo.root, ["sync"], true);
    expect(legacy.code).toBe(6);
    expect(legacy.stderr).toContain(`${hint} \`lore validate\``);
    expect(legacy.stderr).not.toContain("run `opum-context validate`");
    const modernJson = await cli(repo.root, ["sync", "--json"], false);
    const legacyJson = await cli(repo.root, ["sync", "--json"], true);
    expect(modernJson.code).toBe(6);
    expect(legacyJson.stderr).toBe(modernJson.stderr);
    expect(modernJson.stderr).toContain(`"hint":"${hint} \`lore validate\`"`);
  });
});

/**
 * OCTX-958 point 5: every command named in a hint or message exists, with every flag it names,
 * against the CLI's own manifest. The command forms come out of the string literals and templates
 * in src/ and hooks/, including the forms built with the started-name helper (`startedName()` and
 * `inStartedName(...)`). A minimum count fails an empty read.
 */
interface NamedCommandForm {
  readonly file: string;
  readonly text: string;
  readonly binary: "opum-context" | "lore";
  readonly command: string;
  readonly flags: readonly string[];
  /** True when the text introduces this as a command, not a product-word coincidence in prose. */
  readonly introduced: boolean;
}

function renderedCommandText(node: ts.Node): string | null {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  if (!ts.isTemplateExpression(node)) return null;
  let value = node.head.text;
  for (const span of node.templateSpans) {
    const expr = span.expression;
    if (ts.isCallExpression(expr) && ts.isIdentifier(expr.expression)) {
      if (expr.expression.text === "startedName") {
        value += "opum-context";
      } else if (expr.expression.text === "inStartedName") {
        const arg = expr.arguments[0];
        const inner = arg === undefined ? null : renderedCommandText(arg);
        value += inner ?? "<expr>";
      } else {
        value += "<expr>";
      }
    } else if (ts.isIdentifier(expr)) {
      value += `<${expr.text}>`;
    } else {
      value += "<expr>";
    }
    value += span.literal.text;
  }
  return value;
}

function commandFormsIn(file: string, text: string, strictStart = false): NamedCommandForm[] {
  const forms: NamedCommandForm[] = [];
  const parts = text.split("`");
  for (let index = 0; index < parts.length; index += 1) {
    const part = parts[index] ?? "";
    const inCode = index % 2 === 1;
    for (const token of ["opum-context", "lore"] as const) {
      let from = 0;
      while (true) {
        const at = part.indexOf(token, from);
        if (at < 0) break;
        from = at + 1;
        const before = at === 0 ? "" : (part[at - 1] ?? "");
        if (/[\w@./:_-]/.test(before)) continue;
        const after = part[at + token.length] ?? "";
        if (token === "opum-context") {
          if (/[\w@-]/.test(after) || after === "/" || after === ".") continue;
        } else if (after !== " " && after !== "\t") {
          continue;
        }
        let scope = part.slice(at);
        if (!inCode) {
          const stop = scope.search(/\n|[.;]\s/u);
          if (stop >= 0) scope = scope.slice(0, stop);
        }
        scope = scope.trimEnd();
        const tokens = scope.split(/\s+/u).filter((entry) => entry !== "");
        const verb = (tokens[1] ?? "").replace(/^[`'"([{]+/u, "").replace(/[`'"),.;:\]}]+$/u, "");
        if (verb === "") continue;
        if (verb.startsWith("-")) {
          forms.push({
            file,
            text: scope,
            binary: token,
            command: "",
            flags: [...scope.matchAll(/--([a-z][a-z0-9-]*)/gu)].map((match) => match[1] ?? ""),
            introduced: true,
          });
          continue;
        }
        if (verb.startsWith("<") || verb.startsWith("$") || verb.startsWith("[")) continue;
        const introduced =
          inCode ||
          (strictStart && at === 0) ||
          /(?:^|\n)[ \t]+$/u.test(part.slice(0, at)) ||
          /(?:^|[\s(])(?:run|rerun|e\.g\.|use|then|via|like|stop)\s+$/iu.test(part.slice(0, at));
        const known = findManifestCommand(verb, token === "lore") !== undefined;
        if (!known) {
          if (introduced) {
            forms.push({ file, text: scope, binary: token, command: verb, flags: [], introduced });
          }
          continue;
        }
        forms.push({
          file,
          text: scope,
          binary: token,
          command: verb,
          flags: [...scope.matchAll(/--([a-z][a-z0-9-]*)/gu)].map((match) => match[1] ?? ""),
          introduced,
        });
      }
    }
  }
  return forms;
}

function commandFormsInSource(): NamedCommandForm[] {
  const files = [
    ...[...new Bun.Glob("src/**/*.ts").scanSync({ cwd: join(import.meta.dir, "..") })],
    ...[...new Bun.Glob("hooks/**/*.{ts,tsx}").scanSync({ cwd: join(import.meta.dir, "..") })],
  ]
    .map((file) => file.replaceAll("\\", "/"))
    .sort();
  const forms: NamedCommandForm[] = [];
  for (const file of files) {
    const text = readFileSync(join(import.meta.dir, "..", file), "utf8");
    const sourceFile = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
    const seen = new Set<string>();
    const add = (found: readonly NamedCommandForm[]): void => {
      for (const form of found) {
        const key = `${form.file}\0${form.text}\0${form.command}`;
        if (seen.has(key)) continue;
        seen.add(key);
        forms.push(form);
      }
    };
    const visit = (node: ts.Node): void => {
      const rendered = renderedCommandText(node);
      if (rendered !== null) add(commandFormsIn(file, rendered));
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "inStartedName") {
        const arg = node.arguments[0];
        const renderedArg = arg === undefined ? null : renderedCommandText(arg);
        if (renderedArg !== null) add(commandFormsIn(file, renderedArg, true));
      }
      ts.forEachChild(node, visit);
    };
    visit(sourceFile);
  }
  return forms;
}

test("every command named in a hint or message exists with the flags it names, checked against the manifest", () => {
  // A form spelled `opum-context` is checked against the new package's manifest, where the
  // alias-only `context` and `tasks` do not exist; a form spelled `lore` is checked against the
  // alias manifest, which carries them (OCTX-958).
  const manifests = {
    "opum-context": buildManifest(false),
    lore: buildManifest(true),
  } as const;
  const commandsByBinary = {
    "opum-context": new Map(manifests["opum-context"].commands.map((command) => [command.name, command])),
    lore: new Map(manifests.lore.commands.map((command) => [command.name, command])),
  } as const;
  const globalFlagsByBinary = {
    "opum-context": new Set(manifests["opum-context"].globalFlags.map((flag) => flag.name)),
    lore: new Set(manifests.lore.globalFlags.map((flag) => flag.name)),
  } as const;
  const forms = commandFormsInSource();
  expect(forms.length).toBeGreaterThanOrEqual(80);
  const failures: string[] = [];
  for (const form of forms) {
    const globalFlags = globalFlagsByBinary[form.binary];
    if (form.command === "") {
      const bad = form.flags.filter((flag) => !globalFlags.has(flag));
      if (bad.length > 0) {
        failures.push(`${form.file}: unknown global flag --${bad.join(", --")} in ${JSON.stringify(form.text)}`);
      }
      continue;
    }
    const command = commandsByBinary[form.binary].get(form.command);
    if (command === undefined) {
      failures.push(`${form.file}: unknown command "${form.command}" in ${JSON.stringify(form.text)}`);
      continue;
    }
    const allowed = new Set([...command.flags.map((flag) => flag.name), ...globalFlags]);
    const bad = [...new Set(form.flags.filter((flag) => !allowed.has(flag)))];
    if (bad.length > 0) {
      failures.push(
        `${form.file}: unknown flag(s) --${bad.join(", --")} for ${form.command} in ${JSON.stringify(form.text)}`,
      );
    }
    if (form.introduced) {
      failures.push(
        ...subcommandFailures({
          source: form.file,
          command: form.text,
          expectedName: form.binary,
          templateTokens: parseArgsTemplate(command.args),
        }),
      );
    }
  }
  expect(failures).toEqual([]);
});
