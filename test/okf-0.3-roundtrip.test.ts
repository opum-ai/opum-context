/**
 * okf-0.3-roundtrip.test.ts — OKF 0.3 is read, written and kept byte for byte (OCTX-954 H3).
 *
 * The fixtures under test/fixtures/okf-0.3 are copied into real temporary git repositories. Every
 * command runs on the copy, and a before/after comparison requires every frontmatter key and every
 * body byte the commands do not own to stay equal. The comparison itself has positive and negative
 * controls: it must fail on zero files or zero extension keys, and on one changed `x-example` value.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, posix } from "node:path";
import { realGitAdapter, resolveHeadSha } from "../src/adapters/git";
import { runCheck } from "../src/commands/check";
import { runExport } from "../src/commands/export";
import { runLink, runUnlink } from "../src/commands/link";
import { runRename } from "../src/commands/rename";
import { runSchema } from "../src/commands/schema";
import { runSupersede } from "../src/commands/supersede";
import { runSync, type SyncReport } from "../src/commands/sync";
import { loadBundle } from "../src/core/bundle";
import type { CheckFinding } from "../src/core/check";
import { generateLog } from "../src/core/log";
import { WarningCollector } from "../src/errors";
import type { OutputContext } from "../src/output";
import { capture, cleanGitSpawn, fakeAdapter, gitRun, makeTask } from "./helpers";

const JSON_CTX: OutputContext = { mode: "json", color: false };
const PLAIN_CTX: OutputContext = { mode: "plain", color: false };
const FIXTURE_ROOT = join(import.meta.dir, "fixtures", "okf-0.3");

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "lore-okf-03-roundtrip-"));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function writeFile(cwd: string, rel: string, text: string): void {
  const abs = join(cwd, rel);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, text);
}

function readFile(cwd: string, rel: string): string {
  return readFileSync(join(cwd, rel), "utf8");
}

function initRepo(cwd: string): void {
  mkdirSync(cwd, { recursive: true });
  gitRun(cwd, ["init", "-q"]);
  gitRun(cwd, ["config", "user.name", "Test"]);
  gitRun(cwd, ["config", "user.email", "test@example.invalid"]);
  gitRun(cwd, ["config", "commit.gpgsign", "false"]);
  gitRun(cwd, ["config", "core.autocrlf", "false"]);
}

function commit(cwd: string, message: string, date?: string): void {
  gitRun(cwd, ["add", "-A"]);
  const env = date === undefined ? process.env : { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date };
  const made = Bun.spawnSync(["git", "commit", "-q", "--allow-empty", "-m", message], { cwd, env });
  if (made.exitCode !== 0) {
    throw new Error(`git commit failed: ${made.stderr.toString("utf8")}`);
  }
}

function statusPorcelain(cwd: string): string {
  const proc = Bun.spawnSync(["git", "status", "--porcelain"], { cwd, stdout: "pipe", stderr: "pipe" });
  return proc.stdout.toString("utf8");
}

interface CheckData {
  readonly errorCount: number;
  readonly warningCount: number;
  readonly findings: readonly CheckFinding[];
}

function warningKeys(data: CheckData): string[] {
  return data.findings
    .filter((finding) => finding.severity === "warning")
    .map((finding) => `${finding.file}\u0000${finding.rule}\u0000${finding.message}`)
    .sort();
}

function addedWarnings(before: readonly string[], after: readonly string[]): string[] {
  const remaining = new Map<string, number>();
  for (const key of before) remaining.set(key, (remaining.get(key) ?? 0) + 1);
  const added: string[] = [];
  for (const key of after) {
    const count = remaining.get(key) ?? 0;
    if (count > 0) remaining.set(key, count - 1);
    else added.push(key);
  }
  return added;
}

async function checkJson(cwd: string, args: readonly string[] = []): Promise<{ code: number; data: CheckData }> {
  const stdout = capture();
  const code = await runCheck({
    root: cwd,
    output: JSON_CTX,
    args,
    stdout,
    stderr: capture(),
    headCommitDate: () => "2026-12-30",
  });
  const envelope = JSON.parse(stdout.text()) as { data: CheckData };
  return { code, data: envelope.data };
}

async function syncJson(
  cwd: string,
  args: readonly string[] = [],
): Promise<{ code: number; report: SyncReport; stdout: string; stderr: string }> {
  const stdout = capture();
  const stderr = capture();
  const code = await runSync({
    root: cwd,
    output: JSON_CTX,
    args,
    stdout,
    stderr,
    backend: "quest",
  });
  const envelope = JSON.parse(stdout.text()) as { data: SyncReport };
  return { code, report: envelope.data, stdout: stdout.text(), stderr: stderr.text() };
}

async function syncPlain(
  cwd: string,
  args: readonly string[] = [],
): Promise<{ code: number; stdout: string; stderr: string }> {
  const stdout = capture();
  const stderr = capture();
  const code = await runSync({
    root: cwd,
    output: PLAIN_CTX,
    args,
    stdout,
    stderr,
    backend: "quest",
  });
  return { code, stdout: stdout.text(), stderr: stderr.text() };
}

// ── The byte-for-byte comparison ────────────────────────────────────────────────

interface MovedFile {
  readonly before: string;
  readonly after: string;
}

interface CompareOptions {
  readonly moved?: readonly MovedFile[];
  /** After-side relative path -> the frontmatter keys allowed to differ for that file. */
  readonly allowedKeys?: ReadonlyMap<string, readonly string[]>;
  /** Concept id before -> concept id after, used to map the BEFORE side's links to new names. */
  readonly linkTargetMap?: ReadonlyMap<string, string>;
  /** Per-file replacement for {@link linkTargetMap}, for files a command leaves unrewritten. */
  readonly linkTargetMapFor?: (afterRel: string) => ReadonlyMap<string, string>;
  readonly requireXKeys?: boolean;
}

