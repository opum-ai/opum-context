/**
 * LCLI-791 (DEC-282 item 1): `lore check` and `lore sync` read the task rollup with ONE
 * `quest task list --json` per run, cached by the `.quest` tree hash, instead of one
 * `quest task view <id> --json` per linked task.
 *
 * The quest binary is a counting fake, so every assertion is about SPAWNS (the cost that made
 * four concurrent checks a load of 128) and never about wall time.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CASE_FOLD_MAP, CASE_FOLD_TABLE_DATA, CASE_FOLD_TABLE_ENTRY_COUNT } from "../src/adapters/case-fold-table";
import {
  createQuestAdapter,
  type QuestSpawn,
  type QuestSpawnResult,
  questListCacheKey,
  questTreeDigest,
  referenceKey,
} from "../src/adapters/quest";
import { QUEST_BOTH_PRESENT_READ_NOTICE } from "../src/adapters/quest-data-directory";
import { dedupeTaskIds } from "../src/commands/link";
import { gatherReconciliation, resolveRollupDetails, resolveTaskDetails } from "../src/commands/reconcile-shared";
import type { LoreError } from "../src/errors";
import { VERSION } from "../src/meta";
import { concept } from "./helpers";

function ok(kind: string, data: unknown): QuestSpawnResult {
  return { exitCode: 0, stdout: JSON.stringify({ schemaVersion: 1, kind, data }), stderr: "" };
}
const MANIFEST = {
  commands: [
    ["manifest", "manifest.registry", false],
    ["version", null, false],
    ["init", "workspace.initialized", true],
    ["migration backlog preview", "migration.backlog-preview", false],
    ["migration backlog apply", "migration.backlog-applied", true],
    ["migration backlog status", "migration.backlog-status", false],
    ["migration backlog rollback", "migration.backlog-rolled-back", true],
    ["task status-flow", "task.status-flow", false],
    ["task list", "task.list", false],
    ["task view", "task.view", false],
    ["search", "task.search", false],
    ["task create", "task.created", true],
    ["task edit", "task.updated", true],
  ].map(([name, kind, mutates]) => ({ name, schemaVersion: 1, kind, mutates })),
};
const FLOW = { statuses: ["To Do", "In Progress", "Done"], terminalStatuses: ["Done"] };

interface Counts {
  list: number;
  view: number;
  total: number;
}

interface FakeOptions {
  /** Rows `task list` returns only when `--include-archived` is passed; `task view` always resolves them. */
  archived?: boolean;
  /** An UNLINKED record whose title is empty, which `rollupRow` rejects. */
  malformed?: boolean;
  /** Runs inside the list call, after the tree was hashed: a quest write landing mid-read. */
  onList?: () => void;
  /** `alias`: an archived record shares T-2's alias; `id`: a completed record carries T-1's id as an alias. */
  collide?: "alias" | "id";
  /** T-3's `aliases` is not an array of strings, which the per-task path rejects as drift. */
  badAliases?: boolean;
  /** Replace the generated T-1..T-n rows with EXACTLY these records (the list path uses no view). */
  records?: readonly Record<string, unknown>[];
  /** Make the list itself fail. */
  failList?: "exit" | "text" | "object";
}

const row = (i: number) => ({
  id: `T-${i}`,
  title: `Task ${i}`,
  status: i % 2 === 0 ? "Done" : "To Do",
  path: `.quest/tasks/T-${i}.json`,
  aliases: i === 2 ? ["OLD-2.1"] : [],
});
const ARCHIVED = {
  id: "A-1",
  title: "Archived task",
  status: "Done",
  path: ".quest/archive/tasks/A-1.json",
  aliases: ["OLD-A"],
};

