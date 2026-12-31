/**
 * sync.test.ts — `lore sync` (LORE-26, cli-surface §sync).
 *
 * Most cases inject a fake `BacklogAdapter` (helpers.ts), a fake `GitAdapter`/`resolveHead` (so
 * `log.md` regeneration needs no real git history), and a scripted `GitSpawn` (so the `backlog/`
 * commit step needs no real subprocess) — fast and deterministic. A final "real git integration"
 * suite proves the actual seams (`bunGitSpawn`, `realGitAdapter`, `resolveHeadSha`) and the CLI
 * router wiring end to end.
 *
 *   AC#1 — idempotent: a second sync makes no changes.
 *   AC#2 — lore is the sole committer of backlog/ (satisfied here, per the locked decision, by
 *          sync vacuuming up whatever is dirty under backlog/ regardless of source).
 */

import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BacklogAdapter } from "../src/adapters/backlog";
import { realGitAdapter, resolveHeadSha } from "../src/adapters/git";
import { run } from "../src/cli";
import { runHelp } from "../src/commands/help";
import { runUnlink } from "../src/commands/link";
import {
  applySyncWritePlan,
  runSync,
  type SyncOptions,
  type SyncReport,
  type SyncWritePlan,
} from "../src/commands/sync";
import { type GitAdapter, type GitCommit, type GitLogRange, generateLog } from "../src/core/log";
import { regenerateTaskBlock } from "../src/core/managed-block";
import { findManifestCommand } from "../src/core/manifest";
import { builtinTemplateFor, renderTemplate } from "../src/core/template";
import { EXIT_CODES, EXIT_OK, LoreError } from "../src/errors";
import type { OutputContext } from "../src/output";
import { bunGitSpawn } from "../src/state";
import { capture, cleanGitSpawn, dirtyGitSpawn, fakeAdapter, gitRun, makeTask, storyDoc } from "./helpers";

const JSON_CTX: OutputContext = { mode: "json", color: false };

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "lore-sync-"));
  mkdirSync(join(root, "docs"), { recursive: true });
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function writeDoc(rel: string, contents: string): void {
  const abs = join(root, "docs", rel);
  mkdirSync(join(abs, ".."), { recursive: true });
  writeFileSync(abs, contents);
}

function readDoc(rel: string): string {
  return readFileSync(join(root, "docs", rel), "utf8");
}