interface CompareResult {
  readonly problems: string[];
  readonly filesCompared: number;
  readonly xKeysCompared: number;
}

function listFiles(base: string): string[] {
  const out: string[] = [];
  const walk = (dir: string, prefix: string): void => {
    for (const name of readdirSync(dir).sort()) {
      const abs = join(dir, name);
      const rel = prefix === "" ? name : `${prefix}/${name}`;
      if (statSync(abs).isDirectory()) {
        walk(abs, rel);
      } else {
        out.push(rel);
      }
    }
  };
  if (existsSync(base)) {
    walk(base, "");
  }
  return out;
}

interface RawParts {
  readonly open: string;
  readonly inner: string;
  readonly close: string;
  readonly body: string;
}

function rawParts(text: string): RawParts | null {
  if (!text.startsWith("---\n") && !text.startsWith("---\r\n")) return null;
  const firstNl = text.indexOf("\n");
  const open = text.slice(0, firstNl + 1);
  let pos = firstNl + 1;
  while (pos <= text.length) {
    const nl = text.indexOf("\n", pos);
    const lineEnd = nl === -1 ? text.length : nl;
    const line = text.slice(pos, lineEnd).replace(/\r$/, "");
    if (line === "---") {
      const closeEnd = nl === -1 ? text.length : nl + 1;
      return {
        open,
        inner: text.slice(firstNl + 1, pos),
        close: text.slice(pos, closeEnd),
        body: text.slice(closeEnd),
      };
    }
    if (nl === -1) break;
    pos = nl + 1;
  }
  return null;
}

function keyChunks(inner: string): { prefix: string; keys: Map<string, string> } {
  const keys = new Map<string, string>();
  let prefix = "";
  let key: string | null = null;
  let chunk = "";
  const flush = (): void => {
    if (key !== null) {
      keys.set(key, (keys.get(key) ?? "") + chunk);
    }
  };
  for (const line of inner.split(/(?<=\n)/)) {
    if (line === "") continue;
    const match = /^([A-Za-z0-9_-]+):/.exec(line);
    if (match !== null) {
      flush();
      key = match[1] as string;
      chunk = line;
    } else if (key === null) {
      prefix += line;
    } else {
      chunk += line;
    }
  }
  flush();
  return { prefix, keys };
}

function maskManagedBlocks(text: string): string {
  return text.replace(
    /<!-- lore:(index|tasks):begin -->[\s\S]*?<!-- lore:\1:end -->/g,
    (_match: string, kind: string) => `<!-- lore:${kind}:block -->`,
  );
}

/**
 * Map a BEFORE-side body's links to the destinations the rename and supersede should write: only
 * links to a moved or superseded concept change, and they keep the writer's `.md` suffix and
 * relative or root-absolute form. The AFTER side is never mapped; it is compared as it is on disk.
 */
function normalizeLinks(text: string, filePath: string, targetMap: ReadonlyMap<string, string>): string {
  return text.replace(/(\]\()([^)\s]+)(\))/g, (whole: string, pre: string, dest: string, post: string) => {
    const suffixAt = dest.search(/[?#]/);
    const pathPart = suffixAt === -1 ? dest : dest.slice(0, suffixAt);
    const suffix = suffixAt === -1 ? "" : dest.slice(suffixAt);
    if (pathPart === "" || /^[a-z][a-z0-9+.-]*:/i.test(pathPart)) {
      return whole;
    }
    const rootAbsolute = pathPart.startsWith("/");
    const joined = rootAbsolute
      ? posix.normalize(pathPart.slice(1))
      : posix.normalize(posix.join(posix.dirname(filePath), pathPart));
    let decoded = joined;
    try {
      decoded = decodeURIComponent(joined);
    } catch {
      // keep the raw path when it is not valid percent-encoding
    }
    const id = decoded.endsWith(".md") ? decoded.slice(0, -3) : decoded;
    const mapped = targetMap.get(id);
    if (mapped === undefined) {
      return whole;
    }
    if (rootAbsolute) {
      return `${pre}/${mapped}.md${suffix}${post}`;
    }
    const relative = posix.relative(posix.dirname(filePath), `${mapped}.md`);
    return `${pre}${relative}${suffix}${post}`;
  });
}

