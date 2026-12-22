/**
 * okf-old-bundles-output.ts — record what commands print on old OKF bundles.
 *
 * The bytes under `docs/` are already pinned by golden.json; this records the command output as
 * well: stdout, stderr, JSON and the exit code of sync (twice), --dry-run, --fail-on-drop, link
 * and unlink, on OKF 0.1/0.2/versionless fixtures and on 0.2 bundles whose history was rewritten
 * or is shallow. The golden was recorded with the source of 2e83685 and must stay unchanged.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { realGitAdapter } from "../../src/adapters/git";
import { runLink, runUnlink } from "../../src/commands/link";
import { runSync } from "../../src/commands/sync";
import { type GitAdapter, type GitCommit, generateLog } from "../../src/core/log";
import { LoreError } from "../../src/errors";
import type { OutputContext } from "../../src/output";
import { capture, cleanGitSpawn, fakeAdapter, gitRun, makeTask } from "../helpers";

const JSON_CTX: OutputContext = { mode: "json", color: false };
const PLAIN_CTX: OutputContext = { mode: "plain", color: false };
const FIXED_SHA = "0000000000000000000000000000000000000000";

/** One command invocation's observable output. */
export interface OutputRun {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number | null;
  readonly error?: {
    readonly type: string;
    readonly message: string;
    readonly hint: string | null;
    readonly input: unknown;
  };
}

/** Plain and JSON output for one command, with one entry per run. */
export interface OutputPair {
  readonly plain: readonly OutputRun[];
  readonly json: readonly OutputRun[];
}

/** The fixture variants recorded, in fixed order. */
export const OLD_BUNDLE_OUTPUT_SCENARIOS = [
  "0.2",
  "0.1",
  "none",
  "0.2 rewritten history",
  "0.2 shallow clone",
  "0.1 refused ADR rollup",
  "none refused ADR rollup",
  "0.1 refused closed status list",
] as const;
/** One fixture variant. */
export type OldBundleOutputScenario = (typeof OLD_BUNDLE_OUTPUT_SCENARIOS)[number];

/** The commands recorded, in fixed order; `sync` is run twice on the same fixture. */
export const OLD_BUNDLE_OUTPUT_COMMANDS = ["sync", "sync --dry-run", "sync --fail-on-drop", "link", "unlink"] as const;
/** One recorded command. */
export type OldBundleOutputCommand = (typeof OLD_BUNDLE_OUTPUT_COMMANDS)[number];

/** The whole recording keyed by scenario and command. */
export type RecordedOldBundleOutputs = Record<OldBundleOutputScenario, Record<OldBundleOutputCommand, OutputPair>>;

function fixedGitAdapter(): GitAdapter {
  return {
    history: (): readonly GitCommit[] => [
      {
        hash: "abc1234",
        timestamp: "2026-06-25T12:00:00Z",
        subject: "docs: add the orders reference",
        files: ["docs/reference/orders.md"],
      },
    ],
  };
}

function indexDoc(bundle: "0.2" | "0.1" | "none"): string {
  const versionLine = bundle === "none" ? "" : `okf_version: "${bundle}"\n`;
  return (
    "---\n" +
    "type: Reference\n" +
    "title: Documentation\n" +
    "summary: Root index of the test bundle.\n" +
    versionLine +
    "---\n" +
    "# Documentation\n\n" +
    "<!-- lore:index:begin -->\n" +
    "<!-- lore:index:end -->\n"
  );
}

function adrDoc(title: string, summary: string, context: string): string {
  return (
    "---\n" +
    "type: ADR\n" +
    `title: ${title}\n` +
    `summary: ${summary}\n` +
    "status: stable\n" +
    "---\n" +
    `# ${title}\n\n` +
    "## Status\n\n" +
    "Accepted\n\n" +
    "## Context\n\n" +
    `${context}\n\n` +
    "## Decision\n\n" +
    "Record the decision in this ADR.\n\n" +
    "## Consequences\n\n" +
    "The decision remains recorded as history.\n"
  );
}

const ORDERS_DOC =
  "---\n" +
  "type: Reference\n" +
  "title: Orders\n" +
  "summary: How orders are processed.\n" +
  "---\n" +
  "# Orders\n\n" +
  "Orders are processed in batches.\n\n" +
  "See [the old decision](../adr/0001-old.md).\n";

const QUOTED_DOC =
  "---\n" +
  "type: Reference\n" +
  'title: "yes"\n' +
  "summary: A page whose strings need quotes.\n" +
  "description: 'a: b'\n" +
  "---\n" +
  "# Quoted\n\n" +
  "See [the old decision](../adr/0001-old.md).\n";

