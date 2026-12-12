/**
 * OCTX-893: Context must read the Opum Tasks 1.0.0 data directory (`.opum/tasks/`) as well as the
 * legacy `.quest/`, mirroring opum-tasks' own `src/domain/data-directory.ts` (OTSK-600 / DEC-305
 * (11) / DEC-317 Q3, (a6) Q4, (a9)). The four kinds are new, legacy, both and none; the same
 * classifier drives the workspace gate, the rollup cache digest and the `lore init` readiness probe.
 */
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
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
import { LoreError } from "../src/errors";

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
    expect(questWorkspaceMarker("new")).toBe(`${QUEST_NEW_DATA_DIRECTORY}/workspace.toml`);
    expect(questWorkspaceMarker("legacy")).toBe(`${QUEST_LEGACY_DATA_DIRECTORY}/workspace.toml`);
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
      const lines: string[] = [];
      const error = await createQuestAdapter(root, {
        spawn: recorder(calls),
        binary: "opum-tasks",
        warn: (line) => lines.push(line),
      })
        .probe()
        .then(
          () => null,
          (cause: unknown) => cause as Error,
        );
      // It got PAST the workspace gate: whatever failed, it is not the not-initialized refusal.
      expect(error?.message).not.toBe("Quest workspace is not initialized");
      expect(calls.length).toBeGreaterThan(0);
      // N2: only the both state warns; new and legacy are silent.
      expect(lines).toEqual(kind === "both" ? [`${QUEST_BOTH_PRESENT_READ_NOTICE}\n`] : []);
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

  test("legacy without a workspace.toml: the hint names MIGRATE, never init (DEC-317 a14, OTSK-661)", async () => {
    scratch();
    mkdirSync(join(root, QUEST_LEGACY_DATA_DIRECTORY), { recursive: true });
    const calls: string[][] = [];
    const error = (await createQuestAdapter(root, { spawn: recorder(calls), binary: "opum-tasks" })
      .probe()
      .then(
        () => null,
        (cause: unknown) => cause as { message: string; hint?: string },
      )) as { message: string; hint?: string };
    expect(error.message).toBe("Quest workspace is not initialized");
    // Tasks 1.0.0 `init` would write .opum/tasks/ and turn this tree into "both", where every
    // write is refused, so the hint must name the migrate command instead.
    expect(error.hint).toBe("run `opum-tasks migrate` here to move .quest/ to .opum/tasks/");
    expect(error.hint).not.toContain("quest init");
    expect(calls).toEqual([]);
  });

  test("both without the active marker: the hint reconciles by hand, never init or migrate", async () => {
    scratch();
    mkdirSync(join(root, QUEST_LEGACY_DATA_DIRECTORY), { recursive: true });
    mkdirSync(join(root, QUEST_NEW_DATA_DIRECTORY), { recursive: true });
    const calls: string[][] = [];
    const error = (await createQuestAdapter(root, { spawn: recorder(calls), binary: "opum-tasks" })
      .probe()
      .then(
        () => null,
        (cause: unknown) => cause as { message: string; hint?: string },
      )) as { message: string; hint?: string };
    expect(error.message).toBe("Quest workspace is not initialized");
    // `migrate` refuses to merge the two, so neither repair command is offered.
    expect(error.hint).toContain("reconcile the legacy .quest/ and the new .opum/tasks/");
    expect(error.hint).not.toContain("quest init");
    expect(calls).toEqual([]);
  });
});

// The EACCES fixtures below chmod a directory to 000; root ignores the mode bits, so the block is
// skipped VISIBLY as root rather than each test returning silently. (The ELOOP test lives in its
// own describePosix block: it is mode-independent and must run as root too.)
const describePosix = process.platform === "win32" ? describe.skip : describe;
const describePosixNonRoot = process.platform === "win32" || process.getuid?.() === 0 ? describe.skip : describe;