/** How many times `needle` occurs in `haystack` — for `log.md` dedup assertions (LCLI-713). */
function countOccurrences(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

function docExists(rel: string): boolean {
  try {
    readDoc(rel);
    return true;
  } catch {
    return false;
  }
}

/** Whether this filesystem folds names differing only in case: probed at runtime, not by platform. */
const CASE_INSENSITIVE_FILESYSTEM: boolean = (() => {
  const dir = mkdtempSync(join(tmpdir(), "lore-case-probe-"));
  try {
    writeFileSync(join(dir, "probe"), "");
    writeFileSync(join(dir, "PROBE"), "");
    return readdirSync(dir).length === 1;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
})();

/** A fake GitAdapter returning a fixed, empty history (log.md regenerates to just its heading). */
function emptyGitAdapter(): GitAdapter {
  return { history: (_range: GitLogRange): readonly GitCommit[] => [] };
}

const FIXED_SHA = "0000000000000000000000000000000000000000";

function baseOptions(overrides: Partial<SyncOptions> = {}): Omit<SyncOptions, "root" | "output" | "args"> {
  return {
    stdout: capture(),
    stderr: capture(),
    gitAdapter: emptyGitAdapter(),
    resolveHead: () => FIXED_SHA,
    gitSpawn: cleanGitSpawn(),
    backend: "backlog" as const,
    ...overrides,
  };
}

async function syncCmd(
  args: string[],
  adapter: BacklogAdapter,
  overrides: Partial<SyncOptions> = {},
): Promise<{ code: number; report: SyncReport }> {
  const stdout = capture();
  const code = await runSync({ root, output: JSON_CTX, args, adapter, ...baseOptions(overrides), stdout });
  const envelope = JSON.parse(stdout.text()) as { kind: string; data: SyncReport };
  expect(envelope.kind).toBe("sync.result");
  return { code, report: envelope.data };
}

async function expectSyncError(
  args: string[],
  adapter: BacklogAdapter,
  overrides: Partial<SyncOptions> = {},
): Promise<LoreError> {
  try {
    await runSync({ root, output: JSON_CTX, args, adapter, ...baseOptions(overrides) });
  } catch (err) {
    expect(err).toBeInstanceOf(LoreError);
    return err as LoreError;
  }
  throw new Error("expected a LoreError, but runSync returned");
}

// ── AC#1: idempotency ────────────────────────────────────────────────────────────

describe("lore sync — AC#1: idempotent", () => {
  test("reconciles status + managed block, regenerates index/log, then a second run changes nothing", async () => {
    writeDoc("stories/x.md", storyDoc("X", ["lore-1"], "todo"));
    const adapter = fakeAdapter([makeTask("LORE-1", { status: "Done", title: "Ship it" })]);

    const first = await syncCmd([], adapter);
    expect(first.code).toBe(EXIT_OK);
    expect(first.report.filesChanged).toBeGreaterThan(0);
    expect(first.report.files.map((f) => f.path)).toContain("docs/stories/x.md");
    expect(first.report.files.map((f) => f.path)).toContain("docs/index.md");
    expect(first.report.files.map((f) => f.path)).toContain("docs/log.md");

    const updated = readDoc("stories/x.md");
    expect(updated).toContain("status: done");
    expect(updated).not.toContain("lore_task_status");
    expect(updated).toContain("Ship it");
    expect(updated).toContain("Done");

    const second = await syncCmd([], adapter, { gitSpawn: cleanGitSpawn() });
    expect(second.code).toBe(EXIT_OK);
    expect(second.report.files).toEqual([]);
    expect(second.report.filesChanged).toBe(0);
    expect(readDoc("stories/x.md")).toBe(updated); // byte-identical, untouched
  });

  test("OKF 0.2 reconciles lore_task_status without touching lifecycle status", async () => {
    writeDoc("index.md", '---\ntype: Reference\nokf_version: "0.2"\n---\n# Docs\n');
    writeDoc(
      "stories/x.md",
      "---\ntype: Story\ntitle: X\nstatus: deprecated\nlore_task_status: todo\ntasks:\n  - lore-1\n---\n# X\n\n<!-- lore:tasks:begin -->\n<!-- lore:tasks:end -->\n",
    );
    const adapter = fakeAdapter([makeTask("LORE-1", { status: "Done", title: "Ship it" })]);

    const first = await syncCmd(["--no-index"], adapter);
    expect(first.code).toBe(EXIT_OK);
    expect(first.report.files).toEqual([{ path: "docs/stories/x.md" }]);
    const updated = readDoc("stories/x.md");
    const lines = updated.split("\n");
    expect(lines).toContain("status: deprecated");
    expect(lines).toContain("lore_task_status: done");
    expect(lines).not.toContain("status: done");

    const second = await syncCmd(["--no-index"], adapter, { gitSpawn: cleanGitSpawn() });
    expect(second.report.filesChanged).toBe(0);
    expect(readDoc("stories/x.md")).toBe(updated);
  });

  test("a concept with no tasks: is never touched, and no BacklogAdapter call is ever made", async () => {
    const doc = "---\ntype: Story\ntitle: Untouched\n---\nBody.\n";
    writeDoc("stories/plain.md", doc);
    const poison = fakeAdapter([], { poisonViews: ["never-called"] });
    // A poisoned id that's never referenced proves the adapter's viewTask is never invoked at all
    // for a bundle with no tasks: anywhere (no adapter methods are called; a real call would throw
    // "not implemented" for anything but viewTask, which would poison-throw here if ever invoked).

    const { report } = await syncCmd([], poison);
    expect(readDoc("stories/plain.md")).toBe(doc);
    expect(report.files.map((f) => f.path)).not.toContain("docs/stories/plain.md");
  });

  test("LCLI-316: a generated log subject with MDX hazards survives lore check --strict", async () => {
    writeDoc("stories/x.md", storyDoc("X", [], "todo"));
    const gitAdapter: GitAdapter = {
      history: () => [
        {
          hash: "abc1234",
          timestamp: "2026-08-04T20:00:00Z",
          subject: "docs: sync managed blocks after Story<->Task {coupling} fix",
          files: ["docs/stories/x.md"],
        },
      ],
    };

    const synced = await syncCmd([], fakeAdapter([]), { gitAdapter });
    expect(synced.code).toBe(EXIT_OK);
    expect(readDoc("log.md")).toContain("` docs: sync managed blocks after Story<->Task {coupling} fix `");

    const stdout = capture();
    const checkCode = await run(["bun", "lore", "check", "--strict", "--json"], {
      cwd: root,
      stdout,
      stderr: capture(),
    });
    expect(checkCode).toBe(EXIT_OK);
    expect(JSON.parse(stdout.text()).data).toMatchObject({ errorCount: 0, warningCount: 0 });
  });

  test("regenerates a stale managed block after tasks: transitions from one linked task to empty", async () => {
    const linked = regenerateTaskBlock(
      storyDoc("X", ["lore-1"], "done"),
      [{ id: "LORE-1", title: "Removed task", status: "Done", file: "backlog/tasks/lore-1 - removed.md" }],
      { docPath: "docs/stories/x.md" },
    );
    writeDoc("stories/x.md", linked);
    const adapter = fakeAdapter([], { poisonViews: ["lore-1"] });

    await runUnlink({
      root,
      output: JSON_CTX,
      args: ["stories/x", "lore-1", "--no-back-ref"],
      adapter,
      gitSpawn: cleanGitSpawn(),
      stdout: capture(),
      stderr: capture(),
    });
    expect(readDoc("stories/x.md")).toContain("tasks: []");
    expect(readDoc("stories/x.md")).toContain("Removed task");

    const first = await syncCmd(["--no-index"], adapter);
    expect(first.code).toBe(EXIT_OK);
    expect(first.report.files).toEqual([{ path: "docs/stories/x.md" }]);
    expect(readDoc("stories/x.md")).toContain("_No linked tasks._");
    expect(readDoc("stories/x.md")).not.toContain("Removed task");
    expect(adapter.calls).toEqual([]);

    const after = readDoc("stories/x.md");
    const second = await syncCmd(["--no-index"], adapter, { gitSpawn: cleanGitSpawn() });
    expect(second.report.filesChanged).toBe(0);
    expect(readDoc("stories/x.md")).toBe(after);
    expect(adapter.calls).toEqual([]);
  });
});

// ── log.md full-history projection (LCLI-326) ──────────────────────────────────

describe("lore sync — keeps the in-fence yaml-language-server modeline (LCLI-601)", () => {
  const MODELINE = "# yaml-language-server: $schema=../../.opum/context/schemas/story.schema.json";

  test("a status rewrite keeps the modeline as line 2, and a second sync is a byte-level no-op", async () => {
    const raw = storyDoc("X", ["lore-1"], "todo").replace(/^---\n/, `---\n${MODELINE}\n`);
    writeDoc("stories/x.md", raw);
    const adapter = fakeAdapter([makeTask("LORE-1", { status: "Done", title: "Ship it" })]);

    const first = await syncCmd(["--no-index"], adapter);
    expect(first.code).toBe(EXIT_OK);
    expect(first.report.files.map((f) => f.path)).toContain("docs/stories/x.md");
    const updated = readDoc("stories/x.md");
    expect(updated).toContain("status: done"); // the frontmatter really was re-serialized
    const lines = updated.split("\n");
    expect(lines.slice(0, 2)).toEqual(["---", MODELINE]);
    expect(lines.filter((l) => l === MODELINE)).toHaveLength(1);

    const second = await syncCmd(["--no-index"], adapter, { gitSpawn: cleanGitSpawn() });
    expect(second.report.files).toEqual([]);
    expect(readDoc("stories/x.md")).toBe(updated);
  });
});

describe("lore sync — log.md is a full-history projection", () => {
  const history: readonly GitCommit[] = [
    {
      hash: "1111111111111111111111111111111111111111",
      timestamp: "2026-08-13T04:17:00Z",
      subject: "add story",
      files: ["docs/stories/x.md", "docs/adr/a.md"],
    },
  ];

  function historyAdapter(): GitAdapter {
    return { history: () => history };
  }

  test("repairs duplicate seeded log entries from the full git history in one sync", async () => {
    writeDoc("stories/x.md", storyDoc("X", [], "todo"));
    const expected = generateLog(history, { root: "docs" });
    const entry = "- 2026-08-13T04:17:00Z 1111111111111111111111111111111111111111 add story";
    writeDoc("log.md", expected.replace(entry, `${entry}\n${entry}`));

    const { report } = await syncCmd([], fakeAdapter([]), { gitAdapter: historyAdapter() });

    expect(report.files.map((file) => file.path)).toContain("docs/log.md");
    expect(readDoc("log.md")).toBe(expected);
    expect(readDoc("log.md").split(history[0]?.hash ?? "").length - 1).toBe(1);
  });

  test("leaves a repaired log byte-identical on a consecutive sync with unchanged history", async () => {
    writeDoc("stories/x.md", storyDoc("X", [], "todo"));
    const expected = generateLog(history, { root: "docs" });
    const entry = "- 2026-08-13T04:17:00Z 1111111111111111111111111111111111111111 add story";
    writeDoc("log.md", expected.replace(entry, `${entry}\n${entry}`));

    await syncCmd([], fakeAdapter([]), { gitAdapter: historyAdapter() });
    const firstBytes = readDoc("log.md");
    const second = await syncCmd([], fakeAdapter([]), { gitAdapter: historyAdapter() });

    expect(firstBytes).toBe(expected);
    expect(firstBytes.split(history[0]?.hash ?? "").length - 1).toBe(1);
    expect(readDoc("log.md")).toBe(firstBytes);
    expect(second.report.files.map((file) => file.path)).not.toContain("docs/log.md");
  });

  // LCLI-711 (DEC-172 (4bq)): the commit that records the log is itself a bundle commit, so counting
  // it made the log one entry behind forever. This is the fixed point end-to-end: a real docs commit
  // followed by a log-only commit leaves sync with NO diff.
  test("LCLI-711: a log-only commit leaves sync with no diff (the log reaches a fixed point)", async () => {
    writeDoc("stories/x.md", storyDoc("X", [], "todo"));
    const docsCommit: GitCommit = {
      hash: "aaaa111122223333444455556666777788889999",
      timestamp: "2026-08-13T04:17:00Z",
      subject: "add story",
      files: ["docs/stories/x.md"],
    };
    const logOnlyCommit: GitCommit = {
      hash: "bbbb111122223333444455556666777788889999",
      timestamp: "2026-08-13T04:18:00Z",
      subject: "update the change log",
      files: ["docs/log.md"],
    };
    // The log as the FIRST sync wrote it: the docs commit only, no entry for its own recording commit.
    writeDoc("log.md", generateLog([docsCommit], { root: "docs" }));
    const before = readDoc("log.md");

    const { report } = await syncCmd([], fakeAdapter([]), {
      gitAdapter: { history: () => [docsCommit, logOnlyCommit] },
    });

    // With the exclusion the log-only commit earns no entry, so the projection is unchanged and sync
    // writes nothing. Without it, the log-only commit adds a fresh entry and docs/log.md is rewritten.
    expect(report.files.map((file) => file.path)).not.toContain("docs/log.md");
    expect(readDoc("log.md")).toBe(before);
  });

  // LCLI-474: the projection is a projection of history PLUS the committed file, because the two are
  // not always in that order. quest-cli lost 279 dated entries to five successive syncs after its
  // history was rewritten, and this repository staged the same 324-entry deletion on the day the
  // defect was filed. These pin the integration, not just `generateLog`'s merge.
  test("LCLI-474: preserves committed entries the visible history can no longer reach", async () => {
    writeDoc("stories/x.md", storyDoc("X", [], "todo"));
    const unreachable = "- 2026-06-01T09:00:00Z 9999999999999999999999999999999999999999 pre-rewrite commit";
    writeDoc("log.md", `${generateLog(history, { root: "docs" })}\n## docs/adr\n\n${unreachable}\n`);

    await syncCmd([], fakeAdapter([]), { gitAdapter: historyAdapter() });

    // The rewritten history cannot see this commit, so the committed file is its only record.
    expect(readDoc("log.md")).toContain(unreachable);
    expect(readDoc("log.md")).toContain(history[0]?.hash ?? "");
  });

  test("LCLI-474: an unresolvable HEAD preserves the committed log instead of emptying it", async () => {
    writeDoc("stories/x.md", storyDoc("X", [], "todo"));
    const committed = generateLog(history, { root: "docs" });
    writeDoc("log.md", committed);

    // `resolveHead` returning null is the emptiest possible history — the path where a replace wiped
    // the entire file rather than merely truncating it to what a shallow clone could still see.
    const { report } = await syncCmd([], fakeAdapter([]), { gitAdapter: historyAdapter(), resolveHead: () => null });

    expect(readDoc("log.md")).toBe(committed);
    expect(report.files.map((file) => file.path)).not.toContain("docs/log.md");
  });
});

// ── log.md drop reporting (LCLI-485) ───────────────────────────────────────────

// Hoisted out of the LCLI-485 describe so the LCLI-492 block below shares the ONE fixture rather
// than keeping a second copy of it: the two suites cover the warn half and the refuse half of the
// same condition, and a drifted "what counts as dropped content" between them would be a silent
// hole in exactly the comparison that matters (default warns and writes / --fail-on-drop refuses).
const dropHistory: readonly GitCommit[] = [
  {
    hash: "2222222222222222222222222222222222222222",
    timestamp: "2026-08-14T04:17:00Z",
    subject: "add story",
    files: ["docs/stories/x.md"],
  },
];

function dropAdapter(): GitAdapter {
  return { history: () => dropHistory };
}

/** A generated log with two lines of hand-authored prose pasted under its title. */
function committedWithProse(): string {
  return generateLog(dropHistory, { root: "docs" }).replace(
    "# Change log\n",
    "# Change log\n\nThese entries are curated by hand.\nDo not delete this note.\n",
  );
}

/**
 * `log.md` is generated, so hand-authored prose in it cannot survive regeneration. It used to
 * disappear with no message at all — a consumer found out by diffing. These pin both halves of the
 * fix: the stderr warning when something will be lost, and the added/carried/dropped summary that
 * makes the loss self-diagnosing. The second test is the one that matters most: a warning that also
 * fired on the title and blank lines of a healthy log would fire on every sync and be ignored.
 */
describe("lore sync — LCLI-485: reports the content regeneration cannot keep", () => {
  async function syncWithStderr(
    args: string[],
    overrides: Partial<SyncOptions> = {},
  ): Promise<{ report: SyncReport; stderr: string }> {
    const stderr = capture();
    const { report } = await syncCmd(args, fakeAdapter([]), { gitAdapter: dropAdapter(), stderr, ...overrides });
    return { report, stderr: stderr.text() };
  }

  test("warns on stderr, naming the count and a sample, when committed prose will be dropped", async () => {
    writeDoc("stories/x.md", storyDoc("X", [], "todo"));
    writeDoc("log.md", committedWithProse());

    const { report, stderr } = await syncWithStderr([]);

    expect(stderr).toContain("docs/log.md: regeneration drops 2 unrecognized lines");
    expect(stderr).toContain("These entries are curated by hand.");
    expect(report.log).toEqual({ added: 0, carriedForward: 0, dropped: 2 });
    // The prose is gone from the file — the warning is the only notice the author gets, which is
    // exactly why it has to exist.
    expect(readDoc("log.md")).not.toContain("curated by hand");
  });

  test("does NOT warn on a log lore itself generated: its title and blank lines are not content", async () => {
    writeDoc("stories/x.md", storyDoc("X", [], "todo"));
    const committed = generateLog(dropHistory, { root: "docs" });
    writeDoc("log.md", committed);

    const { report, stderr } = await syncWithStderr([]);

    // A warning that fires on every healthy sync is worse than no warning at all.
    expect(stderr).not.toContain("unrecognized");
    expect(report.log).toEqual({ added: 0, carriedForward: 0, dropped: 0 });
    expect(readDoc("log.md")).toBe(committed);
  });

  test("--dry-run warns in the conditional, and writes nothing", async () => {
    writeDoc("stories/x.md", storyDoc("X", [], "todo"));
    const committed = committedWithProse();
    writeDoc("log.md", committed);

    const { stderr } = await syncWithStderr(["--dry-run"]);

    expect(stderr).toContain("docs/log.md: regeneration would drop 2 unrecognized lines");
    expect(readDoc("log.md")).toBe(committed);
  });

  test("reports what it added and what it carried forward, not only what it dropped", async () => {
    writeDoc("stories/x.md", storyDoc("X", [], "todo"));
    const unreachable = "- 2026-06-01T09:00:00Z 9999999999999999999999999999999999999999 pre-rewrite commit";
    writeDoc("log.md", `# Change log\n\n## docs/adr\n\n${unreachable}\n`);

    const { report } = await syncWithStderr([]);

    expect(report.log).toEqual({ added: 1, carriedForward: 1, dropped: 0 });
  });

  test("the plain-text report renders the summary line", async () => {
    writeDoc("stories/x.md", storyDoc("X", [], "todo"));
    writeDoc("log.md", committedWithProse());
    const stdout = capture();

    const code = await runSync({
      root,
      output: { mode: "plain", color: false },
      args: [],
      adapter: fakeAdapter([]),
      ...baseOptions({ gitAdapter: dropAdapter() }),
      stdout,
    });

    expect(code).toBe(EXIT_OK);
    expect(stdout.text()).toContain("docs/log.md: 0 entries added, 0 carried forward, 2 unrecognized lines dropped");
  });

  test("--no-index omits the summary entirely rather than reporting three zeroes", async () => {
    writeDoc("stories/x.md", storyDoc("X", [], "todo"));
    const committed = committedWithProse();
    writeDoc("log.md", committed);

    const { report, stderr } = await syncWithStderr(["--no-index"]);

    // Nothing was merged, so there are no counts to report and nothing was dropped: three zeroes
    // would read as "your log is fine" when the log was never looked at.
    expect(report.log).toBeUndefined();
    expect(stderr).not.toContain("unrecognized");
    expect(readDoc("log.md")).toBe(committed);
  });
});

// ── log.md drop refusal (LCLI-492) ─────────────────────────────────────────────

/**
 * `--fail-on-drop` is the fail-closed half of LCLI-485's warning: a warning needs a reader, and an
 * unattended run has none. The load-bearing claim is not "exit 6" — it is that the refusal lands
 * BEFORE any write, so the run an operator has to redo is one that changed nothing. An exit-code
 * assertion cannot say that, so the two proof tests below compare the on-disk bytes of the whole
 * tree (docs/ AND the tracker storage) across the refusal, and each pairs that with the SAME fixture
 * run without the flag — a snapshot comparison over a fixture that would not have written anything
 * anyway proves nothing at all.
 */
describe("lore sync — LCLI-492: --fail-on-drop refuses before any write", () => {
  /**
   * Every file under `root` (`.git` excluded — git's own index/object bookkeeping is not what
   * "wrote nothing" means, and the real-git test asserts on `git status`/`rev-list` instead),
   * path → bytes, in a stable order so an inequality reads as a diff rather than a reordering.
   */
  function snapshotTree(dir: string = root, prefix = ""): [string, string][] {
    const entries: [string, string][] = [];
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.name === ".git") continue;
      const rel = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
      if (entry.isDirectory()) {
        entries.push(...snapshotTree(join(dir, entry.name), rel));
      } else {
        entries.push([rel, readFileSync(join(dir, entry.name), "utf8")]);
      }
    }
    return entries;
  }

  /**
   * A repository where an ordinary `lore sync` genuinely writes: a linked Story whose task is now
   * `Done` (a status rewrite plus a managed-block regen), no `index.md` yet (a creation), a `log.md`
   * carrying two lines of hand-authored prose (a rewrite AND the drop the guard fires on), and a
   * dirty `backlog/` for the tracker sweep to commit.
   */
  function fixtureThatWouldWrite(): BacklogAdapter {
    writeDoc("stories/x.md", storyDoc("X", ["lore-1"], "todo"));
    writeDoc("log.md", committedWithProse());
    mkdirSync(join(root, "backlog", "tasks"), { recursive: true });
    writeFileSync(join(root, "backlog", "config.yml"), "statuses:\n  - To Do\n");
    writeFileSync(join(root, "backlog", "tasks", "lore-1 - x.md"), "a real task file\n");
    return fakeAdapter([makeTask("LORE-1", { status: "Done" })]);
  }

  test("refuses with drift (exit 6), naming the count and the same bounded samples the warning carries", async () => {
    writeDoc("stories/x.md", storyDoc("X", [], "todo"));
    const committed = committedWithProse();
    writeDoc("log.md", committed);

    const err = await expectSyncError(["--fail-on-drop"], fakeAdapter([]), { gitAdapter: dropAdapter() });

    // An existing documented LoreError type already in sync's manifest exitCodes — not a bare number.
    expect(err.type).toBe("drift");
    expect(EXIT_CODES[err.type]).toBe(6);
    expect(findManifestCommand("sync")?.exitCodes).toContain(EXIT_CODES[err.type]);
    // A captured CI log has to be enough to act on without re-running interactively: the count, and
    // the content itself.
    expect(err.message).toContain("docs/log.md: refusing to sync — regeneration would drop 2 unrecognized lines");
    expect(err.message).toContain("These entries are curated by hand.");
    expect(err.input).toEqual({
      path: "docs/log.md",
      dropped: 2,
      droppedSamples: ["These entries are curated by hand.", "Do not delete this note."],
    });
    expect(readDoc("log.md")).toBe(committed);
  });

  test("the default is unchanged: the identical run without the flag warns, writes, and exits 0", async () => {
    writeDoc("stories/x.md", storyDoc("X", [], "todo"));
    writeDoc("log.md", committedWithProse());
    const stderr = capture();

    const { code, report } = await syncCmd([], fakeAdapter([]), { gitAdapter: dropAdapter(), stderr });

    expect(code).toBe(EXIT_OK);
    expect(stderr.text()).toContain("docs/log.md: regeneration drops 2 unrecognized lines");
    expect(report.log).toEqual({ added: 0, carriedForward: 0, dropped: 2 });
    expect(readDoc("log.md")).not.toContain("curated by hand");
  });

  test("a log lore itself generated is not refused: the guard fires on lost content, not on syncing", async () => {
    writeDoc("stories/x.md", storyDoc("X", [], "todo"));
    writeDoc("log.md", generateLog(dropHistory, { root: "docs" }));

    const { code, report } = await syncCmd(["--fail-on-drop"], fakeAdapter([]), { gitAdapter: dropAdapter() });

    expect(code).toBe(EXIT_OK);
    expect(report.log).toEqual({ added: 0, carriedForward: 0, dropped: 0 });
  });

  test("--dry-run still refuses: a dry run writes nothing anyway, so the guard there IS the exit code", async () => {
    writeDoc("stories/x.md", storyDoc("X", [], "todo"));
    const committed = committedWithProse();
    writeDoc("log.md", committed);

    const err = await expectSyncError(["--dry-run", "--fail-on-drop"], fakeAdapter([]), {
      gitAdapter: dropAdapter(),
    });

    expect(err.type).toBe("drift");
    // "would drop" unconditionally: a refused run never writes, so the warning's indicative "drops"
    // is never the truth here, dry-run or not.
    expect(err.message).toContain("would drop 2 unrecognized lines");
    expect(readDoc("log.md")).toBe(committed);
  });

  test("--no-index is a usage error (exit 2), not a silently unprotected run", async () => {
    writeDoc("stories/x.md", storyDoc("X", [], "todo"));
    writeDoc("log.md", committedWithProse());

    const err = await expectSyncError(["--fail-on-drop", "--no-index"], fakeAdapter([]), {
      gitAdapter: dropAdapter(),
    });

    // --no-index skips regeneration entirely, so the guard could never fire: accepting the pair
    // would leave a CI file reading as protected while providing nothing.
    expect(err.type).toBe("usage");
    expect(EXIT_CODES[err.type]).toBe(2);
    expect(err.message).toContain("--fail-on-drop cannot be combined with --no-index");
    // Refused in argument parsing, so not even the index regeneration a bare --no-index run performs.
    expect(docExists("index.md")).toBe(false);
  });

  test("writes NOTHING: every byte under the repo root survives the refusal, and the tracker sweep never runs", async () => {
    const adapter = fixtureThatWouldWrite();
    const before = snapshotTree();
    const gitSpawn = dirtyGitSpawn(" M backlog/tasks/lore-1 - x.md");

    await expectSyncError(["--fail-on-drop"], adapter, { gitAdapter: dropAdapter(), gitSpawn });

    // docs/ AND backlog/ AND .opum/context/ — the assertion is byte-identity of the tree, not an exit code.
    expect(snapshotTree()).toEqual(before);
    // sweepTrackerStorage is reached only past the refusal; nothing ever touched the git seam.
    expect(gitSpawn.calls).toEqual([]);

    // The control: the SAME fixture without the flag really does write and really does sweep, so
    // the byte-identity above is evidence rather than a fixture with nothing to change.
    const sweeping = dirtyGitSpawn(" M backlog/tasks/lore-1 - x.md");
    const { code } = await syncCmd([], adapter, { gitAdapter: dropAdapter(), gitSpawn: sweeping });
    expect(code).toBe(EXIT_OK);
    expect(snapshotTree()).not.toEqual(before);
    expect(sweeping.calls.map((c) => c[0])).toContain("commit");
  });

  test("real git: no docs write, no lore-authored backlog/ commit, identical working tree", async () => {
    gitRun(root, ["init", "-q"]);
    gitRun(root, ["config", "user.name", "lore test"]);
    gitRun(root, ["config", "user.email", "lore-test@example.com"]);
    const adapter = fixtureThatWouldWrite();
    gitRun(root, ["add", "."]);
    gitRun(root, ["commit", "-q", "-m", "add story"]);
    // Dirty again AFTER the commit, so the sweep has something real to commit if it ever runs.
    writeFileSync(join(root, "backlog", "tasks", "lore-1 - x.md"), "edited by hand\n");

    const realSeams = {
      gitAdapter: realGitAdapter(root),
      resolveHead: resolveHeadSha,
      gitSpawn: bunGitSpawn(root),
    };
    const gitOut = (args: string[]): string =>
      Bun.spawnSync(["git", ...args], { cwd: root, stdout: "pipe" }).stdout.toString("utf8");
    const before = {
      tree: snapshotTree(),
      commits: gitOut(["rev-list", "--count", "HEAD"]),
      status: gitOut(["status", "--porcelain"]),
    };

    await expectSyncError(["--fail-on-drop"], adapter, realSeams);

    expect(snapshotTree()).toEqual(before.tree);
    // A sweep that ran would have added a lore-authored commit and cleaned that path from `status`.
    expect(gitOut(["rev-list", "--count", "HEAD"])).toBe(before.commits);
    expect(gitOut(["status", "--porcelain"])).toBe(before.status);

    // The control again, on the real seams: without the flag this fixture writes docs and commits
    // backlog/, which is what makes the three equalities above worth asserting.
    const { code } = await syncCmd([], adapter, realSeams);
    expect(code).toBe(EXIT_OK);
    expect(snapshotTree()).not.toEqual(before.tree);
    expect(gitOut(["rev-list", "--count", "HEAD"])).not.toBe(before.commits);
  });

  test("the flag appears in `lore sync --help` and in the manifest", () => {
    const stdout = capture();
    runHelp({ output: { mode: "plain", color: false }, args: ["sync"], stdout });

    expect(stdout.text()).toContain("--fail-on-drop");
    const flag = findManifestCommand("sync")?.flags.find((f) => f.name === "fail-on-drop");
    expect(flag?.takesValue).toBe(false);
    expect(flag?.summary).toContain("before any write");
  });
});