function compareMarkdown(
  beforePath: string,
  afterPath: string,
  beforeText: string,
  afterText: string,
  allowedKeys: readonly string[],
  targetMap: ReadonlyMap<string, string>,
  problems: string[],
): number {
  let xKeys = 0;
  const before = rawParts(beforeText);
  const after = rawParts(afterText);
  if ((before === null) !== (after === null)) {
    problems.push(`${afterPath}: frontmatter presence differs`);
    return 0;
  }
  if (before !== null && after !== null) {
    if (before.open !== after.open) problems.push(`${afterPath}: opening fence changed`);
    if (before.close !== after.close) problems.push(`${afterPath}: closing fence changed`);
    const beforeKeys = keyChunks(before.inner);
    const afterKeys = keyChunks(after.inner);
    if (beforeKeys.prefix !== afterKeys.prefix) problems.push(`${afterPath}: frontmatter prefix changed`);
    const names = [...new Set([...beforeKeys.keys.keys(), ...afterKeys.keys.keys()])].sort();
    for (const name of names) {
      if (allowedKeys.includes(name)) continue;
      if (name.startsWith("x-")) xKeys += 1;
      const had = beforeKeys.keys.get(name);
      const has = afterKeys.keys.get(name);
      if (had === undefined) {
        problems.push(`${afterPath}: frontmatter key "${name}" added`);
      } else if (has === undefined) {
        problems.push(`${afterPath}: frontmatter key "${name}" removed`);
      } else if (had !== has) {
        problems.push(`${afterPath}: frontmatter key "${name}" changed`);
      }
    }
    const beforeOrder = [...beforeKeys.keys.keys()];
    const afterOrder = [...afterKeys.keys.keys()];
    const beforeNames = new Set(beforeOrder);
    const afterNames = new Set(afterOrder);
    const expectedOrder = [
      ...beforeOrder.filter((name) => afterNames.has(name)),
      ...afterOrder.filter((name) => !beforeNames.has(name)),
    ];
    if (expectedOrder.join("\n") !== afterOrder.join("\n")) {
      problems.push(`${afterPath}: frontmatter key order changed`);
    }
  }
  const beforeBody = normalizeLinks(maskManagedBlocks(before?.body ?? beforeText), beforePath, targetMap);
  const afterBody = maskManagedBlocks(after?.body ?? afterText);
  if (beforeBody !== afterBody) {
    problems.push(`${afterPath}: body changed`);
  }
  return xKeys;
}

function compareBundles(beforeDir: string, afterDir: string, options: CompareOptions = {}): CompareResult {
  const problems: string[] = [];
  const beforeFiles = listFiles(beforeDir);
  const afterFiles = listFiles(afterDir);
  const afterSet = new Set(afterFiles);
  const moved = new Map((options.moved ?? []).map((entry) => [entry.before, entry.after] as const));
  const consumed = new Set<string>();
  const targetMap = options.linkTargetMap ?? new Map<string, string>();
  let filesCompared = 0;
  let xKeysCompared = 0;

  for (const rel of beforeFiles) {
    const afterRel = moved.get(rel) ?? rel;
    consumed.add(afterRel);
    if (!afterSet.has(afterRel)) {
      problems.push(`${afterRel}: file missing after the run`);
      continue;
    }
    if (posix.basename(afterRel) === "log.md") {
      continue; // the log is generated from history; its bytes are judged separately
    }
    filesCompared += 1;
    const beforeBytes = readFileSync(join(beforeDir, rel));
    const afterBytes = readFileSync(join(afterDir, afterRel));
    if (!afterRel.endsWith(".md")) {
      if (!beforeBytes.equals(afterBytes)) {
        problems.push(`${afterRel}: file bytes changed`);
      }
      continue;
    }
    xKeysCompared += compareMarkdown(
      rel,
      afterRel,
      beforeBytes.toString("utf8"),
      afterBytes.toString("utf8"),
      options.allowedKeys?.get(afterRel) ?? [],
      options.linkTargetMapFor?.(afterRel) ?? targetMap,
      problems,
    );
  }
  for (const rel of afterFiles) {
    if (!consumed.has(rel) && posix.basename(rel) !== "log.md") {
      problems.push(`${rel}: unexpected file after the run`);
    }
  }
  if (filesCompared === 0) {
    problems.push("compared no files");
  }
  if (options.requireXKeys === true && xKeysCompared === 0) {
    problems.push("compared no x- key");
  }
  return { problems, filesCompared, xKeysCompared };
}

function snapshot(cwd: string, rel = "docs"): Map<string, Buffer> {
  const base = join(cwd, rel);
  const out = new Map<string, Buffer>();
  for (const file of listFiles(base)) {
    out.set(file, readFileSync(join(base, file)));
  }
  return out;
}

function expectSameSnapshot(before: Map<string, Buffer>, after: Map<string, Buffer>): void {
  expect([...after.keys()].sort()).toEqual([...before.keys()].sort());
  for (const [path, bytes] of before) {
    expect(after.get(path)?.equals(bytes)).toBe(true);
  }
}

// ── The round trips ─────────────────────────────────────────────────────────────

interface RoundTripCase {
  readonly fixture: "acme-retail" | "extension-fields";
  readonly a: string;
  readonly b: string;
  readonly c: string;
  readonly requireXKeys: boolean;
}

