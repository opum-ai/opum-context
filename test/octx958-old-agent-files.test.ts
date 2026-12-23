/**
 * OCTX-958: agent files written by 0.15.1 and left unedited are ours, only outdated — the normal
 * command updates them without --force, `--check` exits 6 naming the normal command, and a single
 * changed byte keeps the protected hand-edit discipline. The four real released files are copied
 * byte-for-byte under fixtures/octx958-0.15.1; CLAUDE.md and AGENTS.md there are used as test input.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { runAgents } from "../src/commands/agents";
import { applyAntigravityBridge } from "../src/commands/antigravity-bridge";
import { applyHermesBridge } from "../src/commands/hermes-bridge";
import { buildNudgeBody, buildSkillDoc, CLAUDE_MD_REL_PATH, SKILL_REL_PATH } from "../src/core/agent-bridge";
import { buildGeminiContextDoc, GEMINI_MD_REL_PATH } from "../src/core/antigravity-bridge";
import { AGENTS_MD_REL_PATH, buildCodexSkillDoc, CODEX_SKILL_REL_PATH } from "../src/core/codex-bridge";
import { buildHermesContextDoc, HERMES_CONTEXT_REL_PATH } from "../src/core/hermes-bridge";
import { leftoverSkillPaths } from "../src/core/migrate";
import { isUneditedOldAgentFile, OLD_AGENT_FILE_DIGESTS } from "../src/core/old-agent-files";
import type { OutputContext } from "../src/output";
import { capture } from "./helpers";

const OLD_DIR = join(import.meta.dir, "fixtures", "octx958-old");
const NEW_DIR = join(import.meta.dir, "fixtures", "octx958-0.15.1");
const oldFixture = (name: string): string => readFileSync(join(OLD_DIR, name), "utf8");
const fixture = (name: string): string => readFileSync(join(NEW_DIR, name), "utf8");

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "octx958-old-"));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function write(rel: string, contents: string): void {
  const abs = join(root, rel);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, contents);
}
const read = (rel: string): string => readFileSync(join(root, rel), "utf8");

interface AgentsOutput {
  readonly code: number;
  readonly files: ReadonlyArray<{ readonly path: string; readonly action: string }>;
}

async function agents(
  args: string[] = [],
  mode: OutputContext["mode"] = "json",
): Promise<AgentsOutput & { readonly printed: string }> {
  const stdout = capture();
  const code = await runAgents({ root, output: { mode, color: false }, args, stdout });
  const printed = stdout.text();
  const files =
    mode === "json"
      ? (JSON.parse(printed) as { data: { files: ReadonlyArray<{ path: string; action: string }> } }).data.files
      : [];
  return { code, files, printed };
}

function actionOf(result: AgentsOutput, path: string): string | undefined {
  return result.files.find((file) => file.path === path)?.action;
}

const CLAUDE_PROSE_BEFORE = "# My rules\n\nMy own text above.\n\n";
const CLAUDE_PROSE_AFTER = "\nMy own text below.\n";
const AGENTS_PROSE_BEFORE = "# My rules\n\nMy own text above.\n\n";

describe("files written by 0.15.1 are recognised by digest as ours, only outdated", () => {
  test("the digest list holds the four 0.15.1 files with their version", () => {
    expect(OLD_AGENT_FILE_DIGESTS.map((entry) => [entry.kind, entry.version]).sort()).toEqual([
      ["claude-skill", "0.15.1"],
      ["codex-skill", "0.15.1"],
      ["gemini", "0.15.1"],
      ["hermes", "0.15.1"],
    ]);
    expect(isUneditedOldAgentFile("claude-skill", fixture("claude-skill.md"))).toBe(true);
    expect(isUneditedOldAgentFile("codex-skill", fixture("codex-skill.md"))).toBe(true);
    expect(isUneditedOldAgentFile("gemini", fixture("GEMINI.md"))).toBe(true);
    expect(isUneditedOldAgentFile("hermes", fixture("hermes.md"))).toBe(true);
  });

  test("migrate recognises the exact old Claude, plugin and Codex skill bytes by their footers", async () => {
    write(".claude/skills/oldlore/SKILL.md", oldFixture("claude-skill.md"));
    expect(
      await leftoverSkillPaths(root, [".claude/skills/oldlore/SKILL.md"], [".claude/skills/lore/SKILL.md"]),
    ).toEqual([".claude/skills/oldlore/SKILL.md"]);

    rmSync(join(root, ".claude"), { recursive: true, force: true });
    write(".claude/skills/oldlore/SKILL.md", oldFixture("plugin-skill.md"));
    expect(
      await leftoverSkillPaths(root, [".claude/skills/oldlore/SKILL.md"], [".claude/skills/lore/SKILL.md"]),
    ).toEqual([".claude/skills/oldlore/SKILL.md"]);

    write(".codex/skills/lore/SKILL.md", fixture("codex-skill.md"));
    expect(await leftoverSkillPaths(root)).toEqual([".codex/skills/lore/SKILL.md"]);
  });

  test("0.15.1 Claude skill and managed block: --check exits 6 naming agents, plain updates both, second run changes nothing", async () => {
    write(SKILL_REL_PATH, fixture("claude-skill.md"));
    write(CLAUDE_MD_REL_PATH, fixture("CLAUDE.md"));

    const checked = await agents(["--check"], "plain");
    expect(checked.code).toBe(6);
    expect(checked.printed).toContain("out-of-date");
    expect(checked.printed).toContain(`out-of-date ${SKILL_REL_PATH}`);
    expect(checked.printed).toContain("run `opum-context agents` to regenerate (exit 6)");
    expect(checked.printed).not.toContain("--force");
    expect(checked.printed).toContain(`out-of-date ${CLAUDE_MD_REL_PATH}`);
    expect(read(SKILL_REL_PATH)).toBe(fixture("claude-skill.md"));
    expect(read(CLAUDE_MD_REL_PATH)).toBe(fixture("CLAUDE.md"));

    const plain = await agents([]);
    expect(plain.code).toBe(0);
    expect(actionOf(plain, SKILL_REL_PATH)).toBe("updated");
    expect(actionOf(plain, CLAUDE_MD_REL_PATH)).toBe("updated");
    expect(read(SKILL_REL_PATH)).toBe(buildSkillDoc());
    const afterPlain = read(CLAUDE_MD_REL_PATH);
    expect(afterPlain.startsWith(CLAUDE_PROSE_BEFORE)).toBe(true);
    expect(afterPlain.endsWith(CLAUDE_PROSE_AFTER)).toBe(true);
    expect(afterPlain).toContain(buildNudgeBody("repo"));
    expect(afterPlain).not.toContain("This repo uses **lore**");

    const skillBytes = read(SKILL_REL_PATH);
    const claudeBytes = afterPlain;
    const second = await agents([]);
    expect(second.code).toBe(0);
    expect(second.files.every((file) => file.action === "unchanged")).toBe(true);
    expect(read(SKILL_REL_PATH)).toBe(skillBytes);
    expect(read(CLAUDE_MD_REL_PATH)).toBe(claudeBytes);
    const clean = await agents(["--check"]);
    expect(clean.code).toBe(0);
    expect(clean.files.every((file) => file.action === "unchanged")).toBe(true);
  });

  test("one changed byte in the old Claude skill stays protected under --check and plain", async () => {
    const edited = fixture("claude-skill.md").replace("lore — OKF", "Lore — OKF");
    expect(edited).not.toBe(fixture("claude-skill.md"));
    write(SKILL_REL_PATH, edited);

    const checked = await agents(["--check"]);
    expect(checked.code).toBe(6);
    expect(actionOf(checked, SKILL_REL_PATH)).toBe("protected");

    const plain = await agents([]);
    expect(plain.code).toBe(0);
    expect(actionOf(plain, SKILL_REL_PATH)).toBe("protected");
    expect(read(SKILL_REL_PATH)).toBe(edited);
  });

  test("CRLF line ends on an otherwise unedited old Claude skill are still ours", async () => {
    write(SKILL_REL_PATH, fixture("claude-skill.md").replace(/\n/g, "\r\n"));
    const checked = await agents(["--check"]);
    expect(checked.code).toBe(6);
    expect(actionOf(checked, SKILL_REL_PATH)).toBe("updated");
    const plain = await agents([]);
    expect(plain.code).toBe(0);
    expect(actionOf(plain, SKILL_REL_PATH)).toBe("updated");
    expect(read(SKILL_REL_PATH)).toBe(buildSkillDoc());
  });

  test("0.15.1 Codex skill and AGENTS.md block: --check exits 6, plain updates both, second run changes nothing", async () => {
    write(CODEX_SKILL_REL_PATH, fixture("codex-skill.md"));
    const agentsProseAfter = "\nMy own text below.\n";
    write(AGENTS_MD_REL_PATH, `${fixture("AGENTS.md")}${agentsProseAfter}`);

    const checked = await agents(["--check"], "plain");
    expect(checked.code).toBe(6);
    expect(checked.printed).toContain(`out-of-date ${CODEX_SKILL_REL_PATH}`);
    expect(checked.printed).toContain("run `opum-context agents` to regenerate (exit 6)");
    expect(checked.printed).not.toContain("--force");
    expect(read(CODEX_SKILL_REL_PATH)).toBe(fixture("codex-skill.md"));

    const plain = await agents([]);
    expect(plain.code).toBe(0);
    expect(actionOf(plain, CODEX_SKILL_REL_PATH)).toBe("updated");
    expect(actionOf(plain, AGENTS_MD_REL_PATH)).toBe("updated");
    expect(read(CODEX_SKILL_REL_PATH)).toBe(buildCodexSkillDoc());
    const afterPlain = read(AGENTS_MD_REL_PATH);
    expect(afterPlain.startsWith(AGENTS_PROSE_BEFORE)).toBe(true);
    expect(afterPlain.endsWith(agentsProseAfter)).toBe(true);
    expect(afterPlain).not.toContain("This repo uses **lore**");

    const skillBytes = read(CODEX_SKILL_REL_PATH);
    const agentsBytes = afterPlain;
    const second = await agents([]);
    expect(second.code).toBe(0);
    expect(second.files.every((file) => file.action === "unchanged")).toBe(true);
    expect(read(CODEX_SKILL_REL_PATH)).toBe(skillBytes);
    expect(read(AGENTS_MD_REL_PATH)).toBe(agentsBytes);
    const clean = await agents(["--check"]);
    expect(clean.code).toBe(0);
  });

  test("one changed byte in the old Codex skill stays protected", async () => {
    const edited = fixture("codex-skill.md").replace("Lore — OKF", "lore — OKF");
    write(CODEX_SKILL_REL_PATH, edited);
    const checked = await agents(["--check"]);
    expect(checked.code).toBe(6);
    expect(actionOf(checked, CODEX_SKILL_REL_PATH)).toBe("protected");
    const plain = await agents([]);
    expect(plain.code).toBe(0);
    expect(actionOf(plain, CODEX_SKILL_REL_PATH)).toBe("protected");
    expect(read(CODEX_SKILL_REL_PATH)).toBe(edited);
  });

  test("0.15.1 GEMINI.md: check would update it, plain init bridge updates it, second run changes nothing", () => {
    write(GEMINI_MD_REL_PATH, fixture("GEMINI.md"));
    const checked = applyAntigravityBridge({ root, force: false, check: true });
    expect(checked.files).toEqual([{ path: GEMINI_MD_REL_PATH, action: "updated" }]);
    expect(read(GEMINI_MD_REL_PATH)).toBe(fixture("GEMINI.md"));

    const plain = applyAntigravityBridge({ root, force: false, check: false });
    expect(plain.files).toEqual([{ path: GEMINI_MD_REL_PATH, action: "updated" }]);
    expect(read(GEMINI_MD_REL_PATH)).toBe(buildGeminiContextDoc());

    const bytes = read(GEMINI_MD_REL_PATH);
    const second = applyAntigravityBridge({ root, force: false, check: false });
    expect(second.files).toEqual([{ path: GEMINI_MD_REL_PATH, action: "unchanged" }]);
    expect(read(GEMINI_MD_REL_PATH)).toBe(bytes);
    const clean = applyAntigravityBridge({ root, force: false, check: true });
    expect(clean.files).toEqual([{ path: GEMINI_MD_REL_PATH, action: "unchanged" }]);
  });

  test("one changed byte in the old GEMINI.md stays protected", () => {
    const edited = fixture("GEMINI.md").replace("Lore — OKF", "lore — OKF");
    write(GEMINI_MD_REL_PATH, edited);
    const checked = applyAntigravityBridge({ root, force: false, check: true });
    expect(checked.files).toEqual([{ path: GEMINI_MD_REL_PATH, action: "protected" }]);
    const plain = applyAntigravityBridge({ root, force: false, check: false });
    expect(plain.files).toEqual([{ path: GEMINI_MD_REL_PATH, action: "protected" }]);
    expect(read(GEMINI_MD_REL_PATH)).toBe(edited);
  });

  test("0.15.1 .hermes.md: check would update it, plain init bridge updates it, second run changes nothing", () => {
    write(HERMES_CONTEXT_REL_PATH, fixture("hermes.md"));
    const checked = applyHermesBridge({ root, force: false, check: true });
    expect(checked.files).toEqual([{ path: HERMES_CONTEXT_REL_PATH, action: "updated" }]);
    expect(read(HERMES_CONTEXT_REL_PATH)).toBe(fixture("hermes.md"));

    const plain = applyHermesBridge({ root, force: false, check: false });
    expect(plain.files).toEqual([{ path: HERMES_CONTEXT_REL_PATH, action: "updated" }]);
    expect(read(HERMES_CONTEXT_REL_PATH)).toBe(buildHermesContextDoc());

    const bytes = read(HERMES_CONTEXT_REL_PATH);
    const second = applyHermesBridge({ root, force: false, check: false });
    expect(second.files).toEqual([{ path: HERMES_CONTEXT_REL_PATH, action: "unchanged" }]);
    expect(read(HERMES_CONTEXT_REL_PATH)).toBe(bytes);
    const clean = applyHermesBridge({ root, force: false, check: true });
    expect(clean.files).toEqual([{ path: HERMES_CONTEXT_REL_PATH, action: "unchanged" }]);
  });

  test("one changed byte in the old .hermes.md stays protected", () => {
    const edited = fixture("hermes.md").replace("Lore — OKF", "lore — OKF");
    write(HERMES_CONTEXT_REL_PATH, edited);
    const checked = applyHermesBridge({ root, force: false, check: true });
    expect(checked.files).toEqual([{ path: HERMES_CONTEXT_REL_PATH, action: "protected" }]);
    const plain = applyHermesBridge({ root, force: false, check: false });
    expect(plain.files).toEqual([{ path: HERMES_CONTEXT_REL_PATH, action: "protected" }]);
    expect(read(HERMES_CONTEXT_REL_PATH)).toBe(edited);
  });
});
