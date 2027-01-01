import { afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { run } from "../src/cli";
import { runMigrate } from "../src/commands/migrate";
import { buildCodexSkillDoc, CODEX_SKILL_MARKER } from "../src/core/codex-bridge";
import {
  leftoverSkillLines,
  leftoverSkillPaths,
  MigrationConflict,
  type MigrationReport,
  MigrationStagingFailure,
  migrateDataDirectory,
  rewriteManagedBlock,
  rewriteSchemaPaths,
  rewriteSchemaPathValue,
} from "../src/core/migrate";
import { DOCS_DIR } from "../src/core/scaffold";
import { LoreError } from "../src/errors";
import { capture, gitRun } from "./helpers";

/**
 * OCTX-834 / P6b: `lore migrate`, the DEC-317 Q3 contract for the data directory.
 *
 * One test per clause, so removing a clause from the implementation turns exactly its test red.
 * Never run on this repository itself (DEC-318 Q-L1): every fixture is a temp directory under the
 * OS tmpdir, created and removed here.
 */

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture(): string {
  const root = mkdtempSync(join(tmpdir(), "octx834-migrate-"));
  roots.push(root);
  return root;
}

function write(root: string, relPath: string, content: string | Buffer): void {
  const target = join(root, relPath);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, content);
}

function read(root: string, relPath: string): string {
  return readFileSync(join(root, relPath), "utf8");
}

/** A workspace mid-rename: a legacy directory holding a doc whose `$schema` points into it. */
function legacyWorkspace(): string {
  const root = fixture();
  write(
    root,
    ".lore/stories/one.md",
    "---\ntype: Story\n# yaml-language-server: $schema=../../.lore/schemas/story.schema.json\ntitle: One\n---\nbody mentions .lore/ in prose\n",
  );
  write(root, ".lore/config.toml", 'root = "docs"\n');
  return root;
}

/** A git worktree with the fixture committed, so migrate has a clean tree to stage into. */
function gitWorkspace(): string {
  const root = fixture();
  write(root, ".gitignore", "node_modules/\n");
  write(
    root,
    ".lore/stories/one.md",
    "---\n# yaml-language-server: $schema=../../.lore/schemas/story.schema.json\n---\n",
  );
  gitCommitAll(root);
  return root;
}

/**
 * A git worktree in the layout lore actually produces: the concept whose modeline points into the
 * data directory is under `docs/`, not inside `.lore/` (OCTX-834 F2).
 */
function gitDocsWorkspace(): string {
  const root = fixture();
  write(root, ".gitignore", "node_modules/\n");
  write(
    root,
    ".lore/stories/one.md",
    "---\n# yaml-language-server: $schema=../../.lore/schemas/story.schema.json\n---\n",
  );
  write(
    root,
    `${DOCS_DIR}/adr/0001-x.md`,
    "---\n# yaml-language-server: $schema=../../.lore/schemas/adr.schema.json\ntype: ADR\n---\n",
  );
  gitCommitAll(root);
  return root;
}

function gitCommitAll(root: string): void {
  gitRun(root, ["init", "-q"]);
  gitRun(root, ["-c", "user.email=t@example.com", "-c", "user.name=T", "add", "-A"]);
  gitRun(root, ["-c", "user.email=t@example.com", "-c", "user.name=T", "commit", "-qm", "base"]);
}

function headOf(root: string): string {
  const proc = Bun.spawnSync(["git", "rev-parse", "HEAD"], { cwd: root, stdout: "pipe", stderr: "pipe" });
  return proc.stdout.toString("utf8").trim();
}

/** A report with every field at its empty value, for testing the renderers in isolation. */
function emptyReport(): MigrationReport {
  return {
    outcome: "nothing-to-migrate",
    dryRun: false,
    from: ".lore/",
    to: ".opum/context/",
    moves: [],
    rewrites: [],
    staged: false,
    leftovers: [],
    dirty: [],
    ignored: [],
    message: "Nothing to migrate.",
  };
}

function porcelain(root: string): string {
  const proc = Bun.spawnSync(["git", "status", "--porcelain=v1"], { cwd: root, stdout: "pipe", stderr: "pipe" });
  return proc.stdout.toString("utf8");
}

async function cli(root: string, ...args: string[]) {
  const stdout = capture();
  const stderr = capture();
  const code = await Promise.resolve(
    run(["bun", "lore", "migrate", ...args], { cwd: root, stdout, stderr, isTTY: false, env: {} }),
  );
  return { code, stdout: stdout.text(), stderr: stderr.text() };
}

/**
 * {@link cli} in a child process whose PATH is an empty folder, so it finds no git. A child, because
 * Bun.spawnSync looks a program up in the PATH its process started with.
 */
function cliWithoutGit(root: string, ...args: string[]) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toUpperCase() !== "PATH"));
  const script = `
    import { run } from ${JSON.stringify(new URL("../src/cli.ts", import.meta.url).href)};
    let stdout = "";
    let stderr = "";
    const code = await run(${JSON.stringify(["bun", "lore", "migrate", ...args])}, {
      cwd: ${JSON.stringify(root)},
      stdout: { write: (s) => { stdout += s; } },
      stderr: { write: (s) => { stderr += s; } },
      isTTY: false,
      env: {},
    });
    console.log(JSON.stringify({ code, stdout, stderr }));
  `;
  const proc = Bun.spawnSync([process.execPath, "-e", script], {
    env: { ...env, PATH: fixture() },
    stdout: "pipe",
    stderr: "pipe",
  });
  if (proc.exitCode !== 0) throw new Error(`cli child: ${proc.stderr.toString("utf8")}`);
  return JSON.parse(proc.stdout.toString("utf8")) as Awaited<ReturnType<typeof cli>>;
}

/** A git worktree whose `.lore/` has two tracked files, so the old-path count is meaningful. */
function trackedWorkspace(): string {
  const root = fixture();
  write(root, ".gitignore", "node_modules/\n");
  write(
    root,
    ".lore/stories/one.md",
    "---\n# yaml-language-server: $schema=../../.lore/schemas/story.schema.json\n---\n",
  );
  write(root, ".lore/config.toml", 'root = "docs"\n');
  gitCommitAll(root);
  return root;
}

/** The exact state a kill between the move on disk and git's index update leaves behind. */
function halfRecorded(root: string): void {
  mkdirSync(join(root, ".opum"), { recursive: true });
  renameSync(join(root, ".lore"), join(root, ".opum/context"));
}

/** A real workspace with `$schema` pages, a managed instruction file, and an unrelated file. */
function gitDocsInstructionWorkspace(): string {
  const root = fixture();
  write(root, ".gitignore", "node_modules/\n");
  write(root, "README.md", "# Readme\n");
  write(
    root,
    "CLAUDE.md",
    "# CLAUDE\n\n<!-- lore:agents:begin -->\nThe data directory is .lore/ today.\n<!-- lore:agents:end -->\n",
  );
  write(
    root,
    ".lore/stories/one.md",
    "---\n# yaml-language-server: $schema=../../.lore/schemas/story.schema.json\ntype: Story\n---\n",
  );
  write(root, ".lore/config.toml", 'root = "docs"\n');
  write(
    root,
    `${DOCS_DIR}/adr/0001-x.md`,
    "---\n# yaml-language-server: $schema=../../.lore/schemas/adr.schema.json\ntype: ADR\n---\n",
  );
  write(
    root,
    `${DOCS_DIR}/specs/two.md`,
    "---\n# yaml-language-server: $schema=../../.lore/schemas/spec.schema.json\ntype: Spec\n---\n",
  );
  write(root, `${DOCS_DIR}/notes.md`, "# Notes\n");
  gitCommitAll(root);
  return root;
}

/** Put git's index back to HEAD while leaving migrate's move and rewrites on disk. */
function unstageMigrate(root: string): void {
  gitRun(root, ["reset", "-q", "HEAD"]);
}

/** The unstaged paths git reports (index vs disk). */
function diffNameOnly(root: string): string[] {
  const proc = Bun.spawnSync(["git", "diff", "--name-only"], { cwd: root, stdout: "pipe", stderr: "pipe" });
  if (proc.exitCode !== 0) throw new Error(`git diff failed: ${proc.stderr.toString("utf8")}`);
  return proc.stdout
    .toString("utf8")
    .split("\n")
    .filter((line) => line.length > 0);
}

/** Split one printed command into argv, honoring shell-style quotes and backslash escapes. */
function splitPrintedArgv(command: string): string[] {
  const args: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i] as string;
    if (quote !== null) {
      if (ch === quote) {
        quote = null;
      } else if (quote === '"' && ch === "\\" && i + 1 < command.length) {
        current += command[++i] as string;
      } else {
        current += ch;
      }
    } else if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (ch === "\\" && i + 1 < command.length) {
      current += command[++i] as string;
    } else if (/\s/.test(ch)) {
      if (current !== "") {
        args.push(current);
        current = "";
      }
    } else {
      current += ch;
    }
  }
  if (current !== "") args.push(current);
  return args;
}

/** The argv of the command migrate printed after `Run: `, taken from the message itself. */
function printedAddCommand(message: string): string[] {
  const marker = "Run: ";
  const at = message.lastIndexOf(marker);
  expect(at).toBeGreaterThanOrEqual(0);
  return splitPrintedArgv(message.slice(at + marker.length).trim());
}

/** Run the command migrate printed, exactly as printed, in `root`. */
async function runPrintedCommand(root: string, message: string): Promise<void> {
  const command = message.slice(message.lastIndexOf("Run: ") + "Run: ".length);
  const proc = Bun.spawnSync(["sh", "-c", command], { cwd: root, stdout: "pipe", stderr: "pipe" });
  if (proc.exitCode !== 0) {
    throw new Error(`printed command failed: ${proc.stderr.toString("utf8")}`);
  }
  expect(proc.exitCode).toBe(0);
}

/** A rejection caught as a value, so its class and message can be asserted. */
async function failureOf(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => {
      throw new Error("expected the promise to reject, but it resolved");
    },
    (error: unknown) => error,
  );
}