async function roundTrip(spec: RoundTripCase): Promise<void> {
  const repo = join(root, "repo");
  const beforeDir = join(root, "before");
  initRepo(repo);
  cpSync(join(FIXTURE_ROOT, spec.fixture), join(repo, "docs"), { recursive: true });
  commit(repo, "start");
  cpSync(join(repo, "docs"), beforeDir, { recursive: true });

  const asArgs = ["--as-of", "2026-12-30T00:00:00Z"];
  const beforeCheck = await checkJson(repo, asArgs);
  expect(beforeCheck.code).toBe(0);
  expect(beforeCheck.data.errorCount).toBe(0);
  // A warning about the renamed page moves with it; the before side alone is mapped to its new path.
  const beforeWarnings = warningKeys(beforeCheck.data).map((key) => key.replaceAll(`${spec.a}.md`, `${spec.b}.md`));

  const exportStdout = capture();
  expect(
    await runExport({
      root: repo,
      output: JSON_CTX,
      args: [],
      stdout: exportStdout,
      stderr: capture(),
    }),
  ).toBe(0);
  const exported = JSON.parse(exportStdout.text()) as {
    data: { projectionSchemaVersion: string; records: Record<string, unknown>[] };
  };
  expect(exported.data.projectionSchemaVersion).toBe("1.1");
  const manifest = exported.data.records.find((record) => record.record === "manifest") as
    | { bundle: { okfVersion: string } }
    | undefined;
  expect(manifest?.bundle.okfVersion).toBe("0.3");

  const renameCode = await runRename({
    root: repo,
    output: JSON_CTX,
    args: [spec.a, spec.b],
    stdout: capture(),
    stderr: capture(),
    backend: "quest",
  });
  expect(renameCode).toBe(0);
  const supersedeCode = runSupersede({
    root: repo,
    output: JSON_CTX,
    args: [spec.c, spec.b, "--rewrite-links"],
    stdout: capture(),
    stderr: capture(),
  });
  expect(supersedeCode).toBe(0);
  const firstSync = await syncJson(repo);
  expect(firstSync.code).toBe(0);
  expect(firstSync.report.dryRun).toBe(false);

  // The old moved file is gone; the successor gained `supersedes`; the old page is deprecated with
  // one root-absolute path.
  expect(existsSync(join(repo, "docs", `${spec.a}.md`))).toBe(false);
  expect(existsSync(join(repo, "docs", `${spec.b}.md`))).toBe(true);
  expect(readFile(repo, `docs/${spec.b}.md`)).toContain(`supersedes: ${spec.c}\n`);
  const oldPage = readFile(repo, `docs/${spec.c}.md`);
  expect(oldPage).toContain("status: deprecated\n");
  expect(oldPage).toContain(`superseded_by: /${spec.b}.md\n`);

  const compared = compareBundles(beforeDir, join(repo, "docs"), {
    moved: [{ before: `${spec.a}.md`, after: `${spec.b}.md` }],
    allowedKeys: new Map([
      [`${spec.b}.md`, ["supersedes"]],
      [`${spec.c}.md`, ["status", "superseded_by"]],
    ]),
    // Supersede leaves the two principals and the machine-owned index/log hubs unrewritten, so
    // those files keep a link to the superseded id while other files are repointed to the successor.
    linkTargetMapFor: (afterRel) => {
      const stem = posix.basename(afterRel, ".md");
      const unrewrittenBySupersede =
        afterRel === `${spec.b}.md` || afterRel === `${spec.c}.md` || stem === "index" || stem === "log";
      return unrewrittenBySupersede
        ? new Map([[spec.a, spec.b]])
        : new Map([
            [spec.a, spec.b],
            [spec.c, spec.b],
          ]);
    },
    requireXKeys: spec.requireXKeys,
  });
  expect(compared.problems).toEqual([]);
  expect(compared.filesCompared).toBeGreaterThan(0);
  if (spec.requireXKeys) {
    expect(compared.xKeysCompared).toBeGreaterThan(0);
  }

  const afterSync = snapshot(repo);
  const secondSync = await syncJson(repo);
  expect(secondSync.code).toBe(0);
  expect(secondSync.report.filesChanged).toBe(0);
  expectSameSnapshot(afterSync, snapshot(repo));

  const afterCheck = await checkJson(repo, asArgs);
  expect(afterCheck.code).toBe(0);
  expect(afterCheck.data.errorCount).toBe(0);
  expect(addedWarnings(beforeWarnings, warningKeys(afterCheck.data))).toEqual([]);
}

describe("OCTX-954 H3 — a full OKF 0.3 round trip on the fixtures", () => {
  test("acme-retail survives rename, supersede and sync", async () => {
    await roundTrip({
      fixture: "acme-retail",
      a: "metrics/revenue",
      b: "metrics/revenue-ytd-metric",
      c: "metrics/gross-margin",
      requireXKeys: false,
    });
  }, 60_000);

  test("extension-fields survives rename, supersede and sync", async () => {
    await roundTrip({
      fixture: "extension-fields",
      a: "notes/varroa-checks",
      b: "notes/varroa-schedule",
      c: "notes/harvest-log",
      requireXKeys: true,
    });
  }, 60_000);
});

