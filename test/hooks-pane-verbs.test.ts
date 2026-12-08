/**
 * OCTX-827: the Lore pane (hooks/register.tsx) shells out to the CLI by verb. When `context` and
 * `tasks` were renamed `pack` and `rollup`, the pane's `runLore($, root, ["tasks", ...])` call was
 * missed by every grep and by every bun test, because the pane's own tests (tests/) run only inside
 * the Claude Code engine, not under `bun test` (bunfig.toml pathIgnorePatterns). This test reads
 * the pane source and requires every literal verb it passes to `runLore` to be a real manifest
 * command, so a renamed verb cannot strand the pane again.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { manifestCommandNames } from "../src/core/manifest";

const PANE_SOURCE = readFileSync(join(import.meta.dir, "..", "hooks", "register.tsx"), "utf8");

/** Every `runLore($, <root>, ["<verb>", ...])` call whose argv is an inline array literal. */
function literalVerbs(source: string): string[] {
  const verbs: string[] = [];
  for (const match of source.matchAll(/runLore\(\s*\$\s*,\s*[^,]+,\s*\[\s*"([a-z][a-z-]*)"/g)) {
    verbs.push(match[1] as string);
  }
  return verbs;
}

describe("the Lore pane only runs verbs the CLI still has", () => {
  const verbs = literalVerbs(PANE_SOURCE);

  test("the scan finds the pane's inline verbs (a positive control, not an empty pass)", () => {
    expect(verbs.length).toBeGreaterThanOrEqual(6);
    expect(verbs).toContain("read");
    expect(verbs).toContain("rollup");
  });

  test("every inline verb is a manifest command", () => {
    const known = new Set(manifestCommandNames());
    const unknown = verbs.filter((verb) => !known.has(verb));
    expect(unknown).toEqual([]);
  });
});
