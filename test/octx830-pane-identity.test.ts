/**
 * OCTX-830 (DEC-317 Q6, Q9): the plugin is `opum-context`, and the pane, its tool and its state
 * atoms carry that identity. The pane's own tests (tests/) run only inside the Claude Code engine,
 * not under `bun test`, so nothing there guards the names. This reads the pane source and the
 * plugin manifest and requires them to agree: the tool id is `mcp__<plugin>__dashboard`, so a
 * plugin rename that missed one of them silently points the skill at a tool that does not exist.
 */
import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { PLUGIN_SKILL_REL_PATH } from "../src/core/agent-bridge";

const ROOT = join(import.meta.dir, "..");
const PANE_SOURCE = readFileSync(join(ROOT, "hooks", "register.tsx"), "utf8");
const MANIFEST = JSON.parse(readFileSync(join(ROOT, ".claude-plugin", "plugin.json"), "utf8")) as {
  name: string;
  description: string;
};
const TYPES = readFileSync(join(ROOT, "types", "index.d.ts"), "utf8");

describe("the pane, its tool and its atoms carry the plugin's name", () => {
  test("the plugin is named opum-context", () => {
    expect(MANIFEST.name).toBe("opum-context");
    expect(MANIFEST.description).toContain("Context pane");
    expect(MANIFEST.description).not.toContain("Lore pane");
  });

  test("the pane id is context-pane and every ui.open title is Context", () => {
    expect(PANE_SOURCE).toContain('const PANE = "context-pane";');
    const titles = [...PANE_SOURCE.matchAll(/\$\.ui\.open\(\{[^}]*title: "([^"]*)"/g)].map((m) => m[1]);
    // A positive control: the scan must have found the pane's open calls, not read nothing.
    expect(titles.length).toBeGreaterThanOrEqual(2);
    expect(titles.every((title) => title === "Context")).toBe(true);
    expect(PANE_SOURCE).not.toMatch(/PANE = "lore-pane"/);
  });

  test("the tool id is mcp__<manifest name>__dashboard", () => {
    expect(PANE_SOURCE).toContain(`const TOOL = \`mcp__${MANIFEST.name}__\${TOOL_NAME}\` as const;`);
    expect(PANE_SOURCE).toContain('const TOOL_NAME = "dashboard";');
  });

  test("all five state atoms are keyed under the manifest's plugin name, and none under the old one", () => {
    const atoms = [...PANE_SOURCE.matchAll(/atom\(\{ plugin: "([^"]+)", key: "([^"]+)" \}/g)].map((m) => ({
      plugin: m[1],
      key: m[2],
    }));
    expect(atoms.map((a) => a.key).sort()).toEqual(["catalog", "doc", "edits", "pane", "view"]);
    expect(atoms.every((a) => a.plugin === MANIFEST.name)).toBe(true);
    expect(TYPES).toContain(`"${MANIFEST.name}": { view: View;`);
    expect(PANE_SOURCE).not.toMatch(/plugin: "opum-lore"/);
    expect(PANE_SOURCE).not.toMatch(/mcp__opum-lore__/);
  });

  test("the generated plugin skill lives at the path the builder names, and it exists", () => {
    expect(PLUGIN_SKILL_REL_PATH).toBe("skills/context/SKILL.md");
    expect(existsSync(join(ROOT, PLUGIN_SKILL_REL_PATH))).toBe(true);
    expect(existsSync(join(ROOT, "skills", "lore"))).toBe(false);
  });
});
