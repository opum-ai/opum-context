/**
 * published-package.test.ts — the root launcher is published without `patchedDependencies`
 * (OCTX-1002), and nothing else of its manifest is lost. Runs the real script and a real `npm pack`
 * in a copy of the files the launcher ships. Some npm versions drop the field themselves (12.2.2
 * does; the one that packed 1.0.1 did not), so the file the script writes is checked first.
 */
import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");
const repository = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
const workflow = readFileSync(join(ROOT, ".github", "workflows", "release.yml"), "utf8").replace(/\r\n/g, "\n");

describe("the published package.json", () => {
  test.skipIf(process.platform === "win32")(
    "a pack after the script lacks exactly patchedDependencies; the repository keeps it",
    () => {
      const dir = mkdtempSync(join(tmpdir(), "octx1002-pack-"));
      try {
        for (const file of ["package.json", "README.md", "LICENSE", "bin"]) {
          cpSync(join(ROOT, file), join(dir, file), { recursive: true });
        }
        const run = (command: string, args: string[]) => {
          // npm's own cache and logs stay in the copy, never in the home folder.
          const env = { ...process.env, npm_config_cache: join(dir, "npm-cache"), npm_config_update_notifier: "false" };
          const result = spawnSync(command, args, { cwd: dir, encoding: "utf8", env });
          expect(result.status, result.stderr).toBe(0);
          return result.stdout;
        };
        run("node", [join(ROOT, "scripts", "published-manifest.mjs")]);
        const { patchedDependencies, ...expected } = repository;
        expect(patchedDependencies).toBeDefined();
        expect(JSON.parse(readFileSync(join(dir, "package.json"), "utf8"))).toEqual(expected);
        run("npm", ["pack", "--ignore-scripts", "--offline"]);
        const packed = JSON.parse(
          run("tar", ["-xzOf", `opum-ai-context-${repository.version}.tgz`, "package/package.json"]),
        );
        expect(packed).toEqual(expected);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
    60_000,
  );

  test("both launcher packs in release.yml run the script first", () => {
    const packs = [...workflow.matchAll(/^ *npm pack --pack-destination "\$PWD\/dist-npm" \.$/gm)];
    const prepared = [
      ...workflow.matchAll(
        /node scripts\/published-manifest\.mjs\n *npm pack --pack-destination "\$PWD\/dist-npm" \.\n *git checkout -- package\.json/g,
      ),
    ];
    expect(packs).toHaveLength(2);
    expect(prepared).toHaveLength(2);
  });
});
