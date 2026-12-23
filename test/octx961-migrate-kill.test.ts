import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { MigrationStagingFailure, migrateDataDirectory } from "../src/core/migrate";
import { gitRun } from "./helpers";

/**
 * OCTX-961: `migrate` is stopped at every step with a real SIGKILL, run again (and the command it
 * prints is run through a shell exactly as printed), and must end where an undisturbed run ends.
 * Real git; every fixture is a temp directory.
 */

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture(): string {
  const root = mkdtempSync(join(tmpdir(), "octx961-kill-"));
  roots.push(root);
  return root;
}

function write(root: string, relPath: string, content: string): void {
  mkdirSync(dirname(join(root, relPath)), { recursive: true });
  writeFileSync(join(root, relPath), content);
}

const read = (root: string, relPath: string): string => readFileSync(join(root, relPath), "utf8");
const identity = ["-c", "user.email=t@example.com", "-c", "user.name=T"];

function output(cwd: string, args: string[]): string {
  const proc = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  if (proc.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${proc.stderr.toString("utf8")}`);
  return proc.stdout.toString("utf8");
}

const modeline = (schema: string) => `---\n# yaml-language-server: $schema=${schema}\n---\n`;

type Variant = "top" | "linked worktree" | "below the top" | "path with a space" | "autocrlf";

interface Workspace {
  /** The repository's (or worktree's) top. */
  readonly top: string;
  /** The workspace migrate runs in. */
  readonly root: string;
}

function workspace(variant: Variant, extra: Record<string, string> = {}): Workspace {
  let top = fixture();
  if (variant === "path with a space") {
    top = join(top, "work space");
    mkdirSync(top);
  }
  const sub = variant === "below the top" ? "sub" : ".";
  const tracked: Record<string, string> = {
    ".gitignore": "node_modules/\n.lore/cache/\n",
    "README.md": "# Readme\n",
    "CLAUDE.md": "# C\n\n<!-- lore:agents:begin -->\nData is in .lore/ today.\n<!-- lore:agents:end -->\n",
    ".lore/stories/one.md": modeline("../../.lore/schemas/story.schema.json"),
    // Points outside the data directory: rewriting it twice would add a second `..`.
    ".lore/stories/own.md": modeline("../../schemas/own.json"),
    ".lore/config.toml": 'root = "docs"\n',
    "docs/[id].md": modeline("../.lore/schemas/adr.schema.json"),
    "docs/i.md": "# i\n",
    "docs/adr/0001-x.md": modeline("../../.lore/schemas/adr.schema.json"),
    ...extra,
  };
  const crlf = variant === "autocrlf";
  for (const [path, content] of Object.entries(tracked)) {
    write(join(top, sub), path, crlf ? content.replaceAll("\n", "\r\n") : content);
  }
  gitRun(top, ["init", "-q"]);
  if (crlf) gitRun(top, ["config", "core.autocrlf", "true"]);
  gitRun(top, [...identity, "add", "-A"]);
  gitRun(top, [...identity, "commit", "-qm", "base"]);
  if (variant === "linked worktree") {
    const linked = join(fixture(), "linked");
    gitRun(top, ["worktree", "add", "-q", "--detach", linked, "HEAD"]);
    top = linked;
  }
  const root = join(top, sub);
  write(root, ".lore/cache/page.html", "<p>cache</p>\n");
  write(root, "README.md", "# Readme\nmine\n");
  write(root, "docs/i.md", "# i\nmine\n");
  return { top, root };
}

/** What a user sees of git afterwards. */
function state({ top }: Workspace): { index: string; status: string } {
  return { index: output(top, ["ls-files", "-s"]), status: output(top, ["status", "--porcelain"]) };
}

type Step = "after the first rewrite" | "after all rewrites" | "after the rename" | "after the index step";
const STEPS: readonly Step[] = [
  "after the first rewrite",
  "after all rewrites",
  "after the rename",
  "after the index step",
];

/** Run migrate in its own process and kill that process at `step`. */
function runKilled(root: string, step: Step): void {
  // The index step is the last thing a run does, so a finished run is the state after it.
  const module = join(import.meta.dir, "../src/core/migrate.ts");
  const script = `
    const { migrateDataDirectory } = await import(${JSON.stringify(module)});
    const fs = await import("node:fs/promises");
    const step = ${JSON.stringify(step)};
    const die = async () => { process.kill(process.pid, "SIGKILL"); await new Promise(() => {}); };
    await migrateDataDirectory(${JSON.stringify(root)}, {
      dryRun: false,
      writeFile: async (path, content) => {
        await fs.writeFile(path, content);
        if (step === "after the first rewrite") await die();
      },
      move: async (from, to) => {
        if (step === "after all rewrites") await die();
        await fs.rename(from, to);
        if (step === "after the rename") await die();
      },
    });
  `;
  const proc = Bun.spawnSync([process.execPath, "-e", script], { stdout: "pipe", stderr: "pipe" });
  if (step === "after the index step") expect(proc.exitCode).toBe(0);
  else expect(proc.exitCode).not.toBe(0);
}

/** The printed command, through a shell, exactly as printed. */
function runPrinted(cwd: string, message: string): string {
  const command = message.slice(message.lastIndexOf("Run: ") + "Run: ".length);
  const script = join(fixture(), "printed.sh");
  writeFileSync(script, `${command}\n`);
  const proc = Bun.spawnSync(["sh", script], { cwd, stdout: "pipe", stderr: "pipe" });
  if (proc.exitCode !== 0) throw new Error(`printed command failed: ${proc.stderr.toString("utf8")}`);
  return command;
}

/** What a user does next: run migrate again, and run what it prints. Returns the refusal, if any. */
async function recover({ top, root }: Workspace): Promise<string | null> {
  try {
    await migrateDataDirectory(root, { dryRun: false });
    return null;
  } catch (error) {
    if (!(error instanceof MigrationStagingFailure)) throw error;
    // At the top the command is run there; below the top it names the root, so anywhere will do.
    runPrinted(top, error.message);
    expect((await migrateDataDirectory(root, { dryRun: false })).outcome).toBe("already-migrated");
    return error.message;
  }
}

async function everyStep(variant: Variant): Promise<void> {
  const plain = workspace(variant);
  await migrateDataDirectory(plain.root, { dryRun: false });
  const wanted = state(plain);
  const prefix = variant === "below the top" ? "sub/" : "";
  // Everything migrate changed is staged; the user's two edits and the once-ignored cache are not.
  expect(wanted.status.split("\n").filter((line) => line !== "" && line[1] !== " ")).toEqual([
    ` M ${prefix}README.md`,
    ` M ${prefix}docs/i.md`,
    `?? ${prefix}.opum/context/cache/`,
  ]);
  expect(wanted.index).not.toContain("page.html");
  expect(wanted.index).not.toContain(".lore/stories");

  for (const step of STEPS) {
    const hit = workspace(variant);
    runKilled(hit.root, step);
    const refusal = await recover(hit);
    expect({ step, refused: refusal !== null }).toEqual({ step, refused: step === "after the rename" });
    if (refusal !== null) {
      expect(refusal).toContain(
        "no longer does under .opum/context/ (the command leaves them out); add them to .gitignore: .opum/context/cache.",
      );
      expect(refusal).toContain(":(literal)docs/[id].md");
      expect(refusal.includes("Run: git -C ")).toBe(variant === "below the top");
    }
    expect({ step, ...state(hit) }).toEqual({ step, ...wanted });
  }
}

describe("migrate — killed at every step, repeated, ends like an undisturbed run (OCTX-961)", () => {
  const variants: readonly Variant[] = ["top", "linked worktree", "below the top", "path with a space", "autocrlf"];
  for (const variant of variants) {
    test(variant, () => everyStep(variant), 120_000);
  }

  test("an unmerged page is named for git status, left out of the command, and never stops the move", async () => {
    const conflicted = (): Workspace => {
      const made = workspace("top", { "docs/merge.md": "base\n" });
      const commit = (content: string) => {
        write(made.root, "docs/merge.md", content);
        gitRun(made.top, [...identity, "commit", "-qm", content, "--", "docs/merge.md"]);
      };
      gitRun(made.top, ["checkout", "-qb", "other"]);
      commit("theirs\n");
      gitRun(made.top, ["checkout", "-q", "-"]);
      commit("ours\n");
      Bun.spawnSync(["git", ...identity, "merge", "-q", "other"], { cwd: made.top, stdout: "pipe", stderr: "pipe" });
      expect(output(made.top, ["status", "--porcelain"])).toContain("UU docs/merge.md");
      return made;
    };
    const plain = conflicted();
    await migrateDataDirectory(plain.root, { dryRun: false });
    const hit = conflicted();
    runKilled(hit.root, "after the rename");

    const refusal = (await recover(hit)) as string;

    expect(refusal).toContain("look at git status and add them yourself: docs/merge.md.");
    expect(refusal.slice(refusal.indexOf("Run: "))).not.toContain("merge.md");
    expect(state(hit).status).toBe(state(plain).status);
  }, 60_000);

  test("a moved file the user edited stays in the command and is named", async () => {
    const hit = workspace("top");
    runKilled(hit.root, "after the rename");
    write(hit.root, ".opum/context/config.toml", 'root = "docs"\n# mine\n');

    const refusal = (await recover(hit)) as string;

    expect(refusal).toContain("the command adds them as they are now: .opum/context/config.toml.");
    expect(output(hit.top, ["show", ":.opum/context/config.toml"])).toContain("# mine");
  }, 60_000);

  // Windows limits a command line to 32,767 characters, which the printed list exceeds there.
  test.skipIf(process.platform === "win32")(
    "3,000 pages in docs, killed before and after the rename",
    async () => {
      const pages: Record<string, string> = {};
      for (let i = 0; i < 3000; i++) pages[`docs/many/p${i}.md`] = modeline("../../.lore/schemas/page.schema.json");
      const plain = workspace("top", pages);
      await migrateDataDirectory(plain.root, { dryRun: false });
      for (const step of ["after all rewrites", "after the rename"] as const) {
        const hit = workspace("top", pages);
        runKilled(hit.root, step);
        await recover(hit);
        expect(state(hit)).toEqual(state(plain));
      }
    },
    300_000,
  );
});

describe("migrate — git ignores the new folder (OCTX-961)", () => {
  test("exit 6 before anything is written, naming the rule, with no git add; a dry run lists it", async () => {
    const { top, root } = workspace("top", { ".gitignore": "node_modules/\n.opum/\n" });
    const before = output(top, ["status", "--porcelain"]);

    const dry = await migrateDataDirectory(root, { dryRun: true });
    expect(dry.ignored).toEqual([".opum/context/"]);
    const error = await migrateDataDirectory(root, { dryRun: false }).catch((thrown: unknown) => thrown);

    expect(error).toBeInstanceOf(MigrationStagingFailure);
    expect((error as Error).message).toContain("(rule .gitignore:2:.opum/)");
    expect((error as Error).message).toContain("Change that rule first");
    expect((error as Error).message).not.toContain("git add");
    expect(output(top, ["status", "--porcelain"])).toBe(before);
    expect(existsSync(join(root, ".opum"))).toBe(false);

    // The same when the move is already on disk.
    mkdirSync(join(root, ".opum"));
    renameSync(join(root, ".lore"), join(root, ".opum/context"));
    const again = await migrateDataDirectory(root, { dryRun: false }).catch((thrown: unknown) => thrown);
    expect((again as Error).message).toContain("(rule .gitignore:2:.opum/)");
    expect((again as Error).message).not.toContain("git add");
  });
});

describe("migrate — killed before the rename, outside git (OCTX-961)", () => {
  test("a docs page and a value into the data directory are rewritten once; an outward value is not protected", async () => {
    const root = fixture();
    write(root, ".lore/stories/one.md", modeline("../../.lore/schemas/story.schema.json"));
    write(root, ".lore/stories/own.md", modeline("../../schemas/own.json"));
    write(root, "docs/adr/0001-x.md", modeline("../../.lore/schemas/adr.schema.json"));
    runKilled(root, "after all rewrites");

    await migrateDataDirectory(root, { dryRun: false });

    expect(read(root, ".opum/context/stories/one.md")).toBe(modeline("../schemas/story.schema.json"));
    expect(read(root, "docs/adr/0001-x.md")).toBe(modeline("../../.opum/context/schemas/adr.schema.json"));
    // THE KNOWN LIMIT: nothing on disk says this file was already rewritten. Right: `../../../`.
    expect(read(root, ".opum/context/stories/own.md")).toBe(modeline("../../../../schemas/own.json"));
  });
});
