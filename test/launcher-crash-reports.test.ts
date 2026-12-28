import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeScratch } from "./helpers";

/**
 * The programs send no crash reports: what the launcher gives the program. The real launcher runs
 * under Node with a `--require` preload that runs the stand-in program through Node, so the stand-in
 * reports the environment it really received, on every system. The preload can also make the
 * launcher take its Windows path; on a POSIX host two spellings of a name then both arrive, which is
 * what the launcher must prevent.
 */

const ROOT = join(import.meta.dir, "..");
const ON_WINDOWS = process.platform === "win32";

const PRELOAD = `"use strict";
const childProcess = require("node:child_process");
const realSpawn = childProcess.spawn.bind(childProcess);
if (process.env.LAUNCHER_AS_WINDOWS === "1") {
  Object.defineProperty(process, "platform", { value: "win32", configurable: true });
}
childProcess.spawn = (command, args, options) =>
  realSpawn(process.execPath, [command, ...args], options);
`;

const STAND_IN = "process.stdout.write(JSON.stringify({ env: process.env, parent: process.ppid }));\n";

const SETTING = /^bun_(enable_crash_reporting|crash_report_url)$/i;

let work: string;
beforeEach(() => {
  work = realpathSync(mkdtempSync(join(tmpdir(), "launcher-env-")));
});
afterEach(() => removeScratch(work), 60_000);

function received(set: Record<string, string>, options: { asWindows?: boolean; alias?: boolean } = {}) {
  const platform = options.asWindows ? "win32" : process.platform;
  const modules = join(work, "node_modules", "@opum-ai");
  const name = `context-${platform}-${process.arch}`;
  const program = join(modules, name, "bin");
  mkdirSync(program, { recursive: true });
  writeFileSync(join(modules, name, "package.json"), JSON.stringify({ name: `@opum-ai/${name}`, version: "0.0.0" }));
  writeFileSync(join(program, platform === "win32" ? "opum-context.exe" : "opum-context"), STAND_IN);
  const module = join(modules, "context", "bin");
  mkdirSync(module, { recursive: true });
  copyFileSync(join(ROOT, "bin", "opum-context.cjs"), join(module, "opum-context.cjs"));
  let entry = join(module, "opum-context.cjs");
  if (options.alias) {
    const alias = join(modules, "lore", "bin");
    mkdirSync(alias, { recursive: true });
    entry = join(alias, "lore.cjs");
    copyFileSync(join(ROOT, "npm", "lore-alias", "bin", "lore.cjs"), entry);
  }
  const preload = join(work, "preload.cjs");
  writeFileSync(preload, PRELOAD);

  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && !SETTING.test(key)) env[key] = value;
  }
  delete env.OPUM_CONTEXT_LIFELINE;
  Object.assign(env, set);
  env.LAUNCHER_AS_WINDOWS = options.asWindows ? "1" : "0";

  const result = Bun.spawnSync(["node", "--require", preload, entry], {
    env,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  expect(result.stderr.toString()).toBe("");
  expect(result.exitCode).toBe(0);
  const seen = JSON.parse(result.stdout.toString()) as {
    env: Record<string, string>;
    parent: number;
  };
  return {
    ...seen,
    settings: Object.entries(seen.env).filter(([key]) => SETTING.test(key)),
  };
}

const OFF: [string, string][] = [["BUN_ENABLE_CRASH_REPORTING", "0"]];
const ASKED_ON = {
  BUN_ENABLE_CRASH_REPORTING: "1",
  BUN_CRASH_REPORT_URL: "http://127.0.0.1:9",
};

describe("the launcher starts the program with crash reports off", () => {
  for (const asWindows of [false, true]) {
    const on = asWindows ? "on the Windows path" : "on this system";

    test(`${on}, with nothing set by the user`, () => {
      expect(received({}, { asWindows }).settings).toEqual(OFF);
    });

    test(`${on}, over the user's own values`, () => {
      const seen = received({ ...ASKED_ON, LAUNCHER_OTHER: "kept" }, { asWindows });
      expect(seen.settings).toEqual(OFF);
      expect(seen.env.LAUNCHER_OTHER).toBe("kept");
    });

    test(`${on}, through the lore alias`, () => {
      expect(received(ASKED_ON, { asWindows, alias: true }).settings).toEqual(OFF);
    });
  }

  test("on the Windows path, over values in another letter case", () => {
    const seen = received(
      {
        bun_enable_crash_reporting: "1",
        Bun_Crash_Report_Url: "http://127.0.0.1:9",
      },
      { asWindows: true },
    );
    expect(seen.settings).toEqual(OFF);
  });

  test("the Windows path adds no lifeline setting and passes a user's own on", () => {
    expect(received({}, { asWindows: true }).env.OPUM_CONTEXT_LIFELINE).toBeUndefined();
    expect(received({ OPUM_CONTEXT_LIFELINE: "as-set" }, { asWindows: true }).env.OPUM_CONTEXT_LIFELINE).toBe("as-set");
  });

  test.skipIf(ON_WINDOWS)("elsewhere the lifeline setting is as before", () => {
    const seen = received({ OPUM_CONTEXT_LIFELINE: "stale" });
    expect(seen.env.OPUM_CONTEXT_LIFELINE).toMatch(new RegExp(`^${seen.parent}:(own|shared)$`));
  });
});
