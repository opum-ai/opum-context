/**
 * OCTX-958: files and blocks written by 0.15.1 or by the earlier dev tree keep being recognised as
 * ours after the generated text switched to `opum-context`. The exact old bytes come from fixtures
 * captured from `git show origin/dev:` (the tracked generated files) or the origin/dev generators.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { runAgents } from "../src/commands/agents";
import { buildNudgeBody, buildSkillDoc, CLAUDE_MD_REL_PATH, SKILL_REL_PATH } from "../src/core/agent-bridge";
import { buildCodexSkillDoc, CODEX_SKILL_REL_PATH } from "../src/core/codex-bridge";
import { leftoverSkillPaths } from "../src/core/migrate";
import type { OutputContext } from "../src/output";
import { capture } from "./helpers";

const JSON_CTX: OutputContext = { mode: "json", color: false };
const OLD_DIR = join(import.meta.dir, "fixtures", "octx958-old");
const fixture = (name: string): string => readFileSync(join(OLD_DIR, name), "utf8");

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

async function agents(args: string[] = []): Promise<AgentsOutput> {
  const stdout = capture();
  const code = await runAgents({ root, output: JSON_CTX, args, stdout });
  const envelope = JSON.parse(stdout.text()) as {
    data: { files: ReadonlyArray<{ path: string; action: string }> };
  };
  return { code, files: envelope.data.files };
}

function actionOf(result: AgentsOutput, path: string): string | undefined {
  return result.files.find((file) => file.path === path)?.action;
}

describe("old generated files are recognised as ours", () => {
  test("migrate recognises the exact old Claude, plugin and Codex skill bytes by their footers", async () => {
    write(".claude/skills/oldlore/SKILL.md", fixture("claude-skill.md"));
    expect(
      await leftoverSkillPaths(root, [".claude/skills/oldlore/SKILL.md"], [".claude/skills/lore/SKILL.md"]),
    ).toEqual([".claude/skills/oldlore/SKILL.md"]);

    rmSync(join(root, ".claude"), { recursive: true, force: true });
    write(".claude/skills/oldlore/SKILL.md", fixture("plugin-skill.md"));
    expect(
      await leftoverSkillPaths(root, [".claude/skills/oldlore/SKILL.md"], [".claude/skills/lore/SKILL.md"]),
    ).toEqual([".claude/skills/oldlore/SKILL.md"]);

    write(".codex/skills/lore/SKILL.md", fixture("codex-skill.md"));
    expect(await leftoverSkillPaths(root)).toEqual([".codex/skills/lore/SKILL.md"]);
  });

  test("old Claude skill and managed block: --check exits 6, plain agents rewrites the block only, --force repairs the skill", async () => {
    write(SKILL_REL_PATH, fixture("claude-skill.md"));
    const proseBefore = "# Project memory\n\nKeep this prose.\n\n";
    const proseAfter = "\n\nKeep this trailing prose.\n";
    write(CLAUDE_MD_REL_PATH, `${proseBefore}${fixture("claude-block.md")}${proseAfter}`);

    const checked = await agents(["--check"]);
    expect(checked.code).toBe(6);
    expect(actionOf(checked, SKILL_REL_PATH)).toBe("protected");
    expect(actionOf(checked, CLAUDE_MD_REL_PATH)).toBe("updated");
    expect(read(SKILL_REL_PATH)).toBe(fixture("claude-skill.md"));
    expect(read(CLAUDE_MD_REL_PATH)).toContain("<!-- lore:agents:begin -->\nThis repo uses **lore**");

    const plain = await agents([]);
    expect(plain.code).toBe(0);
    expect(actionOf(plain, SKILL_REL_PATH)).toBe("protected");
    expect(actionOf(plain, CLAUDE_MD_REL_PATH)).toBe("updated");
    expect(read(SKILL_REL_PATH)).toBe(fixture("claude-skill.md"));
    const afterPlain = read(CLAUDE_MD_REL_PATH);
    expect(afterPlain.startsWith(proseBefore)).toBe(true);
    expect(afterPlain.endsWith(proseAfter)).toBe(true);
    expect(afterPlain).toContain(buildNudgeBody("repo"));

    const forced = await agents(["--force"]);
    expect(forced.code).toBe(0);
    expect(actionOf(forced, SKILL_REL_PATH)).toBe("updated");
    expect(actionOf(forced, CLAUDE_MD_REL_PATH)).toBe("unchanged");
    expect(read(SKILL_REL_PATH)).toBe(buildSkillDoc());

    const clean = await agents(["--check"]);
    expect(clean.code).toBe(0);
    expect(clean.files.every((file) => file.action === "unchanged")).toBe(true);

    const skillBytes = read(SKILL_REL_PATH);
    const claudeBytes = read(CLAUDE_MD_REL_PATH);
    const again = await agents(["--force"]);
    expect(again.code).toBe(0);
    expect(again.files.every((file) => file.action === "unchanged")).toBe(true);
    expect(read(SKILL_REL_PATH)).toBe(skillBytes);
    expect(read(CLAUDE_MD_REL_PATH)).toBe(claudeBytes);
  });

  test("an edited old skill is still protected", async () => {
    const edited = `${fixture("claude-skill.md")}\nhand edit\n`;
    write(SKILL_REL_PATH, edited);

    const checked = await agents(["--check"]);
    expect(checked.code).toBe(6);
    expect(actionOf(checked, SKILL_REL_PATH)).toBe("protected");

    const plain = await agents([]);
    expect(plain.code).toBe(0);
    expect(actionOf(plain, SKILL_REL_PATH)).toBe("protected");
    expect(read(SKILL_REL_PATH)).toBe(edited);
  });

  test("old Codex skill: --check exits 6 and --force repairs it, then a second run changes nothing", async () => {
    write(CODEX_SKILL_REL_PATH, fixture("codex-skill.md"));

    const checked = await agents(["--check"]);
    expect(checked.code).toBe(6);
    expect(actionOf(checked, CODEX_SKILL_REL_PATH)).toBe("protected");

    const forced = await agents(["--force"]);
    expect(forced.code).toBe(0);
    expect(actionOf(forced, CODEX_SKILL_REL_PATH)).toBe("updated");
    expect(read(CODEX_SKILL_REL_PATH)).toBe(buildCodexSkillDoc());

    const clean = await agents(["--check"]);
    expect(clean.code).toBe(0);

    const skillBytes = read(CODEX_SKILL_REL_PATH);
    const again = await agents(["--force"]);
    expect(again.code).toBe(0);
    expect(actionOf(again, CODEX_SKILL_REL_PATH)).toBe("unchanged");
    expect(read(CODEX_SKILL_REL_PATH)).toBe(skillBytes);
  });
});
