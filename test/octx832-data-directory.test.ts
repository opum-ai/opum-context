/**
 * OCTX-832 (DEC-305 (11), DEC-317 Q3 and (a9)): the data-directory resolver and the dormant legacy
 * write guard. The pure policy is tested without a directory; the probe against real layouts; and
 * `run()` end to end with the guard override the production entry never passes.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dataPath, resolveDataDirectory, resolveDataDirectorySync } from "../src/adapters/data-directory";
import { run } from "../src/cli";
import {
  activeDataDirectory,
  classifyDataDirectory,
  type DataDirectoryKind,
  legacyOnlyWriteMessage,
  rebaseDataPath,
} from "../src/core/data-directory";
import { BOTH_FOLDERS_HEAD, BOTH_FOLDERS_HINT } from "../src/core/leftover-folder";
import {
  bothPresentReadApplies,
  COMMAND_CLASSES,
  isWriteCommand,
  LEGACY_WRITE_GUARD_ACTIVE,
  legacyOnlyWriteRefusal,
} from "../src/core/legacy-write-guard";
import { manifestCommandNames } from "../src/core/manifest";

const roots: string[] = [];
function repo(layout: { legacy?: boolean; next?: boolean }): string {
  const root = mkdtempSync(join(tmpdir(), "octx832-"));
  roots.push(root);
  if (layout.legacy) mkdirSync(join(root, ".lore"), { recursive: true });
  if (layout.next) mkdirSync(join(root, ".opum", "context"), { recursive: true });
  return root;
}
afterEach(() => {
  for (const root of roots.splice(0)) {
    try {
      chmodSync(join(root, ".opum"), 0o755);
    } catch {
      // Not every layout has one.
    }
    rmSync(root, { recursive: true, force: true });
  }
});

function sink() {
  const chunks: string[] = [];
  return { write: (s: string) => void chunks.push(s), text: () => chunks.join("") };
}
async function invoke(root: string, args: readonly string[]) {
  const stdout = sink();
  const stderr = sink();
  const code = await run(["bun", "lore", ...args], { cwd: root, stdout, stderr, isTTY: false });
  return { code, stdout: stdout.text(), stderr: stderr.text() };
}

const KINDS: DataDirectoryKind[] = ["new", "legacy", "both", "none"];

/** The two layouts the guard refuses, with the classification it reads for each. */
const REFUSED_LAYOUTS: ReadonlyArray<{
  layout: { legacy?: boolean; next?: boolean };
  kind: DataDirectoryKind;
}> = [
  { layout: { legacy: true }, kind: "legacy" },
  { layout: { legacy: true, next: true }, kind: "both" },
];

describe("classification", () => {
  test("covers new, legacy, both and none", () => {
    expect(classifyDataDirectory({ hasNew: true, hasLegacy: false })).toBe("new");
    expect(classifyDataDirectory({ hasNew: false, hasLegacy: true })).toBe("legacy");
    expect(classifyDataDirectory({ hasNew: true, hasLegacy: true })).toBe("both");
    expect(classifyDataDirectory({ hasNew: false, hasLegacy: false })).toBe("none");
  });

  test("the active directory is the legacy one only for a legacy-only repository (OCTX-833)", () => {
    expect(activeDataDirectory("new")).toBe(".opum/context");
    expect(activeDataDirectory("both")).toBe(".opum/context");
    expect(activeDataDirectory("legacy")).toBe(".lore");
    // `none` starts the new layout: with the guard live a first write that made `.lore/` would make
    // the very next command refuse.
    expect(activeDataDirectory("none")).toBe(".opum/context");
  });

  test("rebaseDataPath is a 1:1 prefix swap and leaves other paths alone (OCTX-833)", () => {
    expect(rebaseDataPath("new", ".lore/config.toml")).toBe(".opum/context/config.toml");
    expect(rebaseDataPath("none", ".lore/cache/graph/ladybug/1")).toBe(".opum/context/cache/graph/ladybug/1");
    expect(rebaseDataPath("both", ".lore")).toBe(".opum/context");
    expect(rebaseDataPath("legacy", ".lore/config.toml")).toBe(".lore/config.toml");
    expect(rebaseDataPath("new", "docs/.lore-note.md")).toBe("docs/.lore-note.md");
    expect(rebaseDataPath("new", ".lore-sync-tmp-1")).toBe(".lore-sync-tmp-1");
  });
});