function storyDoc(bundle: "0.2" | "0.1" | "none"): string {
  const specsLines = bundle === "0.2" ? "" : "specs:\n  - ../reference/orders.md\n";
  const sourceLines =
    "sources:\n" +
    "  - resource: ../reference/orders.md\n" +
    "    title: Orders source\n" +
    "    x_credit: kept\n" +
    "  - resource: ../adr/0001-old.md\n" +
    "    title: Old decision source\n";
  const referenceLines = specsLines + sourceLines;
  const statusLines = bundle === "0.2" ? "status: draft\nlore_task_status: todo\n" : "status: todo\n";
  return (
    "---\n" +
    "type: Story\n" +
    "title: Bulk orders\n" +
    "summary: A story about bulk orders.\n" +
    statusLines +
    "tasks:\n" +
    "  - lore-1\n" +
    referenceLines +
    "x_unknown: kept\n" +
    "x_meta:\n" +
    "  x_nested: kept\n" +
    "---\n" +
    "# Bulk orders\n\n" +
    "See [the orders reference](../reference/orders.md).\n\n" +
    "## Acceptance criteria\n\n" +
    "- Orders are processed in bulk.\n\n" +
    "<!-- lore:tasks:begin -->\n" +
    "<!-- lore:tasks:end -->\n"
  );
}

function writeDoc(root: string, rel: string, contents: string): void {
  const abs = join(root, "docs", rel);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, contents);
}

function buildFixture(root: string, bundle: "0.2" | "0.1" | "none"): void {
  mkdirSync(join(root, "docs"), { recursive: true });
  writeDoc(root, "index.md", indexDoc(bundle));
  writeDoc(root, "adr/0001-old.md", adrDoc("Old decision", "The old ADR.", "The old decision needs a record."));
  writeDoc(root, "adr/0002-new.md", adrDoc("New decision", "The new ADR.", "A newer decision replaces the old one."));
  writeDoc(root, "reference/orders.md", ORDERS_DOC);
  writeDoc(root, "reference/quoted.md", QUOTED_DOC);
  writeDoc(root, "stories/bulk.md", storyDoc(bundle));
}

function initGit(root: string): void {
  gitRun(root, ["init", "-q"]);
  for (const [key, value] of [
    ["user.name", "lore test"],
    ["user.email", "lore-test@example.com"],
    ["commit.gpgsign", "false"],
    ["diff.renames", "true"],
    ["core.autocrlf", "false"],
  ] as const) {
    gitRun(root, ["config", key, value]);
  }
}

function commit(root: string, subject: string, date: string, extra: readonly string[] = []): string {
  gitRun(root, ["add", "-A"]);
  const made = Bun.spawnSync(["git", "commit", "-q", ...extra, "-m", subject], {
    cwd: root,
    env: { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date },
    stdout: "pipe",
    stderr: "pipe",
  });
  if (made.exitCode !== 0) {
    throw new Error(`git commit failed: ${made.stderr.toString("utf8")}`);
  }
  const sha = Bun.spawnSync(["git", "rev-parse", "HEAD"], { cwd: root, stdout: "pipe", stderr: "pipe" });
  return sha.stdout.toString("utf8").trim();
}

function buildRewritten(root: string): void {
  buildFixture(root, "0.2");
  initGit(root);
  const first = commit(root, "Add the bundle", "2026-06-20T10:00:00Z");
  const logText = generateLog(realGitAdapter(root).history({ to: first }, "docs"), { root: "docs" });
  writeDoc(root, "log.md", logText);
  commit(root, "Add the bundle", "2026-06-21T10:00:00Z", ["--amend", "--no-edit"]);
}

function buildShallow(parent: string, root: string): void {
  const origin = join(parent, "origin");
  mkdirSync(origin);
  buildFixture(origin, "0.2");
  initGit(origin);
  commit(origin, "Add the bundle", "2026-06-20T10:00:00Z");
  const bulk = join(origin, "docs", "stories", "bulk.md");
  writeFileSync(bulk, `${storyDoc("0.2")}One more line.\n`);
  const second = commit(origin, "Edit the bundle", "2026-06-21T10:00:00Z");
  const logText = generateLog(realGitAdapter(origin).history({ to: second }, "docs"), { root: "docs" });
  writeDoc(origin, "log.md", logText);
  commit(origin, "Sync the log", "2026-06-22T10:00:00Z");
  gitRun(parent, ["-c", "core.autocrlf=false", "clone", "-q", "--depth", "1", pathToFileURL(origin).href, root]);
  gitRun(root, ["config", "core.autocrlf", "false"]);
}

/** An ADR with a linked task: the rollup writes a task state into `status`, which an ADR refuses. */
function buildRefusedAdr(root: string, bundle: "0.1" | "none"): void {
  buildFixture(root, bundle);
  const adr = adrDoc("Old decision", "The old ADR.", "The old decision needs a record.");
  writeDoc(root, "adr/0001-old.md", adr.replace("status: stable\n", "status: stable\ntasks:\n  - lore-1\n"));
}

