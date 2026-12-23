/**
 * okf-bundle-table.ts — every reserved-file fault, in every arrangement of bundles, under every way
 * to name the target, judged by `lore check` and by `lore validate`.
 *
 * The two commands are passed in, so the same table can be recorded from another revision's source.
 */

import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { runCheck } from "../../src/commands/check";
import type { runValidate } from "../../src/commands/validate";
import { capture } from "../helpers";

export interface Commands {
  readonly runCheck: typeof runCheck;
  readonly runValidate: typeof runValidate;
}

/** A root index.md that is sound in every version. */
function rootIndex(version: string | undefined): string {
  const declared = version === undefined ? "" : `okf_version: "${version}"\n`;
  return `---\n${declared}type: Reference\ntitle: Docs\nsummary: Root.\ndescription: Root.\n---\n# Docs\n`;
}

const PAGE = "---\ntype: Reference\ntitle: Page\nsummary: A page.\ndescription: A page.\n---\nBody.\n";

/** One fault: the file it is in, relative to the bundle's root, and how its text is spoiled. */
interface Fault {
  readonly file: string;
  readonly text?: (sound: string) => string;
  readonly linkedOutside?: boolean;
}

export const FAULTS = {
  sound: { file: "sub/page.md" },
  "frontmatter in a sub-index": { file: "sub/index.md", text: () => "---\ntitle: X\n---\n# Sub\n" },
  "no mapping in a sub-index": { file: "sub/index.md", text: () => "---\n- a\n---\n# Sub\n" },
  "frontmatter in a log": { file: "sub/log.md", text: () => "---\ntitle: Log\n---\n# Log\n" },
  "blank first line": { file: "index.md", text: (sound) => `\n${sound}` },
  "unclosed fence": { file: "index.md", text: (sound) => sound.replace("\n---\n# Docs\n", "\n") },
  "opening fence with a space": { file: "index.md", text: (sound) => sound.replace("---\n", "--- \n") },
  "closing fence with a space": {
    file: "index.md",
    text: (sound) => sound.replace("\n---\n# Docs\n", "\n--- \n# Docs\n\n---\n"),
  },
  "bad log heading": { file: "sub/log.md", text: () => "# Log\n\n## Yesterday\n" },
  "YAML error in the root index": { file: "index.md", text: (sound) => sound.replace("title: Docs", "title: [open") },
  "root index linked outside": { file: "index.md", linkedOutside: true },
  "unquoted yes in a page": { file: "sub/page.md", text: () => PAGE.replace("title: Page", "title: yes") },
} as const satisfies Record<string, Fault>;
export type FaultName = keyof typeof FAULTS;

/** One arrangement: the bundle the fault is in, and the other root indexes (folder -> version). */
interface Layout {
  readonly bundle: string;
  readonly version?: string;
  readonly others: Readonly<Record<string, string | undefined>>;
}

export const LAYOUTS = {
  "only docs/ 0.3": { bundle: "docs", version: "0.3", others: {} },
  "docs/ 0.3 + second 0.3": { bundle: "packages/a/docs", version: "0.3", others: { docs: "0.3" } },
  "docs/ 0.3 + second 0.2": { bundle: "packages/a/docs", version: "0.2", others: { docs: "0.3" } },
  "docs/ 0.3 + second 0.1": { bundle: "packages/a/docs", version: "0.1", others: { docs: "0.3" } },
  "docs/ 0.3 + second without a version": { bundle: "packages/a/docs", others: { docs: "0.3" } },
  "docs/ 0.2 + second 0.3": { bundle: "packages/a/docs", version: "0.3", others: { docs: "0.2" } },
  "docs/ 0.2 with the fault + second 0.3": { bundle: "docs", version: "0.2", others: { "packages/a/docs": "0.3" } },
  "versionless docs/ + 0.3 folder below": { bundle: "docs/vendor", version: "0.3", others: { docs: undefined } },
  "bundle at the repository's root": { bundle: ".", version: "0.3", others: {} },
} as const satisfies Record<string, Layout>;
export type LayoutName = keyof typeof LAYOUTS;

/** The ways to name the target. `check` takes no single file: there it is a usage error. */
export const CALLS = ["alone", "bundle", "folder", "file", "other", "."] as const;
export type Call = (typeof CALLS)[number];

/** The arguments of one call, or `null` where the arrangement has no such target. */
export function argsOf(layout: Layout, fault: Fault, call: Call): string[] | null {
  const at = (rel: string): string => (layout.bundle === "." ? rel : `${layout.bundle}/${rel}`);
  switch (call) {
    case "alone":
      return [];
    case "bundle":
      return [layout.bundle];
    case "folder":
      return [at("sub")];
    case "file":
      return [at(fault.file === "index.md" ? "sub/page.md" : fault.file)];
    case "other": {
      const other = Object.keys(layout.others)[0];
      return other === undefined ? null : [other];
    }
    case ".":
      return layout.bundle === "." ? null : ["."];
  }
}

export interface Fixture {
  readonly root: string;
  dispose(): void;
}