/** A quest fake holding `n` tasks T-1..T-n. */
function fakeQuest(n: number, counts: Counts, options: FakeOptions = {}): QuestSpawn {
  return async (args) => {
    counts.total++;
    const cmd = args.join(" ");
    if (args[0] === "--version") return { exitCode: 0, stdout: `${VERSION}\n`, stderr: "" };
    if (cmd === "manifest --json") return ok("manifest.registry", MANIFEST);
    if (cmd === "task status-flow --json") return ok("task.status-flow", FLOW);
    if (args[0] === "task" && args[1] === "list") {
      counts.list++;
      options.onList?.();
      if (options.failList === "exit") return { exitCode: 1, stdout: "", stderr: "quest exploded" };
      if (options.failList === "text") return { exitCode: 0, stdout: "not json", stderr: "" };
      if (options.failList === "object") return ok("task.list", { not: "an array" });
      if (options.records !== undefined) return ok("task.list", options.records);
      const rows: Record<string, unknown>[] = Array.from({ length: n }, (_, k) => row(k + 1));
      if (options.badAliases) rows[2] = { ...rows[2], aliases: 5 };
      if (options.collide === "alias")
        rows.push({
          id: "Z-9",
          title: "Z",
          status: "Done",
          path: ".quest/archive/tasks/Z-9.json",
          aliases: ["OLD-2.1"],
        });
      if (options.collide === "id")
        rows.push({ id: "Z-8", title: "Z", status: "Done", path: ".quest/completed/Z-8.json", aliases: ["T-1"] });
      if (options.malformed) rows.push({ id: "BAD-1", title: "", status: "To Do", path: ".quest/tasks/BAD-1.json" });
      if (options.archived && args.includes("--include-archived")) rows.push(ARCHIVED);
      return ok("task.list", rows);
    }
    if (args[0] === "task" && args[1] === "view") {
      counts.view++;
      const id = String(args[2]);
      if (options.archived && (id === "A-1" || id === "OLD-A")) return ok("task.view", { ...ARCHIVED, file: null });
      const match = /^T-(\d+)$/.exec(id);
      if (match === null || Number(match[1]) > n)
        return {
          exitCode: 3,
          stdout: "",
          stderr: JSON.stringify({ error_type: "not_found", message: `task ${id} not found`, principal: null }),
        };
      return ok("task.view", { ...row(Number(match[1])), file: null });
    }
    throw new Error(`unexpected quest call: ${cmd}`);
  };
}

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "lore-791-"));
  mkdirSync(join(root, ".quest", "tasks"), { recursive: true });
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function adapterFor(n: number, counts: Counts, options: FakeOptions = {}) {
  return createQuestAdapter(root, { spawn: fakeQuest(n, counts, options), workspaceInitialized: () => true });
}
const ids = (n: number) => Array.from({ length: n }, (_, k) => `T-${k + 1}`);

describe("the rollup read is one task list, not a view per task", () => {
  test("control: the per-task path costs one view per task", async () => {
    const counts: Counts = { list: 0, view: 0, total: 0 };
    await resolveTaskDetails(adapterFor(30, counts), ids(30));
    expect(counts.view).toBe(30);
  });

  test("spawn count is constant in the number of tasks, with zero views", async () => {
    const totals: number[] = [];
    for (const n of [3, 30, 300]) {
      rmSync(join(root, ".opum/context"), { recursive: true, force: true }); // each size starts with a cold cache
      const counts: Counts = { list: 0, view: 0, total: 0 };
      const resolved = await resolveRollupDetails(adapterFor(n, counts), ids(n));
      expect(counts.view).toBe(0);
      expect(counts.list).toBe(1);
      expect(resolved.size).toBe(n);
      totals.push(counts.total);
    }
    expect(new Set(totals).size).toBe(1);
  });

  test("gatherReconciliation (the sync and check path) builds the same rows from the list", async () => {
    const counts: Counts = { list: 0, view: 0, total: 0 };
    const doc = concept("stories/x.md", { tasks: ["T-1", "T-2"], status: "todo" });
    const [target] = await gatherReconciliation(root, [doc], adapterFor(5, counts));
    expect(target?.rows).toEqual([
      { id: "T-1", title: "Task 1", status: "To Do", file: ".quest/tasks/T-1.json" },
      { id: "T-2", title: "Task 2", status: "Done", file: ".quest/tasks/T-2.json" },
    ]);
    expect(counts.view).toBe(0);
    expect(counts.list).toBe(1);
  });

  test("a linked ALIAS resolves to its canonical task, as the per-task view does (the docs gate hit this)", async () => {
    const counts: Counts = { list: 0, view: 0, total: 0 };
    const resolved = await resolveRollupDetails(adapterFor(3, counts), ["OLD-2.1"]);
    const hit = resolved.get("old-2.1");
    expect(hit?.ok).toBe(true);
    expect((hit as { detail: { id: string } }).detail.id).toBe("T-2");
    expect(counts.view).toBe(0);
  });

  test("a linked id absent from the list raises exactly the error the per-task path raises", async () => {
    const viewCounts: Counts = { list: 0, view: 0, total: 0 };
    const viaView = await resolveTaskDetails(adapterFor(2, viewCounts), ["T-9"]);
    const listCounts: Counts = { list: 0, view: 0, total: 0 };
    const viaList = await resolveRollupDetails(adapterFor(2, listCounts), ["T-1", "T-9"]);
    expect(viaList.get("t-1")?.ok).toBe(true);
    const fromView = viaView.get("t-9") as { ok: false; error: LoreError };
    const fromList = viaList.get("t-9") as { ok: false; error: LoreError };
    expect(fromList.ok).toBe(false);
    expect(fromList.error.type).toBe("not_found");
    expect({ type: fromList.error.type, message: fromList.error.message, hint: fromList.error.hint }).toEqual({
      type: fromView.error.type,
      message: fromView.error.message,
      hint: fromView.error.hint,
    });
    expect(fromList.error.input).toEqual(fromView.error.input);
  });

  test("a malformed id raises the same validation error the per-task path raises, not a not_found", async () => {
    const viaView = await resolveTaskDetails(adapterFor(2, { list: 0, view: 0, total: 0 }), ["-x"]);
    const viaList = await resolveRollupDetails(adapterFor(2, { list: 0, view: 0, total: 0 }), ["-x"]);
    const fromView = viaView.get("-x") as { ok: false; error: LoreError };
    const fromList = viaList.get("-x") as { ok: false; error: LoreError };
    expect(fromView.error.type).toBe("validation");
    expect(fromList.error.type).toBe("validation");
    expect(fromList.error.message).toBe(fromView.error.message);
  });

  test("a linked ARCHIVED task resolves by id and by alias, as the per-task view does (the list needs --include-archived)", async () => {
    const counts: Counts = { list: 0, view: 0, total: 0 };
    const resolved = await resolveRollupDetails(adapterFor(2, counts, { archived: true }), ["A-1", "OLD-A"]);
    for (const id of ["a-1", "old-a"]) {
      const hit = resolved.get(id);
      expect(hit?.ok).toBe(true);
      expect((hit as { detail: { id: string; file: string | null } }).detail).toMatchObject({
        id: "A-1",
        file: ".quest/archive/tasks/A-1.json",
      });
    }
    expect(counts.view).toBe(0);
  });

  test("one malformed UNLINKED record does not fail the rollup of the linked ones", async () => {
    const counts: Counts = { list: 0, view: 0, total: 0 };
    const resolved = await resolveRollupDetails(adapterFor(3, counts, { malformed: true }), ["T-1", "T-3"]);
    expect(resolved.get("t-1")?.ok).toBe(true);
    expect(resolved.get("t-3")?.ok).toBe(true);
  });

  test("a linked MALFORMED record fails only its own id", async () => {
    const counts: Counts = { list: 0, view: 0, total: 0 };
    const resolved = await resolveRollupDetails(adapterFor(3, counts, { malformed: true }), ["T-1", "BAD-1"]);
    expect(resolved.get("t-1")?.ok).toBe(true);
    expect(resolved.get("bad-1")?.ok).toBe(false);
  });
});