describe("OCTX-954 H3 — comparison controls", () => {
  test("export says okfVersion 0.3 and projection 1.1", async () => {
    const repo = join(root, "export");
    initRepo(repo);
    cpSync(join(FIXTURE_ROOT, "extension-fields"), join(repo, "docs"), { recursive: true });
    commit(repo, "start");
    const stdout = capture();
    expect(
      await runExport({
        root: repo,
        output: JSON_CTX,
        args: [],
        stdout,
        stderr: capture(),
      }),
    ).toBe(0);
    const exported = JSON.parse(stdout.text()) as {
      data: { projectionSchemaVersion: string; records: Record<string, unknown>[] };
    };
    expect(exported.data.projectionSchemaVersion).toBe("1.1");
    const manifest = exported.data.records.find((record) => record.record === "manifest") as
      | { bundle: { okfVersion: string } }
      | undefined;
    expect(manifest?.bundle.okfVersion).toBe("0.3");
  });

  test("comparison detects a changed extension", () => {
    const beforeDir = join(root, "before");
    const afterDir = join(root, "after");
    cpSync(join(FIXTURE_ROOT, "extension-fields"), beforeDir, { recursive: true });
    cpSync(join(FIXTURE_ROOT, "extension-fields"), afterDir, { recursive: true });

    const clean = compareBundles(beforeDir, afterDir, { requireXKeys: true });
    expect(clean.problems).toEqual([]);
    expect(clean.filesCompared).toBeGreaterThan(0);
    expect(clean.xKeysCompared).toBeGreaterThan(0);

    const changed = join(afterDir, "notes", "hive-overview.md");
    writeFileSync(changed, readFileSync(changed, "utf8").replace("counted: 9", "counted: 10"));
    const red = compareBundles(beforeDir, afterDir, { requireXKeys: true });
    expect(red.problems.join("\n")).toContain("x-example");
    expect(red.problems.join("\n")).toContain("notes/hive-overview.md");

    const emptyBefore = join(root, "empty-before");
    const emptyAfter = join(root, "empty-after");
    mkdirSync(emptyBefore);
    mkdirSync(emptyAfter);
    const none = compareBundles(emptyBefore, emptyAfter);
    expect(none.problems).toContain("compared no files");

    const plainBefore = join(root, "plain-before");
    const plainAfter = join(root, "plain-after");
    for (const dir of [plainBefore, plainAfter]) {
      writeFile(dir, "a.md", "---\ntype: Reference\n---\n# A\n");
    }
    const noX = compareBundles(plainBefore, plainAfter, { requireXKeys: true });
    expect(noX.problems).toContain("compared no x- key");
  });
});

// ── The separate guarantees ─────────────────────────────────────────────────────

