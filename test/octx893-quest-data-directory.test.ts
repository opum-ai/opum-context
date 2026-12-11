/**
 * OCTX-893: Context must read the Opum Tasks 1.0.0 data directory (`.opum/tasks/`) as well as the
 * legacy `.quest/`, mirroring opum-tasks' own `src/domain/data-directory.ts` (OTSK-600 / DEC-305
 * (11) / DEC-317 Q3, (a6) Q4, (a9)). The four kinds are new, legacy, both and none; the same
 * classifier drives the workspace gate, the rollup cache digest and the `lore init` readiness probe.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createQuestAdapter, questTreeDigest } from "../src/adapters/quest";
import {
  activeQuestDataDirectory,
  classifyQuestDataDirectory,
  QUEST_BOTH_PRESENT_READ_NOTICE,
  QUEST_LEGACY_DATA_DIRECTORY,
  QUEST_NEW_DATA_DIRECTORY,
  questWorkspaceMarker,
  resolveQuestDataDirectory,
} from "../src/adapters/quest-data-directory";
import { detectTrackerEnvironment, trackerEntry } from "../src/adapters/tracker-environment";

let root = "";
afterEach(() => {
  if (root !== "") rmSync(root, { recursive: true, force: true });
});

function scratch(): string {
  root = mkdtempSync(join(tmpdir(), "octx893-data-dir-"));
  return root;
}

describe("the Quest data-directory classifier mirrors opum-tasks", () => {
  test("new, legacy, both and none", () => {
    expect(classifyQuestDataDirectory({ hasNew: true, hasLegacy: false })).toBe("new");
    expect(classifyQuestDataDirectory({ hasNew: false, hasLegacy: true })).toBe("legacy");
    expect(classifyQuestDataDirectory({ hasNew: true, hasLegacy: true })).toBe("both");
    expect(classifyQuestDataDirectory({ hasNew: false, hasLegacy: false })).toBe("none");
  });

  test("the active directory and marker follow the layout, new preferred on both/none", () => {
    expect(activeQuestDataDirectory("new")).toBe(QUEST_NEW_DATA_DIRECTORY);
    expect(activeQuestDataDirectory("legacy")).toBe(QUEST_LEGACY_DATA_DIRECTORY);
    expect(activeQuestDataDirectory("both")).toBe(QUEST_NEW_DATA_DIRECTORY);
    expect(activeQuestDataDirectory("none")).toBe(QUEST_NEW_DATA_DIRECTORY);
    expect(questWorkspaceMarker("new")).toBe(join(QUEST_NEW_DATA_DIRECTORY, "workspace.toml"));
    expect(questWorkspaceMarker("legacy")).toBe(join(QUEST_LEGACY_DATA_DIRECTORY, "workspace.toml"));
  });

  test("the on-disk probe classifies all four kinds", () => {
    scratch();
    expect(resolveQuestDataDirectory(root)).toBe("none");
    mkdirSync(join(root, QUEST_NEW_DATA_DIRECTORY), { recursive: true });
    expect(resolveQuestDataDirectory(root)).toBe("new");
    mkdirSync(join(root, QUEST_LEGACY_DATA_DIRECTORY), { recursive: true });
    expect(resolveQuestDataDirectory(root)).toBe("both");
    rmSync(join(root, QUEST_NEW_DATA_DIRECTORY), { recursive: true });
    expect(resolveQuestDataDirectory(root)).toBe("legacy");
  });
});

describe("the workspace gate requires the active directory's marker; refuses none", () => {
  function recorder(calls: string[][]) {
    return async (args: readonly string[]) => {
      calls.push([...args]);
      throw new Error("spawn reached");
    };
  }

  for (const kind of ["new", "legacy", "both"] as const) {
    test(`${kind}: a marker in the active directory passes the gate`, async () => {
      scratch();
      if (kind !== "legacy") mkdirSync(join(root, QUEST_NEW_DATA_DIRECTORY), { recursive: true });
      if (kind !== "new") mkdirSync(join(root, QUEST_LEGACY_DATA_DIRECTORY), { recursive: true });
      const active = kind === "legacy" ? QUEST_LEGACY_DATA_DIRECTORY : QUEST_NEW_DATA_DIRECTORY;
      writeFileSync(join(root, active, "workspace.toml"), "schemaVersion = 1\n");
      const calls: string[][] = [];
      const error = await createQuestAdapter(root, { spawn: recorder(calls), binary: "opum-tasks", warn: () => {} })
        .probe()
        .then(
          () => null,
          (cause: unknown) => cause as Error,
        );
      // It got PAST the workspace gate: whatever failed, it is not the not-initialized refusal.
      expect(error?.message).not.toBe("Quest workspace is not initialized");
      expect(calls.length).toBeGreaterThan(0);
    });
  }

  test("an empty .opum/tasks/ (directory but no marker) is refused", async () => {
    scratch();
    mkdirSync(join(root, QUEST_NEW_DATA_DIRECTORY), { recursive: true });
    const calls: string[][] = [];
    const error = (await createQuestAdapter(root, { spawn: recorder(calls), binary: "opum-tasks" })
      .probe()
      .then(
        () => null,
        (cause: unknown) => cause as { message: string; input?: { workspace?: string } },
      )) as { message: string; input?: { workspace?: string } };
    expect(error.message).toBe("Quest workspace is not initialized");
    expect(error.input?.workspace).toBe(join(root, QUEST_NEW_DATA_DIRECTORY, "workspace.toml"));
    expect(calls).toEqual([]);
  });

  test("none: the gate refuses before any spawn and names the new marker", async () => {
    scratch();
    const calls: string[][] = [];
    const error = (await createQuestAdapter(root, { spawn: recorder(calls), binary: "opum-tasks" })
      .probe()
      .then(
        () => null,
        (cause: unknown) => cause as { message: string; input?: { workspace?: string } },
      )) as { message: string; input?: { workspace?: string } };
    expect(error.message).toBe("Quest workspace is not initialized");
    expect(error.input?.workspace).toBe(join(root, QUEST_NEW_DATA_DIRECTORY, "workspace.toml"));
    expect(calls).toEqual([]);
  });
});

describe("the both-present state is surfaced on Context's own stderr", () => {
  test("one notice per adapter, even when probe runs twice", async () => {
    scratch();
    mkdirSync(join(root, QUEST_NEW_DATA_DIRECTORY), { recursive: true });
    mkdirSync(join(root, QUEST_LEGACY_DATA_DIRECTORY), { recursive: true });
    writeFileSync(join(root, QUEST_NEW_DATA_DIRECTORY, "workspace.toml"), "schemaVersion = 1\n");
    const lines: string[] = [];
    const spawn = async () => {
      throw new Error("spawn reached");
    };
    const adapter = createQuestAdapter(root, { spawn, binary: "opum-tasks", warn: (line) => lines.push(line) });
    await adapter.probe().catch(() => {});
    await adapter.probe().catch(() => {});
    expect(lines).toEqual([`${QUEST_BOTH_PRESENT_READ_NOTICE}\n`]);
  });
});

describe("the rollup cache digest follows the data directory (LCLI-791, OCTX-893)", () => {
  test("none hashes nothing", () => {
    scratch();
    expect(questTreeDigest(root)).toBeUndefined();
  });

  test("editing or adding a file under .opum/tasks moves the digest", () => {
    scratch();
    const tasks = join(root, QUEST_NEW_DATA_DIRECTORY, "tasks");
    mkdirSync(tasks, { recursive: true });
    writeFileSync(join(tasks, "T-1.json"), '{"id":"T-1"}');
    const first = questTreeDigest(root);
    expect(typeof first).toBe("string");
    writeFileSync(join(tasks, "T-1.json"), '{"id":"T-1","status":"Done"}');
    const edited = questTreeDigest(root);
    expect(edited).not.toBe(first);
    writeFileSync(join(tasks, "T-2.json"), '{"id":"T-2"}');
    expect(questTreeDigest(root)).not.toBe(edited);
  });

  test("a legacy .quest/ tree is still hashed when it is the only one", () => {
    scratch();
    const tasks = join(root, QUEST_LEGACY_DATA_DIRECTORY, "tasks");
    mkdirSync(tasks, { recursive: true });
    writeFileSync(join(tasks, "T-1.json"), '{"id":"T-1"}');
    const first = questTreeDigest(root);
    expect(typeof first).toBe("string");
    writeFileSync(join(tasks, "T-1.json"), '{"id":"T-1","status":"Done"}');
    expect(questTreeDigest(root)).not.toBe(first);
  });

  test("when BOTH layouts exist, a change in either moves the digest (neither is silently ignored)", () => {
    scratch();
    mkdirSync(join(root, QUEST_NEW_DATA_DIRECTORY, "tasks"), { recursive: true });
    mkdirSync(join(root, QUEST_LEGACY_DATA_DIRECTORY, "tasks"), { recursive: true });
    writeFileSync(join(root, QUEST_NEW_DATA_DIRECTORY, "tasks", "T-1.json"), '{"id":"T-1"}');
    writeFileSync(join(root, QUEST_LEGACY_DATA_DIRECTORY, "tasks", "T-1.json"), '{"id":"T-1"}');
    const first = questTreeDigest(root);
    // A change under the ACTIVE new directory moves it...
    writeFileSync(join(root, QUEST_NEW_DATA_DIRECTORY, "tasks", "T-1.json"), '{"id":"T-1","status":"Done"}');
    const afterNew = questTreeDigest(root);
    expect(afterNew).not.toBe(first);
    // ...and so does a change under the legacy directory.
    writeFileSync(join(root, QUEST_LEGACY_DATA_DIRECTORY, "tasks", "T-1.json"), '{"id":"T-1","status":"Done"}');
    expect(questTreeDigest(root)).not.toBe(afterNew);
  });
});

describe("lore init's readiness probe accepts either workspace marker", () => {
  const which = (name: string) => (name === "quest" ? "/stub/bin/quest" : null);
  const initialized = () => trackerEntry(detectTrackerEnvironment(root, which), "quest")?.initialized;

  test("new, legacy and both read as initialized; none does not", () => {
    scratch();
    expect(initialized()).toBe(false);
    mkdirSync(join(root, QUEST_LEGACY_DATA_DIRECTORY), { recursive: true });
    writeFileSync(join(root, QUEST_LEGACY_DATA_DIRECTORY, "workspace.toml"), "schemaVersion = 1\n");
    expect(initialized()).toBe(true);
    mkdirSync(join(root, QUEST_NEW_DATA_DIRECTORY), { recursive: true });
    writeFileSync(join(root, QUEST_NEW_DATA_DIRECTORY, "workspace.toml"), "schemaVersion = 1\n");
    expect(initialized()).toBe(true); // both
    rmSync(join(root, QUEST_LEGACY_DATA_DIRECTORY), { recursive: true });
    expect(initialized()).toBe(true); // new only
  });
});
