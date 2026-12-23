/**
 * okf-old-bundles.ts — support for recording how old OKF bundles are written.
 *
 * Bundles on OKF 0.1, on OKF 0.2 and without a declared version must keep today's bytes when
 * OKF 0.3 support changes how Lore reads and writes bundles. Each case builds the same small
 * fixture in a fresh temporary directory, runs one command against it, and returns every file
 * under `docs/` that the command added, changed or deleted — POSIX path to exact text, or `null`
 * for a deleted file. The only value normalized away is the program's own `lore/<version>`
 * provenance stamp; every other byte must be stable between runs.
 */

import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import { runLink } from "../../src/commands/link";
import { runNew } from "../../src/commands/new";
import { runRename } from "../../src/commands/rename";
import { runSupersede } from "../../src/commands/supersede";
import { runSync } from "../../src/commands/sync";
import type { GitAdapter, GitCommit } from "../../src/core/log";
import { VERSION } from "../../src/meta";
import type { OutputContext } from "../../src/output";
import { capture, cleanGitSpawn, fakeAdapter, makeTask } from "../helpers";

/** The bundle variants recorded, in fixed order: declared 0.2, declared 0.1, and no declaration. */
export const OKF_OLD_BUNDLES = ["0.2", "0.1", "none"] as const;
/** One recorded bundle variant. */
export type OkfOldBundle = (typeof OKF_OLD_BUNDLES)[number];

/** The commands recorded, in fixed order. */
export const OKF_OLD_COMMANDS = ["sync", "rename", "supersede", "link", "new"] as const;
/** One recorded command. */
export type OkfOldCommand = (typeof OKF_OLD_COMMANDS)[number];

/** Changed files under `docs/`: docs-relative POSIX path to exact text, or `null` when deleted. */
export type RecordedFiles = Record<string, string | null>;

const JSON_CTX: OutputContext = { mode: "json", color: false };
const FIXED_CLOCK = (): Date => new Date("2026-06-25T12:00:00Z");
const FIXED_SHA = "0000000000000000000000000000000000000000";

function fixedGitAdapter(): GitAdapter {
  return {
    history: (): readonly GitCommit[] => [
      {
        hash: "abc1234",
        timestamp: "2026-06-25T12:00:00Z",
        subject: "docs: add the orders reference",
        files: ["docs/reference/orders.md"],
      },
    ],
  };
}

/** The root index of the fixture, declaring the variant's version (or none). */
export function indexDoc(bundle: OkfOldBundle): string {
  const versionLine = bundle === "none" ? "" : `okf_version: "${bundle}"\n`;
  return (
    "---\n" +
    "type: Reference\n" +
    "title: Documentation\n" +
    "summary: Root index of the test bundle.\n" +
    versionLine +
    "---\n" +
    "# Documentation\n\n" +
    "<!-- lore:index:begin -->\n" +
    "<!-- lore:index:end -->\n"
  );
}

function adrDoc(title: string, summary: string, context: string): string {
  return (
    "---\n" +
    "type: ADR\n" +
    `title: ${title}\n` +
    `summary: ${summary}\n` +
    "status: stable\n" +
    "---\n" +
    `# ${title}\n\n` +
    "## Status\n\n" +
    "Accepted\n\n" +
    "## Context\n\n" +
    `${context}\n\n` +
    "## Decision\n\n" +
    "Record the decision in this ADR.\n\n" +
    "## Consequences\n\n" +
    "The decision remains recorded as history.\n"
  );
}

const ORDERS_DOC =
  "---\n" +
  "type: Reference\n" +
  "title: Orders\n" +
  "summary: How orders are processed.\n" +
  "---\n" +
  "# Orders\n\n" +
  "Orders are processed in batches.\n\n" +
  "See [the old decision](../adr/0001-old.md).\n";

const QUOTED_DOC =
  "---\n" +
  "type: Reference\n" +
  'title: "yes"\n' +
  "summary: A page whose strings need quotes.\n" +
  "description: 'a: b'\n" +
  "---\n" +
  "# Quoted\n\n" +
  "See [the old decision](../adr/0001-old.md).\n";

function storyDoc(bundle: OkfOldBundle): string {
  // 0.2 uses the OKF 0.2 `sources` provenance family; 0.1 and an undeclared bundle keep the
  // `specs` frontmatter ref that version accepts. Every Story also carries the same two
  // `sources` entries so `rename` and `supersede` are recorded against them.
  const specsLines = bundle === "0.2" ? "" : "specs:\n" + "  - ../reference/orders.md\n";
  const sourceLines =
    "sources:\n" +
    "  - resource: ../reference/orders.md\n" +
    "    title: Orders source\n" +
    "    x_credit: kept\n" +
    "  - resource: ../adr/0001-old.md\n" +
    "    title: Old decision source\n";
  const referenceLines = specsLines + sourceLines;
  const statusLines = bundle === "0.2" ? "status: draft\nlore_task_status: todo\n" : "status: todo\n";
  return (
    "---\n" +
    "type: Story\n" +
    "title: Bulk orders\n" +
    "summary: A story about bulk orders.\n" +
    statusLines +
    "tasks:\n" +
    "  - lore-1\n" +
    referenceLines +
    "x_unknown: kept\n" +
    "x_meta:\n" +
    "  x_nested: kept\n" +
    "---\n" +
    "# Bulk orders\n\n" +
    "See [the orders reference](../reference/orders.md).\n\n" +
    "## Acceptance criteria\n\n" +
    "- Orders are processed in bulk.\n\n" +
    "<!-- lore:tasks:begin -->\n" +
    "<!-- lore:tasks:end -->\n"
  );
}