describe("OCTX-954 H3 — sync, link, logs and the root index", () => {
  test("sync keeps root index frontmatter", async () => {
    const marked = join(root, "marked");
    initRepo(marked);
    writeFile(
      marked,
      "docs/index.md",
      [
        "---",
        "# keep this comment",
        'okf_version: "0.3" # quoted and kept',
        'title: "Root: Docs"',
        "description: Root description.",
        "x-extra: kept",
        "---",
        "",
        "# Root",
        "",
        "Prose above the block.",
        "",
        "<!-- lore:index:begin -->",
        "- [Stale](stale.md)",
        "<!-- lore:index:end -->",
        "",
        "Prose below the block.",
        "",
      ].join("\n"),
    );
    writeFile(marked, "docs/a.md", "---\ntype: Reference\ntitle: A\ndescription: A page.\nsummary: A.\n---\n# A\n");
    commit(marked, "start");
    const beforeMarked = readFile(marked, "docs/index.md");
    const syncMarked = await syncJson(marked);
    expect(syncMarked.code).toBe(0);
    const afterMarked = readFile(marked, "docs/index.md");
    const beginMarked = beforeMarked.indexOf("<!-- lore:index:begin -->");
    const endBefore = beforeMarked.indexOf("<!-- lore:index:end -->") + "<!-- lore:index:end -->".length;
    const beginAfter = afterMarked.indexOf("<!-- lore:index:begin -->");
    const endAfter = afterMarked.indexOf("<!-- lore:index:end -->") + "<!-- lore:index:end -->".length;
    expect(afterMarked.slice(0, beginAfter)).toBe(beforeMarked.slice(0, beginMarked));
    expect(afterMarked.slice(endAfter)).toBe(beforeMarked.slice(endBefore));
    expect(afterMarked).toContain("- [A](a.md) - A page.");

    const unmarked = join(root, "unmarked");
    initRepo(unmarked);
    const unmarkedBytes = [
      "---",
      "# a root index without markers is left whole",
      'okf_version: "0.3"',
      'title: "Unmarked: root"',
      "description: Root.",
      "---",
      "",
      "# Root",
      "",
      "Authored prose only.",
      "",
    ].join("\n");
    writeFile(unmarked, "docs/index.md", unmarkedBytes);
    writeFile(unmarked, "docs/a.md", "---\ntype: Reference\ndescription: A page.\nsummary: A.\n---\n# A\n");
    commit(unmarked, "start");
    const syncUnmarked = await syncJson(unmarked);
    expect(syncUnmarked.code).toBe(0);
    expect(readFile(unmarked, "docs/index.md")).toBe(unmarkedBytes);
  });

  test("a file without type is skipped with a warning", async () => {
    const repo = join(root, "typeless");
    initRepo(repo);
    writeFile(repo, "docs/index.md", '---\nokf_version: "0.3"\ntitle: Root\n---\n# Root\n\n[typed](typed.md)\n');
    writeFile(repo, "docs/typed.md", "---\ntype: Reference\ndescription: Typed.\nsummary: Typed.\n---\n# Typed\n");
    writeFile(repo, "docs/README.md", "---\ntitle: Notes without a type\n---\n# Notes\n");
    commit(repo, "start");

    const warnings = new WarningCollector();
    loadBundle(join(repo, "docs"), { warnings });
    expect(warnings.list().some((warning) => warning.includes("skipping README.md"))).toBe(true);

    const checked = await checkJson(repo);
    expect(checked.code).toBe(0);
    const finding = checked.data.findings.find((item) => item.file === "README.md");
    expect(finding).toMatchObject({ severity: "warning", rule: "not-a-concept" });
  });

  test("the first sync converts an old log and says so", async () => {
    const repo = join(root, "convert");
    initRepo(repo);
    writeFile(repo, "docs/index.md", '---\nokf_version: "0.3"\ntitle: Root\n---\n# Root\n\n[a](notes/a.md)\n');
    writeFile(repo, "docs/notes/a.md", "---\ntype: Reference\ndescription: A.\nsummary: A.\n---\n# A\n");
    commit(repo, "Add note", "2026-06-25T12:00:00Z");
    const history = realGitAdapter(repo).history({ to: resolveHeadSha(repo) as string }, "docs");
    const oldLog = generateLog(history);
    expect(oldLog).toContain("## docs\n");
    writeFile(repo, "docs/log.md", oldLog);
    commit(repo, "Sync the log", "2026-06-25T12:01:00Z");

    const run = await syncPlain(repo);
    expect(run.code).toBe(0);
    expect(run.stdout).toContain(
      "docs/log.md: converted from folder headings to date headings (first sync in an OKF 0.3 bundle)",
    );
    const converted = readFile(repo, "docs/log.md");
    expect(converted).toContain("## 2026-06-25");
    expect(converted).not.toContain("## docs\n");
    expect(converted).toContain("`docs` Add note");
  });

  test("a log.md whose heading and title the user wrote stays byte-identical", async () => {
    const repo = join(root, "foreign-log");
    initRepo(repo);
    writeFile(repo, "docs/index.md", '---\nokf_version: "0.3"\ntitle: Root\n---\n# Root\n\n[a](notes/a.md)\n');
    writeFile(repo, "docs/notes/a.md", "---\ntype: Reference\ndescription: A.\nsummary: A.\n---\n# A\n");
    const authoredLog = [
      "# Bundle history",
      "",
      "## Release notes",
      "",
      "A person wrote this heading and title, and this line.",
      "",
    ].join("\n");
    writeFile(repo, "docs/log.md", authoredLog);
    commit(repo, "start");

    const run = await syncPlain(repo);
    expect(run.code).toBe(0);
    expect(readFile(repo, "docs/log.md")).toBe(authoredLog);
    expect(run.stderr).toContain("docs/log.md");
    expect(run.stderr).toContain("# Bundle history");
    expect(run.stdout).toContain("docs/log.md: left unchanged");
  });

  test("link and unlink change only tasks", async () => {
    const repo = join(root, "link");
    initRepo(repo);
    writeFile(repo, "docs/index.md", '---\nokf_version: "0.3"\ntitle: Root\n---\n# Root\n\n[bulk](stories/bulk.md)\n');
    const raw = [
      "---",
      "type: Story",
      'title: "Bulk: orders"',
      "description: A bulk story.",
      "summary: A bulk story.",
      "status: draft",
      "x-example:",
      "  season: 4",
      "  counted: 9",
      "  remarks:",
      "    - number: 1",
      "      text: 'Rule 1: \"open the lid\" # morning'",
      "---",
      "# Bulk orders",
      "",
      "Body with a [link](other.md).",
      "",
    ].join("\n");
    writeFile(repo, "docs/stories/bulk.md", raw);
    commit(repo, "start");
    const adapter = fakeAdapter([makeTask("LORE-1"), makeTask("LORE-2")]);

    expect(
      await runLink({
        root: repo,
        output: JSON_CTX,
        args: ["stories/bulk", "lore-1", "--no-back-ref"],
        stdout: capture(),
        stderr: capture(),
        adapter,
        gitSpawn: cleanGitSpawn(),
        backend: "backlog",
      }),
    ).toBe(0);
    const linked = readFile(repo, "docs/stories/bulk.md");
    expect(linked).toBe(raw.replace("---\n# Bulk orders", "tasks:\n  - lore-1\n---\n# Bulk orders"));

    expect(
      await runUnlink({
        root: repo,
        output: JSON_CTX,
        args: ["stories/bulk", "lore-1", "--no-back-ref"],
        stdout: capture(),
        stderr: capture(),
        adapter,
        gitSpawn: cleanGitSpawn(),
        backend: "backlog",
      }),
    ).toBe(0);
    expect(readFile(repo, "docs/stories/bulk.md")).toBe(
      raw.replace("---\n# Bulk orders", "tasks: []\n---\n# Bulk orders"),
    );
  });

  test("a real git merge of two synced branches, log.md once LF and once CRLF, ends in a state sync and check accept", async () => {
    const repo = join(root, "merge");
    initRepo(repo);
    writeFile(repo, ".gitattributes", "docs/log.md merge=union\n");
    writeFile(repo, "docs/index.md", '---\nokf_version: "0.3"\ntitle: Root\n---\n# Root\n');
    writeFile(repo, "docs/base/base.md", "---\ntype: Reference\ndescription: Base.\nsummary: Base.\n---\n# Base\n");
    commit(repo, "Base bundle", "2026-06-21T10:00:00Z");

    expect((await syncJson(repo)).code).toBe(0);
    commit(repo, "Sync base", "2026-06-21T11:00:00Z");
    gitRun(repo, ["branch", "base"]);

    gitRun(repo, ["checkout", "-q", "-b", "left", "base"]);
    writeFile(repo, "docs/left/left.md", "---\ntype: Reference\ndescription: Left.\nsummary: Left.\n---\n# Left\n");
    commit(repo, "Add left note", "2026-06-23T10:00:00Z");
    expect((await syncJson(repo)).code).toBe(0);
    const leftLog = readFile(repo, "docs/log.md");
    expect(leftLog.replaceAll("\r\n", "").includes("\n")).toBe(true);
    commit(repo, "Sync left", "2026-06-23T10:01:00Z");

    gitRun(repo, ["checkout", "-q", "-b", "right", "base"]);
    writeFile(
      repo,
      "docs/right/right.md",
      "---\ntype: Reference\ndescription: Right.\nsummary: Right.\n---\n# Right\n",
    );
    commit(repo, "Add right note", "2026-06-24T10:00:00Z");
    expect((await syncJson(repo)).code).toBe(0);
    const rightLf = readFile(repo, "docs/log.md");
    const rightCrlf = rightLf.replace(/\r?\n/g, "\r\n");
    writeFileSync(join(repo, "docs/log.md"), rightCrlf);
    commit(repo, "Sync right", "2026-06-24T10:01:00Z");

    gitRun(repo, ["checkout", "-q", "left"]);
    const merge = Bun.spawnSync(["git", "merge", "--no-edit", "right"], {
      cwd: repo,
      stdout: "pipe",
      stderr: "pipe",
    });
    if (merge.exitCode !== 0) {
      throw new Error(
        `git merge failed (${merge.exitCode}): ${merge.stdout.toString("utf8")} ${merge.stderr.toString("utf8")}`,
      );
    }
    const merged = readFile(repo, "docs/log.md");
    expect(merged).toContain("\r\n");

    const synced = await syncJson(repo);
    expect(synced.code).toBe(0);
    const checked = await checkJson(repo);
    expect(checked.code).toBe(0);
    expect(checked.data.errorCount).toBe(0);
  }, 60_000);
});

