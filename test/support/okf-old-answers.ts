/**
 * okf-old-answers.ts — record what `lore` answers and writes for old OKF bundles.
 *
 * Bundles on OKF 0.1, on OKF 0.2 and without a declared version must keep the same files, answers,
 * ids and exports when OKF 0.3 support changes how Lore reads and writes bundles. Each case builds
 * the same small fixture as `okf-old-bundles.ts` in a fresh temporary directory, runs one command
 * against it, and returns the exit code, normalized streams and every added, changed or deleted
 * file under the repository root. The only values normalized away are the program's own
 * `lore/<version>` stamp, the exporter's version, the export trailer's stream hash (which covers
 * the exporter version bytes) and the temporary root path. Nothing may depend on the machine: the
 * clock, the git commit and the installed trackers are fixed here.
 *
 * A second set of cases runs `init`, `scaffold mkdocs` and `backlog adopt` over a root index that
 * cannot be read as a version declaration.
 */

import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import { detectTrackerEnvironment } from "../../src/adapters/tracker-environment";
import { runAgent } from "../../src/commands/agent";
import { previewKnowledgeAdoption, runBacklog } from "../../src/commands/backlog";
import { runContext } from "../../src/commands/context";
import { runExport } from "../../src/commands/export";
import { runInit } from "../../src/commands/init";
import { runNew } from "../../src/commands/new";
import { runQuery } from "../../src/commands/query";
import { runScaffold } from "../../src/commands/scaffold";
import { buildExplorerSnapshot } from "../../src/core/explorer";
import { loadLadybugProjectionSource } from "../../src/core/ladybug-source";
import { VERSION } from "../../src/meta";
import type { OutputContext } from "../../src/output";
import { capture, fakeAdapter } from "../helpers";

/** The bundle variants recorded, in fixed order: declared 0.2, declared 0.1, and no declaration. */
export const OKF_OLD_ANSWER_BUNDLES = ["0.2", "0.1", "none"] as const;
/** One recorded bundle variant. */
export type OkfOldAnswerBundle = (typeof OKF_OLD_ANSWER_BUNDLES)[number];

/** The commands recorded, in fixed order. */
export const OKF_OLD_ANSWER_CASES = [
  "query",
  "query --field",
  "query --tag",
  "query --status",
  "context",
  "agent context",
  "export",
  "scaffold",
  "scaffold docusaurus",
  "scaffold obsidian",
  "new",
  "explorer summaries",
  "query --field number",
  "query --field boolean",
  "query --field null",
] as const;
/** One recorded command case. */
export type OkfOldAnswerCase = (typeof OKF_OLD_ANSWER_CASES)[number];

/** Root indexes that cannot be read as a version declaration, in fixed order. */
export const OKF_UNREADABLE_ROOTS = ["broken", "unquoted 0.2", "unquoted 0.3"] as const;
/** One unreadable root index variant. */
export type OkfUnreadableRoot = (typeof OKF_UNREADABLE_ROOTS)[number];

/** The commands recorded over an unreadable root index, in fixed order. */
export const OKF_UNREADABLE_CASES = [
  "init",
  "scaffold mkdocs",
  "backlog adopt preview",
  "backlog adopt apply",
] as const;
/** One command case over an unreadable root index. */
export type OkfUnreadableCase = (typeof OKF_UNREADABLE_CASES)[number];

/** One command's recorded answer: exit code, streams and added/changed/deleted files. */
export interface RecordedAnswer {
  readonly exit: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly files: Record<string, string | null>;
}

const JSON_CTX: OutputContext = { mode: "json", color: false };
const FIXED_ISO = "2026-06-25T12:00:00.000Z";
const FIXED_CLOCK = (): Date => new Date(FIXED_ISO);