// ── AC#2: sole committer of backlog/ ──────────────────────────────────────────────

describe("lore sync — AC#2: sole committer of backlog/", () => {
  test("commits whatever is dirty under backlog/ in one lore-authored commit", async () => {
    writeDoc("index.md", "# Index\n");
    const adapter = fakeAdapter([]);
    const gitSpawn = dirtyGitSpawn(" M backlog/tasks/lore-1 - x.md");

    const { report } = await syncCmd([], adapter, { gitSpawn });
    expect(report.backlogCommit).toEqual({ committed: true, files: ["backlog/tasks/lore-1 - x.md"] });
    expect(gitSpawn.calls[2]).toEqual(["add", "--", ":(literal)backlog/tasks/lore-1 - x.md"]);
    expect(gitSpawn.calls[3]?.[0]).toBe("commit");
  });

  test("a clean backlog/ makes no commit and the report says so", async () => {
    const adapter = fakeAdapter([]);
    const { report } = await syncCmd([], adapter, { gitSpawn: cleanGitSpawn() });
    expect(report.backlogCommit).toEqual({ committed: false, files: [] });
  });
});

// ── Missing task: fail loud, no partial writes ────────────────────────────────────

describe("lore sync — a linked task that no longer exists", () => {
  test("aborts with not_found (exit 3) before writing anything", async () => {
    const doc = storyDoc("X", ["lore-99"], "todo");
    writeDoc("stories/x.md", doc);
    const adapter = fakeAdapter([]); // lore-99 resolves to null

    const err = await expectSyncError([], adapter);
    expect(err.type).toBe("not_found");
    expect(err.message).toContain("lore-99");
    expect(readDoc("stories/x.md")).toBe(doc); // untouched
    expect(docExists("index.md")).toBe(false); // no index/log write either
  });
});