/** A profile whose closed Story `status` list has no room for the rolled-up state. */
function buildRefusedStatusList(root: string): void {
  buildFixture(root, "0.1");
  const profile = [
    "[profile]",
    'name = "closed"',
    'okf_version = "0.1"',
    "[base.fields]",
    "type = { required = true }",
    "[[types]]",
    'name = "Reference"',
    "[[types]]",
    'name = "ADR"',
    "[[types]]",
    'name = "Story"',
    "[types.fields]",
    'status = { enum = ["todo"] }',
    "",
  ].join("\n");
  mkdirSync(join(root, ".opum", "context"), { recursive: true });
  writeFileSync(join(root, ".opum", "context", "profile.toml"), profile);
}

async function inScenario<T>(scenario: OldBundleOutputScenario, body: (root: string) => Promise<T>): Promise<T> {
  const parent = mkdtempSync(join(tmpdir(), "octx954-old-output-"));
  try {
    const root = join(parent, "repo");
    if (scenario === "0.2 rewritten history") {
      mkdirSync(root);
      buildRewritten(root);
    } else if (scenario === "0.2 shallow clone") {
      buildShallow(parent, root);
    } else {
      mkdirSync(root);
      if (scenario === "0.1 refused ADR rollup") buildRefusedAdr(root, "0.1");
      else if (scenario === "none refused ADR rollup") buildRefusedAdr(root, "none");
      else if (scenario === "0.1 refused closed status list") buildRefusedStatusList(root);
      else buildFixture(root, scenario);
    }
    return await body(root);
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
}

async function invoke(
  scenario: OldBundleOutputScenario,
  command: OldBundleOutputCommand,
  mode: "plain" | "json",
  root: string,
): Promise<OutputRun> {
  const stdout = capture();
  const stderr = capture();
  const output = mode === "json" ? JSON_CTX : PLAIN_CTX;
  const gitIsReal = scenario === "0.2 rewritten history" || scenario === "0.2 shallow clone";
  let exitCode: number | null = null;
  let error: OutputRun["error"];
  try {
    if (command === "link") {
      exitCode = await runLink({
        root,
        output,
        args: ["stories/bulk", "LORE-2"],
        stdout,
        stderr,
        adapter: fakeAdapter([makeTask("LORE-1", { status: "Done" }), makeTask("LORE-2")]),
        gitSpawn: cleanGitSpawn(),
        backend: "backlog",
      });
    } else if (command === "unlink") {
      exitCode = await runUnlink({
        root,
        output,
        args: ["stories/bulk", "LORE-1"],
        stdout,
        stderr,
        adapter: fakeAdapter([makeTask("LORE-1", { status: "Done" }), makeTask("LORE-2")]),
        gitSpawn: cleanGitSpawn(),
        backend: "backlog",
      });
    } else {
      const args = command === "sync" ? [] : command === "sync --dry-run" ? ["--dry-run"] : ["--fail-on-drop"];
      exitCode = await runSync({
        root,
        output,
        args,
        stdout,
        stderr,
        adapter: fakeAdapter([makeTask("LORE-1", { status: "Done" })]),
        ...(gitIsReal ? {} : { gitAdapter: fixedGitAdapter(), resolveHead: () => FIXED_SHA }),
        gitSpawn: cleanGitSpawn(),
        backend: "backlog",
      });
    }
  } catch (caught) {
    if (!(caught instanceof LoreError)) throw caught;
    error = {
      type: caught.type,
      message: caught.message,
      hint: caught.hint === undefined ? null : caught.hint,
      input: caught.input === undefined ? null : caught.input,
    };
  }
  return {
    stdout: stdout.text(),
    stderr: stderr.text(),
    exitCode,
    ...(error === undefined ? {} : { error }),
  };
}

/** Write the recording to `Bun.argv[2]` when run directly (used to record from the base source). */
if (import.meta.main) {
  const out = await recordOldBundleOutputs();
  const target = Bun.argv[2];
  if (target === undefined) throw new Error("usage: okf-old-bundles-output.ts <output.json>");
  await Bun.write(target, `${JSON.stringify(out, null, 2)}\n`);
}

/** Build every fixture in turn and record each command's plain and JSON output. */
export async function recordOldBundleOutputs(): Promise<RecordedOldBundleOutputs> {
  const recorded = {} as RecordedOldBundleOutputs;
  for (const scenario of OLD_BUNDLE_OUTPUT_SCENARIOS) {
    recorded[scenario] = {} as Record<OldBundleOutputCommand, OutputPair>;
    for (const command of OLD_BUNDLE_OUTPUT_COMMANDS) {
      const plain: OutputRun[] = [];
      const json: OutputRun[] = [];
      for (const mode of ["plain", "json"] as const) {
        await inScenario(scenario, async (root) => {
          const target = mode === "plain" ? plain : json;
          target.push(await invoke(scenario, command, mode, root));
          if (command === "sync") {
            target.push(await invoke(scenario, command, mode, root));
          }
        });
      }
      recorded[scenario][command] = { plain, json };
    }
  }
  return recorded;
}