describe("migrate — the pure rewrites", () => {
  test("a relative $schema value is resolved, never substituted, so it still names the same file", () => {
    // The data directory gains a level: `.lore/` -> `.opum/context/`. A value that resolves INSIDE
    // the legacy directory moves with it, so its new minimal form is SHORTER, not a name swap.
    const top = { root: "/repo", from: "/repo/.lore", to: "/repo/.opum/context" };
    expect(rewriteSchemaPathValue("../.lore/schemas/s.json", top)).toBe("schemas/s.json");
    const nested = { root: "/repo", from: "/repo/.lore/stories", to: "/repo/.opum/context/stories" };
    expect(rewriteSchemaPathValue("../../.lore/schemas/s.json", nested)).toBe("../schemas/s.json");
    // A value that resolves OUTSIDE the legacy directory does not move, so the level it gained
    // shows up as one extra `..`.
    expect(rewriteSchemaPathValue("../../schemas/s.json", nested)).toBe("../../../schemas/s.json");
    // An absolute path under the legacy directory maps directly and stays absolute.
    expect(rewriteSchemaPathValue("/repo/.lore/schemas/s.json", nested)).toBe("/repo/.opum/context/schemas/s.json");
    // A URL and a bare fragment are not paths.
    expect(rewriteSchemaPathValue("https://json-schema.org/draft/2020-12/schema", top)).toBe(
      "https://json-schema.org/draft/2020-12/schema",
    );
    expect(rewriteSchemaPathValue("#/$defs/x", top)).toBe("#/$defs/x");
    // Windows separators survive.
    expect(rewriteSchemaPathValue("..\\..\\.lore\\schemas\\s.json", nested)).toBe("..\\schemas\\s.json");
  });

  test("TOML and YAML key forms are rewritten, and a value that is not a path is left alone (F9)", () => {
    const location = { root: "/repo", from: "/repo/.lore/stories", to: "/repo/.opum/context/stories" };
    // TOML: a bare key cannot contain `$`, so the key is quoted.
    expect(rewriteSchemaPaths('"$schema" = "../../.lore/schemas/s.json"\n', location)).toBe(
      '"$schema" = "../schemas/s.json"\n',
    );
    // YAML mapping key, unquoted and double-quoted values.
    expect(rewriteSchemaPaths("$schema: ../../.lore/schemas/s.json\n", location)).toBe("$schema: ../schemas/s.json\n");
    expect(rewriteSchemaPaths('$schema: "../../.lore/schemas/s.json"\n', location)).toBe(
      '$schema: "../schemas/s.json"\n',
    );
    // `file:` and a protocol-relative `//` are not filesystem paths to translate.
    const fileUrl = '"$schema": "file:///repo/.lore/schemas/s.json"\n';
    expect(rewriteSchemaPaths(fileUrl, location)).toBe(fileUrl);
    const protocolRelative = '"$schema": "//cdn.example/.lore/schema.json"\n';
    expect(rewriteSchemaPaths(protocolRelative, location)).toBe(protocolRelative);
    // A Windows drive path is absolute, not a one-letter URI scheme.
    expect(
      rewriteSchemaPathValue("C:/repo/.lore/schemas/s.json", {
        root: "C:/repo",
        from: "C:/repo/.lore/stories",
        to: "C:/repo/.opum/context/stories",
      }),
    ).toBe("C:/repo/.opum/context/schemas/s.json");
  });

  test("both $schema spellings are rewritten, and only the $schema values", () => {
    const location = { root: "/repo", from: "/repo/.lore/stories", to: "/repo/.opum/context/stories" };
    const json = '{"$schema":"../../.lore/schemas/a.json","note":"../../.lore/schemas/a.json"}\n';
    expect(rewriteSchemaPaths(json, location)).toBe(
      '{"$schema":"../schemas/a.json","note":"../../.lore/schemas/a.json"}\n',
    );
    const yaml = "# yaml-language-server: $schema=../../.lore/schemas/s.json\n";
    expect(rewriteSchemaPaths(yaml, location)).toBe("# yaml-language-server: $schema=../schemas/s.json\n");
  });

  test("the managed block is rewritten inside its markers and nowhere else", () => {
    const text = [
      "hand-written .lore/ mention",
      "<!-- lore:agents:begin -->",
      "Drive state through `lore`; the data lives in .lore/ and .lore\\cache on Windows.",
      "<!-- lore:agents:end -->",
      "another .lore/ mention outside the block",
      "",
    ].join("\n");
    const out = rewriteManagedBlock(text);
    expect(out).toContain("the data lives in .opum/context/ and .opum/context\\cache on Windows.");
    expect(out).toContain("hand-written .lore/ mention");
    expect(out).toContain("another .lore/ mention outside the block");
  });

  test("a file carrying two managed blocks has both rewritten", () => {
    const text =
      "<!-- lore:agents:begin -->\n.lore/a\n<!-- lore:agents:end -->\n<!-- lore:agents:begin -->\n.lore/b\n<!-- lore:agents:end -->\n";
    expect(rewriteManagedBlock(text)).toBe(
      "<!-- lore:agents:begin -->\n.opum/context/a\n<!-- lore:agents:end -->\n<!-- lore:agents:begin -->\n.opum/context/b\n<!-- lore:agents:end -->\n",
    );
  });
});

