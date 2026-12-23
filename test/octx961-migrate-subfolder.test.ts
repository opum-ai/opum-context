/**
 * OCTX-961: `migrate` started below the workspace must not report "Nothing to migrate" while the old
 * folder sits in a parent inside the same git repository. It writes nothing and names that folder.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { run } from "../src/cli";
import { capture, gitRun } from "./helpers";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture(files: Record<string, string>, git = true): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "octx961-subfolder-")));
  roots.push(root);
  for (const [path, contents] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), contents);
  }
  if (git) {
    gitRun(root, ["init", "-q"]);
    gitRun(root, ["-c", "user.email=t@example.com", "-c", "user.name=T", "add", "-A"]);
    gitRun(root, ["-c", "user.email=t@example.com", "-c", "user.name=T", "commit", "-qm", "base"]);
  }
  return root;
}

/** Every file below `root` outside `.git`, with its bytes, and git's index entries. */
function state(root: string): { files: Record<string, string>; index: string } {
  const files: Record<string, string> = {};
  for (const path of (readdirSync(root, { recursive: true }) as string[]).sort()) {
    const name = path.replaceAll("\\", "/");
    if (name === ".git" || name.startsWith(".git/")) continue;
    try {
      files[name] = readFileSync(join(root, path), "utf8");
    } catch {
      files[name] = "<directory>";
    }
  }
  const index = Bun.spawnSync(["git", "ls-files", "-s"], { cwd: root, stdout: "pipe", stderr: "pipe" });
  return { files, index: index.stdout.toString() };
}

async function migrate(cwd: string, args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  const stdout = capture();
  const stderr = capture();
  const before = process.cwd();
  process.chdir(cwd);
  try {
    const code = await run(["bun", "opum-context", "migrate", ...args], { stdout, stderr });
    return { code, stdout: stdout.text(), stderr: stderr.text() };
  } finally {
    process.chdir(before);
  }
}

const OLD = { ".lore/config.toml": 'root = "docs"\n', "docs/sub/page.md": "page\n" };
const NEW = { ".opum/context/config.toml": 'root = "docs"\n', "docs/sub/page.md": "page\n" };

describe("migrate started in a subfolder", () => {
  for (const below of ["docs", "docs/sub"]) {
    for (const args of [[], ["--dry-run"], ["--json"], ["--dry-run", "--json"]]) {
      test(`${below} ${args.join(" ")}: exit 3, naming the folder, nothing changed`, async () => {
        const root = fixture(OLD);
        const before = state(root);
        const result = await migrate(join(root, below), args);
        expect(result.code).toBe(3);
        expect(result.stdout).toBe("");
        if (args.includes("--json")) {
          const error = JSON.parse(result.stderr) as { error_type: string; message: string; hint: string };
          expect(error.error_type).toBe("not_found");
          expect(error.message).toContain(join(root, ".lore"));
          expect(error.hint).toBe(`run \`opum-context migrate\` in ${root}`);
        } else {
          expect(result.stderr).toContain(join(root, ".lore"));
          expect(result.stderr).toContain(`run \`opum-context migrate\` in ${root}`);
        }
        expect(state(root)).toEqual(before);
      });
    }
  }

  test("a parent that is already migrated: exit 0 as today", async () => {
    const root = fixture(NEW);
    const result = await migrate(join(root, "docs"), ["--json"]);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain('"nothing-to-migrate"');
  });

  test("no old folder anywhere: exit 0 as today", async () => {
    const root = fixture({ "docs/sub/page.md": "page\n" });
    const result = await migrate(join(root, "docs/sub"), ["--json"]);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain('"nothing-to-migrate"');
  });

  test("outside a git repository: exit 0 as today", async () => {
    const root = fixture(OLD, false);
    const result = await migrate(join(root, "docs"), ["--json"]);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain('"nothing-to-migrate"');
  });

  test("an old folder above the top of the repository is not looked at", async () => {
    const root = fixture({ ".lore/config.toml": "", "inner/docs/page.md": "page\n" }, false);
    gitRun(join(root, "inner"), ["init", "-q"]);
    const result = await migrate(join(root, "inner/docs"), ["--json"]);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain('"nothing-to-migrate"');
  });

  test("a workspace that is a subfolder of a larger repository still migrates", async () => {
    const root = fixture({ "packages/a/.lore/config.toml": 'root = "docs"\n' });
    const result = await migrate(join(root, "packages/a"), ["--json"]);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain('"migrated"');
    expect(state(root).files["packages/a/.opum/context/config.toml"]).toBe('root = "docs"\n');
  });
});
