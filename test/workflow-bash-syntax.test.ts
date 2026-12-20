import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as yaml from "js-yaml";

/**
 * OCTX-944 N1/N2: every `run:` block bash executes — in a `.github/workflows/*.y(a)ml` step
 * declaring `shell: bash` (or `bash <flags> {0}`) or the default shell, and in a
 * `.github/actions/<name>/action.y(a)ml` composite action step declaring `shell: bash` — must parse.
 * `bash -n` reads syntax only and executes nothing.
 *
 * The N2 defect in release-verify.yml was an unbalanced quote inside a single-quoted node script:
 * the step sat unparseable on a candidate route no test executed. Composite actions are covered
 * too: setup-quest's source fallback (`.github/actions/setup-quest/action.yml`, the step whose
 * output is `method=source`) runs inside the candidate's own release run, and strict-check is not
 * run by CI at all. A generic parse gate over every workflow and action block catches the next
 * such defect before it can be baked into a candidate commit S (under DEC-317 (a47) a latent
 * defect found after S means a new candidate).
 *
 * No silent skips: the only shells accepted are the default, bash forms, `sh` (checked with
 * `sh -n`), and the explicitly listed non-POSIX shells GitHub supports (pwsh, powershell, cmd,
 * python). Any other resolved shell is refused by name, and a composite action `run:` step
 * without `shell:` is refused too. The real-tree test asserts the expected workflow and action
 * file lists and a minimum block count, so it fails if it reads fewer inputs than expected.
 */

const REPO_ROOT = join(import.meta.dir, "..");
const WORKFLOWS_DIR = join(REPO_ROOT, ".github", "workflows");
const ACTIONS_DIR = join(REPO_ROOT, ".github", "actions");
const WORKFLOW_FILE = /\.ya?ml$/u;

const EXPECTED_WORKFLOW_FILES = [
  "ci.yml",
  "main-fast-forward-guard.yml",
  "release-promote.yml",
  "release-verify.yml",
  "release.yml",
  "upstream-backlog-watch.yml",
];
const EXPECTED_ACTION_FILES = ["setup-bun/action.yml", "setup-quest/action.yml", "strict-check/action.yml"];
const MINIMUM_RUN_BLOCKS = 147;

type WorkflowSource = { file: string; source: string };
type GateInputs = { workflows: WorkflowSource[]; actions: WorkflowSource[] };

type RunBlock = {
  kind: "workflow" | "action";
  file: string;
  where: string;
  name: string;
  shell: string;
  run: string;
};

/** The effective workflow shell: step `shell:`, else job `defaults.run.shell`, else workflow `defaults.run.shell`, else GitHub's runner default. */
function effectiveShell(doc: unknown, job: unknown, step: unknown): string {
  const d = doc as { defaults?: { run?: { shell?: unknown } } };
  const j = job as { defaults?: { run?: { shell?: unknown } } };
  const s = step as { shell?: unknown };
  return String(s.shell ?? j?.defaults?.run?.shell ?? d?.defaults?.run?.shell ?? "default");
}

/** Non-POSIX shells GitHub accepts and this gate deliberately does not parse. */
const UNPARSED_SHELLS = new Set(["pwsh", "powershell", "cmd", "python"]);

/** Classify a resolved shell: bash/default (bash -n), sh (sh -n), a listed non-POSIX shell (skipped), or unrecognized (refused). */
function shellKind(shell: string): "bash" | "sh" | "unparsed" | "unknown" {
  if (shell === "default") return "bash";
  const first = String(shell).trim().split(/\s+/u)[0]?.toLowerCase() ?? "";
  if (first === "bash") return "bash";
  if (first === "sh") return "sh";
  if (UNPARSED_SHELLS.has(first)) return "unparsed";
  return "unknown";
}

