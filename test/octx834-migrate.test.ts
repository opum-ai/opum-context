import { afterEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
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
    expect((error as Error).message).toMatch(/Both \.lore\/ and \.opum\/context\/ exist/);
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

    await expect(migrateDataDirectory(root, { dryRun: false })).rejects.toThrow(/gitignored/);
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
    expect(result.stderr).toContain("Both .lore/ and .opum/context/ exist");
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
