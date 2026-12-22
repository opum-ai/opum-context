/**
 * OCTX-958: a STORED task-read warning (explorer page and digest, search index, JSON) keeps the fixed
 * name `opum-tasks init`; only the PRINTED warning names the Tasks command the user has.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createQuestAdapter } from "../src/adapters/quest";
import { loadBundle } from "../src/core/bundle";
import { setStartedName } from "../src/core/command-name";
import {
  EXPECTED_LADYBUG_STORAGE_VERSION,
  EXPECTED_LADYBUG_VERSION,
  type LadybugDatabaseVerification,
  type LadybugNativeDriver,
} from "../src/core/ladybug-native";
import { LEGACY_ALIAS_MARKER } from "../src/core/legacy-alias";
import { query } from "../src/core/query";
import { loadRetrievalGraph } from "../src/core/retrieval";
import { LoreError, WarningCollector } from "../src/errors";
import { gitRun } from "./helpers";

const CLI_ENTRY = join(import.meta.dir, "..", "src", "cli.ts");
const posixDescribe = process.platform === "win32" ? describe.skip : describe;
const STORED = "run `opum-tasks init` to connect Opum Tasks";

const roots: string[] = [];
afterEach(() => {
  setStartedName(false);
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

interface Fixture {
  readonly root: string;
  readonly bin: string;
}

function writeExecutable(path: string, contents: string): void {
  writeFileSync(path, contents);
  chmodSync(path, 0o755);
}

function run(fx: Fixture, legacy: boolean, args: readonly string[]) {
  const marker = legacy ? [LEGACY_ALIAS_MARKER] : [];
  const result = Bun.spawnSync([process.execPath, CLI_ENTRY, ...marker, ...args], {
    cwd: fx.root,
    env: { ...process.env, PATH: fx.bin },
    stdout: "pipe",
    stderr: "pipe",
  });
  return { code: result.exitCode, stdout: result.stdout.toString("utf8"), stderr: result.stderr.toString("utf8") };
}

const PAGE = "---\ntype: Arc\ntitle: Work\nsummary: Work tracked by tasks.\ntasks:\n  - T-1\n---\n# Work\n";

/** Context alone: a git repository with a page that links a task, and only git on PATH. */
function fixture(): Fixture {
  const base = mkdtempSync(join(tmpdir(), "octx958-stored-"));
  roots.push(base);
  const root = join(base, "repo");
  const bin = join(base, "bin");
  mkdirSync(root);
  mkdirSync(bin);
  const git = Bun.which("git");
  if (git === null) throw new Error("git is required");
  writeExecutable(join(bin, "git"), `#!/bin/sh\nexec '${git}' "$@"\n`);
  gitRun(root, ["init", "-q"]);
  const fx = { root, bin };
  expect(run(fx, false, ["init", "--yes"]).code).toBe(0);
  mkdirSync(join(root, "docs", "stories"), { recursive: true });
  writeFileSync(join(root, "docs", "stories", "work.md"), PAGE);
  return fx;
}

function addQuestOnly(fx: Fixture): void {
  writeExecutable(join(fx.bin, "quest"), "#!/bin/sh\nexit 2\n");
}