describe("the rollup index keeps the per-task path's loud failures (review F1, F2)", () => {
  test("a linked record with malformed aliases raises drift, as the per-task path does", async () => {
    const resolved = await resolveRollupDetails(adapterFor(4, { list: 0, view: 0, total: 0 }, { badAliases: true }), [
      "T-1",
      "T-3",
    ]);
    expect(resolved.get("t-1")?.ok).toBe(true);
    const bad = resolved.get("t-3") as { ok: false; error: LoreError };
    expect(bad.ok).toBe(false);
    expect(bad.error.type).toBe("drift");
  });

  for (const collide of ["alias", "id"] as const) {
    test(`a reference matching more than one record (${collide} collision, across tasks/, completed/ and archive/) is ambiguous, not resolved`, async () => {
      const resolved = await resolveRollupDetails(
        adapterFor(3, { list: 0, view: 0, total: 0 }, { collide }),
        collide === "alias" ? ["OLD-2.1", "T-3"] : ["T-1", "T-3"],
      );
      const ambiguous = resolved.get(collide === "alias" ? "old-2.1" : "t-1") as { ok: false; error: LoreError };
      expect(ambiguous.ok).toBe(false);
      expect(ambiguous.error.type).toBe("conflict");
      expect(ambiguous.error.message).toContain("task_reference_ambiguous");
      expect(resolved.get("t-3")?.ok).toBe(true); // an unrelated linked id is unaffected
    });
  }
});

describe("the cache key names both versions (review F4)", () => {
  const base = { loreVersion: "1.0.0", questVersion: "1.0.0", treeDigest: "abc" };
  test("a changed lore version, quest version or tree is a different key; the same inputs are the same key", () => {
    const key = questListCacheKey(base);
    expect(questListCacheKey({ ...base })).toBe(key);
    expect(questListCacheKey({ ...base, loreVersion: "1.0.1" })).not.toBe(key);
    expect(questListCacheKey({ ...base, questVersion: "1.0.1" })).not.toBe(key);
    expect(questListCacheKey({ ...base, treeDigest: "abd" })).not.toBe(key);
  });
});