describe("the synchronous probe (OCTX-833)", () => {
  test("agrees with the async probe on all four layouts and is never cached", async () => {
    for (const layout of [{ next: true }, { legacy: true }, { legacy: true, next: true }, {}]) {
      const root = repo(layout);
      expect(resolveDataDirectorySync(root)).toBe(await resolveDataDirectory(root));
    }
    const root = repo({});
    expect(dataPath(root, ".lore/config.toml")).toBe(".opum/context/config.toml");
    mkdirSync(join(root, ".lore"));
    expect(dataPath(root, ".lore/config.toml")).toBe(".lore/config.toml");
  });
});

describe("the probe", () => {
  test("reads the filesystem for each of the four layouts", async () => {
    expect(await resolveDataDirectory(repo({ next: true }))).toBe("new");
    expect(await resolveDataDirectory(repo({ legacy: true }))).toBe("legacy");
    expect(await resolveDataDirectory(repo({ legacy: true, next: true }))).toBe("both");
    expect(await resolveDataDirectory(repo({}))).toBe("none");
  });

  test("a file named .lore is not a data directory, and a file named .opum is not a parent", async () => {
    const root = repo({});
    writeFileSync(join(root, ".lore"), "x");
    writeFileSync(join(root, ".opum"), "x");
    expect(await resolveDataDirectory(root)).toBe("none");
  });

  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "anything but ENOENT and ENOTDIR surfaces rather than reading as absent",
    async () => {
      const root = repo({ next: true });
      chmodSync(join(root, ".opum"), 0o000);
      await expect(resolveDataDirectory(root)).rejects.toMatchObject({ code: "EACCES" });
    },
  );
});

describe("help and guides with an unreadable data folder (OCTX-958)", () => {
  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "help and instructions exit 0 naming the new folder; a read of the repository still fails",
    async () => {
      const root = repo({ next: true });
      chmodSync(join(root, ".opum"), 0o000);
      for (const args of [["query", "--help"], ["help"], ["help", "--json"], ["instructions", "types"]]) {
        const result = await invoke(root, args);
        expect({ args, code: result.code, stderr: result.stderr }).toEqual({ args, code: 0, stderr: "" });
        expect(result.stdout).not.toContain(".lore/");
      }
      expect((await invoke(root, ["instructions", "types"])).stdout).toContain(".opum/context/");
      const check = await invoke(root, ["check"]);
      expect(check.code).not.toBe(0);
      expect(check.stderr).toContain("EACCES");
    },
  );
});

describe("the classification table", () => {
  test("names exactly the manifest's commands (a new command cannot escape classification)", () => {
    const manifest = new Set(manifestCommandNames());
    expect(manifest.size).toBeGreaterThanOrEqual(30); // a positive control: the manifest was read
    expect([...manifest].filter((name) => !(name in COMMAND_CLASSES))).toEqual([]);
    expect(Object.keys(COMMAND_CLASSES).filter((name) => !manifest.has(name))).toEqual([]);
  });

  test("every exemption carries a reason", () => {
    const exempt = Object.entries(COMMAND_CLASSES).filter(([, entry]) => entry.class === "exempt");
    expect(exempt.length).toBeGreaterThanOrEqual(4);
    expect(exempt.filter(([, entry]) => !entry.reason)).toEqual([]);
  });

  test("a write is a write, a dry run and a reader are not, and snapshot splits by verb", () => {
    for (const command of ["new", "link", "unlink", "schema", "scaffold"]) {
      expect(isWriteCommand(command, [])).toBe(true);
    }
    for (const command of ["replace", "rename", "supersede", "sync"]) {
      expect(isWriteCommand(command, ["a"])).toBe(true);
      expect(isWriteCommand(command, ["a", "--dry-run"])).toBe(false);
    }
    expect(isWriteCommand("snapshot", ["retain"])).toBe(true);
    expect(isWriteCommand("snapshot", ["delete", "x"])).toBe(true);
    expect(isWriteCommand("snapshot", ["list"])).toBe(false);
    for (const command of [
      "query",
      "pack",
      "read",
      "check",
      "validate",
      "rollup",
      "graph",
      "export",
      "explorer",
      "agent",
    ]) {
      expect(isWriteCommand(command, [])).toBe(false);
    }
    for (const command of ["init", "agents", "backlog", "cache", "help", "no-such-command"]) {
      expect(isWriteCommand(command, [])).toBe(false);
    }
  });
});