function indexDoc(bundle: OkfOldAnswerBundle): string {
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

function storyDoc(bundle: OkfOldAnswerBundle): string {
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

function writeDoc(root: string, rel: string, contents: string): void {
  const abs = join(root, "docs", rel);
  mkdirSync(join(abs, ".."), { recursive: true });
  writeFileSync(abs, contents);
}

/** Build the same old-bundle fixture `okf-old-bundles.ts` uses, in a fresh temporary root. */
export function buildOldAnswerFixture(root: string, bundle: OkfOldAnswerBundle): void {
  mkdirSync(join(root, "docs"), { recursive: true });
  writeDoc(root, "index.md", indexDoc(bundle));
  writeDoc(root, "adr/0001-old.md", adrDoc("Old decision", "The old ADR.", "The old decision needs a record."));
  writeDoc(root, "adr/0002-new.md", adrDoc("New decision", "The new ADR.", "A newer decision replaces the old one."));
  writeDoc(root, "reference/orders.md", ORDERS_DOC);
  writeDoc(root, "stories/bulk.md", storyDoc(bundle));
}

function snapshot(root: string): Map<string, string> {
  const files = new Map<string, string>();
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const abs = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(abs);
      } else if (entry.isFile()) {
        const rel = relative(root, abs).split(sep).join("/");
        files.set(rel, readFileSync(abs, "utf8"));
      }
    }
  };
  walk(root);
  return files;
}

/**
 * The generated texts that name `opum-context` since OCTX-958, put back into the spelling the
 * golden was recorded with: only the command name in them changed, plus the two folder paths in the
 * scaffolded `profile.toml` comments, which now name the folder `init` writes. Each entry is one
 * exact text, so any other difference still shows.
 */
const RENAMED_IN_GENERATED_TEXT = ["init", "sync", "check", "types", "supersede", "scaffold"] as const;