posixDescribe("OCTX-958 stored warnings keep the fixed name", () => {
  test("explorer writes the same bytes and digest under both start names", () => {
    const fx = fixture();
    const make = (legacy: boolean) => {
      const result = run(fx, legacy, ["explorer", "--out", "page.html", "--force", "--json"]);
      expect(result.code).toBe(0);
      const data = JSON.parse(result.stdout).data as { digest: string; byteLength: number };
      return { digest: data.digest, byteLength: data.byteLength, html: readFileSync(join(fx.root, "page.html")) };
    };
    const modern = make(false);
    const legacy = make(true);
    expect(legacy.digest).toBe(modern.digest);
    expect(legacy.byteLength).toBe(modern.byteLength);
    expect(legacy.html.equals(modern.html)).toBe(true);
    const encoded = /atob\("([A-Za-z0-9+/=]+)"\)/u.exec(modern.html.toString("utf8"))?.[1] ?? "";
    expect(Buffer.from(encoded, "base64").toString("utf8")).toContain(STORED);
  }, 60_000);

  // One layer below the CLI, with a stand-in driver, so the stored index is exercised on a machine
  // where the native one cannot load. The lifecycle, its stored warnings and the printing are real.
  for (const [writer, reader, printed] of [
    [true, false, "opum-tasks"],
    [false, true, "quest"],
  ] as const) {
    test(`an index written under ${writer ? "lore" : "opum-context"} prints \`${printed} init\` when read under the other name`, async () => {
      const fx = fixture();
      let builds = 0;
      let stored: readonly string[] = [];
      const facts = {} as LadybugDatabaseVerification;
      const driver: LadybugNativeDriver = {
        LADYBUG_VERSION: EXPECTED_LADYBUG_VERSION,
        LADYBUG_STORAGE_VERSION: EXPECTED_LADYBUG_STORAGE_VERSION,
        buildLadybugDatabase: async (path) => {
          builds += 1;
          writeFileSync(path, "stand-in");
        },
        verifyLadybugDatabase: async () => facts,
        verifyLadybugDatabaseMetadata: async (_path, expected) => expected,
        readLadybugBundleGraph: async () => loadBundle(join(fx.root, "docs")),
        openLadybugIndexedReader: (_path, source) => {
          stored = source.warnings;
          return {
            readBundleGraph: async () => loadBundle(join(fx.root, "docs")),
            readConceptBody: async () => undefined,
            query: async (options) => query(loadBundle(join(fx.root, "docs")), options),
            close: async () => {},
          };
        },
      };
      const read = async (legacy: boolean): Promise<string> => {
        setStartedName(legacy);
        const warnings = new WarningCollector();
        const graph = await loadRetrievalGraph({ root: fx.root, warnings, loadNativeDriver: async () => driver });
        expect(graph.backend).toBe("indexed");
        await graph.dispose?.();
        let printedText = "";
        warnings.flush({ stderr: { write: (chunk: string) => (printedText += chunk) } });
        return printedText;
      };
      const path = process.env.PATH;
      process.env.PATH = fx.bin;
      try {
        await read(writer);
        const second = await read(reader);
        expect(builds).toBe(1);
        expect(stored.join("\n")).toContain(STORED);
        expect(second).toContain(`run \`${printed} init\` to connect Opum Tasks`);
        expect(second.split("to connect Opum Tasks")).toHaveLength(2);
      } finally {
        process.env.PATH = path;
      }
    }, 60_000);
  }

  test("the printed warning names `quest` when only `quest` is on PATH, on every read route", () => {
    const fx = fixture();
    addQuestOnly(fx);
    for (const args of [
      ["query", "--json"],
      ["query", "--json"],
      ["export", "--json"],
      ["graph", "--json"],
      ["explorer", "--json"],
    ]) {
      const result = run(fx, false, args);
      expect(result.code).toBe(0);
      expect(result.stderr).toContain("run `quest init` to connect Opum Tasks");
      expect(result.stderr).not.toContain("opum-tasks init");
    }
  }, 60_000);

  test("a workspace member's printed warning names the command in use", () => {
    const fx = fixture();
    addQuestOnly(fx);
    const member = join(fx.root, "members", "alpha");
    mkdirSync(join(member, "docs", "stories"), { recursive: true });
    gitRun(member, ["init", "-q"]);
    writeFileSync(join(member, "docs", "stories", "work.md"), PAGE);
    writeFileSync(
      join(fx.root, "workspace.json"),
      JSON.stringify({
        schemaVersion: "lore-workspace-manifest/1",
        workspaceId: "fixture",
        members: [{ memberId: "alpha", locator: "members/alpha", displayName: "Alpha", expectedRef: null }],
        links: [],
      }),
    );
    const result = run(fx, false, ["graph", "--workspace", "workspace.json", "--json"]);
    expect(result.code).toBe(0);
    expect(result.stderr).toContain("[alpha] task links could not be resolved");
    expect(result.stderr).toContain("run `quest init` to connect Opum Tasks");
  }, 60_000);

  test("the init deprecation line uses the started name", () => {
    const fx = fixture();
    for (const [legacy, name] of [
      [false, "opum-context"],
      [true, "lore"],
    ] as const) {
      const result = run(fx, legacy, ["init", "--yes", "--install-tracker"]);
      expect(result.stderr).toContain(`deprecation: ${name} no longer installs tracker CLIs`);
    }
  }, 60_000);

  test("the write refusals name the paired Tasks command when none is found", () => {
    for (const [legacy, command] of [
      [false, "opum-tasks"],
      [true, "quest"],
    ] as const) {
      // Only the legacy-only refusal names a command; the both-folders hint has none.
      const root = mkdtempSync(join(tmpdir(), "octx958-write-"));
      roots.push(root);
      mkdirSync(join(root, ".quest"));
      setStartedName(legacy);
      const adapter = createQuestAdapter(root, { which: () => null, actor: { id: "a", kind: "human" } });
      let error: unknown;
      try {
        adapter.assertWriteReady?.();
      } catch (cause) {
        error = cause;
      }
      expect(error).toBeInstanceOf(LoreError);
      expect((error as LoreError).hint).toContain(`\`${command} migrate\``);
    }
  });
});
