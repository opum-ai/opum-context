/**
 * okf-old-check.ts — what `check` says about OKF 0.2, OKF 0.1 and versionless bundles.
 *
 * Each case builds a small bundle in a fresh temporary directory, runs the `check` command three
 * ways (plain, `--json`, `--strict`) and keeps the exit code and both streams. The committed
 * recording (`test/fixtures/okf-old-bundles/check.json`) was made with the source that did not yet
 * know OKF 0.3, so a difference means an old bundle's result changed.
 *
 * Regenerate only from such a source: `bun run test/support/okf-old-check.ts`.
 */

import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCheck } from "../../src/commands/check";
import { EXIT_CODES, LoreError } from "../../src/errors";
import { capture, fakeAdapter, makeTask } from "../helpers";
import { buildFixture, indexDoc, OKF_OLD_BUNDLES, type OkfOldBundle, writeDoc } from "./okf-old-bundles";

/** The recorded inputs, in fixed order. */
export const OKF_OLD_CHECK_CASES = [
  "fixture",
  "broken-link",
  "check-site",
  "symlinked-root-index",
  "padded-fence",
  "computation-folder",
] as const;
export type OkfOldCheckCase = (typeof OKF_OLD_CHECK_CASES)[number];

export interface RecordedRun {
  exit: number;
  stdout: string;
  stderr: string;
}

export type RecordedCheck = Record<"plain" | "json" | "strict", RecordedRun>;
export type OkfOldCheckGolden = Record<OkfOldBundle, Record<OkfOldCheckCase, RecordedCheck>>;

const DONE_PAGE = "---\ntype: Reference\ntitle: Done\nsummary: A done page.\nstatus: done\n---\n# Done\n";

function build(root: string, bundle: OkfOldBundle, kind: OkfOldCheckCase): string[] {
  if (kind === "check-site") {
    mkdirSync(join(root, "site"), { recursive: true });
    writeFileSync(join(root, "site", "index.md"), indexDoc(bundle));
    writeFileSync(join(root, "site", "done.md"), DONE_PAGE);
    return ["site"];
  }
  if (kind === "fixture") {
    buildFixture(root, bundle);
    return [];
  }
  if (kind === "symlinked-root-index") {
    writeDoc(root, "meta/root.md", indexDoc(bundle));
    symlinkSync("meta/root.md", join(root, "docs", "index.md"), "file");
    writeDoc(root, "reference/done.md", DONE_PAGE);
    return [];
  }
  writeDoc(root, "index.md", indexDoc(bundle));
  if (kind === "broken-link") {
    writeDoc(
      root,
      "reference/a.md",
      "---\ntype: Reference\ntitle: A\nsummary: A page.\n---\nSee [gone](gone.md) and [up](../nowhere.md#x).\n",
    );
    return [];
  }
  if (kind === "padded-fence") {
    writeDoc(root, "page.md", "--- \ntype: Reference\ntitle: P\nsummary: A page.\n---\n\nSee [gone](gone.md).\n");
    return [];
  }
  writeDoc(
    root,
    "attested-computation/a.md",
    "---\ntype: Attested Computation\ntitle: C\nsummary: A computation.\nruntime: bigquery\ncomputation: queries/\n---\n# C\n",
  );
  writeDoc(root, "attested-computation/queries/q.sql", "select 1\n");
  return [];
}

async function runOnce(root: string, args: string[], mode: "plain" | "json"): Promise<RecordedRun> {
  const stdout = capture();
  const stderr = capture();
  let exit: number;
  let thrown = "";
  try {
    exit = await runCheck({
      root,
      output: { mode, color: false },
      args,
      stdout,
      stderr,
      adapter: fakeAdapter([makeTask("LORE-1", { status: "Done" })]),
      headCommitDate: () => "2026-12-22",
    });
  } catch (error) {
    exit = error instanceof LoreError ? EXIT_CODES[error.type] : 1;
    thrown = `thrown: ${error instanceof Error ? error.message : String(error)}\n`;
  }
  const clean = (text: string): string => text.split(realpathSync(root)).join("<ROOT>").split(root).join("<ROOT>");
  return { exit, stdout: clean(stdout.text()), stderr: clean(stderr.text() + thrown) };
}

/** Build one case in a fresh temporary directory and run `check` on it the three recorded ways. */
export async function recordOkfOldCheck(bundle: OkfOldBundle, kind: OkfOldCheckCase): Promise<RecordedCheck> {
  const root = mkdtempSync(join(tmpdir(), "lore-okf-old-check-"));
  try {
    const args = build(root, bundle, kind);
    return {
      plain: await runOnce(root, args, "plain"),
      json: await runOnce(root, args, "json"),
      strict: await runOnce(root, [...args, "--strict"], "plain"),
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const golden = {} as OkfOldCheckGolden;
  for (const bundle of OKF_OLD_BUNDLES) {
    golden[bundle] = {} as Record<OkfOldCheckCase, RecordedCheck>;
    for (const kind of OKF_OLD_CHECK_CASES) {
      golden[bundle][kind] = await recordOkfOldCheck(bundle, kind);
    }
  }
  const path = join(import.meta.dir, "..", "fixtures", "okf-old-bundles", "check.json");
  writeFileSync(path, `${JSON.stringify(golden, null, 2)}\n`);
  console.log(`wrote ${path}`);
}