describe("the policy", () => {
  test("a write refuses on legacy-only and on both, never on new or none; a read never refuses", () => {
    const refusals = KINDS.map((kind) => legacyOnlyWriteRefusal("link", ["a", "t"], kind));
    expect(refusals).toEqual([null, legacyOnlyWriteMessage(), BOTH_FOLDERS_HEAD, null]);
    for (const kind of KINDS) expect(legacyOnlyWriteRefusal("query", ["x"], kind)).toBeNull();
  });

  test("the messages name the one command, and both paths with the by-hand instruction", () => {
    expect(legacyOnlyWriteMessage()).toContain("`opum-context migrate`");
    for (const message of [BOTH_FOLDERS_HEAD, BOTH_FOLDERS_HINT]) {
      expect(message).toContain(".lore/");
      expect(message).toContain(".opum/context/");
    }
    expect(BOTH_FOLDERS_HINT).toContain("by hand");
  });

  test("the both-present warning is for reads that read a repository, only", () => {
    expect(bothPresentReadApplies("query", ["x"])).toBe(true);
    expect(bothPresentReadApplies("link", ["a", "t"])).toBe(false);
    expect(bothPresentReadApplies("help", [])).toBe(false);
    expect(bothPresentReadApplies("instructions", [])).toBe(false);
    expect(bothPresentReadApplies("snapshot", ["list"])).toBe(true);
  });
});

describe("run() with the guard on", () => {
  test("a write on a legacy-only repository exits 6 drift naming migrate, in every output mode", async () => {
    const root = repo({ legacy: true });
    const json = await invoke(root, ["link", "a", "t", "--json"]);
    expect(json.code).toBe(6);
    expect(json.stdout).toBe("");
    expect(JSON.parse(json.stderr)).toMatchObject({ error_type: "drift" });
    expect(json.stderr).toContain("opum-context migrate");
    const plain = await invoke(root, ["link", "a", "t", "--plain"]);
    expect(plain.code).toBe(6);
    expect(plain.stderr).toContain("opum-context migrate");
  });

  test("a write on a both-present repository exits 6 drift naming both paths, in every output mode", async () => {
    const root = repo({ legacy: true, next: true });
    const json = await invoke(root, ["link", "a", "t", "--json"]);
    expect(json.code).toBe(6);
    expect(JSON.parse(json.stderr)).toMatchObject({ error_type: "drift" });
    expect(json.stderr).toContain(".lore/");
    expect(json.stderr).toContain(".opum/context/");
    const plain = await invoke(root, ["link", "a", "t", "--plain"]);
    expect(plain.code).toBe(6);
  });

  test("a malformed write exits 2 (usage) on both layouts the guard refuses, and a valid one still exits 6 (OCTX-833)", async () => {
    for (const { layout, kind } of REFUSED_LAYOUTS) {
      const root = repo(layout);
      // `lore new` with no type is the opum-tasks#19 shape: the usage error must win over the
      // repository-state refusal, or a caller whose command line is wrong is told to migrate.
      const malformed = await invoke(root, ["new", "--json"]);
      expect(malformed.code).toBe(2);
      expect(JSON.parse(malformed.stderr)).toMatchObject({ error_type: "usage" });
      // The control, in the SAME repository: a well-formed write is still refused, so the exit 2
      // above is the argument check winning, not the guard being absent. Assert the guard's own
      // message, not just exit 6: an unrelated drift error also exits 6, so a code-only control
      // would pass without the guard ever running.
      const expected = legacyOnlyWriteRefusal("link", ["a", "t", "--json"], kind);
      if (expected === null) throw new Error(`positive control: link on "${kind}" must be a refused write`);
      const valid = await invoke(root, ["link", "a", "t", "--json"]);
      expect({ layout: kind, stderr: valid.stderr }).toMatchObject({
        stderr: expect.stringContaining(expected),
      });
      expect(valid.code).toBe(6);
      expect(JSON.parse(valid.stderr)).toMatchObject({ error_type: "drift" });
    }
  });

  test("a read on a legacy-only repository is not refused", async () => {
    const result = await invoke(repo({ legacy: true }), ["types", "--json"]);
    expect(result.stderr).not.toContain("migrate");
    expect(result.code).toBe(0);
  });

  test("a read on a both-present repository prints one stderr line and leaves stdout untouched", async () => {
    const root = repo({ legacy: true, next: true });
    const both = await invoke(root, ["types", "--json"]);
    expect(both.code).toBe(0);
    // The both-present warning names what is not shown (OCTX-992); both folders are empty here.
    expect(both.stderr).toBe(
      "warning: both .lore/ and .opum/context/ exist; reading .opum/context/ only; every name in .lore/ is also in .opum/context/; contents and links were not compared, so remove nothing because of this.\n",
    );
    // The control: the same read in a legacy-only checkout prints no such line, so the notice is
    // about BOTH directories being present, not about the guard being live.
    const legacy = await invoke(repo({ legacy: true }), ["types", "--json"]);
    expect(legacy.stderr).not.toContain("every name in .lore/");
  });

  test("a new-only or empty repository is not refused", async () => {
    for (const layout of [{ next: true }, {}]) {
      const result = await invoke(repo(layout), ["link", "a", "t", "--json"]);
      expect(result.stderr).not.toContain("legacy .lore/");
      expect(result.stderr).not.toContain("Both the legacy");
    }
  });
});