describePosixNonRoot("N1 (OCTX-899): an unreadable data directory is reported, never thrown raw", () => {
  function unreadable(): void {
    scratch();
    mkdirSync(join(root, QUEST_NEW_DATA_DIRECTORY), { recursive: true });
    // Search permission on .opum is what statSync($root/.opum/tasks) needs; removing it produces
    // the EACCES class the classifier deliberately does not read as "absent".
    chmodSync(join(root, ".opum"), 0o000);
  }
  function restore(): void {
    chmodSync(join(root, ".opum"), 0o755);
  }

  test("detectTrackerEnvironment never throws and reports the quest entry as not knowable", () => {
    unreadable();
    try {
      const entry = trackerEntry(
        detectTrackerEnvironment(root, () => null),
        "quest",
      );
      expect(entry?.initialized).toBeUndefined();
      expect(entry?.marker).toBeUndefined();
      expect(entry?.dataDirectoryKind).toBeUndefined();
    } finally {
      restore();
    }
  });

  test("an EACCES on the MARKER inside a readable .opum/tasks is unreadable, not 'not initialized' (review (a))", async () => {
    scratch();
    mkdirSync(join(root, QUEST_NEW_DATA_DIRECTORY), { recursive: true });
    writeFileSync(join(root, QUEST_NEW_DATA_DIRECTORY, "workspace.toml"), "schemaVersion = 1\n");
    // The classifier stats .opum/tasks itself (search on .opum suffices), but the marker read
    // needs search on .opum/tasks. existsSync would swallow that EACCES and report the workspace
    // as not initialized; hasFile throws, and the adapter reports it as unreadable.
    chmodSync(join(root, QUEST_NEW_DATA_DIRECTORY), 0o000);
    try {
      expect(
        trackerEntry(
          detectTrackerEnvironment(root, () => null),
          "quest",
        )?.initialized,
      ).toBeUndefined();
      const error = await createQuestAdapter(root, {
        spawn: async () => {
          throw new Error("spawn reached");
        },
        binary: "opum-tasks",
      })
        .probe()
        .then(
          () => null,
          (cause: unknown) => cause,
        );
      expect(error).toBeInstanceOf(LoreError);
      expect((error as LoreError).type).toBe("denied");
      expect((error as LoreError).message).toContain("could not be read");
    } finally {
      chmodSync(join(root, QUEST_NEW_DATA_DIRECTORY), 0o755);
    }
  });

  test("an EACCES on the LEGACY .quest/workspace.toml marker is unreadable, not 'not initialized' (OCTX-906)", async () => {
    scratch();
    mkdirSync(join(root, QUEST_LEGACY_DATA_DIRECTORY), { recursive: true });
    writeFileSync(join(root, QUEST_LEGACY_DATA_DIRECTORY, "workspace.toml"), "schemaVersion = 1\n");
    // The same marker read as the new layout, on the legacy path: removing search on .quest makes
    // the marker's EACCES visible to hasFile, and the classifier must report unknown, not absent.
    chmodSync(join(root, QUEST_LEGACY_DATA_DIRECTORY), 0o000);
    try {
      expect(
        trackerEntry(
          detectTrackerEnvironment(root, () => null),
          "quest",
        )?.initialized,
      ).toBeUndefined();
      const error = await createQuestAdapter(root, {
        spawn: async () => {
          throw new Error("spawn reached");
        },
        binary: "opum-tasks",
      })
        .probe()
        .then(
          () => null,
          (cause: unknown) => cause,
        );
      expect(error).toBeInstanceOf(LoreError);
      expect((error as LoreError).type).toBe("denied");
      expect((error as LoreError).message).toContain("could not be read");
    } finally {
      chmodSync(join(root, QUEST_LEGACY_DATA_DIRECTORY), 0o755);
    }
  });

  test("the adapter's probe rejects with a LoreError, not a raw Node error", async () => {
    unreadable();
    try {
      const error = await createQuestAdapter(root, {
        spawn: async () => {
          throw new Error("spawn reached");
        },
        binary: "opum-tasks",
      })
        .probe()
        .then(
          () => null,
          (cause: unknown) => cause,
        );
      expect(error).toBeInstanceOf(LoreError);
      expect((error as LoreError).type).toBe("denied");
      expect((error as LoreError).message).toContain("could not be read");
    } finally {
      restore();
    }
  });
});

describePosix("the quest ELOOP marker is unreadable (POSIX)", () => {
  test("a self-symlinked .quest (ELOOP) is unreadable: detection unknown, adapter validation (review B1)", async () => {
    scratch();
    // The link's target is its own name, so every stat loop: ELOOP, not EACCES. This also covers
    // the non-denied arm of the adapter's mapping.
    symlinkSync(QUEST_LEGACY_DATA_DIRECTORY, join(root, QUEST_LEGACY_DATA_DIRECTORY));
    expect(
      trackerEntry(
        detectTrackerEnvironment(root, () => null),
        "quest",
      )?.initialized,
    ).toBeUndefined();
    const error = await createQuestAdapter(root, {
      spawn: async () => {
        throw new Error("spawn reached");
      },
      binary: "opum-tasks",
    })
      .probe()
      .then(
        () => null,
        (cause: unknown) => cause,
      );
    expect(error).toBeInstanceOf(LoreError);
    expect((error as LoreError).type).toBe("validation");
    expect((error as LoreError).message).toContain("could not be read");
  });
});