describe("a failing list is never read as clean", () => {
  for (const failList of ["exit", "text", "object"] as const) {
    test(`a list that fails as "${failList}" is an error for every requested id`, async () => {
      const resolved = await resolveRollupDetails(adapterFor(3, { list: 0, view: 0, total: 0 }, { failList }), [
        "T-1",
        "T-2",
      ]);
      expect(resolved.size).toBe(2);
      for (const resolution of resolved.values()) {
        expect(resolution.ok).toBe(false);
        // Swallowing the list error into an empty index would answer not_found for every id.
        expect((resolution as { error: LoreError }).error.type).not.toBe("not_found");
      }
    });
  }
});

describe("the list is cached by the .quest tree hash", () => {
  function writeTask(name: string, body: string, dir = "tasks") {
    mkdirSync(join(root, ".quest", dir), { recursive: true });
    writeFileSync(join(root, ".quest", dir, `${name}.json`), body);
  }
  /** Run once cold, then once with a FRESH adapter after `change`, returning the second run's list calls. */
  async function listCallsAfter(change: () => void): Promise<number> {
    writeTask("T-1", '{"id":"T-1"}');
    writeTask("T-2", '{"id":"T-2"}');
    await resolveRollupDetails(adapterFor(2, { list: 0, view: 0, total: 0 }), ids(2));
    change();
    const second: Counts = { list: 0, view: 0, total: 0 };
    await resolveRollupDetails(adapterFor(2, second), ids(2));
    return second.list;
  }

  test("a second run over an unchanged tree reads nothing new and returns the same resolutions", async () => {
    writeTask("T-1", '{"id":"T-1"}');
    writeTask("T-2", '{"id":"T-2"}');
    const first: Counts = { list: 0, view: 0, total: 0 };
    const a = await resolveRollupDetails(adapterFor(2, first), ids(2));
    expect(first.list).toBe(1);
    const second: Counts = { list: 0, view: 0, total: 0 };
    const b = await resolveRollupDetails(adapterFor(2, second), ids(2)); // a fresh adapter: a second RUN
    expect(second.list).toBe(0);
    expect(second.view).toBe(0);
    expect([...b.entries()]).toEqual([...a.entries()]);
  });

  test("an edit invalidates", async () => {
    expect(await listCallsAfter(() => writeTask("T-2", '{"id":"T-2","status":"Done"}'))).toBe(1);
  });
  test("an added record invalidates", async () => {
    expect(await listCallsAfter(() => writeTask("T-3", '{"id":"T-3"}'))).toBe(1);
  });
  test("a record moved from tasks/ to completed/ invalidates", async () => {
    expect(
      await listCallsAfter(() => {
        rmSync(join(root, ".quest", "tasks", "T-2.json"));
        writeTask("T-2", '{"id":"T-2"}', "completed");
      }),
    ).toBe(1);
  });
  test("a removed record invalidates", async () => {
    expect(await listCallsAfter(() => rmSync(join(root, ".quest", "tasks", "T-2.json")))).toBe(1);
  });

  test("an unreadable or corrupt cache file is a miss, never an error", async () => {
    writeTask("T-1", '{"id":"T-1"}');
    const warm: Counts = { list: 0, view: 0, total: 0 };
    await resolveRollupDetails(adapterFor(1, warm), ["T-1"]);
    const cacheDir = join(root, ".opum/context", "cache", "quest");
    for (const f of new Bun.Glob("*").scanSync(cacheDir)) writeFileSync(join(cacheDir, f), "{not json");
    const again: Counts = { list: 0, view: 0, total: 0 };
    const resolved = await resolveRollupDetails(adapterFor(1, again), ["T-1"]);
    expect(again.list).toBe(1);
    expect(resolved.get("t-1")?.ok).toBe(true);
  });

  // B2: a quest write that lands AFTER the tree was hashed but BEFORE the list returns must not leave
  // post-write rows under the pre-write key. The write is then undone (a git restore of .quest), so
  // the tree is byte-for-byte what the key names, and a stale slot would be served as current.
  test("a write landing during the list is never cached under the pre-write key", async () => {
    writeTask("T-1", '{"id":"T-1"}');
    const raceFile = join(root, ".quest", "tasks", "RACE.json");
    const racing: Counts = { list: 0, view: 0, total: 0 };
    await resolveRollupDetails(adapterFor(1, racing, { onList: () => writeFileSync(raceFile, '{"id":"RACE"}') }), [
      "T-1",
    ]);
    rmSync(raceFile); // .quest is back to the tree the first run keyed on
    const after: Counts = { list: 0, view: 0, total: 0 };
    await resolveRollupDetails(adapterFor(1, after), ["T-1"]);
    expect(after.list).toBe(1);
  });
});

