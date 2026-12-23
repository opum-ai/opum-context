/**
 * OCTX-958: text generated into a file names `opum-context`, whatever name the program was started
 * with, and a repository that 0.15.1 wrote with `lore` in it behaves as before and is not rewritten.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { detectTrackerEnvironment } from "../src/adapters/tracker-environment";
import { runCheck } from "../src/commands/check";
import { runInit } from "../src/commands/init";
import { runNew } from "../src/commands/new";
import { runScaffold } from "../src/commands/scaffold";
import { runSync } from "../src/commands/sync";
import type { OutputContext } from "../src/output";
import { capture, cleanGitSpawn, expectError, fakeAdapter } from "./helpers";

const JSON_CTX: OutputContext = { mode: "json", color: false };
const CLOCK = (): Date => new Date("2026-07-11T12:00:00Z");
const NEW_COMMAND = /opum-context (?=(?:init|sync|check|types|supersede|scaffold)\b)/g;
const OLD_COMMAND = /\blore (?:init|sync|check|types|supersede|scaffold)\b/;

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "octx958-names-"));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

const read = (path: string): string => readFileSync(join(root, path), "utf8");

function init(): string {
  const stdout = capture();
  const code = runInit({
    root,
    output: JSON_CTX,
    args: ["--allow-no-git", "--no-tracker"],
    clock: CLOCK,
    trackerEnvironment: () => detectTrackerEnvironment(root, () => null),
    stdout,
    stderr: capture(),
  });
  expect(code).toBe(0);
  return stdout.text();
}

async function sync(): Promise<string> {
  const stdout = capture();
  const code = await runSync({
    root,
    output: JSON_CTX,
    args: [],
    stdout,
    stderr: capture(),
    adapter: fakeAdapter([]),
    gitAdapter: { history: () => [] },
    resolveHead: () => "0".repeat(40),
    gitSpawn: cleanGitSpawn(),
    backend: "backlog",
  });
  expect(code).toBe(0);
  return stdout.text();
}

async function check(): Promise<{ code: number; stdout: string }> {
  const stdout = capture();
  const code = await runCheck({
    root,
    output: JSON_CTX,
    args: ["--strict"],
    stdout,
    stderr: capture(),
    headCommitDate: () => null,
  });
  return { code, stdout: stdout.text() };
}

const WRITTEN_BY_INIT = ["docs/index.md", ".opum/context/config.toml", ".opum/context/profile.toml"];
const WRITTEN_BY_NEW = ["docs/constitution/rules.md", "docs/constants/values.md"];

/** A repository as `init` and `new` write it today. */
function build(): void {
  mkdirSync(root, { recursive: true });
  init();
  for (const [type, title] of [
    ["constitution", "Rules"],
    ["constants", "Values"],
  ] as const) {
    expect(
      runNew({ root, output: JSON_CTX, args: [type, title], clock: CLOCK, stdout: capture(), stderr: capture() }),
    ).toBe(0);
  }
}

describe("generated files name opum-context", () => {
  test("init and new write no `lore` command", () => {
    build();
    for (const path of [...WRITTEN_BY_INIT, ...WRITTEN_BY_NEW]) {
      expect(read(path)).not.toMatch(OLD_COMMAND);
      expect(read(path)).toContain("opum-context");
    }
  });

  test("a repository with the old sentences gives the same check, sync and init result and keeps its bytes", async () => {
    build();
    await sync();
    const current = { check: await check(), sync: await sync(), init: init() };

    const old = new Map<string, string>();
    for (const path of [...WRITTEN_BY_INIT, ...WRITTEN_BY_NEW]) {
      const contents = read(path).replace(NEW_COMMAND, "lore ");
      expect(contents).toMatch(OLD_COMMAND);
      writeFileSync(join(root, path), contents);
      old.set(path, contents);
    }

    expect(await check()).toEqual(current.check);
    expect(await sync()).toBe(current.sync);
    expect(init()).toBe(current.init);
    for (const [path, contents] of old) expect(read(path)).toBe(contents);
  });
});

describe("scaffold accepts the old header", () => {
  const HEADED = {
    mkdocs: ["mkdocs.yml"],
    docusaurus: ["website/docusaurus.config.js", "website/sidebars.js"],
    obsidian: ["docs/.obsidian/.gitignore"],
  } as const;

  for (const [target, paths] of Object.entries(HEADED)) {
    const scaffold = (): { files: unknown[] } => {
      const stdout = capture();
      expect(runScaffold({ root, output: JSON_CTX, args: [target], clock: CLOCK, stdout })).toBe(0);
      return JSON.parse(stdout.text()).data;
    };
    const writeOld = (): Map<string, string> => {
      build();
      scaffold();
      const old = new Map<string, string>();
      for (const path of paths) {
        expect(read(path)).toContain(`Generated once by \`opum-context scaffold ${target}\``);
        const contents = read(path).replace("`opum-context scaffold ", "`lore scaffold ");
        writeFileSync(join(root, path), contents);
        old.set(path, contents);
      }
      return old;
    };

    test(`${target}: an untouched old header is unchanged and not rewritten`, () => {
      const old = writeOld();
      expect(scaffold().files).toEqual([]);
      for (const [path, contents] of old) expect(read(path)).toBe(contents);
    });

    test(`${target}: an old header and one changed byte is a conflict`, () => {
      for (const [path, contents] of writeOld()) {
        writeFileSync(join(root, path), `${contents} `);
        expectError("conflict", () =>
          runScaffold({ root, output: JSON_CTX, args: [target], clock: CLOCK, stdout: capture() }),
        );
        expect(existsSync(join(root, path))).toBe(true);
        expect(read(path)).toBe(`${contents} `);
        writeFileSync(join(root, path), contents);
      }
    });
  }
});