describe("the both-present notice latches across adapters for one root", () => {
  test("two adapters for one root emit ONE line on the real stderr", async () => {
    scratch();
    mkdirSync(join(root, QUEST_NEW_DATA_DIRECTORY), { recursive: true });
    mkdirSync(join(root, QUEST_LEGACY_DATA_DIRECTORY), { recursive: true });
    writeFileSync(join(root, QUEST_NEW_DATA_DIRECTORY, "workspace.toml"), "schemaVersion = 1\n");
    const write = spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      const spawn = async () => {
        throw new Error("spawn reached");
      };
      // Production builds SEVERAL adapters per run (sync's two reconcile reads; retrieval's
      // stale-index path). The module-scoped latch must stop the second from printing again.
      const first = createQuestAdapter(root, { spawn, binary: "opum-tasks" });
      const second = createQuestAdapter(root, { spawn, binary: "opum-tasks" });
      await first.probe().catch(() => {});
      await second.probe().catch(() => {});
      const notices = write.mock.calls.filter(([line]) => String(line).includes("both the legacy"));
      expect(notices.length).toBe(1);
    } finally {
      write.mockRestore();
    }
  });

  test("a SYMLINKED root spelling emits ONE line (N3, OCTX-899: realpath, not resolve)", async () => {
    scratch();
    mkdirSync(join(root, QUEST_NEW_DATA_DIRECTORY), { recursive: true });
    mkdirSync(join(root, QUEST_LEGACY_DATA_DIRECTORY), { recursive: true });
    writeFileSync(join(root, QUEST_NEW_DATA_DIRECTORY, "workspace.toml"), "schemaVersion = 1\n");
    const linkDir = mkdtempSync(join(tmpdir(), "octx899-link-"));
    const link = join(linkDir, "root-link");
    symlinkSync(root, link);
    const write = spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      const spawn = async () => {
        throw new Error("spawn reached");
      };
      // A symlink resolves to the same directory under realpath but NOT under path.resolve, so
      // this discriminates the two: only realpath collapses it.
      const first = createQuestAdapter(root, { spawn, binary: "opum-tasks" });
      const second = createQuestAdapter(link, { spawn, binary: "opum-tasks" });
      await first.probe().catch(() => {});
      await second.probe().catch(() => {});
      const notices = write.mock.calls.filter(([line]) => String(line).includes("both the legacy"));
      expect(notices.length).toBe(1);
    } finally {
      write.mockRestore();
      rmSync(linkDir, { recursive: true, force: true });
    }
  });

  test("two SPELLINGS of one root emit ONE line (N3, OCTX-899)", async () => {
    scratch();
    mkdirSync(join(root, QUEST_NEW_DATA_DIRECTORY), { recursive: true });
    mkdirSync(join(root, QUEST_LEGACY_DATA_DIRECTORY), { recursive: true });
    writeFileSync(join(root, QUEST_NEW_DATA_DIRECTORY, "workspace.toml"), "schemaVersion = 1\n");
    const write = spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      const spawn = async () => {
        throw new Error("spawn reached");
      };
      // `$root/.` and `$root` are the same directory. The latch keys on the resolved real path,
      // so the second spelling does not print again.
      const first = createQuestAdapter(root, { spawn, binary: "opum-tasks" });
      const second = createQuestAdapter(`${root}/.`, { spawn, binary: "opum-tasks" });
      await first.probe().catch(() => {});
      await second.probe().catch(() => {});
      const notices = write.mock.calls.filter(([line]) => String(line).includes("both the legacy"));
      expect(notices.length).toBe(1);
    } finally {
      write.mockRestore();
    }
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

describe("lore init's readiness probe follows the active data directory", () => {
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

  test("the entry carries the data-directory kind the readiness remedy branches on (DEC-317 a14)", () => {
    scratch();
    const kind = () => trackerEntry(detectTrackerEnvironment(root, which), "quest")?.dataDirectoryKind;
    expect(kind()).toBe("none");
    mkdirSync(join(root, QUEST_LEGACY_DATA_DIRECTORY), { recursive: true });
    expect(kind()).toBe("legacy");
    mkdirSync(join(root, QUEST_NEW_DATA_DIRECTORY), { recursive: true });
    expect(kind()).toBe("both");
    rmSync(join(root, QUEST_LEGACY_DATA_DIRECTORY), { recursive: true });
    expect(kind()).toBe("new");
  });

  test("a legacy marker beside an EMPTY .opum/tasks/ is NOT ready (the active marker is missing)", () => {
    scratch();
    mkdirSync(join(root, QUEST_LEGACY_DATA_DIRECTORY), { recursive: true });
    writeFileSync(join(root, QUEST_LEGACY_DATA_DIRECTORY, "workspace.toml"), "schemaVersion = 1\n");
    mkdirSync(join(root, QUEST_NEW_DATA_DIRECTORY), { recursive: true });
    // both -> the active directory is .opum/tasks/, so readiness and the adapter gate agree on false
    expect(initialized()).toBe(false);
  });
});