/** Write one file at a docs-relative path, creating its directories. */
export function writeDoc(root: string, rel: string, contents: string): void {
  const abs = join(root, "docs", rel);
  mkdirSync(join(abs, ".."), { recursive: true });
  writeFileSync(abs, contents);
}

/** The whole fixture bundle of one variant under `root/docs`. */
export function buildFixture(root: string, bundle: OkfOldBundle): void {
  mkdirSync(join(root, "docs"), { recursive: true });
  writeDoc(root, "index.md", indexDoc(bundle));
  writeDoc(root, "adr/0001-old.md", adrDoc("Old decision", "The old ADR.", "The old decision needs a record."));
  writeDoc(root, "adr/0002-new.md", adrDoc("New decision", "The new ADR.", "A newer decision replaces the old one."));
  writeDoc(root, "reference/orders.md", ORDERS_DOC);
  writeDoc(root, "reference/quoted.md", QUOTED_DOC);
  writeDoc(root, "stories/bulk.md", storyDoc(bundle));
}

function snapshotDocs(root: string): Map<string, string> {
  const docsRoot = join(root, "docs");
  const files = new Map<string, string>();
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const abs = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(abs);
      } else if (entry.isFile()) {
        const rel = relative(docsRoot, abs).split(sep).join("/");
        files.set(rel, readFileSync(abs, "utf8"));
      }
    }
  };
  walk(docsRoot);
  return files;
}

function normalizeVersion(text: string): string {
  return text.split(`lore/${VERSION}`).join("lore/<VERSION>");
}

function changedFiles(before: ReadonlyMap<string, string>, after: ReadonlyMap<string, string>): RecordedFiles {
  const paths = [...new Set([...before.keys(), ...after.keys()])].sort();
  const recorded: RecordedFiles = {};
  for (const path of paths) {
    const previous = before.get(path);
    const next = after.get(path);
    if (previous === next) {
      continue;
    }
    recorded[path] = next === undefined ? null : normalizeVersion(next);
  }
  return recorded;
}

function formatOutput(stdout: string, stderr: string): string {
  return `stdout:\n${stdout}\nstderr:\n${stderr}`;
}

type Capture = ReturnType<typeof capture>;

async function executeCommand(command: OkfOldCommand, root: string, stdout: Capture, stderr: Capture): Promise<number> {
  const output = JSON_CTX;
  switch (command) {
    case "sync":
      return runSync({
        root,
        output,
        args: [],
        stdout,
        stderr,
        adapter: fakeAdapter([makeTask("LORE-1", { status: "Done" })]),
        gitAdapter: fixedGitAdapter(),
        resolveHead: () => FIXED_SHA,
        gitSpawn: cleanGitSpawn(),
        backend: "backlog",
      });
    case "rename":
      return runRename({
        root,
        output,
        args: ["reference/orders", "reference/sales-orders"],
        stdout,
        stderr,
        adapter: fakeAdapter([makeTask("LORE-1", { status: "Done" }), makeTask("LORE-2")]),
        gitSpawn: cleanGitSpawn(),
        backend: "backlog",
      });
    case "supersede":
      return runSupersede({
        root,
        output,
        args: ["adr/0001-old", "adr/0002-new", "--rewrite-links"],
        stdout,
        stderr,
      });
    case "link":
      return runLink({
        root,
        output,
        args: ["stories/bulk", "LORE-2"],
        stdout,
        stderr,
        adapter: fakeAdapter([makeTask("LORE-1", { status: "Done" }), makeTask("LORE-2")]),
        gitSpawn: cleanGitSpawn(),
        backend: "backlog",
      });
    case "new":
      return runNew({
        root,
        output,
        args: ["reference", "Fresh page", "--summary", "A fresh page."],
        clock: FIXED_CLOCK,
        stdout,
        stderr,
      });
  }
}

/**
 * Build the old-bundle fixture in a fresh temporary directory, run `command` once against it,
 * and return every added, changed or deleted file under `docs/` in sorted path order. Throws
 * unless the command exits 0 and changes at least one file. The temporary directory is always
 * removed in a `finally`.
 */
export async function recordOkfOldBundle(bundle: OkfOldBundle, command: OkfOldCommand): Promise<RecordedFiles> {
  const root = mkdtempSync(join(tmpdir(), "lore-okf-old-bundles-"));
  const stdout = capture();
  const stderr = capture();
  try {
    buildFixture(root, bundle);
    const before = snapshotDocs(root);
    let code: number;
    try {
      code = await executeCommand(command, root, stdout, stderr);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      throw new Error(
        `okf-old-bundles: ${command} on ${bundle} threw: ${message}\n${formatOutput(stdout.text(), stderr.text())}`,
      );
    }
    const output = formatOutput(stdout.text(), stderr.text());
    if (code !== 0) {
      throw new Error(`okf-old-bundles: ${command} on ${bundle} exited ${code}\n${output}`);
    }
    const recorded = changedFiles(before, snapshotDocs(root));
    if (Object.keys(recorded).length === 0) {
      throw new Error(`okf-old-bundles: ${command} on ${bundle} changed no file under docs/\n${output}`);
    }
    return recorded;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