describe("lore sync — the up-front symlink sweep, not ensureDir's reactive guard, catches a NON-FIRST target (LORE-266, LORE-93 AC#5)", () => {
  // POSIX-only, matching this codebase's existing symlink tests' own skip guard (e.g. rename.test.ts).
  test.skipIf(process.platform === "win32")(
    "a symlinked docs/index.md (a later target than the concept rewrite) refuses BEFORE the concept's legitimate status rewrite is ever written",
    async () => {
      // `writes` (commands/sync.ts) is filled in two phases: the per-concept status/task-block
      // rewrites first, THEN regenerateIndexAndLog appends any stale index.md/log.md hubs
      // afterward — so a real, linked concept always lands in `writes` BEFORE the root index.md
      // does. Symlinking docs/index.md therefore plants the bad target SECOND, mirroring the
      // CLAUDE.md-is-second setup in agents.test.ts (LORE-266): ensureDir's own per-call guard only
      // inspects each target's PARENT directory as the write loop reaches it — for docs/index.md
      // that parent is plain "docs" (not itself a symlink), so the reactive guard alone would let
      // the earlier concept write land first. Only the up-front `assertNoSymlinkInAnyPath` sweep,
      // run before the write loop starts, can refuse before that first, legitimate write happens.
      // The symlink target need not exist: walkMarkdown skips (warns on, never follows) a symlinked
      // entry outright, so root index.md is simply absent from `readIndexBytes`, and regeneration
      // unconditionally re-adds it to `writes` since generated bytes always differ from "absent".
      const doc = storyDoc("Aaa", ["lore-1"], "todo");
      writeDoc("stories/aaa.md", doc);
      symlinkSync(join(root, "this-target-does-not-exist"), join(root, "docs", "index.md"));
      const adapter = fakeAdapter([makeTask("LORE-1", { status: "Done", title: "Ship it" })]);

      const err = await expectSyncError([], adapter);
      expect(err.type).toBe("conflict");

      // The whole point (distinguishing the up-front sweep from ensureDir's reactive guard): the
      // FIRST target — the concept's own legitimate status rewrite — must never have landed, even
      // though it sorts before docs/index.md in `writes`' insertion order and has nothing wrong
      // with its own path.
      expect(readDoc("stories/aaa.md")).toBe(doc); // untouched — still "todo", not "done"
      // The docs/index.md symlink itself is untouched — neither followed nor replaced.
      expect(lstatSync(join(root, "docs", "index.md")).isSymbolicLink()).toBe(true);
    },
  );
});

describe("lore sync — config is validated before spending any tracker task round-trip", () => {
  test("an invalid selected-tracker status flow surfaces even when a linked task is also missing", async () => {
    // The selected adapter owns its workflow vocabulary. Validate it before resolving a task id
    // that does not exist, so backend-neutral reconciliation keeps its fail-fast boundary.
    writeDoc("stories/x.md", storyDoc("X", ["lore-99"], "todo"));
    const base = fakeAdapter([], { poisonViews: ["lore-99"] });
    const adapter = { ...base, statusFlow: async () => ["To Do", "To Do"] };

    const err = await expectSyncError([], adapter);
    expect(err.type).toBe("validation");
    expect(err.message).toContain("duplicate entry");
  });

  test("a linked task paused to the tracker's pausedStatus reconciles rather than throwing (Quest 0.4.0's Blocked, LCLI-455)", async () => {
    writeDoc("stories/x.md", storyDoc("X", ["lore-1"], "todo"));
    const adapter = {
      ...fakeAdapter([makeTask("LORE-1", { status: "Blocked", title: "Paused work" })]),
      pausedStatus: async () => "Blocked",
    };

    const result = await syncCmd([], adapter);
    expect(result.code).toBe(EXIT_OK);
    const updated = readDoc("stories/x.md");
    expect(updated).toContain("status: in-progress");
    expect(updated).toContain("Blocked");
  });

  test("an ALSO-malformed .opum/context/profile.toml is now reported before a malformed backlog/config.yml (LORE-84 precedence change)", async () => {
    // Was: "a malformed backlog/config.yml is reported before an ALSO-malformed .opum/context/profile.toml
    // (LORE-27 regression)" — config.yml won when both were broken, because profile only loaded
    // (eligibility-gated) AFTER config.yml's own syntax check. LORE-84 makes loadBundle itself
    // validate every concept's frontmatter against the profile, and loadBundle runs unconditionally
    // (before eligibility can even be computed — eligibility is derived FROM the loaded graph), so
    // profile now loads first, unconditionally, ahead of config.yml's syntax check. This is a
    // deliberate, necessary consequence of LORE-84, not a reintroduced LORE-27 regression: profile
    // loading first is now correct regardless of reconciliation eligibility.
    mkdirSync(join(root, "backlog"), { recursive: true });
    writeFileSync(join(root, "backlog", "config.yml"), "statuses: not-a-list\n");
    mkdirSync(join(root, ".opum/context"), { recursive: true });
    writeFileSync(join(root, ".opum/context", "profile.toml"), "not valid toml {{{\n");
    writeDoc("stories/x.md", storyDoc("X", ["lore-1"], "todo"));
    const adapter = fakeAdapter([makeTask("LORE-1")]);

    const err = await expectSyncError([], adapter);
    expect(err.message).toContain("profile.toml");
  });

  test("a SEMANTICALLY-invalid backlog/config.yml is reported AFTER an also-malformed .opum/context/profile.toml (LORE-27 regression, round 4)", async () => {
    // Unlike a config.yml SYNTAX error (the test above; caught by readStatusFlow's own parse, which
    // runs before profile is loaded either way), a semantic-only problem -- a duplicate flow entry,
    // valid YAML -- is caught only by validateReconcileInputs, which this command's ORIGINAL
    // (pre-LORE-27) precedence ran LAST, after profile had already loaded successfully. So when
    // profile is ALSO malformed, profile's error must win here, the mirror image of the test above.
    mkdirSync(join(root, "backlog"), { recursive: true });
    writeFileSync(join(root, "backlog", "config.yml"), "statuses:\n  - Todo\n  - Todo\n  - Done\n");
    mkdirSync(join(root, ".opum/context"), { recursive: true });
    writeFileSync(join(root, ".opum/context", "profile.toml"), "not valid toml {{{\n");
    writeDoc("stories/x.md", storyDoc("X", ["lore-1"], "todo"));
    const adapter = fakeAdapter([makeTask("LORE-1")]);

    const err = await expectSyncError([], adapter);
    expect(err.message).toContain("profile.toml");
  });
});