// ── The runbook, followed step by step ──────────────────────────────────────────

describe("OCTX-954 H3 — the guide's steps on a small 0.2 bundle", () => {
  test("the guide's steps move a 0.2 bundle to check --strict exit 0", async () => {
    const repo = join(root, "guide");
    initRepo(repo);
    writeFile(
      repo,
      ".opum/context/profile.toml",
      [
        "[profile]",
        'name = "demo"',
        'okf_version = "0.2"',
        "",
        "[base.fields]",
        "type = { required = true }",
        "title = {}",
        "description = {}",
        "summary = {}",
        "timestamp = {}",
        "",
        "[[types]]",
        'name = "Note"',
        "fields = { owner = {} }",
        "",
      ].join("\n"),
    );
    writeFile(
      repo,
      "docs/index.md",
      [
        "---",
        "type: Note",
        "title: Demo bundle",
        "description: A small 0.2 bundle.",
        "summary: A small 0.2 bundle.",
        'okf_version: "0.2"',
        "---",
        "",
        "# Demo",
        "",
        "<!-- lore:index:begin -->",
        "- [notes](notes/index.md)",
        "- [Overview](overview.md)",
        "<!-- lore:index:end -->",
        "",
      ].join("\n"),
    );
    writeFile(
      repo,
      "docs/overview.md",
      [
        "---",
        "type: Note",
        "title: Overview",
        "description: Overview of the notes.",
        "summary: Overview of the notes.",
        "timestamp: 2026-01-01T00:00:00Z",
        "sources:",
        "  - id: new-note",
        "    resource: notes/new.md",
        "---",
        "",
        "## Notes",
        "",
        "The [new note](notes/new.md) replaces the old one.",
        "",
      ].join("\n"),
    );
    writeFile(
      repo,
      "docs/notes/index.md",
      [
        "---",
        "type: Note",
        "title: Notes",
        "description: Notes index.",
        "summary: Notes index.",
        "---",
        "",
        "# Notes",
        "",
      ].join("\n"),
    );
    writeFile(
      repo,
      "docs/notes/new.md",
      [
        "---",
        "type: Note",
        "title: New note",
        "description: The current note.",
        "summary: The current note.",
        'generated: { by: "lore/test", at: "2026-01-02T00:00:00Z" }',
        "timestamp: 2026-01-02T00:00:00Z",
        "---",
        "",
        "## Notes",
        "",
        "Current guidance.",
        "",
      ].join("\n"),
    );
    writeFile(
      repo,
      "docs/notes/old.md",
      [
        "---",
        "type: Note",
        "title: Old note",
        "description: The old note.",
        "summary: The old note.",
        "status: deprecated",
        "superseded_by: new",
        "timestamp: 2026-01-01T00:00:00Z",
        "---",
        "",
        "## Notes",
        "",
        "See the [new note](./new.md).",
        "",
      ].join("\n"),
    );
    writeFile(repo, "docs/notes/scratch.md", "# Scratch\n\nNotes to self.\n");

    // "Before the first edit": a clean tree on a branch, with the schemas exported and committed.
    commit(repo, "Initial 0.2 bundle", "2026-01-01T00:00:00Z");
    const history = realGitAdapter(repo).history({ to: resolveHeadSha(repo) as string }, "docs");
    writeFile(repo, "docs/log.md", generateLog(history));
    commit(repo, "Add the old log", "2026-01-01T01:00:00Z");
    expect(
      runSchema({
        root: repo,
        output: JSON_CTX,
        args: ["export"],
        stdout: capture(),
        stderr: capture(),
      }),
    ).toBe(0);
    commit(repo, "Export schemas", "2026-01-01T02:00:00Z");
    expect(statusPorcelain(repo)).toBe("");
    gitRun(repo, ["switch", "-q", "-c", "okf-0.3"]);

    // Step 3 of the runbook: check the current version first; the legacy timestamp findings wait
    // for step 4.
    const initialCheck = await checkJson(repo, ["--strict"]);
    expect(initialCheck.data.findings.filter((finding) => finding.severity === "error")).toEqual([]);
    expect(initialCheck.data.findings.some((finding) => finding.message.includes('legacy key "timestamp"'))).toBe(true);

    // Step 1: set the profile's okf_version to 0.3. A committed schema can go stale; check names
    // `schema export`, and the guide says to run it and commit.
    writeFile(
      repo,
      ".opum/context/profile.toml",
      readFile(repo, ".opum/context/profile.toml").replace('okf_version = "0.2"', 'okf_version = "0.3"'),
    );
    const staleSchemas = await checkJson(repo, ["--strict"]);
    expect(staleSchemas.code).toBe(6);
    expect(staleSchemas.data.findings.some((finding) => finding.message.includes("schema export"))).toBe(true);
    expect(
      runSchema({
        root: repo,
        output: JSON_CTX,
        args: ["export"],
        stdout: capture(),
        stderr: capture(),
      }),
    ).toBe(0);

    // Step 2: quote the root index version, remove its type, and remove frontmatter from every
    // index below the root.
    writeFile(
      repo,
      "docs/index.md",
      readFile(repo, "docs/index.md").replace("type: Note\n", "").replace('okf_version: "0.2"', 'okf_version: "0.3"'),
    );
    writeFile(repo, "docs/notes/index.md", "# Notes\n");

    // Step 3: path fields at the bundle root become `/x.md`; Lore's bare ids stay bare.
    writeFile(
      repo,
      "docs/notes/old.md",
      readFile(repo, "docs/notes/old.md").replace("superseded_by: new", "superseded_by: /notes/new.md"),
    );
    writeFile(
      repo,
      "docs/overview.md",
      readFile(repo, "docs/overview.md").replace("resource: notes/new.md", "resource: /notes/new.md"),
    );

    // Step 4: replace `timestamp` with `generated` only where `generated` is absent.
    writeFile(
      repo,
      "docs/overview.md",
      readFile(repo, "docs/overview.md").replace(
        "timestamp: 2026-01-01T00:00:00Z",
        'generated: { by: "human:demo", at: "2026-01-01T00:00:00Z" }',
      ),
    );
    writeFile(
      repo,
      "docs/notes/old.md",
      readFile(repo, "docs/notes/old.md").replace(
        "timestamp: 2026-01-01T00:00:00Z",
        'generated: { by: "human:demo", at: "2026-01-01T00:00:00Z" }',
      ),
    );
    writeFile(
      repo,
      "docs/notes/new.md",
      readFile(repo, "docs/notes/new.md").replace("timestamp: 2026-01-02T00:00:00Z\n", ""),
    );
    expect(readFile(repo, "docs/notes/new.md").match(/^generated:/gm)).toHaveLength(1);

    // Step 6: one sync converts the old log and regenerates the marked root index.
    const synced = await syncPlain(repo);
    expect(synced.code).toBe(0);
    expect(synced.stdout).toContain(
      "docs/log.md: converted from folder headings to date headings (first sync in an OKF 0.3 bundle)",
    );
    const log = readFile(repo, "docs/log.md");
    expect(log).toMatch(/^## \d{4}-\d{2}-\d{2}$/m);
    expect(log).not.toContain("## docs");
    expect(readFile(repo, "docs/index.md")).toContain("- [Overview](overview.md) - Overview of the notes.");
    expect(readFile(repo, "docs/notes/index.md")).toBe("# Notes\n");

    // Step 7: strict check accepts the moved bundle; the typeless page is an advice-only warning.
    const strictCheck = await checkJson(repo, ["--strict"]);
    expect(strictCheck.code).toBe(0);
    expect(strictCheck.data.errorCount).toBe(0);
    expect(strictCheck.data.findings.find((finding) => finding.file === "notes/scratch.md")).toMatchObject({
      severity: "warning",
      rule: "not-a-concept",
    });

    // Step 8: review and commit on the branch.
    commit(repo, "Move the bundle to OKF 0.3", "2026-01-03T00:00:00Z");
    expect(statusPorcelain(repo)).toBe("");
  }, 60_000);
});
