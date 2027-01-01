import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { MigrationConflict, migrateDataDirectory } from "../src/core/migrate";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture(): string {
  const root = mkdtempSync(join(tmpdir(), "octx1013-migrate-race-"));
  roots.push(root);
  return root;
}

function write(root: string, relPath: string, content: string): void {
  const target = join(root, relPath);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, content);
}

const read = (root: string, relPath: string): string => readFileSync(join(root, relPath), "utf8");

const modeline = "---\n# yaml-language-server: $schema=../../.lore/schemas/s.json\n---\n";
const edited = "---\ntitle: edited by the user\n---\n";

function pair(root: string): void {
  write(root, ".lore/a/one.md", `${modeline}one\n`);
  write(root, ".lore/b/two.md", `${modeline}two\n`);
}

describe("OCTX-1013: migrate does not overwrite edits saved while it runs", () => {
  test("an edit to another file while the first one is written survives and the written file is put back", async () => {
    const root = fixture();
    pair(root);
    const oneBefore = read(root, ".lore/a/one.md");
    const twoBefore = read(root, ".lore/b/two.md");
    let writtenPath = "";
    let editedPath = "";
    let first = true;

    const error = await migrateDataDirectory(root, {
      dryRun: false,
      writeFile: async (path, content) => {
        writeFileSync(path, content);
        if (first) {
          first = false;
          writtenPath = path;
          editedPath = path.endsWith("one.md") ? join(root, ".lore/b/two.md") : join(root, ".lore/a/one.md");
          writeFileSync(editedPath, edited);
        }
      },
    }).catch((thrown: unknown) => thrown);

    expect(error).toBeInstanceOf(MigrationConflict);
    const message = (error as Error).message;
    expect(message).toContain("changed while migrate was running");
    expect(message).toContain("run migrate again");
    expect(read(root, editedPath.slice(root.length + 1))).toBe(edited);
    expect(read(root, writtenPath.slice(root.length + 1))).toBe(writtenPath.endsWith("one.md") ? oneBefore : twoBefore);
    expect(existsSync(join(root, ".opum"))).toBe(false);
    expect(existsSync(join(root, ".lore"))).toBe(true);
  });

  test("an edit saved before the move fails is left alone and named as changed by somebody else", async () => {
    const root = fixture();
    pair(root);
    const oneBefore = read(root, ".lore/a/one.md");
    let editedPath = "";

    const error = await migrateDataDirectory(root, {
      dryRun: false,
      move: async () => {
        editedPath = join(root, ".lore/b/two.md");
        writeFileSync(editedPath, edited);
        throw Object.assign(new Error("rename failed"), { code: "EIO" });
      },
    }).catch((thrown: unknown) => thrown);

    expect(error).toBeInstanceOf(MigrationConflict);
    const message = (error as Error).message;
    expect(message).toContain(".lore/b/two.md");
    expect(message).toContain("changed by somebody else");
    expect(message).toContain("git diff");
    expect(read(root, ".lore/b/two.md")).toBe(edited);
    expect(read(root, ".lore/a/one.md")).toBe(oneBefore);
    expect(existsSync(join(root, ".opum"))).toBe(false);
    expect(existsSync(join(root, ".lore"))).toBe(true);
  });

  test("a write cut off halfway is put back as before", async () => {
    const root = fixture();
    pair(root);
    const oneBefore = read(root, ".lore/a/one.md");
    const twoBefore = read(root, ".lore/b/two.md");

    const error = await migrateDataDirectory(root, {
      dryRun: false,
      writeFile: async (path, content) => {
        writeFileSync(path, content.slice(0, 5));
        throw Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
      },
    }).catch((thrown: unknown) => thrown);

    expect((error as { code?: string }).code).toBe("ENOSPC");
    expect(read(root, ".lore/a/one.md")).toBe(oneBefore);
    expect(read(root, ".lore/b/two.md")).toBe(twoBefore);
    expect(existsSync(join(root, ".opum"))).toBe(false);
  });

  test("a write that only emptied the file is put back as before", async () => {
    const root = fixture();
    write(root, ".lore/a/one.md", `${modeline}one\n`);
    const before = read(root, ".lore/a/one.md");

    const error = await migrateDataDirectory(root, {
      dryRun: false,
      writeFile: async (path) => {
        writeFileSync(path, "");
        throw Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
      },
    }).catch((thrown: unknown) => thrown);

    expect((error as { code?: string }).code).toBe("ENOSPC");
    expect(read(root, ".lore/a/one.md")).toBe(before);
  });

  test("a completed write emptied by a person while a later write fails stays empty and is named", async () => {
    const root = fixture();
    pair(root);
    let calls = 0;
    let firstWritten = "";

    const error = await migrateDataDirectory(root, {
      dryRun: false,
      writeFile: async (path, content) => {
        calls += 1;
        if (calls === 1) {
          firstWritten = path;
          writeFileSync(path, content);
          writeFileSync(path, "");
          return;
        }
        throw Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
      },
    }).catch((thrown: unknown) => thrown);

    expect(error).toBeInstanceOf(MigrationConflict);
    const message = (error as Error).message;
    const rel = firstWritten.slice(root.length + 1).replaceAll("\\", "/");
    expect(message).toContain(rel);
    expect(message).toContain("changed by somebody else");
    expect(read(root, rel)).toBe("");
    // The system decides which file comes first; the other one is as before.
    const [other, text] = rel === ".lore/a/one.md" ? [".lore/b/two.md", "two"] : [".lore/a/one.md", "one"];
    expect(read(root, other)).toBe(`${modeline}${text}\n`);
    expect(existsSync(join(root, ".opum"))).toBe(false);
    expect(existsSync(join(root, ".lore"))).toBe(true);
  });
});
