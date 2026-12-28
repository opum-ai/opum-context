/**
 * link-quest-race.test.ts — LCLI-614 against a REAL tracker binary (Opum Tasks, or `quest`).
 *
 * opum-cli-e2e's "same-value competing removal" row (suites/40-cross-product.mjs, TASK-90) races
 * `lore unlink` against a concurrent `quest task edit --remove-label doc:<id>` on the same record.
 * The scheduler decides who wins there; this test removes the scheduler and pins the losing
 * interleaving deterministically: the real Quest adapter reads the task (and its revision), then —
 * between that read and lore's guarded edit — the competing writer's exact command runs against
 * the same workspace. Quest 0.10.0 then answers lore's stale `--if-revision` with exit-6
 * `validation` ("no entry matches") rather than exit-5 `conflict`, which is the defect lore must
 * absorb: the unlink has to end `already-absent`, exit 0.
 *
 * The tracker is the `opum-tasks` on PATH, or `quest` when there is none, and only at the version in
 * this package.json: otherwise the tests are skipped and their name says what was found.
 * OPUM_CONTEXT_TEST_TASKS_BIN, an absolute path, names the program instead; then a missing file or a
 * wrong version is a FAILURE (the release check against the packed candidate). CI's
 * `lint · typecheck · test` job installs no tracker, so there it is skipped; the stub-adapter tests
 * in link.test.ts are the gate.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import pkg from "../package.json" with { type: "json" };
import type { BacklogAdapter, EditTaskPatch } from "../src/adapters/backlog";
import { createQuestAdapter } from "../src/adapters/quest";
import { type LinkOptions, runLink, runUnlink, type UnlinkReport } from "../src/commands/link";
import { EXIT_OK, LoreError } from "../src/errors";
import { capture, cleanGitSpawn } from "./helpers";

/** The tracker to run against, and why not when it cannot be used. */
function findTracker(): { binary: string; required: boolean; problem: string | null } {
  // Set at all, even to nothing, means "use exactly this": a broken release script must not skip.
  const named = process.env.OPUM_CONTEXT_TEST_TASKS_BIN;
  const required = named !== undefined;
  const binary = named ?? Bun.which("opum-tasks") ?? Bun.which("quest") ?? "";
  const refuse = (problem: string) => ({ binary, required, problem });
  const needed = `needs version ${pkg.version}`;
  if (required && binary === "") return refuse(`OPUM_CONTEXT_TEST_TASKS_BIN is set but empty, ${needed}`);
  if (binary === "") return refuse(`no opum-tasks or quest on PATH, ${needed}`);
  if (required && !isAbsolute(binary)) return refuse(`OPUM_CONTEXT_TEST_TASKS_BIN is not an absolute path: ${binary}`);
  let found: string;
  try {
    const answer = Bun.spawnSync([binary, "--version"], { stdout: "pipe", stderr: "pipe" });
    found = answer.exitCode === 0 ? answer.stdout.toString().trim() : `unknown (exit ${answer.exitCode})`;
  } catch (error) {
    return refuse(`cannot run ${binary} (${error instanceof Error ? error.message : String(error)}), ${needed}`);
  }
  return found === pkg.version
    ? { binary, required, problem: null }
    : refuse(`found ${binary} version ${found}, ${needed}`);
}

const tracker = findTracker();
const skipped = tracker.problem !== null && !tracker.required;
const title = `lore unlink vs a same-value competing removal, real tracker (LCLI-614)${skipped ? ` [skipped: ${tracker.problem}]` : ""}`;
const HUMAN = ["--actor", "lcli-614-test", "--actor-kind", "human"] as const;

let root: string;