describe("the CALL SITE uses the full cache key, not a bare or constant-keyed digest (review F1)", () => {
  // treeKey hashes every FILE under the Quest data directory (path + bytes). `beforeEach` leaves
  // .quest with only the empty tasks/ DIRECTORY, so no file contributes; the expected key is still
  // computed through the exported digest, but the call site must compose it with BOTH versions.
  const treeDigest = () => questTreeDigest(root) ?? "";
  const fullKey = () => questListCacheKey({ loreVersion: VERSION, questVersion: VERSION, treeDigest: treeDigest() });
  const cacheFile = () => join(root, ".opum/context", "cache", "quest", "task-list.json");
  const cachedItems = (n: number) =>
    ids(n).map((id, k) => ({
      id,
      title: `Task ${k + 1}`,
      status: "To Do",
      file: `.quest/tasks/${id}.json`,
      aliases: [],
    }));

  // A HIT here is the witness that the READ side keys on lore + quest + the tree digest: BOTH mutants
  // (treeKey returning the bare tree digest, and treeKey passing constant versions) key on something
  // else, so this seeded entry is a MISS for them and the list runs (counts.list === 1).
  test("a cache entry keyed by the full key is served with NO list read", async () => {
    mkdirSync(join(root, ".opum/context", "cache", "quest"), { recursive: true });
    writeFileSync(cacheFile(), JSON.stringify({ key: fullKey(), items: cachedItems(2) }));
    const counts: Counts = { list: 0, view: 0, total: 0 };
    const resolved = await resolveRollupDetails(adapterFor(2, counts), ["T-1"]);
    expect(resolved.get("t-1")?.ok).toBe(true);
    expect(counts.list).toBe(0);
  });

  // The WRITE side, same witness: the entry the call site persists must be keyed by the full key.
  test("a cold read WRITES the entry under the full key", async () => {
    const counts: Counts = { list: 0, view: 0, total: 0 };
    await resolveRollupDetails(adapterFor(2, counts), ids(2));
    const written = JSON.parse(readFileSync(cacheFile(), "utf8")) as { key: string };
    expect(written.key).toBe(fullKey());
    expect(written.key).not.toBe(treeDigest()); // a bare-digest key is NOT the full key
  });
});