/** Write one arrangement with one fault in its bundle. */
export function writeFixture(layout: Layout, fault: Fault, newline = "\n"): Fixture {
  const root = mkdtempSync(join(tmpdir(), "lore-okf-table-"));
  const outside = mkdtempSync(join(tmpdir(), "lore-okf-table-outside-"));
  const write = (rel: string, text: string): void => {
    mkdirSync(join(root, rel, ".."), { recursive: true });
    writeFileSync(join(root, rel), text.replaceAll("\n", newline));
  };
  for (const [dir, version] of Object.entries(layout.others)) {
    write(`${dir}/index.md`, rootIndex(version));
    write(`${dir}/a.md`, PAGE);
  }
  if (layout.bundle === ".") {
    write("docs/b.md", PAGE);
  }
  write(`${layout.bundle}/index.md`, rootIndex(layout.version));
  write(`${layout.bundle}/sub/page.md`, PAGE);
  if (fault.text !== undefined) {
    write(`${layout.bundle}/${fault.file}`, fault.text(rootIndex(layout.version)));
  }
  if (fault.linkedOutside === true) {
    writeFileSync(join(outside, "index.md"), rootIndex(layout.version).replaceAll("\n", newline));
    rmSync(join(root, layout.bundle, "index.md"));
    symlinkSync(join(outside, "index.md"), join(root, layout.bundle, "index.md"), "file");
  }
  return {
    root,
    dispose: () => {
      rmSync(root, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    },
  };
}

/** Everything one run printed, and its exit code. */
export interface Run {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
  /** The message of the error the run ended with. */
  readonly refused?: string;
}

const EXIT_OF: Readonly<Record<string, number>> = { usage: 2, not_found: 3, denied: 4, conflict: 5, validation: 6 };

/** Run one command on a fixture; an error it throws is its exit code and message. */
export async function runCommand(
  commands: Commands,
  command: "check" | "validate",
  root: string,
  args: string[],
): Promise<Run> {
  const stdout = capture();
  const stderr = capture();
  const options = { root, output: { mode: "json", color: false } as const, args, stdout, stderr };
  const text = (value: string): string =>
    value
      .replaceAll(realpathSync(tmpdir()), "<tmp>")
      .replaceAll(tmpdir(), "<tmp>")
      .replace(/lore-okf-table-(outside-)?\w+/g, "lore-okf-table-$1");
  try {
    const code =
      command === "validate"
        ? commands.runValidate(options)
        : await commands.runCheck({
            ...options,
            headCommitDate: () => "2026-12-22",
            resolveHost: async () => ["93.184.216.34"],
          });
    return { code, stdout: text(stdout.text()), stderr: text(stderr.text()) };
  } catch (err) {
    const { type, message } = err as { type?: string; message: string };
    // A plain Error is a crash, which the command line ends with exit 1.
    const code = type === undefined ? 1 : (EXIT_OF[type] ?? 1);
    return { code, stdout: text(stdout.text()), stderr: text(stderr.text()), refused: text(message) };
  }
}

/**
 * The commands that must print, for this target, exactly what the source of ce91cda prints: both
 * where an older `docs/` decides, and `validate` on an older bundle beside a 0.3 `docs/`.
 */
export function oldCommandsOf(name: LayoutName, call: Call): readonly ("check" | "validate")[] {
  switch (name) {
    case "docs/ 0.2 + second 0.3":
    case "versionless docs/ + 0.3 folder below":
      return call === "alone" || call === "other" || call === "." ? ["check", "validate"] : [];
    case "docs/ 0.2 with the fault + second 0.3":
      return call === "other" ? [] : ["check", "validate"];
    case "docs/ 0.3 + second 0.2":
    case "docs/ 0.3 + second 0.1":
    case "docs/ 0.3 + second without a version":
      return call === "bundle" || call === "folder" || call === "file" ? ["validate"] : [];
    default:
      return [];
  }
}

/**
 * A short digest of the exit code, the report and the error text of a run, byte for byte. Not of
 * stderr, which has advice about `docs/`.
 */
export function digestOf(run: Run): string {
  const output = `exit ${run.code}\n${run.stdout}${run.refused === undefined ? "" : `error: ${run.refused}\n`}`;
  return createHash("sha256").update(output).digest("hex").slice(0, 10);
}

/** The rules only `check` has; the two commands are compared on the others. */
const CHECK_ONLY: ReadonlySet<string> = new Set(["index-drift", "double-frontmatter", "broken-link", "okf-version"]);

/**
 * A run in a few words: the exit code, then each rule once. `refused` stands for an error that ended
 * the run.
 */
export function verdictOf(run: Run): string {
  const data =
    run.stdout === ""
      ? {}
      : (
          JSON.parse(run.stdout) as {
            data: { findings?: { rule: string }[]; files?: { findings: { rule: string }[] }[] };
          }
        ).data;
  const findings = data.findings ?? (data.files ?? []).flatMap((file) => file.findings);
  const rules = [...new Set(findings.map((finding) => finding.rule))].filter((rule) => !CHECK_ONLY.has(rule)).sort();
  return [run.code, ...rules, ...(run.refused === undefined ? [] : ["refused"])].join(" ");
}
