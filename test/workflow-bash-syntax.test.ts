import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as yaml from "js-yaml";

/**
 * OCTX-944 N1: every `run:` block in a GitHub workflow that bash executes — one declaring
 * `shell: bash` (or `bash <flags> {0}`), or the default shell, which is bash on non-Windows
 * runners — must parse. `bash -n` reads syntax only and executes nothing.
 *
 * The N2 defect in release-verify.yml was an unbalanced quote inside a single-quoted node script:
 * the step sat unparseable on a candidate route no test executed. A generic parse gate over every
 * workflow block catches the next such defect before it can be baked into a candidate commit S
 * (under DEC-317 (a47) a latent defect found after S means a new candidate).
 */

const WORKFLOWS_DIR = join(import.meta.dir, "..", ".github", "workflows");
const WORKFLOW_FILE = /\.ya?ml$/u;

type RunBlock = {
  file: string;
  jobId: string;
  stepIndex: number;
  name: string;
  shell: string;
  run: string;
};

type WorkflowSource = { file: string; source: string };

/** The effective shell of a step: step `shell:`, else job `defaults.run.shell`, else workflow `defaults.run.shell`, else GitHub's runner default. */
function effectiveShell(doc: unknown, job: unknown, step: unknown): string {
  const d = doc as { defaults?: { run?: { shell?: unknown } } };
  const j = job as { defaults?: { run?: { shell?: unknown } } };
  const s = step as { shell?: unknown };
  return String(s.shell ?? j?.defaults?.run?.shell ?? d?.defaults?.run?.shell ?? "default");
}

/** True when the resolved shell is the default or a `bash` shell (`bash`, `bash -e {0}`, ...). */
function isBashShell(shell: string): boolean {
  if (shell === "default") return true;
  return String(shell).trim().split(/\s+/u)[0]?.toLowerCase() === "bash";
}

function collectBashRunBlocks(files: ReadonlyArray<WorkflowSource>): RunBlock[] {
  const blocks: RunBlock[] = [];
  for (const { file, source } of files) {
    const doc = yaml.load(source, { schema: yaml.JSON_SCHEMA }) as {
      jobs?: Record<string, { defaults?: { run?: { shell?: unknown } }; steps?: unknown[] }>;
    };
    for (const [jobId, job] of Object.entries(doc?.jobs ?? {})) {
      for (const [stepIndex, step] of (job?.steps ?? []).entries()) {
        const s = step as { run?: unknown; name?: unknown };
        if (typeof s?.run !== "string") continue;
        const shell = effectiveShell(doc, job, step);
        if (!isBashShell(shell)) continue;
        blocks.push({
          file,
          jobId,
          stepIndex,
          name: String(s.name ?? "(unnamed)"),
          shell,
          run: s.run,
        });
      }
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

function bashSyntaxFailures(blocks: ReadonlyArray<RunBlock>): string[] {
  const failures: string[] = [];
  for (const block of blocks) {
    const parsed = spawnSync("bash", ["-n"], { input: block.run, encoding: "utf8" });
    if (parsed.status !== 0) {
      const detail = parsed.error ? parsed.error.message : String(parsed.stderr).trim();
      failures.push(
        `${block.file} :: ${block.jobId} step ${block.stepIndex + 1} (${block.name}; shell=${block.shell}) ` +
          `failed bash -n (exit ${parsed.status}): ${detail}`,
      );
    }
  }
  return failures;
}

/** A synthetic workflow source carrying one run block (or a given full YAML body). */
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

describe("every bash or default-shell run: block in every workflow parses (OCTX-944 N1)", () => {
  test("the real workflows' bash and default-shell run: blocks all pass bash -n", () => {
    const files = readWorkflowFiles(WORKFLOWS_DIR);
    const blocks = collectBashRunBlocks(files);
    // Positive count: an empty collection would pass vacuously.
    expect(
      blocks.length,
      `read ${blocks.length} bash/default run: block(s) from ${files.length} workflow file(s)`,
    ).toBeGreaterThan(0);
    const failures = bashSyntaxFailures(blocks);
    expect(failures, `${failures.length} of ${blocks.length} run: blocks failed bash -n`).toEqual([]);
  }, 60_000);

  test("positive control: a planted unbalanced quote fails whether the shell is bash or the default", () => {
    const dir = mkdtempSync(join(tmpdir(), "octx944-gate-"));
    try {
      writeFileSync(join(dir, "broken-default.yml"), plantedWorkflow('echo "unterminated'));
      writeFileSync(join(dir, "broken-bash.yml"), plantedWorkflow('echo "unterminated', "bash"));
      writeFileSync(join(dir, "clean.yml"), plantedWorkflow('echo "closed"'));
      const files = readWorkflowFiles(dir);
      expect(files.map((file) => file.file)).toEqual(["broken-bash.yml", "broken-default.yml", "clean.yml"]);
      const blocks = collectBashRunBlocks(files);
      expect(blocks).toHaveLength(3);
      const failures = bashSyntaxFailures(blocks);
      expect(failures, "planted unbalanced quotes under both shells must fail").toHaveLength(2);
      const joined = failures.join("\n");
      expect(joined).toContain("broken-default.yml");
      expect(joined).toContain("broken-bash.yml");
      expect(joined).not.toContain("clean.yml");
      expect(joined).toContain("planted step");
      expect(joined).toContain("failed bash -n");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  test("shell resolution: step shell wins over job defaults over workflow defaults, and non-bash shells are skipped", () => {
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
    const blocks = collectBashRunBlocks([{ file: "shells.yml", source }]);
    expect(blocks.map((block) => `${block.jobId}:${block.name}:${block.shell}`)).toEqual([
      "job-default-bash:from job default:bash",
      "workflow-default:from step bash:bash",
      "workflow-default:from bash with flags:bash --noprofile --norc -eo pipefail {0}",
    ]);
    expect(bashSyntaxFailures(blocks)).toEqual([]);
  });
});