describe("lore sync — a reserved-stem concept (index/log) is never reconciled, even if it carries tasks:", () => {
  test("a root index.md with a tasks: field is skipped entirely -- untouched, no Backlog calls", async () => {
    // index.md is regenerated wholesale by generateIndexes, keyed by the SAME bundle-relative path
    // sync's own per-concept reconciliation writes to -- treating it as a task-linked concept would
    // have its reconciled write silently discarded by that regeneration. A `tasks:` field here is
    // tolerated by schema validation as an unrecognized extra key (a warning at most), not rejected,
    // so this must be guarded explicitly rather than relying on validation to prevent it.
    writeDoc(
      "index.md",
      "---\ntype: Reference\ntitle: Documentation\ntasks:\n  - lore-1\n---\n# Documentation\n\n<!-- lore:index:begin -->\n<!-- lore:index:end -->\n",
    );
    const poison = fakeAdapter([], { poisonViews: ["lore-1"] }); // throws if sync ever tries to resolve it

    const { code } = await syncCmd([], poison);
    expect(code).toBe(EXIT_OK);
    expect(readDoc("index.md")).toContain("tasks:\n  - lore-1"); // frontmatter untouched
  });
});

describe("lore sync — reserved-stem non-concept files stay silent (LORE-258)", () => {
  // `docs/log.md` and a child `index.md` are lore's own machine-generated hubs, always
  // frontmatter-less — loadBundle used to warn "no frontmatter mapping" for them on every sync
  // run, spurious noise `lore check` never raised for the same bundle. Only the two reserved
  // stems (index/log) go quiet; a genuinely unexpected non-concept file still warns.
  test("emits no advisory for docs/log.md or a child docs/adr/index.md", async () => {
    writeDoc("stories/x.md", storyDoc("X", ["lore-1"], "todo"));
    writeDoc("log.md", "# Generated changelog, no frontmatter\n");
    writeDoc("adr/index.md", "# Generated hub, no frontmatter\n");
    const adapter = fakeAdapter([makeTask("LORE-1", { status: "Done", title: "Ship it" })]);
    const stderr = capture();

    const code = await runSync({ root, output: JSON_CTX, args: [], adapter, ...baseOptions(), stderr });
    expect(code).toBe(EXIT_OK);
    expect(stderr.text()).not.toContain("no frontmatter mapping");
  });

  test("still warns about a genuinely unexpected non-concept file (not a reserved stem)", async () => {
    writeDoc("stories/x.md", storyDoc("X", ["lore-1"], "todo"));
    writeDoc("stray.md", "# Unexpected, no frontmatter\n");
    const adapter = fakeAdapter([makeTask("LORE-1", { status: "Done", title: "Ship it" })]);
    const stderr = capture();

    const code = await runSync({ root, output: JSON_CTX, args: [], adapter, ...baseOptions(), stderr });
    expect(code).toBe(EXIT_OK);
    expect(stderr.text()).toContain("skipping stray.md: no frontmatter mapping");
  });
});

// ── A concept with tasks: but no managed-block markers ────────────────────────────

describe("lore sync — a concept with tasks: but no managed block", () => {
  test("is a fail-loud validation error (exit 6), not a guess", async () => {
    writeDoc("stories/x.md", "---\ntype: Story\ntasks:\n  - lore-1\n---\nNo markers here.\n");
    const adapter = fakeAdapter([makeTask("LORE-1")]);

    const err = await expectSyncError([], adapter);
    expect(err.type).toBe("validation");
  });
});

// ── A freshly `lore new`-created Story (LORE-59 regression) ───────────────────────

describe("lore sync — a freshly `lore new`-created Story (LORE-59 regression)", () => {
  test("the built-in Story template already carries the managed block, so first sync succeeds", async () => {
    // Build the body from the REAL built-in Story template -- not the storyDoc() helper above,
    // which hardcodes the markers and would not catch a template regression -- then hand-add
    // `tasks:` frontmatter the way `lore link` would, mirroring exactly what a fresh
    // `lore new Arc "X"; lore link arcs/x LORE-1` leaves on disk.
    const body = renderTemplate(builtinTemplateFor("Arc"), {
      type: "Arc",
      title: "X",
      timestamp: "2026-06-25T12:00:00Z",
      summary: "A new arc.",
    }).text;
    writeDoc("stories/x.md", `---\ntype: Arc\ntitle: X\ntasks:\n  - lore-1\n---\n${body}`);
    const adapter = fakeAdapter([makeTask("LORE-1")]);

    const { code } = await syncCmd([], adapter);
    expect(code).toBe(EXIT_OK);
    const after = readDoc("stories/x.md");
    expect(after).toContain("<!-- lore:tasks:begin -->");
    expect(after).toContain("Title for LORE-1"); // the row actually rendered, not just empty markers
  });
});

// ── --dry-run ──────────────────────────────────────────────────────────────────

describe("lore sync — --dry-run", () => {
  test("reports what would change but writes nothing, and never touches backlog/", async () => {
    const doc = storyDoc("X", ["lore-1"], "todo");
    writeDoc("stories/x.md", doc);
    const adapter = fakeAdapter([makeTask("LORE-1", { status: "Done" })]);
    const gitSpawn = dirtyGitSpawn(" M backlog/tasks/lore-1 - x.md");

    const { report } = await syncCmd(["--dry-run"], adapter, { gitSpawn });
    expect(report.dryRun).toBe(true);
    expect(report.filesChanged).toBeGreaterThan(0);
    expect(report.backlogCommit).toEqual({ committed: false, files: [] });
    expect(gitSpawn.calls).toHaveLength(0); // git is never even queried under --dry-run
    expect(readDoc("stories/x.md")).toBe(doc); // untouched
    expect(docExists("index.md")).toBe(false);
  });
});

// ── --no-index ─────────────────────────────────────────────────────────────────

describe("lore sync — --no-index", () => {
  test("skips both index.md and log.md regeneration", async () => {
    writeDoc("stories/x.md", storyDoc("X", ["lore-1"], "todo"));
    const adapter = fakeAdapter([makeTask("LORE-1", { status: "Done" })]);

    const { report } = await syncCmd(["--no-index"], adapter);
    expect(report.files.map((f) => f.path)).toContain("docs/stories/x.md");
    expect(report.files.map((f) => f.path)).not.toContain("docs/index.md");
    expect(report.files.map((f) => f.path)).not.toContain("docs/log.md");
    expect(docExists("index.md")).toBe(false);
    expect(docExists("log.md")).toBe(false);
  });
});

// ── Orphaned index detection (LORE-150) ────────────────────────────────────────────

describe("lore sync — orphaned index detection (LORE-150)", () => {
  test("AC#1/#2: an on-disk index.md for a directory with no concepts is reported, not silently left untouched", async () => {
    writeDoc("stories/x.md", "---\ntype: Story\ntitle: X\n---\nBody.\n"); // no tasks: — no Backlog dependency
    const stale = "# gone\n\n<!-- lore:index:begin -->\n- [gone](gone.md)\n<!-- lore:index:end -->\n";
    writeDoc("gone/index.md", stale); // "gone/" holds no concept in the graph at all

    const { report } = await syncCmd([], fakeAdapter([]));

    expect(report.orphanedIndexes).toEqual(["docs/gone/index.md"]);
    // Reported, not written: absent from `files`/`filesChanged`, and byte-identical on disk.
    expect(report.files.map((f) => f.path)).not.toContain("docs/gone/index.md");
    expect(readDoc("gone/index.md")).toBe(stale);
  });

  test("AC#3: a directory that still holds a live concept regenerates exactly as before, unaffected by an orphan elsewhere", async () => {
    writeDoc("stories/x.md", "---\ntype: Story\ntitle: X\n---\nBody.\n");
    writeDoc("gone/index.md", "# gone\n\n<!-- lore:index:begin -->\n<!-- lore:index:end -->\n");

    const { report } = await syncCmd([], fakeAdapter([]));

    expect(report.files.map((f) => f.path)).toContain("docs/index.md");
    expect(readDoc("index.md")).toContain("[stories](stories/index.md)");
    expect(report.files.map((f) => f.path)).toContain("docs/stories/index.md");
    expect(readDoc("stories/index.md")).toContain("[X](x.md)");
  });

  test("the plain-text report renders the orphan distinctly from an updated file", async () => {
    writeDoc("gone/index.md", "# gone\n\n<!-- lore:index:begin -->\n<!-- lore:index:end -->\n");
    const stdout = capture();
    const code = await runSync({
      root,
      output: { mode: "plain", color: false },
      args: [],
      adapter: fakeAdapter([]),
      ...baseOptions(),
      stdout,
    });
    expect(code).toBe(EXIT_OK);
    const text = stdout.text();
    expect(text).toContain("orphaned index docs/gone/index.md");
    expect(text).not.toContain("updated docs/gone/index.md");
  });

  test("an orphan already reported stays reported on a second run (it is never auto-deleted)", async () => {
    const stale = "# gone\n\n<!-- lore:index:begin -->\n<!-- lore:index:end -->\n";
    writeDoc("gone/index.md", stale);
    const adapter = fakeAdapter([]);

    const first = await syncCmd([], adapter);
    expect(first.report.orphanedIndexes).toEqual(["docs/gone/index.md"]);

    const second = await syncCmd([], adapter, { gitSpawn: cleanGitSpawn() });
    expect(second.report.orphanedIndexes).toEqual(["docs/gone/index.md"]);
    expect(second.report.files).toEqual([]); // still not written — a report-only signal
    expect(readDoc("gone/index.md")).toBe(stale);
  });

  test("--no-index skips orphan detection along with index/log regeneration", async () => {
    writeDoc("stories/x.md", "---\ntype: Story\ntitle: X\n---\nBody.\n");
    writeDoc("gone/index.md", "# gone\n\n<!-- lore:index:begin -->\n<!-- lore:index:end -->\n");

    const { report } = await syncCmd(["--no-index"], fakeAdapter([]));
    expect(report.orphanedIndexes).toEqual([]);
  });

  test("a clean bundle with no stale index files reports no orphans", async () => {
    writeDoc("stories/x.md", "---\ntype: Story\ntitle: X\n---\nBody.\n");
    const { report } = await syncCmd([], fakeAdapter([]));
    expect(report.orphanedIndexes).toEqual([]);
  });
});

