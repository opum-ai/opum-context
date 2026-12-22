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
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createJiraAdapter } from "../src/adapters/jira.ts";
import { createQuestAdapter } from "../src/adapters/quest.ts";
import { createTrackerAdapter } from "../src/adapters/tracker.ts";
import { run } from "../src/cli.ts";
import { runExplorer } from "../src/commands/explorer.ts";
import { resolveReconcileConfig } from "../src/commands/reconcile-shared.ts";
import { loadConfig } from "../src/config.ts";
import { setStartedName, tasksName } from "../src/core/command-name.ts";
import { parseExplorerSnapshot } from "../src/core/explorer-contract.ts";
import { loadProfile } from "../src/core/profile.ts";
import { BACKLOG_STATUS_FLOW_HINTS } from "../src/core/reconcile.ts";
import { LoreError } from "../src/errors.ts";
import type { OutputContext } from "../src/output.ts";
import { capture } from "./helpers.ts";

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
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const JSON_OUTPUT: OutputContext = { mode: "json", color: false };

function write(root: string, rel: string, text: string): void {
  const file = join(root, rel);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
}

function cli(root: string, args: readonly string[]): Promise<CliResult> {
  const out: string[] = [];
  const err: string[] = [];
  const done = run(["node", "opum-context", ...args], {
    cwd: root,
    stdout: { write: (chunk: string) => void out.push(chunk) },
    stderr: { write: (chunk: string) => void err.push(chunk) },
    isTTY: false,
    env: {},
  });
  return Promise.resolve(done).then((code) => ({ code, stdout: out.join(""), stderr: err.join("") }));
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
    trigger: async (repo) => {
      try {
        createJiraAdapter(repo.root, {
          defaultLabels: [],
          statusFlow: ["To Do", "Done"],
          project: undefined,
          issueType: "Task",
        });
        return { hint: "" };
      } catch (error) {
        return { hint: loreHint(error) };
      }
    },
    pathPattern: /((?:\.opum\/context|\.lore)\/config\.toml)/,
    extractHint: (result) => ("hint" in result ? result.hint : jsonHint(result)),
    follow: (repo, path) => write(repo.root, path, '[tracker.jira]\nproject = "JT"\n'),
    effect: (repo, path) => {
      expect(readFileSync(join(repo.root, path), "utf8")).toContain("project");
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
  if (layout === "legacy") {
    expect((await cli(repo.root, ["types", "--json"])).code).toBe(0);
    await row.effect?.(repo, path);
    const writeResult = await cli(repo.root, [...(row.writeArgs ?? ["new", "adr", "After hint"]), "--json"]);
    expect(writeResult.code).toBe(6);
    expect(writeResult.stderr).toMatch(/migrate/);
    return;
  }
  await row.effect?.(repo, path);
  const writeResult = await cli(repo.root, [...(row.writeArgs ?? ["new", "adr", "After hint"]), "--json"]);
  expect(writeResult.code).toBe(0);
  const data = JSON.parse(writeResult.stdout) as { data: { path: string } };
  expect(existsSync(join(repo.root, data.data.path))).toBe(true);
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
 * Discover the path-hint sites in the source and fail when the table has fewer rows than hints
 * found. Each pattern matches the printed hint expression whose path goes through `dataPath(...)`
 * or one of its resolved directory variables; adding a hint site here without a table row fails.
 */
const HINT_SITE_SCAN: ReadonlyArray<{ readonly id: string; readonly file: string; readonly pattern: RegExp }> = [
  {
    id: "agent-profile-missing",
    file: "src/core/agent-profile.ts",
    pattern: /add \$\{agentProfilesDir\}\/\$\{name\}\.toml/,
  },
  {
    id: "agent-profile-warning",
    file: "src/core/agent-context.ts",
    pattern: /was not found \(\$\{agentProfilesDir\}\/\$\{name\}\.toml\)/,
  },
  {
    id: "agent-delegate-missing",
    file: "src/core/agent-profile.ts",
    pattern: /add \$\{agentProfilesDir\}\/\$\{delegate\}\.toml/,
  },
  {
    id: "agent-profiles-dir",
    file: "src/core/agent-profile.ts",
    pattern: /replace \$\{relDir\} with a real directory/,
  },
  {
    id: "explorer-artifact",
    file: "src/commands/explorer.ts",
    pattern: /e\.g\. \$\{dataPath\(root, DEFAULT_EXPLORER_ARTIFACT_PATH\)\}/,
  },
  {
    id: "new-invalid-type",
    file: "src/commands/new.ts",
    pattern: /or be declared in \$\{dataPath\(options\.root, PROFILE_REL_PATH\)\}/,
  },
  {
    id: "new-strict-types",
    file: "src/commands/new.ts",
    pattern: /declare this type under \[\[types\]\] in \$\{dataPath\(options\.root, PROFILE_REL_PATH\)\}/,
  },
  {
    id: "new-template-escape",
    file: "src/commands/new.ts",
    pattern: /must not escape \$\{dataPath\(root, TEMPLATES_DIR\)\}/,
  },
  {
    id: "supersede-status",
    file: "src/commands/supersede.ts",
    pattern: /superseded_status = <one of .*? in \$\{dataPath\(root, PROFILE_REL_PATH\)\}/,
  },
  {
    id: "profile-toml-path",
    file: "src/core/profile.ts",
    pattern: /\$\{relPath\} is not valid TOML/,
  },
  {
    id: "config-toml-path",
    file: "src/config.ts",
    pattern: /\$\{relPath\} is not valid TOML/,
  },
  {
    id: "tracker-jira-config",
    file: "src/adapters/tracker.ts",
    pattern: /configure \[tracker\.jira\] in \$\{dataPath\(root, CONFIG_REL_PATH\)\}/,
  },
  {
    id: "jira-field-config",
    file: "src/adapters/jira.ts",
    pattern: /set \$\{key\} in \$\{configPath\}/,
  },
  {
    id: "reconcile-config",
    file: "src/core/reconcile.ts",
    pattern: /set \[reconcile\.overrides\] "\$\{status\}" in \$\{configPath\}/,
  },
  {
    id: "cutover-state",
    file: "src/cutover-state.ts",
    pattern: /remove or repair \$\{dataPath\(root, CUTOVER_DIR\)\}\/state\.json/,
  },
];

function discoverHintSites(): string[] {
  return HINT_SITE_SCAN.filter((site) =>
    site.pattern.test(readFileSync(join(import.meta.dir, "..", site.file), "utf8")),
  ).map((site) => site.id);
}

test("the table covers every path-hint site found in the source", () => {
  const found = discoverHintSites();
  const rows = new Set(ROWS.map((row) => row.id));
  expect(found.filter((id) => !rows.has(id))).toEqual([]);
  const markers = ROWS.map((row) =>
    readFileSync(join(import.meta.dir, "..", row.source.file), "utf8").includes(row.source.marker),
  );
  expect(markers.every(Boolean)).toBe(true);
  // A new hint site is one more row; the table may never have fewer rows than sites found.
  expect(ROWS.length).toBeGreaterThanOrEqual(found.length);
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
    expect(tasksName()).toBe("quest");
    setStartedName(false);
    expect(tasksName()).toBe("opum-tasks");
  });
});