function collectRunBlocks({ workflows, actions }: GateInputs): RunBlock[] {
  const blocks: RunBlock[] = [];
  for (const { file, source } of workflows) {
    const doc = yaml.load(source, { schema: yaml.JSON_SCHEMA }) as {
      defaults?: { run?: { shell?: unknown } };
      jobs?: Record<string, { defaults?: { run?: { shell?: unknown } }; steps?: unknown[] }>;
    };
    for (const [jobId, job] of Object.entries(doc?.jobs ?? {})) {
      for (const [stepIndex, step] of (job?.steps ?? []).entries()) {
        const s = step as { run?: unknown; name?: unknown };
        if (typeof s?.run !== "string") continue;
        blocks.push({
          kind: "workflow",
          file,
          where: `job ${jobId} step ${stepIndex + 1}`,
          name: String(s.name ?? "(unnamed)"),
          shell: effectiveShell(doc, job, step),
          run: s.run,
        });
      }
    }
  }
  for (const { file, source } of actions) {
    const doc = yaml.load(source, { schema: yaml.JSON_SCHEMA }) as { runs?: { steps?: unknown[] } };
    for (const [stepIndex, step] of (doc?.runs?.steps ?? []).entries()) {
      const s = step as { run?: unknown; name?: unknown; shell?: unknown };
      if (typeof s?.run !== "string") continue;
      blocks.push({
        kind: "action",
        file,
        where: `runs.steps step ${stepIndex + 1}`,
        name: String(s.name ?? "(unnamed)"),
        shell: s.shell === undefined || s.shell === null ? "default" : String(s.shell),
        run: s.run,
      });
    }
  }
  return blocks;
}

function readWorkflowFiles(dir: string): WorkflowSource[] {
  return readdirSync(dir)
    .filter((file) => WORKFLOW_FILE.test(file))
    .sort()
    .map((file) => ({ file, source: readFileSync(join(dir, file), "utf8") }));
}

/**
 * Read every `.github/actions/<name>/action.y(a)ml`. A composite action `run:` step must declare
 * `shell:`; a missing one resolves to "default" and is refused by gateStructureProblems.
 */
function readActionFiles(dir: string): WorkflowSource[] {
  const found: WorkflowSource[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    for (const name of ["action.yml", "action.yaml"]) {
      const path = join(dir, entry.name, name);
      if (existsSync(path)) found.push({ file: `${entry.name}/${name}`, source: readFileSync(path, "utf8") });
    }
  }
  return found.sort((a, b) => a.file.localeCompare(b.file));
}

/** Structural refusals: a composite action run step with no shell:, and any shell outside the explicit set. */
function gateStructureProblems({ workflows, actions }: GateInputs): string[] {
  const problems: string[] = [];
  for (const block of collectRunBlocks({ workflows, actions })) {
    if (block.kind === "action" && block.shell === "default") {
      problems.push(
        `${block.file} :: ${block.where} (${block.name}): run step declares no shell: — a composite action run step must set shell: explicitly`,
      );
      continue;
    }
    if (shellKind(block.shell) === "unknown") {
      problems.push(
        `${block.file} :: ${block.where} (${block.name}): unrecognized shell ${JSON.stringify(block.shell)} — add it to the gate's explicit set (default, bash, sh, pwsh, powershell, cmd, python) or fix the workflow`,
      );
    }
  }
  return problems;
}

/** `bash -n` on bash/default blocks and `sh -n` on sh blocks; returns one labelled line per syntax error. */
function syntaxFailures(blocks: ReadonlyArray<RunBlock>): string[] {
  const failures: string[] = [];
  for (const block of blocks) {
    if (block.kind === "action" && block.shell === "default") continue;
    const kind = shellKind(block.shell);
    if (kind !== "bash" && kind !== "sh") continue;
    const command = kind;
    const parsed = spawnSync(command, ["-n"], { input: block.run, encoding: "utf8" });
    if (parsed.status !== 0) {
      const detail = parsed.error ? parsed.error.message : String(parsed.stderr).trim();
      failures.push(
        `${block.file} :: ${block.where} (${block.name}; shell=${block.shell}) ` +
          `failed ${command} -n (exit ${parsed.status}): ${detail}`,
      );
    }
  }
  return failures;
}

/** A synthetic workflow source carrying one run block. */
function plantedWorkflow(runText: string, shell?: string): string {
  const shellLine = shell === undefined ? "" : `        shell: ${shell}\n`;
  const body = runText
    .split("\n")
    .map((line) => `          ${line}`)
    .join("\n");
  return `name: planted
on: workflow_dispatch
jobs:
  probe:
    runs-on: ubuntu-latest
    steps:
      - name: planted step
${shellLine}        run: |
${body}
`;
}