// ── [reconcile.overrides] wiring ──────────────────────────────────────────────────

describe("lore sync — [reconcile.overrides] (LORE-26, ADR-0009 §3)", () => {
  test("a status outside the default flow reconciles via a configured override instead of failing loud", async () => {
    mkdirSync(join(root, ".opum/context"), { recursive: true });
    writeFileSync(join(root, ".opum/context", "config.toml"), '[reconcile.overrides]\nCancelled = "done"\n');
    writeDoc("stories/x.md", storyDoc("X", ["lore-1"], "todo"));
    const adapter = fakeAdapter([makeTask("LORE-1", { status: "Cancelled" })]);

    const { code } = await syncCmd([], adapter);
    expect(code).toBe(EXIT_OK);
    expect(readDoc("stories/x.md")).toContain("status: done");
  });

  test("without the override, the same unrecognized status is a fail-loud validation error", async () => {
    writeDoc("stories/x.md", storyDoc("X", ["lore-1"], "todo"));
    const adapter = fakeAdapter([makeTask("LORE-1", { status: "Cancelled" })]);

    const err = await expectSyncError([], adapter);
    expect(err.type).toBe("validation");
  });
});

// ── LORE-119: a concurrent on-disk edit survives a status-changing write ─────────

describe("lore sync — LORE-119: a concurrent on-disk edit survives a status-changing write", () => {
  test("a doc edited on disk during the Backlog round-trip keeps that edit after its status is reconciled", async () => {
    const path = "stories/x.md";
    writeDoc(path, storyDoc("X", ["lore-1"], "todo"));

    // gatherReconciliation resolves every linked task id via adapter.viewTask AFTER the bundle has
    // already been loaded (and the pre-round-trip `concept` snapshot captured) — the exact async gap
    // LORE-119 describes. This adapter simulates a concurrent edit (e.g. a human's direct edit, or
    // another `lore` invocation) landing on `path` during that gap, on the first `viewTask` call.
    const inner = fakeAdapter([makeTask("LORE-1", { status: "Done" })]);
    let mutated = false;
    const adapter: BacklogAdapter = {
      ...inner,
      async viewTask(id: string) {
        if (!mutated) {
          mutated = true;
          const abs = join(root, "docs", path);
          const onDisk = readFileSync(abs, "utf8");
          writeFileSync(abs, onDisk.replace("# X\n", "# X\n\nA concurrently-added paragraph.\n"));
        }
        return inner.viewTask(id);
      },
    };

    const { code } = await syncCmd([], adapter, { gitSpawn: cleanGitSpawn() });
    expect(code).toBe(EXIT_OK);

    const final = readDoc(path);
    expect(final).toContain("status: done"); // the status change itself still landed
    expect(final).toContain("A concurrently-added paragraph."); // the concurrent edit was NOT discarded
  });
});

// ── OCTX-1013: a page changed while sync is computing is refused ─────────────────

describe("lore sync — a page changed while sync is computing is refused (OCTX-1013)", () => {
  test("an edit between computation and write exits conflict, keeps the edit, and a second sync adds the generated parts", async () => {
    const path = "stories/x.md";
    writeDoc(path, storyDoc("X", ["lore-1"], "todo"));
    const adapter = fakeAdapter([makeTask("LORE-1", { status: "Done" })]);
    const edited = `${storyDoc("X", ["lore-1"], "todo")}\nA hand edit made during the run.\n`;
    let editedOnce = false;
    const err = await expectSyncError([], adapter, {
      resolveHead: () => {
        if (!editedOnce) {
          editedOnce = true;
          writeDoc(path, edited);
        }
        return FIXED_SHA;
      },
    });
    expect(err.type).toBe("conflict");
    expect(err.message).toContain("docs/stories/x.md");
    expect(err.message).toMatch(/run sync again/i);
    expect(readDoc(path)).toBe(edited);
    expect(docExists("index.md")).toBe(false);
    expect(docExists("log.md")).toBe(false);

    const { code } = await syncCmd([], adapter);
    expect(code).toBe(EXIT_OK);
    const final = readDoc(path);
    expect(final).toContain("A hand edit made during the run.");
    expect(final).toContain("status: done");
    expect(final).toContain("Title for LORE-1");
  });

  test("raw bytes that changed while decoded text stayed the same are seen as changed", async () => {
    const path = "stories/x.md";
    const base = Buffer.from(storyDoc("X", ["lore-1"], "todo"), "utf8");
    // The original is valid UTF-8 (the encoded replacement character); the edit is the same text
    // decoded from a different raw byte, so only a raw-byte comparison sees the change.
    const originalBytes = Buffer.concat([base, Buffer.from("\uFFFD\n", "utf8")]);
    const editedBytes = Buffer.concat([base, Buffer.from([0xff, 0x0a])]);
    expect(originalBytes.toString("utf8")).toBe(editedBytes.toString("utf8"));
    mkdirSync(join(root, "docs", "stories"), { recursive: true });
    writeFileSync(join(root, "docs", path), originalBytes);
    const adapter = fakeAdapter([makeTask("LORE-1", { status: "Done" })]);
    let editedOnce = false;
    const err = await expectSyncError([], adapter, {
      resolveHead: () => {
        if (!editedOnce) {
          editedOnce = true;
          writeFileSync(join(root, "docs", path), editedBytes);
        }
        return FIXED_SHA;
      },
    });
    expect(err.type).toBe("conflict");
    expect(err.message).toContain("docs/stories/x.md");
    expect(readFileSync(join(root, "docs", path))).toEqual(editedBytes);
    expect(docExists("index.md")).toBe(false);
  });

  test("a planned page deleted meanwhile is treated as changed", async () => {
    const path = "stories/x.md";
    writeDoc(path, storyDoc("X", ["lore-1"], "todo"));
    const adapter = fakeAdapter([makeTask("LORE-1", { status: "Done" })]);
    let removed = false;
    const err = await expectSyncError([], adapter, {
      resolveHead: () => {
        if (!removed) {
          removed = true;
          rmSync(join(root, "docs", path));
        }
        return FIXED_SHA;
      },
    });
    expect(err.type).toBe("conflict");
    expect(err.message).toContain("docs/stories/x.md");
    expect(docExists(path)).toBe(false);
    expect(docExists("index.md")).toBe(false);
  });

  test("a planned page created meanwhile is treated as changed", async () => {
    const path = "stories/x.md";
    const originalDoc = storyDoc("X", ["lore-1"], "todo");
    writeDoc(path, originalDoc);
    const adapter = fakeAdapter([makeTask("LORE-1", { status: "Done" })]);
    const humanIndex = "# Hand-written index\n";
    let created = false;
    const err = await expectSyncError([], adapter, {
      resolveHead: () => {
        if (!created) {
          created = true;
          writeDoc("index.md", humanIndex);
        }
        return FIXED_SHA;
      },
    });
    expect(err.type).toBe("conflict");
    expect(err.message).toContain("docs/index.md");
    expect(readDoc("index.md")).toBe(humanIndex);
    expect(readDoc(path)).toBe(originalDoc);
  });

  test("replaying a stored plan does not write a page that changed after the plan was computed", async () => {
    const path = "stories/x.md";
    writeDoc(path, "original\n");
    const plan: SyncWritePlan = {
      writes: [
        {
          path,
          after: "planned\n",
          beforeDigest: crypto.createHash("sha256").update(Buffer.from("original\n", "utf8")).digest("hex"),
        },
      ],
    };
    const timer = setTimeout(() => writeDoc(path, "hand edit\n"), 0);
    const applied = await applySyncWritePlan(root, plan);
    clearTimeout(timer);
    expect(applied).toBe(false);
    expect(readDoc(path)).toBe("hand edit\n");
  });

  test("an index page edited between a text read and a byte read is treated as changed, not overwritten", async () => {
    writeDoc("stories/a.md", "---\ntype: Story\ntitle: A\nsummary: A story.\n---\n\n# A\n");
    const indexRel = "stories/index.md";
    const indexPath = join(root, "docs", indexRel);
    writeDoc(indexRel, "# Hand-written index\n");
    const edited = "# Edited while sync was reading\n";
    const realReadFileSync = fs.readFileSync.bind(fs);
    let triggered = false;
    // biome-ignore lint/suspicious/noExplicitAny: forward the overloaded readFileSync call unchanged
    const spy = spyOn(fs, "readFileSync").mockImplementation(((abs: any, options?: any) => {
      if (!triggered && String(abs) === indexPath && new Error().stack?.includes("regenerateIndexAndLog")) {
        triggered = true;
        // The first read sees the old text; the edit lands immediately after it, as a concurrent
        // writer would do between a text read and a byte read of the same page.
        const old = (realReadFileSync as any)(abs, options);
        writeFileSync(indexPath, edited);
        return old;
      }
      return (realReadFileSync as any)(abs, options);
    }) as typeof fs.readFileSync);
    try {
      const err = await expectSyncError([], fakeAdapter([]));
      expect(triggered).toBe(true);
      expect(err.type).toBe("conflict");
      expect(err.message).toContain("docs/stories/index.md");
      expect(readDoc(indexRel)).toBe(edited);
    } finally {
      spy.mockRestore();
    }
  });

  test("an edit saved while rollback copies are prepared is refused, stays on disk, and writes no plan", async () => {
    const path = "stories/x.md";
    const original = storyDoc("X", ["lore-1"], "todo");
    const edited = `${original}\nA hand edit saved during preparation.\n`;
    writeDoc(path, original);
    const adapter = fakeAdapter([makeTask("LORE-1", { status: "Done" })]);
    const abs = join(root, "docs", path);
    const realReadFileSync = fs.readFileSync.bind(fs);
    let triggered = false;
    const spy = spyOn(fs, "readFileSync").mockImplementation(((a: any, options?: any) => {
      if (!triggered && String(a) === abs && new Error().stack?.includes("readBytesIfPresent")) {
        triggered = true;
        const old = (realReadFileSync as any)(a, options);
        writeFileSync(abs, edited);
        return old;
      }
      return (realReadFileSync as any)(a, options);
    }) as typeof fs.readFileSync);
    const plans: SyncWritePlan[] = [];
    try {
      const err = await expectSyncError([], adapter, { planSink: (plan) => plans.push(plan) });
      expect(triggered).toBe(true);
      expect(err.type).toBe("conflict");
      expect(err.message).toContain("docs/stories/x.md");
      expect(readDoc(path)).toBe(edited);
      expect(docExists("index.md")).toBe(false);
      expect(plans).toHaveLength(0);
    } finally {
      spy.mockRestore();
    }
  });

  test("an edit saved while the plan is being built is refused, stays on disk, and writes no plan", async () => {
    const path = "stories/x.md";
    const original = storyDoc("X", ["lore-1"], "todo");
    const edited = `${original}\nA hand edit saved while the plan was built.\n`;
    writeDoc(path, original);
    const adapter = fakeAdapter([makeTask("LORE-1", { status: "Done" })]);
    const abs = join(root, "docs", path);
    const realCreateHash = crypto.createHash.bind(crypto);
    let triggered = false;
    const spy = spyOn(crypto, "createHash").mockImplementation(((algorithm: any, options?: any) => {
      if (!triggered && new Error().stack?.includes("digestOf")) {
        triggered = true;
        writeFileSync(abs, edited);
      }
      return (realCreateHash as any)(algorithm, options);
    }) as typeof crypto.createHash);
    const plans: SyncWritePlan[] = [];
    try {
      const err = await expectSyncError([], adapter, { planSink: (plan) => plans.push(plan) });
      expect(triggered).toBe(true);
      expect(err.type).toBe("conflict");
      expect(EXIT_CODES[err.type]).toBe(5);
      expect(err.message).toContain("docs/stories/x.md");
      expect(readDoc(path)).toBe(edited);
      expect(docExists("index.md")).toBe(false);
      expect(plans).toHaveLength(0);
    } finally {
      spy.mockRestore();
    }
  });

  test("replaying a plan refuses an edit saved while its rollback copies are prepared, and the edit stays", async () => {
    const path = "stories/x.md";
    const original = "original\n";
    const edited = "hand edit\n";
    writeDoc(path, original);
    const plan: SyncWritePlan = {
      writes: [
        {
          path,
          after: "planned\n",
          beforeDigest: crypto.createHash("sha256").update(Buffer.from(original, "utf8")).digest("hex"),
        },
      ],
    };
    const abs = join(root, "docs", path);
    const realReadFileSync = fs.readFileSync.bind(fs);
    let triggered = false;
    const spy = spyOn(fs, "readFileSync").mockImplementation(((a: any, options?: any) => {
      if (!triggered && String(a) === abs && new Error().stack?.includes("readBytesIfPresent")) {
        triggered = true;
        const old = (realReadFileSync as any)(a, options);
        writeFileSync(abs, edited);
        return old;
      }
      return (realReadFileSync as any)(a, options);
    }) as typeof fs.readFileSync);
    try {
      const applied = await applySyncWritePlan(root, plan);
      expect(triggered).toBe(true);
      expect(applied).toBe(false);
      expect(readDoc(path)).toBe(edited);
    } finally {
      spy.mockRestore();
    }
  });

  test.skipIf(!CASE_INSENSITIVE_FILESYSTEM)(
    "a folder with Index.md is refused with a git mv line, and after the rename sync keeps the hand-written text",
    async () => {
      const page = "---\ntype: Story\ntitle: Page\n---\nBody.\n";
      const hand = "# Guide\n\nA note kept by hand.\n";
      writeDoc("guide/page.md", page);
      writeDoc("guide/Index.md", hand);
      const adapter = fakeAdapter([]);

      const err = await expectSyncError([], adapter);

      expect(err.type).toBe("conflict");
      expect(err.message).toContain("docs/guide/Index.md stands in the place of index.md");
      expect(`${err.message}\n${err.hint}`).toContain("git mv docs/guide/Index.md docs/guide/index.md");
      expect(err.hint).toContain("sync again");
      expect(readDoc("guide/Index.md")).toBe(hand);
      expect(readDoc("guide/page.md")).toBe(page);
      expect(docExists("index.md")).toBe(false);
      expect(docExists("log.md")).toBe(false);
      expect(readdirSync(join(root, "docs", "guide")).sort()).toEqual(["Index.md", "page.md"]);

      renameSync(join(root, "docs", "guide", "Index.md"), join(root, "docs", "guide", "index.md"));
      const { code } = await syncCmd([], adapter);
      expect(code).toBe(EXIT_OK);
      const final = readDoc("guide/index.md");
      expect(final).toContain("A note kept by hand.");
      expect(final).toContain("page.md");
      expect(readdirSync(join(root, "docs", "guide")).sort()).toEqual(["index.md", "page.md"]);
    },
  );
});

