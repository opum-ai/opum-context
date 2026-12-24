import { afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { MigrationConflict, MigrationStagingFailure, migrateDataDirectory } from "../src/core/migrate";
import { gitRun } from "./helpers";

/**
 * OCTX-961: `migrate` says "staged" only when git's index holds the move, and refuses before writing
 * the setups in which it could not. Real git; every fixture is a temp directory.
 */

const roots: string[] = [];
const MIGRATE_URL = new URL("../src/core/migrate.ts", import.meta.url).href;

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture(): string {
  const root = mkdtempSync(join(tmpdir(), "octx961-index-"));
  roots.push(root);
  return root;
}

function write(root: string, relPath: string, content: string): void {
  mkdirSync(dirname(join(root, relPath)), { recursive: true });
  writeFileSync(join(root, relPath), content);
}

const identity = ["-c", "user.email=t@example.com", "-c", "user.name=T"];
const modeline = (schema: string) => `---\n# yaml-language-server: $schema=${schema}\n---\n`;

function output(cwd: string, args: string[]): string {
  const proc = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  if (proc.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${proc.stderr.toString("utf8")}`);
  return proc.stdout.toString("utf8");
}

function commit(root: string): void {
  gitRun(root, [...identity, "add", "-A"]);
  gitRun(root, [...identity, "commit", "-qm", "c"]);
}

function repository(extra: Record<string, string> = {}): string {
  const root = fixture();
  const files = {
    ".gitignore": "node_modules/\n",
    ".lore/config.toml": 'root = "docs"\n',
    "docs/a.md": modeline("../.lore/schemas/adr.schema.json"),
    ...extra,
  };
  for (const [path, content] of Object.entries(files)) write(root, path, content);
  gitRun(root, ["init", "-q"]);
  commit(root);
  return root;
}

async function refused(root: string): Promise<string> {
  const before = output(root, ["status", "--porcelain"]);
  const error = await migrateDataDirectory(root, { dryRun: false }).catch((thrown: unknown) => thrown);
  expect(error).toBeInstanceOf(MigrationStagingFailure);
  expect(output(root, ["status", "--porcelain"])).toBe(before);
  return (error as Error).message;
}

/** The printed command, through a shell, exactly as printed. */
function runPrinted(cwd: string, message: string): string {
  const command = message.slice(message.lastIndexOf("Run: ") + "Run: ".length);
  const proc = Bun.spawnSync(["sh", "-c", command], { cwd, stdout: "pipe", stderr: "pipe" });
  if (proc.exitCode !== 0) throw new Error(`printed command failed: ${command}: ${proc.stderr.toString("utf8")}`);
  return command;
}

async function migrates(root: string): Promise<void> {
  const report = await migrateDataDirectory(root, { dryRun: false });
  expect(report.outcome).toBe("migrated");
  expect(report.staged).toBe(true);
  expect(output(root, ["ls-files", "--", ".lore"])).toBe("");
  expect(output(root, ["ls-files", "--", ".opum/context"])).toContain(".opum/context/config.toml");
}

/** Migrate with a `git` in front of the real one that runs `step` in place of the index step. */
async function failsWithIndexStep(root: string, step: (real: string) => string): Promise<string> {
  const bin = fixture();
  const real = `"${Bun.which("git") as string}"`;
  write(
    bin,
    "git",
    `#!/bin/sh\nfor a in "$@"; do [ "$a" = "--add" ] && { ${step(real)}; exit 0; }; done\nexec ${real} "$@"\n`,
  );
  chmodSync(join(bin, "git"), 0o755);
  // In a child: Bun.spawnSync looks a program up in the PATH its process started with.
  const script = `
    import { migrateDataDirectory } from ${JSON.stringify(MIGRATE_URL)};
    const error = await migrateDataDirectory(${JSON.stringify(root)}, { dryRun: false }).catch((thrown) => thrown);
    console.log(JSON.stringify({ name: error?.constructor?.name, message: error?.message }));
  `;
  const proc = Bun.spawnSync([process.execPath, "-e", script], {
    env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ""}` },
    stdout: "pipe",
    stderr: "pipe",
  });
  if (proc.exitCode !== 0) throw new Error(`migrate child: ${proc.stderr.toString("utf8")}`);
  const error = JSON.parse(proc.stdout.toString("utf8")) as { name?: string; message: string };
  expect(error.name).toBe("MigrationStagingFailure");
  return error.message;
}

/** Nothing on disk differs from the index, and the page there points at the new folder. */
function allStaged(root: string, page: string): void {
  expect(output(root, ["diff", "--name-only"])).toBe("");
  expect(output(root, ["ls-files", "--others", "--exclude-standard"])).toBe("");
  expect(output(root, ["show", `:${page}`])).toContain(".opum/context/");
}

describe.skipIf(process.platform === "win32")("migrate — looks at the index after its step (OCTX-961)", () => {
  test("a git step that exits 0 and records nothing is exit 6 with a command that completes the move", async () => {
    const root = repository();

    const message = await failsWithIndexStep(root, () => ":");

    expect(message).toContain("its index does not hold the move");
    runPrinted(root, message);
    expect((await migrateDataDirectory(root, { dryRun: false })).outcome).toBe("already-migrated");
    expect(output(root, ["ls-files", "--", ".lore"])).toBe("");
  });

  test("a git step that passes over a rewritten page outside the folder is exit 6, and the command stages it", async () => {
    const root = repository();

    const message = await failsWithIndexStep(
      root,
      (real) => `tr '\\0' '\\n' | grep -v '^docs/' | tr '\\n' '\\0' | ${real} "$@"`,
    );

    expect(output(root, ["ls-files", "--", ".lore"])).toBe("");
    expect(message).toContain("does not hold what migrate wrote to docs/a.md");
    runPrinted(root, message);
    allStaged(root, "docs/a.md");
  });

  test("no false alarm for what git's filters make of a page, below the top of the repository", async () => {
    // CRLF on disk: `kept.md` has it in the index too, and git keeps it there; the others are LF there.
    const crlf = modeline("../.lore/schemas/adr.schema.json").replaceAll("\n", "\r\n");
    const top = repository({ "sub/.lore/config.toml": "a = 1\n", "sub/docs/kept.md": crlf });
    gitRun(top, ["config", "core.autocrlf", "true"]);
    write(top, "sub/docs/lf.md", crlf);
    write(top, 'sub/docs/"q" \\ and\na new line.md', crlf);
    commit(top);
    expect(output(top, ["show", ":sub/docs/kept.md"])).toContain("\r\n");
    expect(output(top, ["show", ":sub/docs/lf.md"])).not.toContain("\r\n");

    const root = join(top, "sub");
    await migrates(root);

    allStaged(root, "./docs/kept.md");
    allStaged(root, "./docs/lf.md");
  });
});

/** What `git init` finds out about the file system of the temp folder. */
function gitSays(key: string): boolean {
  const root = mkdtempSync(join(tmpdir(), "octx961-probe-"));
  try {
    gitRun(root, ["init", "-q"]);
    return output(root, ["config", "--get", "--default", "false", key]).trim() === "true";
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const composes = process.platform === "darwin" && gitSays("core.precomposeunicode");
const ignoresCase = gitSays("core.ignorecase");
if (!composes) console.log("skipped: accent tests, git does not compose file names here");
if (!ignoresCase) console.log("skipped: case tests, this file system tells upper and lower case apart");

/** Migrate behind a stale lock, then run the printed command: the state after a stopped index step. */
async function failsThenPrinted(root: string): Promise<string> {
  write(root, ".git/index.lock", "stale\n");
  const error = await migrateDataDirectory(root, { dryRun: false }).catch((thrown: unknown) => thrown);
  expect(error).toBeInstanceOf(MigrationStagingFailure);
  rmSync(join(root, ".git/index.lock"));
  // The next run prints the same command from the disk and the index alone.
  const again = await migrateDataDirectory(root, { dryRun: false }).catch((thrown: unknown) => thrown);
  const command = runPrinted(root, (again as Error).message);
  expect((error as Error).message).toContain(`Run: ${command}`);
  expect((await migrateDataDirectory(root, { dryRun: false })).outcome).toBe("already-migrated");
  return command;
}

describe.skipIf(!composes)("migrate — a name with a decomposed accent on disk (OCTX-961)", () => {
  const composed = "caf\u00e9.md";
  const decomposed = "cafe\u0301.md";
  const accented = () => {
    const root = repository({
      [`docs/${decomposed}`]: modeline("../.lore/schemas/adr.schema.json"),
      [`.lore/templates/${decomposed}`]: modeline("../../.lore/schemas/adr.schema.json"),
    });
    expect(readdirSync(join(root, "docs"))).toContain(decomposed);
    expect(output(root, ["ls-files", "-z"])).toContain(`docs/${composed}\0`);
    return root;
  };

  test("the page and the template are staged under the index's spelling", async () => {
    const root = accented();
    await migrates(root);
    allStaged(root, `docs/${composed}`);
    expect(output(root, ["ls-files", "-z"])).toContain(`.opum/context/templates/${composed}\0`);
  });

  test("the printed command stages them too", async () => {
    const root = accented();
    await failsThenPrinted(root);
    allStaged(root, `docs/${composed}`);
  });

  test("a page with other changes is refused, not staged with them", async () => {
    const root = accented();
    write(root, `docs/${decomposed}`, `${modeline("../.lore/schemas/adr.schema.json")}mine\n`);
    const error = await migrateDataDirectory(root, { dryRun: false }).catch((thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(MigrationConflict);
    expect((error as Error).message).toContain(`docs/${composed}`);
    expect(existsSync(join(root, ".lore"))).toBe(true);
  });
});

describe.skipIf(!ignoresCase)("migrate — a name whose case differs on disk (OCTX-961)", () => {
  const block = "<!-- lore:agents:begin -->\nData is in .lore/ today.\n<!-- lore:agents:end -->\n";
  const renamed = () => {
    const root = repository({
      "docs/Page.md": modeline("../.lore/schemas/adr.schema.json"),
      ".lore/templates/Story.md": "# story\n",
      "claude.md": block,
    });
    renameSync(join(root, "docs/Page.md"), join(root, "docs/page.md"));
    renameSync(join(root, ".lore/templates/Story.md"), join(root, ".lore/templates/story.md"));
    renameSync(join(root, "claude.md"), join(root, "CLAUDE.md"));
    expect(output(root, ["status", "--porcelain"])).toBe("");
    return root;
  };

  test("the page, the instruction file and the template are staged under the index's spelling", async () => {
    const root = renamed();
    await migrates(root);
    allStaged(root, "docs/Page.md");
    allStaged(root, "claude.md");
    const listed = output(root, ["ls-files"]).split("\n");
    expect(listed).toContain(".opum/context/templates/Story.md");
    expect(listed).not.toContain("docs/page.md");
  });

  test("the printed command stages them too, and leaves no tracked file out", async () => {
    const root = renamed();
    const command = await failsThenPrinted(root);
    expect(command).not.toContain("exclude");
    allStaged(root, "docs/Page.md");
    allStaged(root, "claude.md");
    expect(output(root, ["ls-files"]).toLowerCase()).toContain(".opum/context/templates/story.md");
  });

  test("a page with other changes is refused, not staged with them", async () => {
    const root = renamed();
    write(root, "docs/page.md", `${modeline("../.lore/schemas/adr.schema.json")}mine\n`);
    const error = await migrateDataDirectory(root, { dryRun: false }).catch((thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(MigrationConflict);
    expect((error as Error).message).toContain("docs/Page.md");
  });

  test("two entries that differ only in case: the exact name counts", async () => {
    const root = repository({ "docs/page.md": modeline("../.lore/schemas/adr.schema.json") });
    const blob = output(root, ["rev-parse", ":docs/page.md"]).trim();
    gitRun(root, ["update-index", "--add", "--cacheinfo", `100644,${blob},docs/Page.md`]);
    gitRun(root, [...identity, "commit", "-qm", "two"]);
    await migrates(root);
    expect(output(root, ["show", ":docs/page.md"])).toContain(".opum/context/");
    expect(output(root, ["show", ":docs/Page.md"])).toContain("../.lore/");
  });

  // OCTX-970 regression guards: the new ignored-file questions must accept the index spellings
  // exactly as the old ones did — these two are expected to pass WITHOUT a change.
  test("the whole .lore folder known to git in another case still migrates", async () => {
    const root = fixture();
    const files = {
      ".gitignore": "node_modules/\n",
      ".LORE/config.toml": 'root = "docs"\n',
      "docs/a.md": modeline("../.lore/schemas/adr.schema.json"),
    };
    for (const [path, content] of Object.entries(files)) write(root, path, content);
    gitRun(root, ["init", "-q"]);
    commit(root);
    expect(output(root, ["ls-files", "-z"])).toContain(".LORE/config.toml\0");

    await migrates(root);

    expect(output(root, ["ls-files", "-z"])).toContain(".opum/context/config.toml\0");
    expect(readFileSync(join(root, "docs", "a.md"), "utf8")).toContain("../.opum/context/schemas/adr.schema.json");
  });

  test("a migrate interrupted after the move with such names reruns to the undisturbed end", async () => {
    const root = fixture();
    const files = {
      ".gitignore": "node_modules/\n",
      ".LORE/config.toml": 'root = "docs"\n',
      "docs/a.md": modeline("../.lore/schemas/adr.schema.json"),
    };
    for (const [path, content] of Object.entries(files)) write(root, path, content);
    gitRun(root, ["init", "-q"]);
    commit(root);
    expect(output(root, ["ls-files", "-z"])).toContain(".LORE/config.toml\0");

    const script = `
      const { migrateDataDirectory } = await import(${JSON.stringify(MIGRATE_URL)});
      const fs = await import("node:fs/promises");
      await migrateDataDirectory(${JSON.stringify(root)}, {
        dryRun: false,
        move: async (from, to) => {
          await fs.rename(from, to);
          process.kill(process.pid, "SIGKILL");
          await new Promise(() => {});
        },
      });
    `;
    const proc = Bun.spawnSync([process.execPath, "-e", script], { stdout: "pipe", stderr: "pipe" });
    expect(proc.exitCode).not.toBe(0);

    // The rerun names the case-folded spellings in the command that completes the move, exactly as
    // the undisturbed run's would; running it leaves the index at the undisturbed end state.
    const error = await migrateDataDirectory(root, { dryRun: false }).catch((thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(MigrationStagingFailure);
    const message = (error as Error).message;
    expect(message).toContain("Run: git add -A -- .LORE .opum/context docs/a.md");
    runPrinted(root, message);
    expect(output(root, ["ls-files"])).toContain(".opum/context/config.toml");
    expect(output(root, ["ls-files", "--", ".lore"])).toBe("");
  });
});

describe("migrate — refuses before writing what git could not record (OCTX-961)", () => {
  for (const flag of ["assume-unchanged", "skip-worktree"]) {
    test(`an entry flagged ${flag} is named, and the printed command ends it`, async () => {
      const root = repository();
      gitRun(root, ["update-index", `--${flag}`, ".lore/config.toml"]);
      write(root, ".lore/config.toml", 'root = "docs"\n# private\n');

      const message = await refused(root);

      expect(message).toContain(`flagged ${flag}`);
      expect(message).toContain(": .lore/config.toml.");
      expect(existsSync(join(root, ".opum"))).toBe(false);
      runPrinted(root, message);
      gitRun(root, ["checkout", "--", ".lore/config.toml"]);
      await migrates(root);
    });
  }

  test("seven flagged entries: five names and a number, and the command covers all", async () => {
    const extra: Record<string, string> = {};
    for (let i = 0; i < 6; i++) extra[`.lore/s${i}.json`] = "{}\n";
    const root = repository(extra);
    gitRun(root, ["update-index", "--assume-unchanged", ".lore/config.toml", ...Object.keys(extra)]);

    const message = await refused(root);

    expect(message).toContain("and 2 more.");
    runPrinted(root, message);
    await migrates(root);
  });

  for (const flag of ["assume-unchanged", "skip-worktree"]) {
    test(`an instruction file migrate would rewrite, flagged ${flag}, is refused and its private notes stay out`, async () => {
      const shared = "<!-- lore:agents:begin -->\nData is in .lore/ today.\n<!-- lore:agents:end -->\n";
      const root = repository({ "CLAUDE.md": shared });
      gitRun(root, ["update-index", `--${flag}`, "CLAUDE.md"]);
      write(root, "CLAUDE.md", `${shared}private\n`);

      const message = await refused(root);

      expect(message).toContain(`files migrate would rewrite flagged ${flag}`);
      expect(message).toContain(": CLAUDE.md.");
      expect(existsSync(join(root, ".opum"))).toBe(false);
      expect(readFileSync(join(root, "CLAUDE.md"), "utf8")).toBe(`${shared}private\n`);
      expect(output(root, ["show", ":CLAUDE.md"])).toBe(shared);
      runPrinted(root, message);
      // Now git shows the notes, so they are refused as uncommitted and still not staged.
      const error = await migrateDataDirectory(root, { dryRun: false }).catch((thrown: unknown) => thrown);
      expect(error).toBeInstanceOf(MigrationConflict);
      expect(output(root, ["show", ":CLAUDE.md"])).toBe(shared);
      gitRun(root, ["checkout", "--", "CLAUDE.md"]);
      await migrates(root);
      allStaged(root, "CLAUDE.md");
    });
  }

  test("a flag on a file migrate does not rewrite stops nothing", async () => {
    const root = repository({ "README.md": "r\n" });
    gitRun(root, ["update-index", "--skip-worktree", "README.md"]);
    await migrates(root);
  });

  test("a sparse checkout without the new folder is refused, and the printed command ends it", async () => {
    const root = repository();
    gitRun(root, ["sparse-checkout", "set", "--cone", ".lore", "docs"]);

    const message = await refused(root);

    expect(message).toContain("does not include .opum/context/");
    expect(existsSync(join(root, ".opum"))).toBe(false);
    runPrinted(root, message);
    await migrates(root);
  });

  test("a submodule inside the old folder is refused; one elsewhere is not", async () => {
    const other = repository();
    const add = (root: string, at: string) => {
      gitRun(root, [...identity, "-c", "protocol.file.allow=always", "submodule", "add", "-q", other, at]);
      commit(root);
    };
    const elsewhere = repository();
    add(elsewhere, "vendor/lib");
    await migrates(elsewhere);

    const root = repository();
    add(root, ".lore/lib");
    const message = await refused(root);
    expect(message).toContain("holds a submodule");
    expect(message).toContain(": .lore/lib.");
    runPrinted(root, message);
    commit(root);
    await migrates(root);
    expect(output(join(root, "lib"), ["rev-parse", "--is-inside-work-tree"]).trim()).toBe("true");
  }, 60_000);
});

describe("migrate — says staged only when git has the move (OCTX-961)", () => {
  // An untracked folder that is not ignored is refused earlier, as uncommitted changes.
  test("an old folder that is ignored: moved, staged false, named for .gitignore", async () => {
    const root = fixture();
    write(root, ".gitignore", ".lore/\n");
    gitRun(root, ["init", "-q"]);
    commit(root);
    write(root, ".lore/config.toml", 'root = "docs"\n');

    const report = await migrateDataDirectory(root, { dryRun: false });

    expect(report.staged).toBe(false);
    expect(report.message).toContain("git does not track .lore/");
    expect(report.message).not.toContain("staged");
    expect(report.message).toContain("add them to .gitignore: .opum/context.");
  });

  test("a tracked folder: staged, and no .gitignore hint where the new name is ignored too", async () => {
    const root = repository({ ".gitignore": ".lore/cache/\n.opum/context/cache/\n" });
    write(root, ".lore/cache/page.html", "p\n");
    const report = await migrateDataDirectory(root, { dryRun: false });
    expect(report.staged).toBe(true);
    expect(report.message).toContain("staged with git, not committed.");
    expect(report.message).not.toContain(".gitignore");
  });

  test("more than five folders that are no longer ignored: five names and a number", async () => {
    const names = [0, 1, 2, 3, 4, 5, 6].map((i) => `.lore/c${i}/`);
    const root = repository({ ".gitignore": `${names.join("\n")}\n` });
    for (const name of names) write(root, `${name}x`, "x\n");

    const report = await migrateDataDirectory(root, { dryRun: false });

    expect(report.message).toContain("add them to .gitignore: .opum/context/c0, ");
    expect(report.message).toContain(".opum/context/c4 and 2 more.");
  });
});

describe.skipIf(process.platform === "win32")("migrate — the printed command's quoting (OCTX-961)", () => {
  test("a dollar, a backtick, a quote and a backslash reach git unchanged through sh", async () => {
    const page = 'docs/a $HOME `id` "q" b\\c.md';
    const root = repository({ [page]: modeline("../.lore/schemas/adr.schema.json") });
    write(root, ".git/index.lock", "stale\n");
    const error = await migrateDataDirectory(root, { dryRun: false }).catch((thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(MigrationStagingFailure);
    rmSync(join(root, ".git/index.lock"));

    const command = runPrinted(root, (error as Error).message);

    expect(command).not.toContain("'");
    expect(output(root, ["diff", "--name-only"])).toBe("");
    expect((await migrateDataDirectory(root, { dryRun: false })).outcome).toBe("already-migrated");
  });
});

describe("migrate — more than 64 MB of indexed text (OCTX-961)", () => {
  test("a run stopped before the rename still knows its own rewrites", async () => {
    const body = `${"x".repeat(99)}\n`.repeat(90_000);
    const pages: Record<string, string> = {};
    for (let i = 0; i < 8; i++) pages[`docs/big/p${i}.md`] = `${modeline("../../.lore/schemas/p.json")}${body}`;
    const root = repository(pages);
    for (const [path, content] of Object.entries(pages)) {
      write(root, path, content.replace("../../.lore/", "../../.opum/context/"));
    }
    expect(Object.values(pages).join("").length).toBeGreaterThan(64 * 1024 * 1024);
    expect(readFileSync(join(root, "docs/big/p0.md"), "utf8")).toContain(".opum/context/");

    await migrates(root);
  }, 120_000);
});