describe("writer coverage: every declared writer is guarded (OCTX-833)", () => {
  // The minimal WELL-FORMED argv for each write command. Well-formed on purpose: a usage error
  // would exit 2 and prove nothing about the guard. A writer with no row here fails the coverage
  // assertion below, so a newly declared write command cannot ship without being exercised.
  const WRITE_ARGV: Readonly<Record<string, readonly string[]>> = {
    new: ["adr", "A title"],
    replace: ["old", "new"],
    rename: ["adr/0001-a", "adr/0002-b"],
    supersede: ["adr/0001-a", "adr/0002-b"],
    link: ["adr/0001-a", "TASK-1"],
    unlink: ["adr/0001-a", "TASK-1"],
    sync: [],
    schema: ["export"],
    scaffold: ["mkdocs"],
    snapshot: ["retain"],
  };

  const writers = Object.entries(COMMAND_CLASSES)
    .filter(([, entry]) => entry.class === "write")
    .map(([name]) => name)
    .sort();

  test("every declared writer has an argv row, and every row is a declared writer", () => {
    expect(writers.length).toBeGreaterThanOrEqual(10); // positive control: the table was read
    expect(writers.filter((name) => !(name in WRITE_ARGV))).toEqual([]);
    expect(Object.keys(WRITE_ARGV).filter((name) => !writers.includes(name))).toEqual([]);
  });

  // One test per writer, so a row that escapes the guard fails alone and the others stay green.
  for (const name of writers) {
    test(`${name} refuses with the guard's own message, on a legacy-only and a both-present repository`, async () => {
      const argv = WRITE_ARGV[name];
      if (argv === undefined) throw new Error(`no argv row for write command "${name}"`);
      for (const { layout, kind } of REFUSED_LAYOUTS) {
        const expected = legacyOnlyWriteRefusal(name, [...argv, "--json"], kind);
        // Positive control: the row must be a write the guard refuses, or the row asserts nothing.
        if (expected === null) throw new Error(`positive control: "${name}" must be a refused write on "${kind}"`);
        const result = await invoke(repo(layout), [name, ...argv, "--json"]);
        // The TEXT is the assertion, not the exit code alone: any unrelated drift error in the
        // fixture (a missing tracker, a sync drift) also exits 6, so a row asserting only
        // `code: 6` can pass without ever reaching the guard — certifying the failure it exists
        // to catch. Assert the message `legacyOnlyWriteRefusal` returns for this layout first,
        // whatever code the writer exits with.
        expect({ command: name, layout: kind, stderr: result.stderr }).toMatchObject({
          stderr: expect.stringContaining(expected),
        });
        expect({ command: name, layout: kind, code: result.code }).toMatchObject({ code: 6 });
      }
    });
  }
});

describe("the guard is live (OCTX-833 6/6)", () => {
  test("the source constant is on, and this test fails when it is off (DEC-317 (a9))", () => {
    expect(LEGACY_WRITE_GUARD_ACTIVE).toBe(true);
  });

  test("with no override anywhere, a write on a legacy-only repository is refused", async () => {
    const result = await invoke(repo({ legacy: true }), ["link", "a", "t", "--json"]);
    expect(result.code).toBe(6);
    expect(JSON.parse(result.stderr)).toMatchObject({ error_type: "drift" });
  });

  test("nothing but the constant reaches the guard (no override seam, env, config or tracker path)", () => {
    const source = readFileSync(join(import.meta.dir, "..", "src", "adapters", "data-directory.ts"), "utf8");
    const anchor = source.indexOf("export function assertWorkspaceWritable");
    expect(anchor).toBeGreaterThanOrEqual(0); // positive control: the anchor was found
    const guard = source.slice(anchor, anchor + 700);
    expect(guard).toContain("LEGACY_WRITE_GUARD_ACTIVE");
    expect(guard).not.toMatch(/process\.env|context\.env|config|active =/);
    // The seam is gone: no RunContext field and no cli.ts forwarding of one.
    const cli = readFileSync(join(import.meta.dir, "..", "src", "cli.ts"), "utf8");
    expect(cli).not.toContain("legacyWriteGuard");
  });
});