describe("the reference key folds exactly as Quest's findTask does (review F2, F5, F7)", () => {
  const task = (id: string, aliases: unknown): Record<string, unknown> => ({
    id,
    title: `Task ${id}`,
    status: "To Do",
    path: `.quest/tasks/${id}.json`,
    aliases,
  });

  test("F2: a record whose alias repeats its own id is ONE match, as findTask counts it", async () => {
    const counts: Counts = { list: 0, view: 0, total: 0 };
    const resolved = await resolveRollupDetails(adapterFor(1, counts, { records: [task("T-1", ["T-1"])] }), ["T-1"]);
    const hit = resolved.get("t-1");
    expect(hit?.ok).toBe(true);
    expect((hit as { detail: { id: string } }).detail.id).toBe("T-1");
    expect(counts.view).toBe(0);
  });

  test("F5: ASCII references still fold case-insensitively (behaviour unchanged)", async () => {
    const counts: Counts = { list: 0, view: 0, total: 0 };
    const resolved = await resolveRollupDetails(adapterFor(1, counts, { records: [task("T-1", ["Mixed-Case"])] }), [
      "mixed-case",
    ]);
    expect(resolved.get("mixed-case")?.ok).toBe(true);
  });

  test("F5: a reference and an alias differing only by NFC/NFD form match", async () => {
    const nfc = "café"; // e + U+0301 composed
    const nfd = "café"; // e + combining acute, decomposed
    expect(nfc).not.toBe(nfd);
    const counts: Counts = { list: 0, view: 0, total: 0 };
    const resolved = await resolveRollupDetails(adapterFor(1, counts, { records: [task("T-1", [nfc])] }), [nfd]);
    const hit = resolved.get(referenceKey(nfd));
    expect(hit?.ok).toBe(true);
    expect((hit as { detail: { id: string } }).detail.id).toBe("T-1");
  });

  test("F5: 'STRASSE' matches 'straße' exactly as Quest's fold does (ß folds to ss)", async () => {
    const counts: Counts = { list: 0, view: 0, total: 0 };
    const resolved = await resolveRollupDetails(adapterFor(1, counts, { records: [task("T-1", ["straße"])] }), [
      "STRASSE",
    ]);
    const hit = resolved.get("strasse");
    expect(hit?.ok).toBe(true);
    expect((hit as { detail: { id: string } }).detail.id).toBe("T-1");
  });

  test("F5: Greek final sigma folds to sigma exactly as Quest's fold does (ς -> σ)", async () => {
    const counts: Counts = { list: 0, view: 0, total: 0 };
    // The alias ends in FINAL sigma (ς); the reference ends in ordinary sigma (σ). Quest's fold
    // maps BOTH to σ; a plain `.toLowerCase()` leaves ς alone and the two differ.
    const resolved = await resolveRollupDetails(adapterFor(1, counts, { records: [task("T-1", ["λόγος"])] }), [
      "λόγοσ",
    ]);
    const hit = resolved.get("λόγοσ".toLowerCase());
    expect(hit?.ok).toBe(true);
    expect((hit as { detail: { id: string } }).detail.id).toBe("T-1");
  });

  test("F5: two ids that are fold-equal (ß/ss) are ambiguous, as findTask refuses them", async () => {
    const counts: Counts = { list: 0, view: 0, total: 0 };
    const resolved = await resolveRollupDetails(
      adapterFor(2, counts, { records: [task("straße", []), task("STRASSE", [])] }),
      ["strasse"],
    );
    const ambiguous = resolved.get("strasse") as { ok: false; error: LoreError };
    expect(ambiguous.ok).toBe(false);
    expect(ambiguous.error.type).toBe("conflict");
    expect(ambiguous.error.message).toContain("task_reference_ambiguous");
  });

  test("F5: the generated fold table is the FULL 1.1.1 map, pinned by entry count and sha256 (DEC-282 (a12))", () => {
    // Regenerate with: node scripts/gen-case-fold-table.mjs --lib <unicode-case-folding@1.1.1>/index.js
    expect(CASE_FOLD_TABLE_DATA.split("\n").length).toBe(1585);
    expect(CASE_FOLD_TABLE_DATA.split("\n").length).toBe(CASE_FOLD_TABLE_ENTRY_COUNT);
    expect(createHash("sha256").update(CASE_FOLD_TABLE_DATA).digest("hex")).toBe(
      "ef08b22d969b928737ae158c7a0d2bc4b800769b178f99db69f21bd68255fc13",
    );
  });

  test("F5: the table is the library's FOLDING_MAP verbatim -- unique keys, ascending by code point", () => {
    const points = CASE_FOLD_TABLE_DATA.split("\n").map((line) => line.codePointAt(0) as number);
    expect(points).toEqual([...points].sort((a, b) => a - b));
    expect(new Set(points).size).toBe(points.length);
  });

  test("F5: referenceKey is self-consistent with the committed table at EVERY mapped code point", () => {
    // SELF-CONSISTENCY, not drift protection: the reference below is built from the same committed
    // table referenceKey reads, so this proves the reader applies the table (NFC first, then a plain
    // per-code-point lookup) and nothing else. Agreement with the real library is the generator's
    // differential check (`scripts/gen-case-fold-table.mjs`, run by hand) plus the digest pin above.
    const libraryCaseFold = (input: string): string => {
      let out = "";
      for (const char of input) out += CASE_FOLD_MAP.get(char) ?? char;
      return out;
    };
    const lines = CASE_FOLD_TABLE_DATA.split("\n");
    const mismatched: { key: string; got: string; want: string }[] = [];
    for (const line of lines) {
      const key = String.fromCodePoint(line.codePointAt(0) as number);
      // quest computes `caseFold(input.normalize("NFC"))`, so parity is against the NFC form.
      const want = libraryCaseFold(key.normalize("NFC"));
      const got = referenceKey(key);
      if (got !== want) mismatched.push({ key: JSON.stringify(key), got, want });
    }
    expect(mismatched).toEqual([]);
    expect(lines.length).toBe(1585); // the loop read the whole map, not an empty slice
  });

  test("F5: each mapped code point folds to its raw map value, or its canonically equivalent NFC form", () => {
    const composed: string[] = [];
    for (const line of CASE_FOLD_TABLE_DATA.split("\n")) {
      const key = String.fromCodePoint(line.codePointAt(0) as number);
      const value = line.slice(key.length);
      const viaNfc = referenceKey(key); // referenceKey(key) is caseFold(NFC(key))
      if (viaNfc === value) continue;
      // The rest are canonical compositions: byte-different from the raw map value, canonically equal.
      composed.push(`U+${(key.codePointAt(0) as number).toString(16).toUpperCase()}`);
      expect(viaNfc.normalize("NFC")).toBe(value.normalize("NFC"));
    }
    expect(composed).toEqual(["U+1FBB", "U+1FC9", "U+1FCB", "U+1FDB", "U+1FEB", "U+1FF9", "U+1FFB"]);
  });

  test("F5: positive controls -- ß, final sigma, U+1FBE, and the Unicode-16 Garay pair (U+10D50 -> U+10D70)", () => {
    expect(referenceKey("ß")).toBe("ss");
    expect(referenceKey("ς")).toBe("σ"); // final sigma folds to sigma, NOT its toLowerCase
    expect(referenceKey("ι")).toBe("ι"); // U+1FBE: NFC -> U+03B9, then fold
    // Garay (Unicode 16): the pair IS in 1.1.1; the map records it and referenceKey applies it.
    expect(CASE_FOLD_MAP.has(String.fromCodePoint(0x10d50))).toBe(true);
    expect(referenceKey(String.fromCodePoint(0x10d50))).toBe(String.fromCodePoint(0x10d70));
    expect(referenceKey("STRASSE")).toBe(referenceKey("straße")); // whole-string parity with quest
  });

  test("F5: referenceKey does NOT depend on String.prototype.toLowerCase (red under the previous impl)", () => {
    const inputs = ["Hello", "straße", "café", "ς", "Ꭰ", "ǅ", "Ω", String.fromCodePoint(0x10d50)];
    const before = inputs.map((input) => referenceKey(input));
    const original = String.prototype.toLowerCase;
    try {
      // A code point absent from the map must fold to ITSELF, not to its lowercase. The previous
      // implementation (`?? char.toLowerCase()`) calls this and so throws here -> red.
      String.prototype.toLowerCase = () => {
        throw new Error("referenceKey must not call String.prototype.toLowerCase");
      };
      expect(inputs.map((input) => referenceKey(input))).toEqual(before);
    } finally {
      String.prototype.toLowerCase = original;
    }
    // Cherokee uppercase is ABSENT from the fold map, so it folds to itself; toLowerCase would map it
    // to U+AB70. That is the runtime-independence the full map buys (DEC-282 (a12)).
    expect(referenceKey("Ꭰ")).toBe("Ꭰ");
  });

  test("F7: a STRING aliases value is compared by reference key, so a matching alias is drift, not not_found", async () => {
    const counts: Counts = { list: 0, view: 0, total: 0 };
    const resolved = await resolveRollupDetails(
      adapterFor(2, counts, { records: [task("T-1", []), task("T-3", "OLD")] }),
      ["T-1", "old"], // a case-fold-equal spelling: the comparison is by reference key
    );
    expect(resolved.get("t-1")?.ok).toBe(true);
    const bad = resolved.get("old") as { ok: false; error: LoreError };
    expect(bad.ok).toBe(false);
    expect(bad.error.type).toBe("drift"); // the per-task path rejects T-3 as drift, and the list does too
    expect(counts.view).toBe(0); // DEC-282 item 1: the list path never spawns a per-task view
  });

  test("F7: a miss stays not_found while an IRRELEVANT record has a malformed string alias", async () => {
    const counts: Counts = { list: 0, view: 0, total: 0 };
    const resolved = await resolveRollupDetails(
      adapterFor(2, counts, { records: [task("T-1", []), task("T-3", "OLD")] }),
      ["T-1", "T-9"], // T-9 matches no alias of T-3, so T-3's malformed field is irrelevant to it
    );
    expect(resolved.get("t-1")?.ok).toBe(true);
    const miss = resolved.get("t-9") as { ok: false; error: LoreError };
    expect(miss.ok).toBe(false);
    expect(miss.error.type).toBe("not_found");
  });

  test("F7: a MIXED array compares its string elements; a miss is still not_found", async () => {
    const records = [task("T-1", []), task("T-3", ["OLD", 5])];
    const matched = await resolveRollupDetails(adapterFor(2, { list: 0, view: 0, total: 0 }, { records }), ["OLD"]);
    const bad = matched.get("old") as { ok: false; error: LoreError };
    expect(bad.ok).toBe(false);
    expect(bad.error.type).toBe("drift"); // T-3 is malformed, matched through its string element
    const missed = await resolveRollupDetails(adapterFor(2, { list: 0, view: 0, total: 0 }, { records }), ["T-9"]);
    expect((missed.get("t-9") as { ok: false; error: LoreError }).error.type).toBe("not_found");
  });

  test("F7: a null aliases value is no aliases, as the per-task reader's ?? [] treats it", async () => {
    const records = [task("T-1", []), task("T-3", null)];
    const found = await resolveRollupDetails(adapterFor(2, { list: 0, view: 0, total: 0 }, { records }), ["T-3"]);
    expect(found.get("t-3")?.ok).toBe(true);
    const missed = await resolveRollupDetails(adapterFor(2, { list: 0, view: 0, total: 0 }, { records }), ["T-9"]);
    expect((missed.get("t-9") as { ok: false; error: LoreError }).error.type).toBe("not_found");
  });

  test("F7: a NON-STRING, NON-ARRAY aliases value is the one shape a miss drifts on, named and capped", async () => {
    const single = await resolveRollupDetails(
      adapterFor(2, { list: 0, view: 0, total: 0 }, { records: [task("T-1", []), task("T-3", 5)] }),
      ["T-9"],
    );
    const bad = single.get("t-9") as { ok: false; error: LoreError };
    expect(bad.ok).toBe(false);
    expect(bad.error.type).toBe("drift");
    expect(bad.error.message).toContain('"T-3"'); // names the record with no comparable alias content

    // Cap: 12 unparseable records name the first 8 and summarise the rest, so the message stays bounded.
    rmSync(join(root, ".opum/context"), { recursive: true, force: true }); // a cold cache: the prior read is unrelated
    const many = Array.from({ length: 12 }, (_, k) => task(`T-${k + 1}`, 5));
    const capped = await resolveRollupDetails(adapterFor(12, { list: 0, view: 0, total: 0 }, { records: many }), [
      "T-99",
    ]);
    const cappedError = (capped.get("t-99") as { ok: false; error: LoreError }).error;
    expect(cappedError.type).toBe("drift");
    expect(cappedError.message).toContain('"T-1"');
    expect(cappedError.message).not.toContain('"T-12"'); // the 9th and later are summarised
    expect(cappedError.message).toContain("and 4 more");
  });
});