describe("migrate — the DEC-317 Q3 contract", () => {
  test("it moves the directory and rewrites the $schema path, staged and never committed", async () => {
    const root = gitWorkspace();
    const before = headOf(root);
    const report = await migrateDataDirectory(root, { dryRun: false });
    expect(report.outcome).toBe("migrated");
    expect(report.staged).toBe(true);
    expect(existsSync(join(root, ".lore"))).toBe(false);
    expect(read(root, ".opum/context/stories/one.md")).toContain("$schema=../schemas/story.schema.json");
    // `git mv` ran, and the result is fully staged with HEAD untouched. Asserted as staged
    // delete + staged add rather than as git's `R` display: the rewrite changes the file's bytes,
    // so rename detection can score it below its similarity threshold and print D/A for a move
    // that was still a `git mv`. What Q3 requires is that nothing is unstaged and nothing is
    // committed.
    const status = porcelain(root);
    expect(status).toContain("D  .lore/stories/one.md");
    expect(status).toContain("A  .opum/context/stories/one.md");
    for (const line of status.split("\n").filter((l) => l.length > 0)) expect(line[1]).toBe(" ");
    expect(headOf(root)).toBe(before);
  });

  test("--dry-run prints the plan and writes nothing, and its outcome is `planned` (F8)", async () => {
    const root = legacyWorkspace();
    const report = await migrateDataDirectory(root, { dryRun: true });
    expect(report.outcome).toBe("planned");
    expect(report.dryRun).toBe(true);
    expect(report.moves).toEqual([{ from: ".lore/", to: ".opum/context/" }]);
    expect(report.rewrites.some((r) => r.kind === "schema-path")).toBe(true);
    expect(report.message).toContain("Nothing was written");
    expect(existsSync(join(root, ".lore"))).toBe(true);
    expect(existsSync(join(root, ".opum"))).toBe(false);
    expect(read(root, ".lore/stories/one.md")).toContain("../../.lore/schemas/story.schema.json");
  });

  test("it is idempotent: an already-migrated workspace is exit 0 and writes nothing", async () => {
    const root = fixture();
    write(root, ".opum/context/config.toml", 'root = "docs"\n');
    const report = await migrateDataDirectory(root, { dryRun: false });
    expect(report.outcome).toBe("already-migrated");
    expect(report.rewrites).toEqual([]);
    expect(report.message).toContain("Already migrated");
    expect(read(root, ".opum/context/config.toml")).toBe('root = "docs"\n');
  });

  test("nothing to migrate is exit 0 and says so", async () => {
    const report = await migrateDataDirectory(fixture(), { dryRun: false });
    expect(report.outcome).toBe("nothing-to-migrate");
    expect(report.message).toContain("Nothing to migrate");
  });

  test("both directories present is a conflict naming both, and nothing is written", async () => {
    const root = legacyWorkspace();
    write(root, ".opum/context/config.toml", 'root = "docs"\n');
    const before = read(root, ".lore/stories/one.md");
    const error = await migrateDataDirectory(root, { dryRun: false }).catch((thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(MigrationConflict);
    // OCTX-991: the conflict names both folders and the files that are only in the old one.
    expect((error as Error).message).toMatch(/^both \.lore\/ and \.opum\/context\/ exist/);
    expect(read(root, ".lore/stories/one.md")).toBe(before);
  });

  test("a dirty tree under the paths it would touch is refused, and nothing is written", async () => {
    const root = gitWorkspace();
    write(
      root,
      ".lore/stories/one.md",
      "---\n# yaml-language-server: $schema=../../.lore/schemas/story.schema.json\n---\nedited\n",
    );
    await expect(migrateDataDirectory(root, { dryRun: false })).rejects.toThrow(
      /uncommitted changes under the paths migrate would touch/,
    );
    expect(existsSync(join(root, ".lore"))).toBe(true);
    expect(existsSync(join(root, ".opum"))).toBe(false);
  });

  test("a symbolic-link legacy directory is refused rather than followed", async () => {
    const root = fixture();
    const target = fixture();
    write(target, "config.toml", 'root = "docs"\n');
    symlinkSync(target, join(root, ".lore"));
    await expect(migrateDataDirectory(root, { dryRun: false })).rejects.toThrow(/symbolic link/);
  });

  test("outside a git worktree it moves with a plain rename and reports staged: false", async () => {
    const root = legacyWorkspace();
    const report = await migrateDataDirectory(root, { dryRun: false });
    expect(report.staged).toBe(false);
    expect(report.message).toContain("Moved");
    expect(existsSync(join(root, ".lore"))).toBe(false);
    expect(read(root, ".opum/context/config.toml")).toBe('root = "docs"\n');
  });

  test("a file it cannot decode is moved unchanged, byte for byte", async () => {
    const root = fixture();
    const bytes = Buffer.from('{"$schema":"../../.lore/schemas/t.json","t":"caf\xe9"}\n', "latin1");
    write(root, ".lore/tasks/t.json", bytes);
    const report = await migrateDataDirectory(root, { dryRun: false });
    expect(report.rewrites).toEqual([]);
    expect(readFileSync(join(root, ".opum/context/tasks/t.json"))).toEqual(bytes);
  });

  test("a modeline in the docs bundle is rewritten to the moved schema — the layout lore produces (F2)", async () => {
    const root = fixture();
    write(root, ".lore/schemas/adr.schema.json", "{}\n");
    write(
      root,
      `${DOCS_DIR}/adr/0001-x.md`,
      "---\n# yaml-language-server: $schema=../../.lore/schemas/adr.schema.json\ntype: ADR\n---\n",
    );
    // A docs modeline that resolves outside the legacy directory is not moved, so it must come out
    // byte-identical — normalization alone is not a rewrite.
    write(root, `${DOCS_DIR}/specs/own.md`, "---\n# yaml-language-server: $schema=../../schemas/own.json\n---\n");
    const ownBefore = read(root, `${DOCS_DIR}/specs/own.md`);

    const report = await migrateDataDirectory(root, { dryRun: false });

    expect(read(root, `${DOCS_DIR}/adr/0001-x.md`)).toContain(
      "# yaml-language-server: $schema=../../.opum/context/schemas/adr.schema.json",
    );
    expect(read(root, `${DOCS_DIR}/specs/own.md`)).toBe(ownBefore);
    expect(report.rewrites).toContainEqual({ path: `${DOCS_DIR}/adr/0001-x.md`, kind: "schema-path" });
    expect(report.rewrites.map((rewrite) => rewrite.path)).not.toContain(`${DOCS_DIR}/specs/own.md`);
  });

  test("the docs rewrite is staged with the move and refuses a dirty docs file (F2)", async () => {
    const root = gitDocsWorkspace();
    const report = await migrateDataDirectory(root, { dryRun: false });
    expect(report.rewrites).toContainEqual({ path: `${DOCS_DIR}/adr/0001-x.md`, kind: "schema-path" });
    const status = porcelain(root);
    // The docs file did not move; its rewrite is staged as a modification of the same path.
    expect(status).toContain(`M  ${DOCS_DIR}/adr/0001-x.md`);
    for (const line of status.split("\n").filter((l) => l.length > 0)) expect(line[1]).toBe(" ");

    const dirty = gitDocsWorkspace();
    // Still carrying the modeline, so migrate WOULD rewrite it — that is what the dirty check is for.
    write(
      dirty,
      `${DOCS_DIR}/adr/0001-x.md`,
      "---\n# yaml-language-server: $schema=../../.lore/schemas/adr.schema.json\ntype: ADR\n---\nedited\n",
    );
    await expect(migrateDataDirectory(dirty, { dryRun: false })).rejects.toThrow(/uncommitted changes/);
    expect(existsSync(join(dirty, ".opum"))).toBe(false);
  });

  test("an injected short write restores the file being written (F3)", async () => {
    const root = fixture();
    write(root, ".lore/a/one.md", "---\n# yaml-language-server: $schema=../../.lore/schemas/s.json\n---\na\n");
    write(root, ".lore/b/two.md", "---\n# yaml-language-server: $schema=../../.lore/schemas/s.json\n---\nb\n");
    const firstBefore = read(root, ".lore/a/one.md");
    const secondBefore = read(root, ".lore/b/two.md");
    let calls = 0;

    const error = await migrateDataDirectory(root, {
      dryRun: false,
      writeFile: async (path, content) => {
        calls += 1;
        if (calls === 1) {
          writeFileSync(path, content);
          return;
        }
        // A short write followed by ENOSPC: the in-progress file is truncated, then the write
        // fails. This is the exact shape the review injected.
        writeFileSync(path, content.slice(0, 5));
        throw Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
      },
    }).catch((thrown: unknown) => thrown);

    expect((error as { code?: string }).code).toBe("ENOSPC");
    expect(read(root, ".lore/a/one.md")).toBe(firstBefore);
    expect(read(root, ".lore/b/two.md")).toBe(secondBefore);
    expect(existsSync(join(root, ".opum"))).toBe(false);
    expect(existsSync(join(root, ".lore"))).toBe(true);
  });

  test("an ENOSPC write fault is a declared conflict, never the universal exit 1 (F3)", async () => {
    const root = fixture();
    write(root, ".lore/a/one.md", "---\n# yaml-language-server: $schema=../../.lore/schemas/s.json\n---\n");
    const error = await runMigrate({
      root,
      output: { mode: "pretty", color: false },
      args: [],
      writeFile: async (path, content) => {
        writeFileSync(path, content.slice(0, 5));
        throw Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
      },
    }).catch((thrown: unknown) => thrown);

    expect(error).toBeInstanceOf(LoreError);
    expect((error as LoreError).type).toBe("conflict");
    expect(read(root, ".lore/a/one.md")).toContain("$schema=../../.lore/schemas/s.json");
  });

  test("a symlinked .opum or .opum/context destination is refused, naming it, before any write (F4)", async () => {
    const root = fixture();
    const outside = fixture();
    write(root, ".lore/config.toml", 'root = "docs"\n');
    symlinkSync(outside, join(root, ".opum"));

    await expect(migrateDataDirectory(root, { dryRun: false })).rejects.toThrow(
      /^\.opum in this workspace is a symbolic link/,
    );
    expect(existsSync(join(root, ".lore"))).toBe(true);
    expect(readdirSync(outside)).toEqual([]);

    // unlink, not rm: the entry is a symlink, and Bun's `rmSync` refuses a directory-shaped entry
    // on Windows (EFAULT), the same refusal the production cleanup above had to avoid.
    unlinkSync(join(root, ".opum"));
    mkdirSync(join(root, ".opum"));
    symlinkSync(outside, join(root, ".opum/context"));
    await expect(migrateDataDirectory(root, { dryRun: false })).rejects.toThrow(
      /^\.opum\/context in this workspace is a symbolic link/,
    );
    expect(existsSync(join(root, ".lore"))).toBe(true);
    expect(readdirSync(outside)).toEqual([]);
  });

  test("the walk skips .git and a nested repository or gitlink inside the data directory (F10)", async () => {
    const root = fixture();
    const modeline = "---\n# yaml-language-server: $schema=../../.lore/schemas/s.json\n---\n";
    write(root, ".lore/stories/one.md", modeline);
    write(root, ".lore/.git/config", "x\n");
    write(root, ".lore/.git/inner.md", modeline);
    write(root, ".lore/nested/checkout.md", modeline);
    write(root, ".lore/nested/.git", "gitdir: ../../.git/modules/nested\n");

    const report = await migrateDataDirectory(root, { dryRun: false });

    expect(report.rewrites.map((rewrite) => rewrite.path).sort()).toEqual([".opum/context/stories/one.md"]);
    // Both foreign trees moved with the directory, byte for byte — nobody else's modeline was edited.
    expect(read(root, ".opum/context/.git/inner.md")).toBe(modeline);
    expect(read(root, ".opum/context/nested/checkout.md")).toBe(modeline);
  });

  test("a dirty tree still prints the plan on a dry run, lists the entries, and exits 5 (F7)", async () => {
    const root = gitWorkspace();
    write(
      root,
      ".lore/stories/one.md",
      "---\n# yaml-language-server: $schema=../../.lore/schemas/story.schema.json\n---\nedited\n",
    );

    const report = await migrateDataDirectory(root, { dryRun: true });
    expect(report.outcome).toBe("planned");
    expect(report.dirty).toEqual([".lore/stories/one.md"]);
    expect(report.rewrites.length).toBeGreaterThan(0);

    const result = await cli(root, "--dry-run", "--json");
    expect(result.code).toBe(5);
    const envelope = JSON.parse(result.stdout) as { kind: string; data: MigrationReport };
    expect(envelope.kind).toBe("context.migrated");
    expect(envelope.data.outcome).toBe("planned");
    expect(envelope.data.dirty).toEqual([".lore/stories/one.md"]);
    expect(envelope.data.rewrites.length).toBeGreaterThan(0);
  });

  test("a gitignored file the run would rewrite is refused before any write (F6)", async () => {
    const root = fixture();
    write(root, ".gitignore", ".lore/cache/\n");
    write(root, ".lore/stories/one.md", "---\n# yaml-language-server: $schema=../../.lore/schemas/s.json\n---\n");
    const ignored = '{"$schema":"../../.lore/schemas/s.json"}\n';
    write(root, ".lore/cache/generated.json", ignored);
    gitCommitAll(root);

    await expect(migrateDataDirectory(root, { dryRun: false })).rejects.toThrow(
      /gitignored.*\.lore\/cache\/generated\.json/s,
    );
    expect(existsSync(join(root, ".lore"))).toBe(true);
    expect(existsSync(join(root, ".opum"))).toBe(false);
    expect(read(root, ".lore/cache/generated.json")).toBe(ignored);
  });

  test("an ignored .opum destination is refused, because the stated staging remedy could not work (F6)", async () => {
    const root = gitWorkspace();
    write(root, ".gitignore", "node_modules/\n.opum/\n");
    gitRun(root, ["-c", "user.email=t@example.com", "-c", "user.name=T", "add", ".gitignore"]);
    gitRun(root, ["-c", "user.email=t@example.com", "-c", "user.name=T", "commit", "-qm", "ignore target"]);

    await expect(migrateDataDirectory(root, { dryRun: false })).rejects.toThrow(/git ignores \.opum\/context\//);
    expect(existsSync(join(root, ".lore"))).toBe(true);
    expect(existsSync(join(root, ".opum"))).toBe(false);
  });

  test("a rewrite failure puts every written file back and removes the directory it created", async () => {
    const root = legacyWorkspace();
    const before = read(root, ".lore/stories/one.md");
    const configBefore = read(root, ".lore/config.toml");
    // The move target's parent is a FILE, so mkdir of `.opum/` fails after the rewrites landed.
    write(root, ".opum", "not a directory\n");
    await expect(migrateDataDirectory(root, { dryRun: false })).rejects.toThrow();
    expect(read(root, ".lore/stories/one.md")).toBe(before);
    expect(read(root, ".lore/config.toml")).toBe(configBefore);
    expect(existsSync(join(root, ".lore"))).toBe(true);
  });

  test("a failure after mkdir removes the empty .opum directory this run created", async () => {
    const root = legacyWorkspace();
    const before = read(root, ".lore/stories/one.md");
    let created = false;

    // The move is the first step after mkdir; injecting its failure is the only way to reach the
    // cleanup on a destination parent THIS RUN created. (`rm` with `recursive: false` refuses a
    // directory on both runtimes measured — Bun 1.3.14 EFAULT, Node 24 ERR_FS_EISDIR — and this
    // directory then survived, so it is the test that pins the fix.)
    const error = await migrateDataDirectory(root, {
      dryRun: false,
      move: async () => {
        created = existsSync(join(root, ".opum"));
        throw Object.assign(new Error("rename failed"), { code: "EIO" });
      },
    }).catch((thrown: unknown) => thrown);

    expect(created).toBe(true); // mkdir ran, so the directory really was ours to remove
    expect(error).toBeTruthy();
    expect(existsSync(join(root, ".opum"))).toBe(false);
    expect(read(root, ".lore/stories/one.md")).toBe(before);
    expect(existsSync(join(root, ".lore"))).toBe(true);
  });
});

describe("migrate — a half-recorded move (OCTX-961)", () => {
  test("the new folder in place with the old paths still indexed is exit 6, changes nothing, and names the command", async () => {
    const root = trackedWorkspace();
    halfRecorded(root);
    const before = read(root, ".opum/context/stories/one.md");
    const statusBefore = porcelain(root);

    const error = await failureOf(migrateDataDirectory(root, { dryRun: false }));

    expect(error).toBeInstanceOf(MigrationStagingFailure);
    const message = (error as Error).message;
    expect(message).toContain("git's index still lists 2 paths under .lore/");
    expect(message).toContain("Run: git add -A -- .lore .opum/context");
    expect(read(root, ".opum/context/stories/one.md")).toBe(before);
    expect(existsSync(join(root, ".lore"))).toBe(false);
    expect(porcelain(root)).toBe(statusBefore);
  });

  test("running the printed command completes the move, and the next migrate is already migrated exit 0", async () => {
    const root = trackedWorkspace();
    halfRecorded(root);
    const error = await failureOf(migrateDataDirectory(root, { dryRun: false }));
    expect(error).toBeInstanceOf(MigrationStagingFailure);

    await runPrintedCommand(root, (error as Error).message);

    const done = await cli(root, "--json");
    expect(done.code).toBe(0);
    const envelope = JSON.parse(done.stdout) as { data: MigrationReport };
    expect(envelope.data.outcome).toBe("already-migrated");
    expect(envelope.data.message).toContain("Already migrated");
  });

  test("--dry-run and --json follow the same rule, with no new envelope kind or field", async () => {
    const root = trackedWorkspace();
    halfRecorded(root);

    const json = await cli(root, "--json");
    expect(json.code).toBe(6);
    expect(json.stdout).toBe("");
    const envelope = JSON.parse(json.stderr) as Record<string, unknown>;
    expect(Object.keys(envelope).sort()).toEqual(["error_type", "message", "principal"]);
    expect(envelope.error_type).toBe("drift");
    expect(envelope.message).toContain("git's index still lists 2 paths under .lore/");
    expect(envelope.message).toContain("Run: git add -A -- .lore .opum/context");

    const dryJson = await cli(root, "--dry-run", "--json");
    expect(dryJson.code).toBe(6);
    expect(dryJson.stdout).toBe("");
    expect((JSON.parse(dryJson.stderr) as { error_type: string }).error_type).toBe("drift");

    const dryPlain = await cli(root, "--dry-run", "--plain");
    expect(dryPlain.code).toBe(6);
    expect(dryPlain.stderr).toContain("Run: git add -A -- .lore .opum/context");
    expect(existsSync(join(root, ".lore"))).toBe(false);
    expect(existsSync(join(root, ".opum/context"))).toBe(true);
  });

  test("a failed staging step names the command, and that command completes the move", async () => {
    const root = gitWorkspace();
    writeFileSync(join(root, ".git/index.lock"), "stale lock\n");

    const error = await failureOf(migrateDataDirectory(root, { dryRun: false }));

    expect(error).toBeInstanceOf(MigrationStagingFailure);
    const message = (error as Error).message;
    expect(message).toContain("staging them failed");
    expect(message).toContain(".git/index.lock");
    expect(message).toMatch(/remove it only when no git process is running/);
    expect(printedAddCommand(message)).toEqual(["git", "add", "-A", "--", ".lore", ".opum/context"]);

    rmSync(join(root, ".git/index.lock"));
    await runPrintedCommand(root, message);
    const done = await cli(root, "--json");
    expect(done.code).toBe(0);
    expect((JSON.parse(done.stdout) as { data: MigrationReport }).data.outcome).toBe("already-migrated");
  });

  test("a leftover index.lock is named with remove-only-when-idle guidance, and the user path ends at exit 0", async () => {
    const root = trackedWorkspace();
    halfRecorded(root);
    writeFileSync(join(root, ".git/index.lock"), "left by the kill\n");

    const blocked = await cli(root, "--json");
    expect(blocked.code).toBe(6);
    const envelope = JSON.parse(blocked.stderr) as { error_type: string; message: string };
    expect(envelope.error_type).toBe("drift");
    expect(envelope.message).toContain(".git/index.lock");
    expect(envelope.message).toContain("remove it only when no git process is running");
    expect(envelope.message).toMatch(/then run the command/);
    expect(envelope.message).toContain("Run: git add -A -- .lore .opum/context");
    expect(envelope.message.indexOf(".git/index.lock")).toBeLessThan(envelope.message.indexOf("Run: "));

    rmSync(join(root, ".git/index.lock"));
    await runPrintedCommand(root, envelope.message);
    const done = await cli(root, "--json");
    expect(done.code).toBe(0);
    expect((JSON.parse(done.stdout) as { data: MigrationReport }).data.outcome).toBe("already-migrated");
  });

  test("a damaged index is reported as could not ask git, exit 6, not already migrated", async () => {
    const root = trackedWorkspace();
    halfRecorded(root);
    writeFileSync(join(root, ".git/index"), "not an index\n");

    const result = await cli(root, "--json");

    expect(result.code).toBe(6);
    expect(result.stdout).toBe("");
    const envelope = JSON.parse(result.stderr) as { error_type: string; message: string };
    expect(envelope.error_type).toBe("drift");
    expect(envelope.message).toMatch(/Could not ask git whether \.lore\/ is still in its index: .+/);
    expect(envelope.message).toContain("index");
    expect(existsSync(join(root, ".opum/context/stories/one.md"))).toBe(true);
    expect(existsSync(join(root, ".lore"))).toBe(false);
  });

  test("a .git entry makes git failure an error where the same folder without one stays exit 0", async () => {
    const withGit = fixture();
    write(withGit, ".opum/context/config.toml", 'root = "docs"\n');
    write(withGit, ".git", "gitdir: ./missing-git-dir\n");
    const broken = await cli(withGit, "--json");
    expect(broken.code).toBe(6);
    expect(broken.stdout).toBe("");
    const envelope = JSON.parse(broken.stderr) as { error_type: string; message: string };
    expect(envelope.error_type).toBe("drift");
    expect(envelope.message).toMatch(/Could not ask git whether \.lore\/ is still in its index: .+/);

    const withoutGit = fixture();
    write(withoutGit, ".opum/context/config.toml", 'root = "docs"\n');
    const clean = await cli(withoutGit, "--json");
    expect(clean.code).toBe(0);
    expect((JSON.parse(clean.stdout) as { data: MigrationReport }).data.outcome).toBe("already-migrated");
  });

  test("a repository-free folder without git installed stays exit 0, while a .git folder without git is exit 6", async () => {
    const repoFree = fixture();
    write(repoFree, ".opum/context/config.toml", 'root = "docs"\n');
    const withGit = trackedWorkspace();
    halfRecorded(withGit);
    const clean = cliWithoutGit(repoFree, "--json");
    expect(clean.code).toBe(0);
    expect((JSON.parse(clean.stdout) as { data: MigrationReport }).data.outcome).toBe("already-migrated");

    const blocked = cliWithoutGit(withGit, "--json");
    expect(blocked.code).toBe(6);
    expect(blocked.stdout).toBe("");
    const envelope = JSON.parse(blocked.stderr) as { error_type: string; message: string };
    expect(envelope.error_type).toBe("drift");
    expect(envelope.message).toMatch(/Could not ask git whether \.lore\/ is still in its index: .+/);
  });

  test("no false alarm after a staged move: the next migrate is already-migrated exit 0", async () => {
    const root = gitWorkspace();
    await migrateDataDirectory(root, { dryRun: false });

    const result = await cli(root, "--json");

    expect(result.code).toBe(0);
    expect((JSON.parse(result.stdout) as { data: MigrationReport }).data.outcome).toBe("already-migrated");
  });

  test("no false alarm after a committed move: the next migrate is already-migrated exit 0", async () => {
    const root = gitWorkspace();
    await migrateDataDirectory(root, { dryRun: false });
    gitRun(root, ["-c", "user.email=t@example.com", "-c", "user.name=T", "commit", "-qm", "migrate"]);

    const result = await cli(root, "--json");

    expect(result.code).toBe(0);
    expect((JSON.parse(result.stdout) as { data: MigrationReport }).data.outcome).toBe("already-migrated");
  });

  test("no false alarm when the old folder was never tracked", async () => {
    const root = fixture();
    write(root, "README.md", "readme\n");
    gitCommitAll(root);
    write(root, ".lore/config.toml", 'root = "docs"\n');
    halfRecorded(root);

    const report = await migrateDataDirectory(root, { dryRun: false });

    expect(report.outcome).toBe("already-migrated");
    expect(report.message).toContain("Already migrated");
  });

  test("no false alarm for an ignored folder", async () => {
    const root = fixture();
    write(root, ".gitignore", ".lore/\n");
    write(root, ".lore/config.toml", 'root = "docs"\n');
    gitCommitAll(root);
    halfRecorded(root);

    const report = await migrateDataDirectory(root, { dryRun: false });

    expect(report.outcome).toBe("already-migrated");
    expect(report.message).toContain("Already migrated");
  });

  test("an untracked folder leaves nothing to stage, so no git step can fail", async () => {
    const root = fixture();
    write(root, ".gitignore", ".lore/\n");
    write(root, ".lore/config.toml", 'root = "docs"\n');
    gitCommitAll(root);
    writeFileSync(join(root, ".git/index.lock"), "stale lock\n");

    expect((await migrateDataDirectory(root, { dryRun: false })).outcome).toBe("migrated");

    rmSync(join(root, ".git/index.lock"));
    // What was ignored under the old folder stays unstaged.
    expect(porcelain(root)).toBe("?? .opum/\n");
    const done = await cli(root, "--json");
    expect(done.code).toBe(0);
    expect((JSON.parse(done.stdout) as { data: MigrationReport }).data.outcome).toBe("already-migrated");
  });

  test("a path with a space is quoted in the printed command and runs from a workspace with a space", async () => {
    const parent = mkdtempSync(join(tmpdir(), "octx961 space-"));
    roots.push(parent);
    const root = join(parent, "workspace with a space");
    mkdirSync(root, { recursive: true });
    write(root, ".gitignore", "node_modules/\n");
    write(
      root,
      ".lore/stories/one.md",
      "---\n# yaml-language-server: $schema=../../.lore/schemas/story.schema.json\n---\n",
    );
    write(
      root,
      "docs/adr/0001 format check.md",
      "---\n# yaml-language-server: $schema=../../.lore/schemas/adr.schema.json\n---\n",
    );
    gitCommitAll(root);
    writeFileSync(join(root, ".git/index.lock"), "stale lock\n");

    const error = await failureOf(migrateDataDirectory(root, { dryRun: false }));

    expect(error).toBeInstanceOf(MigrationStagingFailure);
    const message = (error as Error).message;
    expect(message).toContain('Run: git add -A -- .lore .opum/context "docs/adr/0001 format check.md"');
    rmSync(join(root, ".git/index.lock"));
    await runPrintedCommand(root, message);
    const done = await cli(root, "--json");
    expect(done.code).toBe(0);
    expect((JSON.parse(done.stdout) as { data: MigrationReport }).data.outcome).toBe("already-migrated");
  });

  test("a workspace below the top of the repository prints and runs the command from that root", async () => {
    const top = fixture();
    write(top, ".gitignore", "node_modules/\n");
    write(top, "sub/.lore/stories/one.md", "one\n");
    gitCommitAll(top);
    const root = join(top, "sub");
    halfRecorded(root);

    const error = await failureOf(migrateDataDirectory(root, { dryRun: false }));

    expect(error).toBeInstanceOf(MigrationStagingFailure);
    const message = (error as Error).message;
    expect(message).toContain("git's index still lists 1 path under .lore/");
    expect(message).toContain("Run: git -C ");
    expect(message).toContain(" add -A -- .lore .opum/context");
    await runPrintedCommand(top, message);
    const done = await cli(root, "--json");
    expect(done.code).toBe(0);
    expect((JSON.parse(done.stdout) as { data: MigrationReport }).data.outcome).toBe("already-migrated");
  });

  test("a linked git worktree prints and runs the command in that worktree", async () => {
    const main = fixture();
    write(main, ".gitignore", "node_modules/\n");
    write(main, ".lore/stories/one.md", "one\n");
    gitCommitAll(main);
    const worktree = join(main, "linked-wt");
    gitRun(main, ["worktree", "add", "--detach", worktree, "HEAD"]);
    expect(statSync(join(worktree, ".git")).isFile()).toBe(true);
    halfRecorded(worktree);

    const error = await failureOf(migrateDataDirectory(worktree, { dryRun: false }));

    expect(error).toBeInstanceOf(MigrationStagingFailure);
    const message = (error as Error).message;
    expect(message).toContain("git's index still lists 1 path under .lore/");
    expect(message).toContain("Run: git add -A -- .lore .opum/context");
    await runPrintedCommand(worktree, message);
    const done = await cli(worktree, "--json");
    expect(done.code).toBe(0);
    expect((JSON.parse(done.stdout) as { data: MigrationReport }).data.outcome).toBe("already-migrated");
  });
});

describe("migrate — the named command covers everything migrate changed (OCTX-961-M)", () => {
  test("the printed command covers docs and instruction rewrites too, leaving an unrelated file and a user-edited page unstaged", async () => {
    const root = gitDocsInstructionWorkspace();
    await migrateDataDirectory(root, { dryRun: false });
    unstageMigrate(root);
    // The whole half-done state is now on disk with the index still old; the user then edits a page
    // migrate also rewrote and changes an unrelated file.
    const editedPage = `${DOCS_DIR}/adr/0001-x.md`;
    writeFileSync(join(root, editedPage), `${read(root, editedPage)}\nuser note\n`);
    writeFileSync(join(root, "README.md"), `${read(root, "README.md")}\nlocal change\n`);
    const statusBefore = porcelain(root);
    const editedBefore = read(root, editedPage);

    const error = await failureOf(migrateDataDirectory(root, { dryRun: false }));

    expect(error).toBeInstanceOf(MigrationStagingFailure);
    const message = (error as Error).message;
    expect(message).toContain("git's index still lists 2 paths under .lore/");
    const argv = printedAddCommand(message);
    expect(argv.slice(0, 4)).toEqual(["git", "add", "-A", "--"]);
    expect(argv).toContain(".lore");
    expect(argv).toContain(".opum/context");
    expect(argv).toContain(`${DOCS_DIR}/specs/two.md`);
    expect(argv).toContain("CLAUDE.md");
    expect(argv).not.toContain(editedPage);
    expect(argv).not.toContain("README.md");
    expect(message).toContain("These files hold other changes too");
    expect(message).toContain("git status");
    expect(message).toContain(editedPage);
    expect(message).not.toContain("README.md");
    // Refusing writes nothing to the workspace or the index.
    expect(porcelain(root)).toBe(statusBefore);
    expect(read(root, editedPage)).toBe(editedBefore);

    await runPrintedCommand(root, message);

    // Only the unrelated change and the user-edited page remain unstaged.
    expect(diffNameOnly(root).sort()).toEqual(["README.md", editedPage]);
    const cached = Bun.spawnSync(["git", "diff", "--cached", "--name-only"], {
      cwd: root,
      stdout: "pipe",
      stderr: "pipe",
    })
      .stdout.toString("utf8")
      .split("\n")
      .filter((line) => line.length > 0);
    expect(cached).toContain(`${DOCS_DIR}/specs/two.md`);
    expect(cached).toContain("CLAUDE.md");
    expect(cached.some((path) => path.startsWith(".opum/context/"))).toBe(true);

    const done = await cli(root, "--json");
    expect(done.code).toBe(0);
    expect((JSON.parse(done.stdout) as { data: MigrationReport }).data.outcome).toBe("already-migrated");
  });

  test("the uncertain-files sentence names at most five files and then a count for the rest", async () => {
    const root = fixture();
    write(root, ".gitignore", "node_modules/\n");
    write(root, ".lore/config.toml", 'root = "docs"\n');
    for (let i = 1; i <= 7; i++) {
      write(
        root,
        `${DOCS_DIR}/pages/page-${i}.md`,
        "---\n# yaml-language-server: $schema=../../.lore/schemas/page.schema.json\ntype: Reference\n---\n",
      );
    }
    gitCommitAll(root);
    await migrateDataDirectory(root, { dryRun: false });
    unstageMigrate(root);
    for (let i = 1; i <= 7; i++) {
      const page = `${DOCS_DIR}/pages/page-${i}.md`;
      writeFileSync(join(root, page), `${read(root, page)}\nuser-${i}\n`);
    }

    const error = await failureOf(migrateDataDirectory(root, { dryRun: false }));

    expect(error).toBeInstanceOf(MigrationStagingFailure);
    const message = (error as Error).message;
    expect(message).toContain("These files hold other changes too");
    expect(message).toContain("and 2 more");
    expect(printedAddCommand(message)).toEqual(["git", "add", "-A", "--", ".lore", ".opum/context"]);
    const sentence = message.slice(message.indexOf("These files"), message.indexOf(" Run: "));
    expect(sentence.match(/docs\/pages\/page-\d+\.md/g) ?? []).toHaveLength(5);
  });

  test("core.autocrlf=true: CRLF on disk against LF in the index still proves the rewrite certain", async () => {
    const root = fixture();
    write(root, ".gitignore", "node_modules/\n");
    write(root, "README.md", "# Readme\r\n");
    write(
      root,
      "CLAUDE.md",
      "# CLAUDE\r\n\r\n<!-- lore:agents:begin -->\r\nThe data directory is .lore/ today.\r\n<!-- lore:agents:end -->\r\n",
    );
    write(
      root,
      ".lore/stories/one.md",
      "---\r\n# yaml-language-server: $schema=../../.lore/schemas/story.schema.json\r\n---\r\n",
    );
    write(
      root,
      `${DOCS_DIR}/adr/0001-x.md`,
      "---\r\n# yaml-language-server: $schema=../../.lore/schemas/adr.schema.json\r\ntype: ADR\r\n---\r\n",
    );
    gitRun(root, ["init", "-q"]);
    gitRun(root, ["config", "core.autocrlf", "true"]);
    gitRun(root, ["-c", "user.email=t@example.com", "-c", "user.name=T", "add", "-A"]);
    gitRun(root, ["-c", "user.email=t@example.com", "-c", "user.name=T", "commit", "-qm", "base"]);
    // The index holds LF under autocrlf; the disk holds CRLF.
    const indexed = Bun.spawnSync(["git", "show", ":./docs/adr/0001-x.md"], {
      cwd: root,
      stdout: "pipe",
      stderr: "pipe",
    }).stdout.toString("utf8");
    expect(indexed).not.toContain("\r\n");
    expect(read(root, `${DOCS_DIR}/adr/0001-x.md`)).toContain("\r\n");

    await migrateDataDirectory(root, { dryRun: false });
    unstageMigrate(root);
    writeFileSync(join(root, "README.md"), `${read(root, "README.md")}local\r\n`);
    expect(read(root, `${DOCS_DIR}/adr/0001-x.md`)).toContain("\r\n");

    const error = await failureOf(migrateDataDirectory(root, { dryRun: false }));

    expect(error).toBeInstanceOf(MigrationStagingFailure);
    const message = (error as Error).message;
    expect(message).toContain("git's index still lists 1 path under .lore/");
    expect(message).not.toContain("hold other changes too");
    const argv = printedAddCommand(message);
    expect(argv).toContain(`${DOCS_DIR}/adr/0001-x.md`);
    expect(argv).toContain("CLAUDE.md");
    expect(argv).not.toContain("README.md");

    await runPrintedCommand(root, message);
    expect(diffNameOnly(root)).toEqual(["README.md"]);
    const done = await cli(root, "--json");
    expect(done.code).toBe(0);
    expect((JSON.parse(done.stdout) as { data: MigrationReport }).data.outcome).toBe("already-migrated");
  });

  test("the old folder is there and git cannot be read: exit 6, nothing moved", async () => {
    const broken = fixture();
    write(
      broken,
      ".lore/stories/one.md",
      "---\n# yaml-language-server: $schema=../../.lore/schemas/story.schema.json\n---\n",
    );
    write(broken, ".git", "gitdir: ./missing-git-dir\n");
    const before = read(broken, ".lore/stories/one.md");

    const brokenResult = await cli(broken, "--json");
    expect(brokenResult.code).toBe(6);
    expect(brokenResult.stdout).toBe("");
    const brokenEnvelope = JSON.parse(brokenResult.stderr) as { error_type: string; message: string };
    expect(brokenEnvelope.error_type).toBe("drift");
    expect(brokenEnvelope.message).toMatch(/Could not ask git whether this workspace is a git worktree: .+/);
    expect(existsSync(join(broken, ".lore"))).toBe(true);
    expect(existsSync(join(broken, ".opum"))).toBe(false);
    expect(read(broken, ".lore/stories/one.md")).toBe(before);

    const noGit = gitDocsInstructionWorkspace();
    const missing = cliWithoutGit(noGit, "--json");
    expect(missing.code).toBe(6);
    expect(missing.stdout).toBe("");
    const envelope = JSON.parse(missing.stderr) as { error_type: string; message: string };
    expect(envelope.error_type).toBe("drift");
    expect(envelope.message).toMatch(/Could not ask git whether this workspace is a git worktree: .+/);
    expect(existsSync(join(noGit, ".lore"))).toBe(true);
    expect(existsSync(join(noGit, ".opum"))).toBe(false);
  });
});

describe("migrate — the leftover skill line (DEC-317 (a3), Q1 ruled A)", () => {
  const MARKED = "# lore — OKF documentation CLI\n<!-- Generated by `lore agents`; do not hand-edit. -->\n";

  test("a marked file at a path the module no longer writes IS reported", async () => {
    const root = fixture();
    write(root, ".claude/skills/oldlore/SKILL.md", MARKED);
    const found = await leftoverSkillPaths(root, [".claude/skills/oldlore/SKILL.md"], [".claude/skills/lore/SKILL.md"]);
    expect(found).toEqual([".claude/skills/oldlore/SKILL.md"]);
  });

  test("a marked file at a path the module still writes is NOT reported", async () => {
    const root = fixture();
    write(root, ".claude/skills/lore/SKILL.md", MARKED);
    // The default sets: today the legacy paths ARE the current ones, so nothing is reported.
    expect(await leftoverSkillPaths(root)).toEqual([]);
    // And explicitly, with the path named in both sets.
    expect(await leftoverSkillPaths(root, [".claude/skills/lore/SKILL.md"], [".claude/skills/lore/SKILL.md"])).toEqual(
      [],
    );
  });

  test("the pre-rename Codex path is reported from the module's own defaults, and the current one is not (F5)", async () => {
    const legacy = fixture();
    write(legacy, ".codex/skills/lore/SKILL.md", `# lore\n${CODEX_SKILL_MARKER}\n`);
    expect(await leftoverSkillPaths(legacy)).toEqual([".codex/skills/lore/SKILL.md"]);

    const current = fixture();
    write(current, ".agents/skills/lore/SKILL.md", `# lore\n${CODEX_SKILL_MARKER}\n`);
    expect(await leftoverSkillPaths(current)).toEqual([]);

    const unmarked = fixture();
    write(unmarked, ".codex/skills/lore/SKILL.md", "# my own notes about lore\n");
    expect(await leftoverSkillPaths(unmarked)).toEqual([]);
  });

  test("the Codex footer is imported from its generator, not copied (F5)", () => {
    // A copy can drift from the template; the marker must be the bytes the generator writes.
    expect(buildCodexSkillDoc()).toContain(CODEX_SKILL_MARKER);
  });

  test("an unmarked file at a path the module no longer writes is NOT reported", async () => {
    const root = fixture();
    write(root, ".claude/skills/oldlore/SKILL.md", "# my own notes about lore\n");
    expect(await leftoverSkillPaths(root, [".claude/skills/oldlore/SKILL.md"], [".current"])).toEqual([]);
  });

  test("a leftover renders one line naming the file and the hand step, and is never deleted", async () => {
    const root = legacyWorkspace();
    write(root, ".claude/skills/oldlore/SKILL.md", MARKED);
    const leftovers = await leftoverSkillPaths(
      root,
      [".claude/skills/oldlore/SKILL.md"],
      [".claude/skills/lore/SKILL.md"],
    );
    const lines = leftoverSkillLines({ ...emptyReport(), leftovers });
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(".claude/skills/oldlore/SKILL.md");
    expect(lines[0]).toContain("delete .claude/skills/oldlore/ by hand");
    // The file itself is untouched by migrate.
    expect(existsSync(join(root, ".claude/skills/oldlore/SKILL.md"))).toBe(true);
  });
});

describe("migrate — the command surface", () => {
  test("a successful run emits the context.migrated envelope", async () => {
    const root = legacyWorkspace();
    const result = await cli(root, "--dry-run", "--json");
    expect(result.code).toBe(0);
    const envelope = JSON.parse(result.stdout) as { kind: string; data: MigrationReport };
    expect(envelope.kind).toBe("context.migrated");
    expect(envelope.data.dryRun).toBe(true);
    expect(envelope.data.moves).toEqual([{ from: ".lore/", to: ".opum/context/" }]);
  });

  test("a conflict exits 5 and writes nothing", async () => {
    const root = legacyWorkspace();
    write(root, ".opum/context/config.toml", 'root = "docs"\n');
    const result = await cli(root, "--json");
    expect(result.code).toBe(5);
    // OCTX-991: the conflict names both folders and the files that are only in the old one.
    expect(result.stderr).toContain("both .lore/ and .opum/context/ exist; Opum Context uses");
    expect(existsSync(join(root, ".lore"))).toBe(true);
  });

  test("a stray positional is a usage error, exit 2", async () => {
    const root = legacyWorkspace();
    const result = await cli(root, "somewhere");
    expect(result.code).toBe(2);
    expect(existsSync(join(root, ".lore"))).toBe(true);
  });

  test("the human report says what moved and what was rewritten", async () => {
    const root = legacyWorkspace();
    const result = await cli(root, "--dry-run", "--plain");
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("Dry run: would move .lore/ to .opum/context/");
    expect(result.stdout).toContain("schema-path: .opum/context/stories/one.md");
  });
});

describe("migrate — symbolic links to instruction files and docs (OCTX-1013)", () => {
  const managed =
    "# CLAUDE\n\n<!-- lore:agents:begin -->\nThe data directory is .lore/ today.\n<!-- lore:agents:end -->\n";

  function gitCached(root: string): string[] {
    const proc = Bun.spawnSync(["git", "diff", "--cached", "--name-only"], {
      cwd: root,
      stdout: "pipe",
      stderr: "pipe",
    });
    return proc.stdout
      .toString("utf8")
      .split("\n")
      .filter((line) => line.length > 0);
  }

  test("a CLAUDE.md link to AGENTS.md inside the repository is left a link; AGENTS.md is rewritten and everything is staged", async () => {
    const root = fixture();
    write(root, ".gitignore", "node_modules/\n");
    write(root, "AGENTS.md", managed);
    symlinkSync("AGENTS.md", join(root, "CLAUDE.md"));
    write(
      root,
      ".lore/stories/one.md",
      "---\n# yaml-language-server: $schema=../../.lore/schemas/story.schema.json\n---\n",
    );
    write(root, ".lore/config.toml", 'root = "docs"\n');
    gitCommitAll(root);

    const report = await migrateDataDirectory(root, { dryRun: false });

    expect(report.outcome).toBe("migrated");
    expect(lstatSync(join(root, "CLAUDE.md")).isSymbolicLink()).toBe(true);
    expect(read(root, "AGENTS.md")).toContain(".opum/context/");
    expect(existsSync(join(root, ".lore"))).toBe(false);
    expect(read(root, ".opum/context/stories/one.md")).toContain("$schema=../schemas/story.schema.json");
    const cached = gitCached(root);
    expect(cached).toContain("AGENTS.md");
    expect(cached).toContain(".opum/context/config.toml");
    expect(cached).toContain(".opum/context/stories/one.md");
    expect(cached).not.toContain("CLAUDE.md");
    for (const line of porcelain(root)
      .split("\n")
      .filter((entry) => entry.length > 0))
      expect(line[1]).toBe(" ");
    expect(diffNameOnly(root)).toEqual([]);
  });

  test("a symlinked instruction file pointing outside the repository is left alone and its target is never changed", async () => {
    const outside = fixture();
    const target = join(outside, "CLAUDE.md");
    writeFileSync(target, managed);
    const root = fixture();
    write(root, ".gitignore", "node_modules/\n");
    symlinkSync(target, join(root, "CLAUDE.md"));
    write(root, ".lore/config.toml", 'root = "docs"\n');
    gitCommitAll(root);

    const report = await migrateDataDirectory(root, { dryRun: false });

    expect(report.outcome).toBe("migrated");
    expect(readFileSync(target, "utf8")).toBe(managed);
    expect(lstatSync(join(root, "CLAUDE.md")).isSymbolicLink()).toBe(true);
    expect(report.rewrites).toEqual([]);
    expect(existsSync(join(root, ".lore"))).toBe(false);
    expect(read(root, ".opum/context/config.toml")).toBe('root = "docs"\n');
    expect(gitCached(root)).not.toContain("CLAUDE.md");
    expect(porcelain(root)).not.toContain("CLAUDE.md");
  });

  test("a docs symbolic link is refused before any write, names docs, and says how to go on", async () => {
    const root = fixture();
    const outside = fixture();
    write(outside, "page.md", "---\n# yaml-language-server: $schema=../.lore/schemas/page.schema.json\n---\n");
    write(root, ".lore/config.toml", 'root = "docs"\n');
    symlinkSync(outside, join(root, "docs"));
    const pageBefore = read(outside, "page.md");

    const error = await failureOf(migrateDataDirectory(root, { dryRun: false }));

    expect(error).toBeInstanceOf(MigrationConflict);
    const message = (error as Error).message;
    expect(message).toContain("docs");
    expect(message).toMatch(/symbolic link/);
    expect(message).toContain("a copy of the directory it points at");
    expect(message).toContain("cp -R docs/. docs.new && rm docs && mv docs.new docs");
    expect(message).toContain("look at the copy, then run migrate again");
    expect(message).not.toContain("commit");
    expect(message).toContain("nothing was written");
    expect(existsSync(join(root, ".lore"))).toBe(true);
    expect(existsSync(join(root, ".opum"))).toBe(false);
    expect(read(root, ".lore/config.toml")).toBe('root = "docs"\n');
    expect(read(outside, "page.md")).toBe(pageBefore);

    const copy = /`([^`]*cp -R [^`]*)`/.exec(message);
    expect(copy).not.toBeNull();
    const proc = Bun.spawnSync(["sh", "-c", (copy as RegExpExecArray)[1] as string], {
      cwd: root,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(proc.exitCode).toBe(0);
    expect(lstatSync(join(root, "docs")).isSymbolicLink()).toBe(false);
    const report = await migrateDataDirectory(root, { dryRun: false });
    expect(report.outcome).toBe("migrated");
    expect(existsSync(join(root, ".lore"))).toBe(false);
    expect(read(root, ".opum/context/config.toml")).toBe('root = "docs"\n');
    expect(read(root, "docs/page.md")).toContain("$schema=../.opum/context/schemas/page.schema.json");
    expect(read(outside, "page.md")).toBe(pageBefore);
  });

  test("the printed copy line chooses a free name, leaves the linked directory unchanged, and migrate goes through after a commit", async () => {
    const root = fixture();
    const outside = fixture();
    const page = "---\n# yaml-language-server: $schema=../.lore/schemas/page.schema.json\n---\n";
    write(outside, "page.md", page);
    write(root, ".gitignore", "node_modules/\n");
    write(root, ".lore/config.toml", 'root = "docs"\n');
    write(root, ".lore/schemas/page.schema.json", "{}\n");
    symlinkSync(outside, join(root, "docs"));
    write(root, "docs.new", "already here\n");
    gitCommitAll(root);
    const outsideBefore = readdirSync(outside).sort();

    const error = await failureOf(migrateDataDirectory(root, { dryRun: false }));

    expect(error).toBeInstanceOf(MigrationConflict);
    const message = (error as Error).message;
    expect(message).toContain("a copy of the directory it points at");
    const match = /`([^`]*cp -R [^`]*)`/.exec(message);
    expect(match).not.toBeNull();
    const command = (match as RegExpExecArray)[1] as string;
    expect(command).not.toBe("cp -R docs/. docs.new && rm docs && mv docs.new docs");
    expect(command.startsWith("cp -R docs/. docs.new.")).toBe(true);

    const proc = Bun.spawnSync(["sh", "-c", command], { cwd: root, stdout: "pipe", stderr: "pipe" });
    expect(proc.exitCode).toBe(0);
    expect(lstatSync(join(root, "docs")).isSymbolicLink()).toBe(false);
    expect(read(root, "docs/page.md")).toBe(page);
    expect(read(root, "docs.new")).toBe("already here\n");
    expect(read(outside, "page.md")).toBe(page);
    expect(readdirSync(outside).sort()).toEqual(outsideBefore);

    gitCommitAll(root);
    const report = await migrateDataDirectory(root, { dryRun: false });

    expect(report.outcome).toBe("migrated");
    expect(existsSync(join(root, ".lore"))).toBe(false);
    expect(read(root, ".opum/context/config.toml")).toBe('root = "docs"\n');
    expect(read(root, "docs/page.md")).toContain("$schema=../.opum/context/schemas/page.schema.json");
    expect(read(outside, "page.md")).toBe(page);
    expect(readdirSync(outside).sort()).toEqual(outsideBefore);
  });

  test("following only the printed steps replaces the link, commits the copy, and lets migrate run", async () => {
    const root = fixture();
    const outside = fixture();
    const page = "---\n# yaml-language-server: $schema=../.lore/schemas/page.schema.json\n---\n";
    write(outside, "page.md", page);
    write(root, ".gitignore", "node_modules/\n");
    write(root, ".lore/config.toml", 'root = "docs"\n');
    write(root, ".lore/schemas/page.schema.json", "{}\n");
    symlinkSync(outside, join(root, "docs"));
    gitCommitAll(root);
    gitRun(root, ["config", "user.name", "T"]);
    gitRun(root, ["config", "user.email", "t@example.com"]);
    const editor = join(outside, "editor.sh");
    writeFileSync(editor, '#!/bin/sh\necho "copy docs" > "$1"\n');
    chmodSync(editor, 0o755);
    write(root, "unrelated.txt", "staged before\n");
    gitRun(root, ["add", "unrelated.txt"]);

    const error = await failureOf(migrateDataDirectory(root, { dryRun: false }));

    expect(error).toBeInstanceOf(MigrationConflict);
    const message = (error as Error).message;
    const copy = /`([^`]*cp -R [^`]*)`/.exec(message);
    const commit = /`(git add docs && git commit -- docs\/\.)`/.exec(message);
    expect(copy).not.toBeNull();
    expect(commit).not.toBeNull();
    for (const command of [(copy as RegExpExecArray)[1] as string, (commit as RegExpExecArray)[1] as string]) {
      const proc = Bun.spawnSync(["sh", "-c", command], {
        cwd: root,
        stdout: "pipe",
        stderr: "pipe",
        // Git hands the editor to sh, which eats backslashes.
        env: { ...process.env, GIT_EDITOR: editor.replaceAll("\\", "/") },
      });
      if (proc.exitCode !== 0) throw new Error(`printed step failed: ${proc.stderr.toString("utf8")}`);
    }
    expect(lstatSync(join(root, "docs")).isSymbolicLink()).toBe(false);
    // The commit holds the copy only; what was staged before stays staged.
    expect(porcelain(root).trim()).toBe("A  unrelated.txt");

    const report = await migrateDataDirectory(root, { dryRun: false });

    expect(report.outcome).toBe("migrated");
    expect(existsSync(join(root, ".lore"))).toBe(false);
    expect(read(root, ".opum/context/config.toml")).toBe('root = "docs"\n');
    expect(read(root, "docs/page.md")).toContain("$schema=../.opum/context/schemas/page.schema.json");
    expect(read(outside, "page.md")).toBe(page);
  });

  test("a docs symbolic link that points to nothing says so and prints no copy line", async () => {
    const root = fixture();
    write(root, ".lore/config.toml", 'root = "docs"\n');
    symlinkSync(join(root, "no-such-dir"), join(root, "docs"));

    const error = await failureOf(migrateDataDirectory(root, { dryRun: false }));

    expect(error).toBeInstanceOf(MigrationConflict);
    const message = (error as Error).message;
    expect(message).toContain("points to nothing");
    expect(message).not.toContain("cp -R");
    expect(message).toContain("nothing was written");
  });
});

describe.skipIf(process.platform === "win32")("migrate — content filters (OCTX-1013)", () => {
  function gitShow(root: string, spec: string): string {
    const proc = Bun.spawnSync(["git", "show", spec], { cwd: root, stdout: "pipe", stderr: "pipe" });
    if (proc.exitCode !== 0) throw new Error(`git show ${spec}: ${proc.stderr.toString("utf8")}`);
    return proc.stdout.toString("utf8");
  }

  function gitListed(root: string): string[] {
    const proc = Bun.spawnSync(["git", "ls-files", "-z"], { cwd: root, stdout: "pipe", stderr: "pipe" });
    if (proc.exitCode !== 0) throw new Error(`git ls-files: ${proc.stderr.toString("utf8")}`);
    return proc.stdout
      .toString("utf8")
      .split("\0")
      .filter((path) => path.length > 0);
  }

  function filterRepo(root: string, attrs: { root?: string; legacy?: string }): void {
    const scripts = fixture();
    const clean = join(scripts, "clean.sh");
    const smudge = join(scripts, "smudge.sh");
    writeFileSync(clean, "#!/bin/sh\nexec tr 'a-z' 'A-Z'\n");
    writeFileSync(smudge, "#!/bin/sh\nexec tr 'A-Z' 'a-z'\n");
    chmodSync(clean, 0o755);
    chmodSync(smudge, 0o755);
    gitRun(root, ["init", "-q"]);
    gitRun(root, ["config", "filter.enc.clean", JSON.stringify(clean)]);
    gitRun(root, ["config", "filter.enc.smudge", JSON.stringify(smudge)]);
    gitRun(root, ["config", "filter.enc.required", "true"]);
    if (attrs.root !== undefined) write(root, ".gitattributes", attrs.root);
    if (attrs.legacy !== undefined) write(root, ".lore/.gitattributes", attrs.legacy);
    write(root, ".lore/config.toml", 'root = "docs"\n');
    write(root, ".lore/notes.txt", "hello\n");
    write(
      root,
      ".lore/stories/one.md",
      "---\n# yaml-language-server: $schema=../../.lore/schemas/story.schema.json\n---\n",
    );
    gitRun(root, ["-c", "user.email=t@example.test", "-c", "user.name=T", "add", "-A"]);
    gitRun(root, ["-c", "user.email=t@example.test", "-c", "user.name=T", "commit", "-qm", "base"]);
  }

  test("a filter on the old paths that would not apply at the new path is refused before anything moves", async () => {
    const root = fixture();
    filterRepo(root, { root: ".lore/** filter=enc\n" });
    expect(gitShow(root, "HEAD:.lore/notes.txt")).toBe("HELLO\n");

    const printed = await cli(root, "--plain");

    expect(printed.code).toBe(5);
    expect(printed.stdout).toBe("");
    const stderr = printed.stderr.trimEnd();
    expect(stderr).toMatch(/\.lore\/[^ ]+ uses content filter `enc`/u);
    expect(stderr).toContain(
      "Add this line to .gitattributes and commit it, then run migrate again; nothing was written:",
    );
    const lastLine = stderr.split("\n").at(-1);
    expect(lastLine).toBe(".opum/context/** filter=enc diff=enc");
    expect(read(root, ".lore/notes.txt")).toBe("hello\n");
    expect(existsSync(join(root, ".opum"))).toBe(false);
    expect(gitListed(root).sort()).toEqual([
      ".gitattributes",
      ".lore/config.toml",
      ".lore/notes.txt",
      ".lore/stories/one.md",
    ]);

    write(root, ".gitattributes", `.lore/** filter=enc\n${lastLine}\n`);
    gitRun(root, ["-c", "user.email=t@example.test", "-c", "user.name=T", "add", ".gitattributes"]);
    gitRun(root, ["-c", "user.email=t@example.test", "-c", "user.name=T", "commit", "-qm", "rules"]);
    const report = await migrateDataDirectory(root, { dryRun: false });

    expect(report.outcome).toBe("migrated");
    expect(existsSync(join(root, ".lore"))).toBe(false);
    expect(read(root, ".opum/context/notes.txt")).toBe("hello\n");
    expect(gitShow(root, ":./.opum/context/notes.txt")).toBe("HELLO\n");
    expect(gitShow(root, ":./.opum/context/stories/one.md")).toContain("$SCHEMA=../SCHEMAS/STORY.SCHEMA.JSON");
  });

  test("a rule file inside .lore/ moves along and is refused until the root line covers the new path", async () => {
    const root = fixture();
    filterRepo(root, { legacy: "* filter=enc\n" });
    expect(gitShow(root, "HEAD:.lore/.gitattributes")).toBe("* FILTER=ENC\n");

    const error = await failureOf(migrateDataDirectory(root, { dryRun: false }));

    expect(error).toBeInstanceOf(MigrationConflict);
    const message = (error as Error).message;
    expect(message).toContain("filter=enc");
    expect(message).toContain(".opum/context/** filter=enc diff=enc");
    expect(message).toContain("run migrate again");
    expect(existsSync(join(root, ".lore/.gitattributes"))).toBe(true);
    expect(existsSync(join(root, ".opum"))).toBe(false);

    write(root, ".gitattributes", ".opum/context/** filter=enc diff=enc\n");
    const report = await migrateDataDirectory(root, { dryRun: false });

    expect(report.outcome).toBe("migrated");
    expect(read(root, ".opum/context/.gitattributes")).toBe("* filter=enc\n");
    expect(read(root, ".opum/context/notes.txt")).toBe("hello\n");
    expect(gitShow(root, ":./.opum/context/notes.txt")).toBe("HELLO\n");
    expect(gitShow(root, ":./.opum/context/.gitattributes")).toBe("* FILTER=ENC\n");
  });

  test("no filter, or unset and unspecified in both places, changes nothing", async () => {
    for (const attrs of [{}, { root: ".lore/** -filter\n" }]) {
      const root = fixture();
      filterRepo(root, attrs);

      const report = await migrateDataDirectory(root, { dryRun: false });

      expect(report.outcome).toBe("migrated");
      expect(existsSync(join(root, ".opum/context/notes.txt"))).toBe(true);
      expect(gitShow(root, ":./.opum/context/notes.txt")).toBe("hello\n");
    }
  });

  test("in a subfolder workspace the message names packages/x/.gitattributes and adding the line there stores filtered content", async () => {
    const repo = fixture();
    const workspace = join(repo, "packages", "x");
    const scripts = fixture();
    const clean = join(scripts, "clean.sh");
    const smudge = join(scripts, "smudge.sh");
    writeFileSync(clean, "#!/bin/sh\nexec tr 'a-z' 'A-Z'\n");
    writeFileSync(smudge, "#!/bin/sh\nexec tr 'A-Z' 'a-z'\n");
    chmodSync(clean, 0o755);
    chmodSync(smudge, 0o755);
    gitRun(repo, ["init", "-q"]);
    gitRun(repo, ["config", "filter.enc.clean", JSON.stringify(clean)]);
    gitRun(repo, ["config", "filter.enc.smudge", JSON.stringify(smudge)]);
    gitRun(repo, ["config", "filter.enc.required", "true"]);
    write(workspace, ".gitattributes", ".lore/** filter=enc\n");
    write(workspace, ".lore/config.toml", 'root = "docs"\n');
    write(workspace, ".lore/notes.txt", "hello\n");
    write(
      workspace,
      ".lore/stories/one.md",
      "---\n# yaml-language-server: $schema=../../.lore/schemas/story.schema.json\n---\n",
    );
    gitRun(repo, ["-c", "user.email=t@example.test", "-c", "user.name=T", "add", "-A"]);
    gitRun(repo, ["-c", "user.email=t@example.test", "-c", "user.name=T", "commit", "-qm", "base"]);

    const error = await failureOf(migrateDataDirectory(workspace, { dryRun: false }));

    expect(error).toBeInstanceOf(MigrationConflict);
    const message = (error as Error).message;
    expect(message).toContain("packages/x/.gitattributes");
    expect(message).toContain(".opum/context/** filter=enc diff=enc");
    expect(message).not.toContain("root .gitattributes");
    expect(existsSync(join(workspace, ".lore"))).toBe(true);
    expect(existsSync(join(workspace, ".opum"))).toBe(false);

    write(workspace, ".gitattributes", ".lore/** filter=enc\n.opum/context/** filter=enc diff=enc\n");
    const report = await migrateDataDirectory(workspace, { dryRun: false });

    expect(report.outcome).toBe("migrated");
    expect(existsSync(join(workspace, ".lore"))).toBe(false);
    expect(read(workspace, ".opum/context/notes.txt")).toBe("hello\n");
    expect(gitShow(repo, ":./packages/x/.opum/context/notes.txt")).toBe("HELLO\n");
  });

  test("two different filters get one exact line per affected file, quoted where needed, and migrating after adding them stores each filtered", async () => {
    const root = fixture();
    const scripts = fixture();
    const cleanEnc = join(scripts, "clean-enc.sh");
    const smudgeEnc = join(scripts, "smudge-enc.sh");
    const cleanTag = join(scripts, "clean-tag.sh");
    const smudgeTag = join(scripts, "smudge-tag.sh");
    writeFileSync(cleanEnc, "#!/bin/sh\nexec tr 'a-z' 'A-Z'\n");
    writeFileSync(smudgeEnc, "#!/bin/sh\nexec tr 'A-Z' 'a-z'\n");
    writeFileSync(cleanTag, "#!/bin/sh\nexec sed 's/^/tag:/'\n");
    writeFileSync(smudgeTag, "#!/bin/sh\nexec sed 's/^tag://'\n");
    for (const script of [cleanEnc, smudgeEnc, cleanTag, smudgeTag]) chmodSync(script, 0o755);
    gitRun(root, ["init", "-q"]);
    gitRun(root, ["config", "filter.enc.clean", JSON.stringify(cleanEnc)]);
    gitRun(root, ["config", "filter.enc.smudge", JSON.stringify(smudgeEnc)]);
    gitRun(root, ["config", "filter.enc.required", "true"]);
    gitRun(root, ["config", "filter.tag.clean", JSON.stringify(cleanTag)]);
    gitRun(root, ["config", "filter.tag.smudge", JSON.stringify(smudgeTag)]);
    gitRun(root, ["config", "filter.tag.required", "true"]);
    write(
      root,
      ".gitattributes",
      '.lore/enc.txt filter=enc\n.lore/tag.txt filter=tag\n".lore/my enc.txt" filter=enc\n',
    );
    write(root, ".lore/config.toml", 'root = "docs"\n');
    write(root, ".lore/enc.txt", "enc\n");
    write(root, ".lore/tag.txt", "tag\n");
    write(root, ".lore/my enc.txt", "space\n");
    gitRun(root, ["-c", "user.email=t@example.test", "-c", "user.name=T", "add", "-A"]);
    gitRun(root, ["-c", "user.email=t@example.test", "-c", "user.name=T", "commit", "-qm", "base"]);

    const error = await failureOf(migrateDataDirectory(root, { dryRun: false }));

    expect(error).toBeInstanceOf(MigrationConflict);
    const message = (error as Error).message;
    expect(message).toContain("use different content filters");
    expect(message).toContain("to .gitattributes and commit them, then run migrate again");
    expect(message).toContain(".opum/context/enc.txt filter=enc diff=enc");
    expect(message).toContain(".opum/context/tag.txt filter=tag diff=tag");
    expect(message).toContain('".opum/context/my enc.txt" filter=enc diff=enc');
    expect(message).not.toContain(".opum/context/** filter=");
    expect(existsSync(join(root, ".lore"))).toBe(true);
    expect(existsSync(join(root, ".opum"))).toBe(false);

    write(
      root,
      ".gitattributes",
      [
        ".lore/enc.txt filter=enc",
        ".lore/tag.txt filter=tag",
        '".lore/my enc.txt" filter=enc',
        ".opum/context/enc.txt filter=enc diff=enc",
        ".opum/context/tag.txt filter=tag diff=tag",
        '".opum/context/my enc.txt" filter=enc diff=enc',
        "",
      ].join("\n"),
    );
    const report = await migrateDataDirectory(root, { dryRun: false });

    expect(report.outcome).toBe("migrated");
    expect(existsSync(join(root, ".lore"))).toBe(false);
    expect(read(root, ".opum/context/enc.txt")).toBe("enc\n");
    expect(read(root, ".opum/context/tag.txt")).toBe("tag\n");
    expect(read(root, ".opum/context/my enc.txt")).toBe("space\n");
    expect(gitShow(root, ":./.opum/context/enc.txt")).toBe("ENC\n");
    expect(gitShow(root, ":./.opum/context/tag.txt")).toBe("tag:tag\n");
    expect(gitShow(root, ":./.opum/context/my enc.txt")).toBe("SPACE\n");
  });

  test("a move by hand with a filter rule naming only .lore/ refuses the git add command until the line is added, and the printed command stores filtered content", async () => {
    const root = fixture();
    filterRepo(root, { root: ".lore/** filter=enc\n" });
    // A run cut off after the rename, or a move done by hand: the old folder is gone and the new
    // one is on disk, while git's index still lists the old paths.
    mkdirSync(join(root, ".opum"));
    renameSync(join(root, ".lore"), join(root, ".opum/context"));

    const error = await failureOf(migrateDataDirectory(root, { dryRun: false }));

    expect(error).toBeInstanceOf(MigrationConflict);
    const message = (error as Error).message;
    expect(message).toContain(".opum/context/** filter=enc diff=enc");
    expect(message).toContain(".gitattributes");
    expect(message).toContain("run migrate again");
    expect(message).not.toContain("git add");
    expect(message).not.toContain("Run:");

    write(root, ".gitattributes", ".lore/** filter=enc\n.opum/context/** filter=enc diff=enc\n");
    const retry = await failureOf(migrateDataDirectory(root, { dryRun: false }));

    expect(retry).toBeInstanceOf(MigrationStagingFailure);
    const retryMessage = (retry as Error).message;
    expect(retryMessage).toContain("Run: git add");
    const argv = printedAddCommand(retryMessage);
    expect(argv.slice(0, 4)).toEqual(["git", "add", "-A", "--"]);
    expect(argv).toContain(".lore");
    expect(argv).toContain(".opum/context");
    await runPrintedCommand(root, retryMessage);

    expect(read(root, ".opum/context/notes.txt")).toBe("hello\n");
    expect(gitShow(root, ":./.opum/context/notes.txt")).toBe("HELLO\n");
  });

  test("one protected file beside an unprotected one gets an exact line, and adding it leaves the other file's stored content unchanged", async () => {
    const root = fixture();
    filterRepo(root, { root: ".lore/notes.txt filter=enc\n" });
    expect(gitShow(root, "HEAD:.lore/notes.txt")).toBe("HELLO\n");

    const printed = await cli(root, "--plain");

    expect(printed.code).toBe(5);
    expect(printed.stdout).toBe("");
    const stderr = printed.stderr.trimEnd();
    expect(stderr).toContain(
      "Add this line to .gitattributes and commit it, then run migrate again; nothing was written:",
    );
    expect(stderr).not.toContain(".opum/context/** filter=");
    const lastLine = stderr.split("\n").at(-1);
    expect(lastLine).toBe(".opum/context/notes.txt filter=enc diff=enc");
    expect(read(root, ".lore/notes.txt")).toBe("hello\n");
    expect(existsSync(join(root, ".opum"))).toBe(false);

    write(root, ".gitattributes", `.lore/notes.txt filter=enc\n${lastLine}\n`);
    gitRun(root, ["-c", "user.email=t@example.test", "-c", "user.name=T", "add", ".gitattributes"]);
    gitRun(root, ["-c", "user.email=t@example.test", "-c", "user.name=T", "commit", "-qm", "rules"]);
    const report = await migrateDataDirectory(root, { dryRun: false });

    expect(report.outcome).toBe("migrated");
    expect(read(root, ".opum/context/notes.txt")).toBe("hello\n");
    expect(gitShow(root, ":./.opum/context/notes.txt")).toBe("HELLO\n");
    expect(read(root, ".opum/context/config.toml")).toBe('root = "docs"\n');
    expect(gitShow(root, ":./.opum/context/config.toml")).toBe('root = "docs"\n');
  });

  test("25 affected files with two filters print every exact line on its own line in CLI output, and adding and committing them lets migrate run", async () => {
    const root = fixture();
    const scripts = fixture();
    const cleanEnc = join(scripts, "clean-enc.sh");
    const smudgeEnc = join(scripts, "smudge-enc.sh");
    const cleanTag = join(scripts, "clean-tag.sh");
    const smudgeTag = join(scripts, "smudge-tag.sh");
    writeFileSync(cleanEnc, "#!/bin/sh\nexec tr 'a-z' 'A-Z'\n");
    writeFileSync(smudgeEnc, "#!/bin/sh\nexec tr 'A-Z' 'a-z'\n");
    writeFileSync(cleanTag, "#!/bin/sh\nexec sed 's/^/tag:/'\n");
    writeFileSync(smudgeTag, "#!/bin/sh\nexec sed 's/^tag://'\n");
    for (const script of [cleanEnc, smudgeEnc, cleanTag, smudgeTag]) chmodSync(script, 0o755);
    gitRun(root, ["init", "-q"]);
    gitRun(root, ["config", "filter.enc.clean", JSON.stringify(cleanEnc)]);
    gitRun(root, ["config", "filter.enc.smudge", JSON.stringify(smudgeEnc)]);
    gitRun(root, ["config", "filter.enc.required", "true"]);
    gitRun(root, ["config", "filter.tag.clean", JSON.stringify(cleanTag)]);
    gitRun(root, ["config", "filter.tag.smudge", JSON.stringify(smudgeTag)]);
    gitRun(root, ["config", "filter.tag.required", "true"]);
    const attrs: string[] = [];
    const expected: string[] = [];
    for (let i = 1; i <= 25; i++) {
      const name = `f${String(i).padStart(2, "0")}.txt`;
      const filter = i % 2 === 0 ? "tag" : "enc";
      write(root, `.lore/${name}`, `content ${i}\n`);
      attrs.push(`.lore/${name} filter=${filter}`);
      expected.push(`.opum/context/${name} filter=${filter} diff=${filter}`);
    }
    write(root, ".lore/config.toml", 'root = "docs"\n');
    write(root, ".gitattributes", `${attrs.join("\n")}\n`);
    gitRun(root, ["-c", "user.email=t@example.test", "-c", "user.name=T", "add", "-A"]);
    gitRun(root, ["-c", "user.email=t@example.test", "-c", "user.name=T", "commit", "-qm", "base"]);

    const printed = await cli(root, "--plain");

    expect(printed.code).toBe(5);
    expect(printed.stdout).toBe("");
    expect(printed.stderr).not.toContain("and 5 more");
    const stderrLines = printed.stderr.split("\n");
    for (const line of expected) expect(stderrLines).toContain(line);
    expect(read(root, ".lore/f01.txt")).toBe("content 1\n");
    expect(existsSync(join(root, ".opum"))).toBe(false);

    const appended = stderrLines.filter((line) => line.startsWith(".opum/context/"));
    expect(appended).toEqual(expected);
    write(root, ".gitattributes", `${attrs.join("\n")}\n${appended.join("\n")}\n`);
    gitRun(root, ["-c", "user.email=t@example.test", "-c", "user.name=T", "add", ".gitattributes"]);
    gitRun(root, ["-c", "user.email=t@example.test", "-c", "user.name=T", "commit", "-qm", "rules"]);
    const report = await migrateDataDirectory(root, { dryRun: false });

    expect(report.outcome).toBe("migrated");
    expect(read(root, ".opum/context/f01.txt")).toBe("content 1\n");
    expect(gitShow(root, ":./.opum/context/f01.txt")).toBe("CONTENT 1\n");
    expect(gitShow(root, ":./.opum/context/f02.txt")).toBe("tag:content 2\n");
    expect(gitShow(root, ":./.opum/context/f25.txt")).toBe("CONTENT 25\n");
  });
});
