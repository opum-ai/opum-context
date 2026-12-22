/**
 * okf-03-fixtures.test.ts — the placed OKF 0.3 fixtures are the public files
 * SOURCES.md says they are (OCTX-954 slice I1).
 */

import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const FIXTURE_ROOT = join(import.meta.dir, "fixtures", "okf-0.3");
const SOURCES_FILE = "SOURCES.md";
const INVENTED_DIR = "extension-fields";
const PUBLIC_COMMIT = "527e81aff55992be21507e97004286789126f88c";

interface SourceEntry {
  readonly file: string;
  readonly sha256: string;
}

interface SourceProblems {
  readonly duplicates: string[];
  readonly missing: string[];
  readonly unlisted: string[];
  readonly mismatched: string[];
}

/**
 * The rows of SOURCES.md's two tables: copied files (file, public path, SHA-256) and invented
 * files (file, SHA-256).
 */
function readEntries(root: string): SourceEntry[] {
  const entries: SourceEntry[] = [];
  for (const line of readFileSync(join(root, SOURCES_FILE), "utf8").split("\n")) {
    const match = /^\|\s*`([^`]+)`\s*\|(?:\s*`[^`]+`\s*\|)?\s*`([0-9a-f]{64})`\s*\|$/.exec(line);
    if (match === null) continue;
    entries.push({ file: match[1] as string, sha256: match[2] as string });
  }
  return entries;
}

/** Every fixture file, copied and invented, without SOURCES.md itself. */
function placedFiles(root: string): string[] {
  return readdirSync(root, { recursive: true })
    .map(String)
    .filter((rel) => statSync(join(root, rel)).isFile())
    .map((rel) => rel.split("\\").join("/"))
    .filter((rel) => rel !== SOURCES_FILE)
    .sort();
}

function hashOf(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function filesystemPath(root: string, file: string): string {
  return join(root, ...file.split("/"));
}

/** Compare both directions: every entry has its file, every placed file has its entry. */
function sourceProblems(root: string): SourceProblems {
  const entries = readEntries(root);
  const byFile = new Map<string, SourceEntry>();
  const duplicates: string[] = [];
  for (const entry of entries) {
    if (byFile.has(entry.file)) duplicates.push(entry.file);
    byFile.set(entry.file, entry);
  }
  const files = placedFiles(root);
  const listed = new Set(files);
  return {
    duplicates: [...new Set(duplicates)].sort(),
    missing: [...byFile.keys()].filter((file) => !listed.has(file)).sort(),
    unlisted: files.filter((file) => !byFile.has(file)),
    mismatched: [...byFile.values()]
      .filter((entry) => listed.has(entry.file) && hashOf(filesystemPath(root, entry.file)) !== entry.sha256)
      .map((entry) => entry.file)
      .sort(),
  };
}

function withFixtureCopy(run: (copy: string) => void): void {
  const parent = mkdtempSync(join(tmpdir(), "okf-03-fixtures-"));
  const copy = join(parent, "okf-0.3");
  cpSync(FIXTURE_ROOT, copy, { recursive: true });
  try {
    run(copy);
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
}

describe("OKF 0.3 fixtures — SOURCES.md and their hashes", () => {
  test("SOURCES.md names the public commit and says extension-fields is invented", () => {
    const text = readFileSync(join(FIXTURE_ROOT, SOURCES_FILE), "utf8");
    expect(text).toContain(PUBLIC_COMMIT);
    expect(text).toContain(INVENTED_DIR);
    expect(text.toLowerCase()).toContain("invented");
  });

  test("every placed file matches its SOURCES.md SHA-256, with no missing or unlisted file", () => {
    expect(sourceProblems(FIXTURE_ROOT)).toEqual({
      duplicates: [],
      missing: [],
      unlisted: [],
      mismatched: [],
    });
  });

  test("one changed byte in a copy is a mismatch", () => {
    withFixtureCopy((copy) => {
      const entry = readEntries(copy)[0] as SourceEntry;
      const path = filesystemPath(copy, entry.file);
      const bytes = readFileSync(path);
      bytes[0] = (bytes[0] ?? 0) ^ 0xff;
      writeFileSync(path, bytes);
      expect(sourceProblems(copy).mismatched).toEqual([entry.file]);
    });
  });

  test("one changed byte in an invented file is a mismatch", () => {
    withFixtureCopy((copy) => {
      const entry = readEntries(copy).find((e) => e.file.startsWith(`${INVENTED_DIR}/`)) as SourceEntry;
      const path = filesystemPath(copy, entry.file);
      writeFileSync(path, `${readFileSync(path, "utf8")}x`);
      expect(sourceProblems(copy).mismatched).toEqual([entry.file]);
    });
  });

  test("a placed file without an entry is unlisted", () => {
    withFixtureCopy((copy) => {
      writeFileSync(join(copy, "extra.md"), "not in SOURCES.md\n");
      expect(sourceProblems(copy).unlisted).toEqual(["extra.md"]);
    });
  });

  test("an entry without a placed file is missing", () => {
    withFixtureCopy((copy) => {
      unlinkSync(join(copy, "validate.py"));
      expect(sourceProblems(copy).missing).toEqual(["validate.py"]);
    });
  });
});