describe("the list is cached by the .opum/tasks tree hash too (OCTX-893)", () => {
  function writeNewTask(name: string, body: string) {
    mkdirSync(join(root, ".opum/tasks", "tasks"), { recursive: true });
    writeFileSync(join(root, ".opum/tasks", "tasks", `${name}.json`), body);
  }

  test("a cold read, a cache hit, then an edit under .opum/tasks is a miss", async () => {
    rmSync(join(root, ".quest"), { recursive: true, force: true }); // new layout only
    writeNewTask("T-1", '{"id":"T-1"}');
    writeNewTask("T-2", '{"id":"T-2"}');

    const first: Counts = { list: 0, view: 0, total: 0 };
    await resolveRollupDetails(adapterFor(2, first), ids(2));
    expect(first.list).toBe(1); // cold miss

    const second: Counts = { list: 0, view: 0, total: 0 };
    await resolveRollupDetails(adapterFor(2, second), ids(2));
    expect(second.list).toBe(0); // cache hit under .opum/tasks

    writeNewTask("T-2", '{"id":"T-2","status":"Done"}');
    const third: Counts = { list: 0, view: 0, total: 0 };
    await resolveRollupDetails(adapterFor(2, third), ids(2));
    expect(third.list).toBe(1); // the edit under .opum/tasks invalidated the key
  });
});