function withRecordedNames(text: string): string {
  return RENAMED_IN_GENERATED_TEXT.reduce(
    (out, command) => out.replace(new RegExp(`\`opum-context ${command}(?=[\` ])`, "g"), `\`lore ${command}`),
    text,
  )
    .replace(/`lore supersede` writes when/g, "lore supersede writes when")
    .replace(/template under \.opum\/context\/templates\//g, "template under .lore/templates/")
    .replace(/never emitted into \.opum\/context\/schemas\/<slug>/g, "never emitted into .lore/schemas/<slug>");
}

/**
 * Replace the program's version and the temporary root. JSON output holds the root JSON-escaped,
 * which differs from the plain form on Windows (each back slash is doubled), so that form goes
 * first. Every other path the recorded commands print is repository-relative with forward slashes.
 */
export function normalize(text: string, root: string): string {
  return withRecordedNames(text)
    .split(JSON.stringify(root).slice(1, -1))
    .join("<ROOT>")
    .split(`lore/${VERSION}`)
    .join("lore/<VERSION>")
    .split(`"exporter":{"name":"lore","version":"${VERSION}"`)
    .join('"exporter":{"name":"lore","version":"<VERSION>"')
    .replace(/"streamHash":"sha256:[0-9a-f]{64}"/g, '"streamHash":"<STREAMHASH>"')
    .split(root)
    .join("<ROOT>");
}

/** The pages only the explorer and `query --field` cases add, so earlier recordings do not move. */
function writeExtraPages(root: string, commandCase: OkfOldAnswerCase): void {
  if (commandCase === "explorer summaries") {
    writeDoc(
      root,
      "reference/only-description.md",
      "---\ntype: Reference\ntitle: Only description\ndescription: Only a description.\n---\nBody.\n",
    );
    writeDoc(
      root,
      "reference/both.md",
      "---\ntype: Reference\ntitle: Both\nsummary: From summary.\ndescription: From description.\n---\nBody.\n",
    );
  } else if (commandCase.startsWith("query --field ")) {
    writeDoc(
      root,
      "reference/values.md",
      "---\ntype: Reference\ntitle: Values\nx-example-number: 1.10\nx-example-boolean: True\nx-example-null: null\n---\nBody.\n",
    );
    writeDoc(root, "reference/quoted.md", '---\ntype: Reference\ntitle: Quoted\nx-example-null: "null"\n---\nBody.\n');
  }
}

function changedFiles(
  before: ReadonlyMap<string, string>,
  after: ReadonlyMap<string, string>,
  root: string,
): Record<string, string | null> {
  const paths = [...new Set([...before.keys(), ...after.keys()])].sort();
  const recorded: Record<string, string | null> = {};
  for (const path of paths) {
    const previous = before.get(path);
    const next = after.get(path);
    if (previous === next) continue;
    recorded[path] = next === undefined ? null : normalize(next, root);
  }
  return recorded;
}

type Capture = ReturnType<typeof capture>;

async function execute(commandCase: OkfOldAnswerCase, root: string, stdout: Capture, stderr: Capture): Promise<number> {
  const output = JSON_CTX;
  switch (commandCase) {
    case "query":
      return runQuery({ root, output, args: [], stdout, stderr });
    case "query --field":
      return runQuery({ root, output, args: ["--field", "tasks=lore-1"], stdout, stderr });
    case "query --tag":
      return runQuery({ root, output, args: ["--tag", "orders"], stdout, stderr });
    case "query --status":
      return runQuery({ root, output, args: ["--status", "stable"], stdout, stderr });
    case "context":
      return runContext({ root, output, args: ["stories/bulk"], stdout, stderr });
    case "agent context":
      return runAgent({
        root,
        output,
        args: ["context", "reader", "--task", "orders"],
        stdout,
        stderr,
      });
    case "export":
      return runExport({
        root,
        output,
        args: [],
        stdout,
        stderr,
        adapter: fakeAdapter([], { listTasks: "ok" }),
        resolveGitCommit: () => null,
        generatedAt: null,
      });
    case "scaffold":
      return runScaffold({ root, output, args: ["mkdocs"], stdout, clock: FIXED_CLOCK });
    case "scaffold docusaurus":
      return runScaffold({ root, output, args: ["docusaurus"], stdout, clock: FIXED_CLOCK });
    case "scaffold obsidian":
      return runScaffold({ root, output, args: ["obsidian"], stdout, clock: FIXED_CLOCK });
    case "new":
      return runNew({
        root,
        output,
        args: ["reference", "Fresh page", "--summary", "A fresh page."],
        clock: FIXED_CLOCK,
        stdout,
        stderr,
      });
    case "explorer summaries": {
      const source = await loadLadybugProjectionSource({
        root,
        ladybugVersion: "0.19.0",
        ladybugStorageVersion: "43",
        adapter: fakeAdapter([], { listTasks: "ok" }),
        resolveGitCommit: () => null,
      });
      const { facts } = buildExplorerSnapshot(source);
      stdout.write(
        `${JSON.stringify({
          repository: facts.repositories[0]?.displayName,
          concepts: facts.concepts.map(({ conceptId, summary }) => ({ conceptId, summary })),
        })}\n`,
      );
      return 0;
    }
    case "query --field number":
      return runQuery({ root, output, args: ["--field", "x-example-number=1.1"], stdout, stderr });
    case "query --field boolean":
      return runQuery({ root, output, args: ["--field", "x-example-boolean=true"], stdout, stderr });
    case "query --field null":
      return runQuery({ root, output, args: ["--field", "x-example-null=null"], stdout, stderr });
  }
}

const UNREADABLE_INDEX: Record<OkfUnreadableRoot, string> = {
  broken: "---\ntype: Reference\ntitle: [unclosed\n---\n# Documentation\n",
  "unquoted 0.2": "---\ntype: Reference\ntitle: Documentation\nokf_version: 0.2\n---\n# Documentation\n",
  "unquoted 0.3": "---\ntype: Reference\ntitle: Documentation\nokf_version: 0.3\n---\n# Documentation\n",
};

const ADOPTION_MANIFEST = "adoption.json";

function writeAdoptionManifest(root: string): void {
  const content = "The adopted decision.\n";
  writeFileSync(
    join(root, ADOPTION_MANIFEST),
    JSON.stringify({
      schema: "lore-backlog-adoption-source/1",
      repository: { id: "x-example/repository", revision: "abc123" },
      records: [
        {
          id: "decision-1",
          type: "decision",
          title: "Adopted decision",
          path: "backlog/decisions/decision-1.md",
          content,
          digest: `sha256:${createHash("sha256").update(content).digest("hex")}`,
        },
      ],
    }),
  );
}

async function executeUnreadable(
  commandCase: OkfUnreadableCase,
  root: string,
  stdout: Capture,
  stderr: Capture,
): Promise<number> {
  const output = JSON_CTX;
  switch (commandCase) {
    case "init":
      return runInit({
        root,
        output,
        args: ["--allow-no-git", "--no-tracker"],
        clock: FIXED_CLOCK,
        // No tracker is installed, whatever this machine has on its PATH.
        trackerEnvironment: () => detectTrackerEnvironment(root, () => null),
        stdout,
        stderr,
      });
    case "scaffold mkdocs":
      return runScaffold({ root, output, args: ["mkdocs"], stdout, clock: FIXED_CLOCK });
    case "backlog adopt preview":
      return runBacklog({
        root,
        output,
        args: ["adopt", "preview", "--manifest", ADOPTION_MANIFEST],
        stdout,
        stderr,
      });
    case "backlog adopt apply": {
      const digest = previewKnowledgeAdoption(root, ADOPTION_MANIFEST).approval.approval.digest;
      return runBacklog({
        root,
        output,
        args: ["adopt", "apply", "--manifest", ADOPTION_MANIFEST, "--approval-digest", digest],
        stdout,
        stderr,
      });
    }
  }
}

/** Build a fixture in a fresh temporary directory, run one command against it, and record the answer. */
async function record(
  label: string,
  build: (root: string) => void,
  run: (root: string, stdout: Capture, stderr: Capture) => Promise<number>,
): Promise<RecordedAnswer> {
  const parent = mkdtempSync(join(tmpdir(), "lore-okf-old-answers-"));
  const root = join(parent, "site");
  const stdout = capture();
  const stderr = capture();
  try {
    mkdirSync(root);
    build(root);
    const before = snapshot(root);
    let exit: number;
    try {
      exit = await run(root, stdout, stderr);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      throw new Error(
        `okf-old-answers: ${label} threw: ${message}\nstdout:\n${stdout.text()}\nstderr:\n${stderr.text()}`,
      );
    }
    const after = snapshot(root);
    return {
      exit,
      stdout: normalize(stdout.text(), root),
      stderr: normalize(stderr.text(), root),
      files: changedFiles(before, after, root),
    };
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
}

/**
 * Build the old-bundle fixture in a fresh temporary directory, run one command case against it,
 * and return the exit code, normalized stdout/stderr and every added, changed or deleted file under
 * the root. The temporary directory is always removed in a `finally`.
 */
export async function recordOkfOldAnswer(
  bundle: OkfOldAnswerBundle,
  commandCase: OkfOldAnswerCase,
): Promise<RecordedAnswer> {
  return record(
    `${commandCase} on ${bundle}`,
    (root) => {
      buildOldAnswerFixture(root, bundle);
      writeExtraPages(root, commandCase);
    },
    (root, stdout, stderr) => execute(commandCase, root, stdout, stderr),
  );
}

/** Record one command over a root index that cannot be read as a version declaration. */
export async function recordOkfUnreadableAnswer(
  variant: OkfUnreadableRoot,
  commandCase: OkfUnreadableCase,
): Promise<RecordedAnswer> {
  return record(
    `${commandCase} on ${variant}`,
    (root) => {
      mkdirSync(join(root, "docs"));
      writeFileSync(join(root, "docs", "index.md"), UNREADABLE_INDEX[variant]);
      writeAdoptionManifest(root);
    },
    (root, stdout, stderr) => executeUnreadable(commandCase, root, stdout, stderr),
  );
}