/** A synthetic composite action source carrying one run step (shell omitted when undefined). */
function plantedAction(runText: string, shell?: string): string {
  const shellLine = shell === undefined ? "" : `      shell: ${shell}\n`;
  const body = runText
    .split("\n")
    .map((line) => `        ${line}`)
    .join("\n");
  return `name: planted
runs:
  using: composite
  steps:
    - name: planted step
${shellLine}      run: |
${body}
`;
}

describe("every bash, sh or default-shell run: block in every workflow and composite action parses (OCTX-944 N1/N2)", () => {
  test("the real workflows and composite actions pass: expected inputs read, no unrecognized shell, zero syntax failures", () => {
    const inputs: GateInputs = {
      workflows: readWorkflowFiles(WORKFLOWS_DIR),
      actions: readActionFiles(ACTIONS_DIR),
    };
    // Floors: the gate must fail rather than pass if it reads fewer inputs than expected.
    expect(
      inputs.workflows.map((file) => file.file),
      "workflow file list changed; update this gate's expected list deliberately",
    ).toEqual(EXPECTED_WORKFLOW_FILES);
    expect(
      inputs.actions.map((file) => file.file),
      "composite action file list changed; update this gate's expected list deliberately",
    ).toEqual(EXPECTED_ACTION_FILES);
    const blocks = collectRunBlocks(inputs);
    expect(
      blocks.length,
      `read ${blocks.length} run: block(s) from ${inputs.workflows.length} workflow file(s) and ${inputs.actions.length} action file(s)`,
    ).toBeGreaterThanOrEqual(MINIMUM_RUN_BLOCKS);
    expect(gateStructureProblems(inputs), "unrecognized shell or composite action run step with no shell:").toEqual([]);
    const failures = syntaxFailures(blocks);
    expect(failures, `${failures.length} of ${blocks.length} run: blocks failed syntax checking`).toEqual([]);
  }, 60_000);

  test("positive control: a planted unbalanced quote fails under the default shell, explicit bash, and in a composite action", () => {
    const dir = mkdtempSync(join(tmpdir(), "octx944-gate-"));
    try {
      writeFileSync(join(dir, "broken-default.yml"), plantedWorkflow('echo "unterminated'));
      writeFileSync(join(dir, "broken-bash.yml"), plantedWorkflow('echo "unterminated', "bash"));
      writeFileSync(join(dir, "clean.yml"), plantedWorkflow('echo "closed"'));
      const workflows = readWorkflowFiles(dir);
      expect(workflows.map((file) => file.file)).toEqual(["broken-bash.yml", "broken-default.yml", "clean.yml"]);
      const inputs: GateInputs = { workflows, actions: [] };
      const blocks = collectRunBlocks(inputs);
      expect(blocks).toHaveLength(3);
      expect(gateStructureProblems(inputs)).toEqual([]);
      const failures = syntaxFailures(blocks);
      expect(failures, "planted unbalanced quotes under both shells must fail").toHaveLength(2);
      const joined = failures.join("\n");
      expect(joined).toContain("broken-default.yml");
      expect(joined).toContain("broken-bash.yml");
      expect(joined).not.toContain("clean.yml");
      expect(joined).toContain("planted step");
      expect(joined).toContain("failed bash -n");

      // The composite-action path: a planted unbalanced quote fails; a missing shell: is refused.
      const actionsDir = mkdtempSync(join(tmpdir(), "octx944-action-gate-"));
      try {
        for (const name of ["broken", "clean", "noshell"]) mkdirSync(join(actionsDir, name));
        writeFileSync(join(actionsDir, "broken", "action.yml"), plantedAction('echo "unterminated', "bash"));
        writeFileSync(join(actionsDir, "clean", "action.yml"), plantedAction('echo "closed"', "bash"));
        writeFileSync(join(actionsDir, "noshell", "action.yml"), plantedAction("echo no-shell"));
        const actions = readActionFiles(actionsDir);
        expect(actions.map((file) => file.file)).toEqual([
          "broken/action.yml",
          "clean/action.yml",
          "noshell/action.yml",
        ]);
        const actionInputs: GateInputs = { workflows: [], actions };
        const actionBlocks = collectRunBlocks(actionInputs);
        expect(actionBlocks).toHaveLength(3);
        const structure = gateStructureProblems(actionInputs);
        expect(structure).toHaveLength(1);
        expect(structure[0]).toContain("noshell/action.yml");
        expect(structure[0]).toContain("declares no shell");
        const actionFailures = syntaxFailures(actionBlocks);
        expect(actionFailures).toHaveLength(1);
        expect(actionFailures[0]).toContain("broken/action.yml");
        expect(actionFailures[0]).toContain("planted step");
        expect(actionFailures[0]).toContain("failed bash -n");
      } finally {
        rmSync(actionsDir, { recursive: true, force: true });
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  test("shell resolution: step shell wins over job defaults over workflow defaults, and a known non-bash shell is collected but not bash-checked", () => {
    const source = `name: shells
on: workflow_dispatch
defaults:
  run:
    shell: pwsh
jobs:
  job-default-bash:
    runs-on: ubuntu-latest
    defaults:
      run:
        shell: bash
    steps:
      - name: from job default
        run: echo job
  workflow-default:
    runs-on: ubuntu-latest
    steps:
      - name: workflow default pwsh is skipped
        run: if (Test-Path x) { echo y }
      - name: from step bash
        shell: bash
        run: echo step
      - name: from bash with flags
        shell: bash --noprofile --norc -eo pipefail {0}
        run: echo flags
`;
    const inputs: GateInputs = { workflows: [{ file: "shells.yml", source }], actions: [] };
    const blocks = collectRunBlocks(inputs);
    expect(blocks.map((block) => `${block.where}:${block.name}:${block.shell}`)).toEqual([
      "job job-default-bash step 1:from job default:bash",
      "job workflow-default step 1:workflow default pwsh is skipped:pwsh",
      "job workflow-default step 2:from step bash:bash",
      "job workflow-default step 3:from bash with flags:bash --noprofile --norc -eo pipefail {0}",
    ]);
    expect(gateStructureProblems(inputs)).toEqual([]);
    expect(syntaxFailures(blocks)).toEqual([]);
  });

  test("no silent skips: the listed non-POSIX shells are allowed and skipped; an unknown shell is refused; sh blocks use sh -n", () => {
    for (const shell of ["pwsh", "powershell", "cmd", "python"]) {
      const inputs: GateInputs = {
        workflows: [{ file: `${shell}.yml`, source: plantedWorkflow("if (Test-Path x) { echo y }", shell) }],
        actions: [],
      };
      expect(collectRunBlocks(inputs), `${shell} block was not collected`).toHaveLength(1);
      expect(gateStructureProblems(inputs), `${shell} must be an explicitly allowed shell`).toEqual([]);
      expect(syntaxFailures(collectRunBlocks(inputs)), `${shell} is not parsed by this gate`).toEqual([]);
    }

    const unknownInputs: GateInputs = {
      workflows: [{ file: "unknown.yml", source: plantedWorkflow("echo hi", "fish") }],
      actions: [],
    };
    const unknownProblems = gateStructureProblems(unknownInputs);
    expect(unknownProblems).toHaveLength(1);
    expect(unknownProblems[0]).toContain("unknown.yml");
    expect(unknownProblems[0]).toContain('"fish"');
    expect(unknownProblems[0]).toContain("unrecognized shell");

    const shInputs: GateInputs = {
      workflows: [
        { file: "sh-clean.yml", source: plantedWorkflow("echo hi", "sh") },
        { file: "sh-broken.yml", source: plantedWorkflow('echo "unterminated', "sh") },
      ],
      actions: [],
    };
    expect(gateStructureProblems(shInputs)).toEqual([]);
    const shBlocks = collectRunBlocks(shInputs);
    expect(shBlocks).toHaveLength(2);
    const shFailures = syntaxFailures(shBlocks);
    expect(shFailures).toHaveLength(1);
    expect(shFailures[0]).toContain("sh-broken.yml");
    expect(shFailures[0]).toContain("failed sh -n");
  });
});
