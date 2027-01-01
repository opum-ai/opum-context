/**
 * octx1008-one-question-source.test.ts — outside the one module, nobody starts `git` (OCTX-1008).
 *
 * Every QUESTION to git goes through the one question in `src/adapters/git.ts`, which carries the
 * fixed settings; the writes on the user's order (`add`/`commit`/`update-index`) go through that
 * module's write seams. This test reads the source so a new git start elsewhere cannot slip in
 * unguarded: the only files allowed to name a git start are `src/adapters/git.ts` itself.
 */

import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

/** Every `.ts` file under `src/`, recursively. */
function sourceFiles(): string[] {
  const found: string[] = [];
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) walk(path);
      else if (name.endsWith(".ts")) found.push(path);
    }
  };
  walk(join(import.meta.dir, "..", "src"));
  return found;
}

/** A start of the `git` program: the child seam, a start plan, or a direct `Bun.spawn` of it. */
const GIT_STARTS = [/childAnswer\(\s*"git"/, /planStart\(\s*"git"/, /spawnSync\(\s*"git"/, /Bun\.spawnSync\(\s*"git"/];

describe("outside the one module, nobody starts git directly", () => {
  test("src/adapters/git.ts is the only file that names a git start", () => {
    const offenders: string[] = [];
    for (const file of sourceFiles()) {
      if (file.endsWith(join("adapters", "git.ts"))) continue;
      const source = readFileSync(file, "utf8");
      for (const pattern of GIT_STARTS) {
        if (pattern.test(source)) offenders.push(file);
      }
    }
    expect(offenders).toEqual([]);
  });
});