describe("a both-state rollup surfaces the notice, including on a cache hit (OCTX-893)", () => {
  function bothLayout() {
    mkdirSync(join(root, ".opum/tasks", "tasks"), { recursive: true });
    writeFileSync(join(root, ".opum/tasks/workspace.toml"), "schemaVersion = 1\n");
    writeFileSync(join(root, ".quest/workspace.toml"), "schemaVersion = 1\n");
    writeFileSync(join(root, ".opum/tasks/tasks/T-1.json"), '{"id":"T-1"}');
    writeFileSync(join(root, ".opum/tasks/tasks/T-2.json"), '{"id":"T-2"}');
  }

  test("one line on the miss and one on the hit; the hit spawns no list", async () => {
    bothLayout();
    const missWarn: string[] = [];
    const first: Counts = { list: 0, view: 0, total: 0 };
    await resolveRollupDetails(
      createQuestAdapter(root, {
        spawn: fakeQuest(2, first),
        workspaceInitialized: () => true,
        warn: (line) => missWarn.push(line),
      }),
      ids(2),
    );
    expect(first.list).toBe(1);
    expect(missWarn).toEqual([`${QUEST_BOTH_PRESENT_READ_NOTICE}\n`]);

    // A FRESH adapter, so the warned-once flag is fresh; the cache entry from the first run stands.
    const hitWarn: string[] = [];
    const second: Counts = { list: 0, view: 0, total: 0 };
    await resolveRollupDetails(
      createQuestAdapter(root, {
        spawn: fakeQuest(2, second),
        workspaceInitialized: () => true,
        warn: (line) => hitWarn.push(line),
      }),
      ids(2),
    );
    expect(second.list).toBe(0); // cache hit: only the task list is skipped (the probe still runs)
    expect(hitWarn).toEqual([`${QUEST_BOTH_PRESENT_READ_NOTICE}\n`]); // ...but the notice still fires
  });
});

describe("dedupeTaskIds folds by referenceKey (LCLI-809, #749 should-fix 2)", () => {
  test("STRASSE and straße are ONE task; NFD and NFC spellings of an alias are one", () => {
    expect(dedupeTaskIds(["STRASSE", "straße", "T-1", "t-1"])).toEqual(["STRASSE", "T-1"]);
    expect(dedupeTaskIds(["caf\u0065\u0301", "caf\u00e9"])).toEqual(["caf\u0065\u0301"]);
  });
});