beforeEach(() => {
  if (tracker.problem !== null && tracker.required) throw new Error(tracker.problem);
  root = mkdtempSync(join(tmpdir(), "lore-quest-race-"));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function run(cmd: readonly string[]): { exitCode: number; stdout: string; stderr: string } {
  const result = Bun.spawnSync([...cmd], { cwd: root, stdout: "pipe", stderr: "pipe" });
  return { exitCode: result.exitCode, stdout: result.stdout.toString(), stderr: result.stderr.toString() };
}

function quest(args: readonly string[]): { exitCode: number; stdout: string; stderr: string } {
  return run([tracker.binary, ...args]);
}

// The reason is printed too: a skipped test's name is not shown by every reporter.
if (skipped) console.warn(`link-quest-race skipped: ${tracker.problem}`);

describe(title, () => {
  test.skipIf(skipped)(
    "the edit that loses the race is retried and the unlink ends already-absent, exit 0",
    async () => {
      expect(run(["git", "init", "-q", "."]).exitCode).toBe(0);
      expect(quest(["init", "--json"]).exitCode).toBe(0);
      const created = quest(["task", "create", "Race target", "--label", "doc:stories/x", ...HUMAN, "--json"]);
      expect(created.exitCode).toBe(0);
      const taskId = (JSON.parse(created.stdout) as { data: { id: string } }).data.id;

      mkdirSync(join(root, "docs", "stories"), { recursive: true });
      writeFileSync(join(root, "docs", "stories", "x.md"), `---\ntype: Story\ntasks:\n  - ${taskId}\n---\nBody.\n`);

      const real = createQuestAdapter(root, { binary: tracker.binary, actor: { id: "lcli-614-test", kind: "human" } });
      const editErrors: unknown[] = [];
      const sentPatches: EditTaskPatch[] = [];
      let competitorExit: number | undefined;
      const adapter: BacklogAdapter = {
        ...real,
        async editTask(id: string, patch: EditTaskPatch): Promise<void> {
          sentPatches.push(patch);
          if (competitorExit === undefined) {
            // The competing writer lands between lore's read and its write -- the harness's exact
            // competitor command, against the same record and the same label.
            competitorExit = quest([
              "task",
              "edit",
              id,
              "--remove-label",
              "doc:stories/x",
              ...HUMAN,
              "--json",
            ]).exitCode;
          }
          try {
            await real.editTask(id, patch);
          } catch (error) {
            editErrors.push(error);
            throw error;
          }
        },
      };

      const stdout = capture();
      const code = await runUnlink({
        root,
        output: { mode: "json", color: false },
        args: ["stories/x", taskId],
        stdout,
        stderr: capture(),
        adapter,
        gitSpawn: cleanGitSpawn(),
        backend: "quest",
      });

      // The race was genuinely lost: the competitor won, and lore's guarded edit was refused. The
      // refusal's type is what Quest reports (0.10.0: `validation`; a fixed Quest: `conflict`) --
      // recorded rather than pinned, so a Quest fix does not turn this into a false red.
      expect(competitorExit).toBe(0);
      expect(sentPatches[0]?.ifRevision).toBeString();
      expect(editErrors).toHaveLength(1);
      expect(editErrors[0]).toBeInstanceOf(LoreError);
      expect(["validation", "conflict"]).toContain((editErrors[0] as LoreError).type);

      expect(code).toBe(EXIT_OK);
      const report = (JSON.parse(stdout.text()) as { data: UnlinkReport }).data;
      expect(report.tasks).toEqual([{ task: taskId, status: "removed", backRef: "already-absent" }]);
      const labels = (JSON.parse(quest(["task", "view", taskId, "--json"]).stdout) as { data: { labels: string[] } })
        .data.labels;
      expect(labels).not.toContain("doc:stories/x");
    },
    30_000,
  );

  test.skipIf(skipped)(
    "the competitor wins BEFORE lore reads (label gone, --doc left): unlink exits 0 with no write",
    async () => {
      // The interleaving that actually failed the harness row: `lore link` writes label + --doc,
      // the competitor removes only the label, and lore's read lands after it -- so the revision
      // lore sends is current and nothing raced. Before LCLI-614, unlink still asked Quest to
      // remove the absent label and Quest failed it loudly (QCLI-297).
      expect(run(["git", "init", "-q", "."]).exitCode).toBe(0);
      expect(quest(["init", "--json"]).exitCode).toBe(0);
      const created = quest(["task", "create", "Race target", ...HUMAN, "--json"]);
      expect(created.exitCode).toBe(0);
      const taskId = (JSON.parse(created.stdout) as { data: { id: string } }).data.id;
      mkdirSync(join(root, "docs", "stories"), { recursive: true });
      writeFileSync(join(root, "docs", "stories", "x.md"), "---\ntype: Story\n---\nBody.\n");

      const adapter = createQuestAdapter(root, {
        binary: tracker.binary,
        actor: { id: "lcli-614-test", kind: "human" },
      });
      const base = (args: string[]): LinkOptions => ({
        root,
        output: { mode: "json", color: false },
        args,
        stdout: capture(),
        stderr: capture(),
        adapter,
        gitSpawn: cleanGitSpawn(),
        backend: "quest",
      });
      const view = () =>
        (
          JSON.parse(quest(["task", "view", taskId, "--json"]).stdout) as {
            data: { labels: string[]; documentation: string[]; revision: string };
          }
        ).data;

      // A real, now-guarded `lore link` against real quest.
      expect(await runLink(base(["stories/x", taskId]))).toBe(EXIT_OK);
      expect(view().labels).toContain("doc:stories/x");
      expect(view().documentation).toContain("docs/stories/x.md");

      expect(quest(["task", "edit", taskId, "--remove-label", "doc:stories/x", ...HUMAN, "--json"]).exitCode).toBe(0);

      const revisionBefore = view().revision;

      const stdout = capture();
      const code = await runUnlink({ ...base(["stories/x", taskId]), stdout });

      expect(code).toBe(EXIT_OK);
      const report = (JSON.parse(stdout.text()) as { data: UnlinkReport }).data;
      // The label is gone and the only doc entry cannot be cleared by --doc, so there is nothing
      // to send: `already-absent`, with no write at all (N1) -- Quest's revision is unmoved.
      expect(report.tasks[0]?.backRef).toBe("already-absent");
      expect(view().labels).not.toContain("doc:stories/x");
      expect(view().revision).toBe(revisionBefore);
    },
    30_000,
  );

  test.skipIf(skipped)(
    "an unrelated write to ANOTHER task does not turn a missing-actor refusal into a retry (SF1: revision does not move under an unrelated write)",
    async () => {
      // The review's reproduction: `lore unlink <gone> T-1 --allow-missing` with no actor, while
      // something edits only T-2. Since Quest 0.12.0 the revision is per-record (QCLI-310, LCLI-645),
      // so T-1's viewed revision does NOT move under a T-2 write; on the 0.10.0/0.11.0 workspace-wide
      // hash it did, and converting on that movement reported "task T-1 changed ..." as drift instead
      // of the LCLI-459 actor-context validation error.
      expect(run(["git", "init", "-q", "."]).exitCode).toBe(0);
      expect(quest(["init", "--json"]).exitCode).toBe(0);
      const t1 = quest(["task", "create", "Target", "--label", "doc:stories/gone", ...HUMAN, "--json"]);
      const t2 = quest(["task", "create", "Bystander", ...HUMAN, "--json"]);
      const t1Id = (JSON.parse(t1.stdout) as { data: { id: string } }).data.id;
      const t2Id = (JSON.parse(t2.stdout) as { data: { id: string } }).data.id;
      mkdirSync(join(root, "docs"), { recursive: true });

      const saved = { ...process.env };
      delete process.env.OPUM_CONTEXT_QUEST_ACTOR;
      delete process.env.OPUM_CONTEXT_QUEST_ACTOR_KIND;
      delete process.env.OPUM_CONTEXT_QUEST_ACCOUNTABLE_HUMAN;
      try {
        const real = createQuestAdapter(root, { binary: tracker.binary }); // no actor anywhere
        const unlink = (adapter: BacklogAdapter) =>
          runUnlink({
            root,
            output: { mode: "json", color: false },
            args: ["stories/gone", t1Id, "--allow-missing"],
            stdout: capture(),
            stderr: capture(),
            adapter,
            gitSpawn: cleanGitSpawn(),
            backend: "quest",
          }).then(
            () => null,
            (e: unknown) => e,
          );
        const view = () =>
          (
            JSON.parse(quest(["task", "view", t1Id, "--json"]).stdout) as {
              data: { labels: string[]; revision: string };
            }
          ).data;

        // Today's behaviour: the missing actor is refused before any edit is attempted, so nothing
        // is written and nothing can be retried.
        const before = view();
        expect(before.labels).toContain("doc:stories/gone");
        let attempts = 0;
        const early = await unlink({
          ...real,
          async editTask(id: string, patch: EditTaskPatch): Promise<void> {
            attempts += 1;
            await real.editTask(id, patch);
          },
        });
        expect(early).toBeInstanceOf(LoreError);
        expect((early as LoreError).type).toBe("validation");
        expect((early as LoreError).message).toContain("explicit actor declaration");
        expect(attempts).toBe(0);
        expect(view().revision).toBe(before.revision);
        expect(view().labels).toEqual(before.labels);

        // Without that early refusal the edit is reached, and its own handling is what is proved.
        const revisions: string[] = [];
        const adapter: BacklogAdapter = {
          ...real,
          assertWriteReady: undefined,
          async editTask(id: string, patch: EditTaskPatch): Promise<void> {
            revisions.push(patch.ifRevision ?? "");
            quest(["task", "edit", t2Id, "--add-label", `bump-${revisions.length}`, ...HUMAN, "--json"]);
            await real.editTask(id, patch);
          },
        };

        const err = await unlink(adapter);

        expect(err).toBeInstanceOf(LoreError);
        expect((err as LoreError).type).toBe("validation");
        expect((err as LoreError).message).toContain("explicit actor declaration");
        expect(revisions).toHaveLength(1); // one attempt: not retried
        // Positive control, retargeted for Quest 0.12.0's per-record revisions (QCLI-310, LCLI-645).
        // The edit was GUARDED — the adapter actually sent T-1's `ifRevision` — so this is a real
        // guarded edit, not an unguarded one that never carried a precondition.
        const sent = revisions[0] ?? "";
        expect(sent).not.toBe("");
        // The competing T-2 write left T-1's viewed revision UNMOVED — the per-record property that
        // makes a revision-movement retry unsafe (LCLI-614 SF1) — while T-2's own write did land.
        const t1After = (JSON.parse(quest(["task", "view", t1Id, "--json"]).stdout) as { data: { revision: string } })
          .data.revision;
        expect(t1After).toBe(sent);
        const t2Labels = (JSON.parse(quest(["task", "view", t2Id, "--json"]).stdout) as { data: { labels: string[] } })
          .data.labels;
        expect(t2Labels).toContain("bump-1");
      } finally {
        process.env = saved;
      }
    },
    30_000,
  );
});