// ── LORE-120: cross-file rollback on a mid-loop write failure ────────────────────

describe("lore sync — LORE-120: no file is left in a mixed state after a mid-loop write failure", () => {
  test("a real IO failure partway through the multi-file write loop rolls back everything already written in this run", async () => {
    if (process.getuid?.() === 0) {
      return; // root bypasses a read-only directory -- this probe can't be set up
    }
    const originalDoc = storyDoc("X", ["lore-1"], "todo");
    writeDoc("stories/x.md", originalDoc);
    const adapter = fakeAdapter([makeTask("LORE-1", { status: "Done" })]);

    // `writes` is populated in a fixed order: every per-concept status/managed-block entry first
    // (only "stories/x.md" here), THEN index.md/log.md (regenerateIndexAndLog runs after). Locking
    // docs/ (the ROOT dir) read-only blocks index.md/log.md, which live directly in it, WITHOUT
    // blocking docs/stories/ (a sibling directory, unaffected by its parent's own mode) -- so the
    // concept write below succeeds first, exactly like a real crash landing after some, but not all,
    // of a multi-file sync's writes.
    const docsAbs = join(root, "docs");
    chmodSync(docsAbs, 0o555);
    let blocked = true;
    try {
      writeFileSync(join(docsAbs, "probe.md"), "x");
      blocked = false;
      rmSync(join(docsAbs, "probe.md"), { force: true });
    } catch {
      // expected: docs/ is read-only, so creating a file directly in it fails.
    }
    if (!blocked) {
      chmodSync(docsAbs, 0o755);
      return; // environment ignores the mode (e.g. permissive FS) -- skip, can't force the failure
    }

    try {
      const err = await expectSyncError([], adapter, { gitSpawn: cleanGitSpawn() });
      expect(["denied", "conflict"]).toContain(err.type); // the real EACCES, mapped by ioError
    } finally {
      chmodSync(docsAbs, 0o755); // restore so afterEach's rmSync can clean up
    }

    // The concept write landed first (a different, still-writable directory), then rolled back to
    // its ORIGINAL bytes when the index.md/log.md write that came later in the same run threw --
    // never left holding the new "status: done" bytes with no corresponding index/log update.
    expect(readDoc("stories/x.md")).toBe(originalDoc);
    // Neither of the root-level files this run would have created ever survives -- either never
    // attempted (the loop stopped at the first failure) or written-then-rolled-back.
    expect(docExists("index.md")).toBe(false);
    expect(docExists("log.md")).toBe(false);
  });
});

// ── [paths…] scoping ─────────────────────────────────────────────────────────────

describe("lore sync — [paths…] scoping", () => {
  test("scopes reconciliation to only the given concept, leaving the other linked concept untouched", async () => {
    writeDoc("stories/a.md", storyDoc("A", ["lore-1"], "todo"));
    writeDoc("stories/b.md", storyDoc("B", ["lore-2"], "todo"));
    const adapter = fakeAdapter([makeTask("LORE-1", { status: "Done" }), makeTask("LORE-2", { status: "Done" })]);

    const { report } = await syncCmd(["stories/a"], adapter, { gitSpawn: cleanGitSpawn() });
    expect(report.files.map((f) => f.path)).toContain("docs/stories/a.md");
    expect(report.files.map((f) => f.path)).not.toContain("docs/stories/b.md");
    expect(readDoc("stories/a.md")).toContain("status: done");
    expect(readDoc("stories/b.md")).toContain("status: todo"); // untouched
  });

  test("regression: a trailing slash on a directory scope still matches (not silently empty)", async () => {
    // idFromPath() preserves a trailing slash verbatim, so the naive prefix match
    // (`id === prefix || id.startsWith(prefix + "/")`) would otherwise never match anything for
    // "stories/" -- silently scoping to zero concepts (0 files changed, exit 0) instead of matching
    // every concept under stories/, exactly the natural shell-tab-completed form of the argument.
    writeDoc("stories/a.md", storyDoc("A", ["lore-1"], "todo"));
    const adapter = fakeAdapter([makeTask("LORE-1", { status: "Done" })]);

    const { report } = await syncCmd(["stories/"], adapter, { gitSpawn: cleanGitSpawn() });
    expect(report.files.map((f) => f.path)).toContain("docs/stories/a.md");
    expect(readDoc("stories/a.md")).toContain("status: done");
  });

  test("regression: a path/id matching no concept is a fail-loud not_found, not a silent no-op", async () => {
    writeDoc("stories/a.md", storyDoc("A", ["lore-1"], "todo"));
    const adapter = fakeAdapter([makeTask("LORE-1", { status: "Done" })]);

    const err = await expectSyncError(["stories/typo-does-not-exist"], adapter);
    expect(err.type).toBe("not_found");
    expect(err.message).toContain("stories/typo-does-not-exist");
    // LORE-259: hints at a command that actually lists concept ids — `opum-context check` prints only a
    // pass/fail summary count, never an id listing.
    expect(err.hint).toContain("opum-context query");
    expect(err.hint).not.toContain("opum-context check");
  });
});

// ── Real git integration + CLI router wiring ──────────────────────────────────────

describe("lore sync — real git integration + router", () => {
  function git(args: string[]): void {
    gitRun(root, args);
  }

  test("regenerates log.md from real history and commits a real dirty backlog/ file", async () => {
    git(["init", "-q"]);
    git(["config", "user.name", "lore test"]);
    git(["config", "user.email", "lore-test@example.com"]);
    writeDoc("stories/x.md", storyDoc("X", ["lore-1"], "todo"));
    git(["add", "."]);
    git(["commit", "-q", "-m", "add story"]);

    mkdirSync(join(root, "backlog", "tasks"), { recursive: true });
    // The marker, not just the directory: since LCLI-358.5 a bare `backlog/` is not a Backlog
    // project, so without this the run resolves to quest and commits nothing.
    writeFileSync(join(root, "backlog", "config.yml"), "statuses:\n  - To Do\n");
    writeFileSync(join(root, "backlog", "tasks", "lore-1 - x.md"), "a real task file\n");

    const adapter = fakeAdapter([makeTask("LORE-1", { status: "Done" })]);
    const code = await runSync({
      root,
      output: JSON_CTX,
      args: [],
      adapter,
      gitAdapter: realGitAdapter(root),
      resolveHead: resolveHeadSha,
      gitSpawn: bunGitSpawn(root),
      stdout: capture(),
      stderr: capture(),
    });
    expect(code).toBe(EXIT_OK);
    expect(readDoc("log.md")).toContain("add story");

    const status = Bun.spawnSync(["git", "status", "--porcelain"], { cwd: root, stdout: "pipe" }).stdout.toString(
      "utf8",
    );
    // `sync` commits ONLY backlog/ (lore is its sole committer there) — its own docs/ writes are
    // left staged-or-not per the user's own workflow, so they still show up as changes here.
    expect(status).toContain("stories/x.md");
    expect(status).toContain("index.md");
    expect(status).toContain("log.md");
    expect(status).not.toContain("backlog"); // the backlog/ file specifically was committed
  });

  test("router integration: `lore sync --json` dispatches through the real CLI", async () => {
    git(["init", "-q"]);
    git(["config", "user.name", "lore test"]);
    git(["config", "user.email", "lore-test@example.com"]);
    writeDoc("stories/x.md", storyDoc("X", [], "todo")); // no tasks: — no Backlog dependency at all
    const stdout = capture();
    const code = await run(["bun", "lore", "sync", "--json"], { cwd: root, stdout, stderr: capture() });
    expect(code).toBe(EXIT_OK);
    const envelope = JSON.parse(stdout.text()) as { kind: string; data: SyncReport };
    expect(envelope.kind).toBe("sync.result");
  });

  /**
   * LCLI-713, DEC-180 (4): `docs/log.md` unions on merge, and `lore sync` then keeps the result
   * de-duplicated and canonically ordered.
   *
   * The two appends below are deliberately ordered so a merge that preserved file order would be
   * OUT of canonical order (branch A's entry is the later instant, branch B's the earlier) — only a
   * real sort after the merge can put them right — and the shared `base entry` line, present on both
   * sides, must still appear exactly once (the union must not duplicate it).
   */
  describe("LCLI-713 — docs/log.md unions on merge, then re-syncs deduped + ordered", () => {
    const BASE_LOG = "# Change log\n\n## docs\n\n- 2026-01-01T00:00:00Z base000 base entry\n";
    const A_ENTRY = "- 2026-01-02T00:00:00Z aaaaaaa add a\n";
    const B_ENTRY = "- 2026-01-01T12:00:00Z bbbbbbb add b\n";

    function trunkBranch(): string {
      return Bun.spawnSync(["git", "rev-parse", "--abbrev-ref", "HEAD"], { cwd: root, stdout: "pipe" })
        .stdout.toString("utf8")
        .trim();
    }

    /** Commit a divergent `docs/log.md` append on a fresh branch off `trunk`, then return to it. */
    function appendOnBranch(trunk: string, name: string, entry: string): void {
      git(["checkout", "-q", trunk]);
      git(["checkout", "-q", "-b", name]);
      writeDoc("log.md", BASE_LOG + entry);
      git(["add", "."]);
      git(["commit", "-q", "-m", name]);
    }

    async function syncReal(): Promise<number> {
      return runSync({
        root,
        output: JSON_CTX,
        args: [],
        adapter: fakeAdapter([]),
        gitAdapter: realGitAdapter(root),
        resolveHead: resolveHeadSha,
        gitSpawn: bunGitSpawn(root),
        stdout: capture(),
        stderr: capture(),
      });
    }

    test("AC2 + AC4 (clean arm): the union merge is clean and the following sync dedupes, orders, and is idempotent", async () => {
      git(["init", "-q"]);
      git(["config", "user.name", "lore test"]);
      git(["config", "user.email", "lore-test@example.com"]);
      // A base doc so the bundle loads, a committed log.md the branches will diverge on, and the
      // union attribute (as `lore init` writes it).
      writeDoc("stories/x.md", storyDoc("X", [], "todo"));
      writeDoc("log.md", BASE_LOG);
      writeFileSync(join(root, ".gitattributes"), "docs/log.md merge=union\n");
      git(["add", "."]);
      git(["commit", "-q", "-m", "base"]);
      const trunk = trunkBranch();

      appendOnBranch(trunk, "feat-a", A_ENTRY);
      appendOnBranch(trunk, "feat-b", B_ENTRY);
      git(["checkout", "-q", "feat-a"]);
      // CLEAN: the union attribute is present, so both appends survive the merge — no conflict.
      git(["merge", "--no-edit", "feat-b"]);

      const code = await syncReal();
      expect(code).toBe(EXIT_OK);
      const log = readDoc("log.md");
      expect(countOccurrences(log, "add a")).toBe(1);
      expect(countOccurrences(log, "add b")).toBe(1);
      expect(countOccurrences(log, "base entry")).toBe(1); // present on both sides; union must not duplicate it
      // Canonical order by instant, NOT file order: base (00:00) < add b (12:00) < add a (next day).
      expect(log.indexOf("base entry")).toBeLessThan(log.indexOf("add b"));
      expect(log.indexOf("add b")).toBeLessThan(log.indexOf("add a"));

      // AC2 idempotency: a second sync over the same history rewrites nothing.
      await syncReal();
      expect(readDoc("log.md")).toBe(log);
    });

    test("AC4 (mutation arm): without the attribute the SAME merge conflicts (predicted: conflict)", async () => {
      git(["init", "-q"]);
      git(["config", "user.name", "lore test"]);
      git(["config", "user.email", "lore-test@example.com"]);
      writeDoc("log.md", BASE_LOG); // NO .gitattributes with the union line
      git(["add", "."]);
      git(["commit", "-q", "-m", "base"]);
      const trunk = trunkBranch();

      appendOnBranch(trunk, "feat-a", A_ENTRY);
      appendOnBranch(trunk, "feat-b", B_ENTRY);
      git(["checkout", "-q", "feat-a"]);

      // `gitRun` throws on non-zero, so spawn the merge directly to inspect the failure rather than
      // the exception. Predicted: exit != 0 with conflict markers. Observed: exactly that.
      const merge = Bun.spawnSync(["git", "merge", "--no-edit", "feat-b"], {
        cwd: root,
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(merge.exitCode).not.toBe(0);
      expect(readDoc("log.md")).toContain("<<<<<<<");
      // The attribute really is absent in this repository (the mutation is the input, not the code).
      const attr = Bun.spawnSync(["git", "check-attr", "merge", "docs/log.md"], {
        cwd: root,
        stdout: "pipe",
      }).stdout.toString("utf8");
      expect(attr).toContain("unspecified");
    });
  });
});

/**
 * LCLI-713, DEC-180 (4): the merge identity is `(timestamp, hash)`, never timestamp alone — so two
 * genuinely different entries that share one timestamp both survive a regeneration, and a committed
 * entry that a DIFFERENT commit happens to share a timestamp with is not swallowed as a duplicate.
 * The recorded mutation arm (keying on timestamp alone) drops the second entry; this is the positive
 * control that would go red.
 */
describe("lore sync — LCLI-713: a distinct entry sharing a timestamp is never dropped", () => {
  test("a committed entry sharing a timestamp with a derived one (different hash) survives", () => {
    const ts = "2026-03-01T00:00:00Z";
    const commits: GitCommit[] = [{ hash: "aaaaaaa", timestamp: ts, subject: "derived-one", files: ["docs/a.md"] }];
    const existing = `# Change log\n\n## docs\n\n- ${ts} aaaaaaa derived-one\n- ${ts} bbbbbbb carried-two\n`;
    const out = generateLog(commits, { existing });
    // The derived commit renders once; the committed entry with the SAME timestamp but a different
    // hash is carried forward rather than deduped away.
    expect(countOccurrences(out, "derived-one")).toBe(1);
    expect(countOccurrences(out, "carried-two")).toBe(1);
    // Two distinct commits, two entry lines — nothing collapsed.
    expect(out.split("\n").filter((line) => line.startsWith("- ")).length).toBe(2);
  });
});

describe("OCTX-1013: a page that isn't valid UTF-8 text is never rewritten by sync", () => {
  test("sync refuses it with validation before writing, leaves the bytes and the task alone, and says how to recover", async () => {
    const path = "stories/x.md";
    const base = Buffer.from(storyDoc("X", ["lore-1"], "todo"), "utf8");
    const original = Buffer.concat([base, Buffer.from([0xff, 0x0a])]);
    mkdirSync(join(root, "docs", "stories"), { recursive: true });
    writeFileSync(join(root, "docs", path), original);
    const adapter = fakeAdapter([makeTask("LORE-1", { status: "Done", title: "Ship it" })]);

    const err = await expectSyncError([], adapter);

    expect(err.type).toBe("validation");
    expect(err.message).toContain("docs/stories/x.md");
    expect(err.message).toContain("isn't UTF-8 text");
    expect(err.message).toContain("nothing was written");
    expect(err.hint).toContain("UTF-8");
    expect(err.hint).toContain("run sync again");
    expect(readFileSync(join(root, "docs", path))).toEqual(original);
    expect(docExists("index.md")).toBe(false);
    expect(docExists("log.md")).toBe(false);
    expect(adapter.calls).toHaveLength(0);
  });
});
