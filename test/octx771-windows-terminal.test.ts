/**
 * octx771-windows-terminal.test.ts — the Windows launcher passes a real terminal on (OCTX-771).
 *
 * `spawnWindowsBinary` in `bin/opum-context.cjs` used to give stdout and stderr pipes unconditionally,
 * so a Windows Bun program never saw a terminal. Run the real launcher under Node with a `--require`
 * recorder that pretends to be win32: it replaces `process.platform`, `node:tty.isatty` (from
 * `OCTX771_ISATTY`) and `node:child_process.spawn` (records the stdio option, then runs the stub
 * binary with exactly that stdio through Node). This runs on every system; only the last test is
 * POSIX-only.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const LAUNCHER = join(import.meta.dir, "..", "bin", "opum-context.cjs");

const RECORDER = `"use strict";
const fs = require("node:fs");
const tty = require("node:tty");
const childProcess = require("node:child_process");
const realSpawn = childProcess.spawn.bind(childProcess);

if (process.env.OCTX771_FAKE_WIN32 === "1") {
  Object.defineProperty(process, "platform", { value: "win32", configurable: true });
}
if (process.env.OCTX771_ISATTY !== undefined) {
  const flags = process.env.OCTX771_ISATTY;
  tty.isatty = (fd) => (fd === 1 ? flags[0] === "1" : fd === 2 ? flags[1] === "1" : false);
}
childProcess.spawn = function recordedSpawn(command, args, options) {
  fs.writeFileSync(process.env.OCTX771_STDIO_FILE, JSON.stringify(options && options.stdio));
  const spawnArgs = Array.isArray(args) ? args : [];
  if (process.env.OCTX771_SPAWN_FAILS === "1") {
    return realSpawn(command + ".missing", spawnArgs, options);
  }
  return realSpawn(process.execPath, [command, ...spawnArgs], options);
};
`;

const STDOUT_BYTES = 1024 * 1024;
const STDOUT_HASH = "fbbab289f7f94b25736c58be46a994c441fd02552cc6022352e3d86d2fab7c83";
const STDERR_MARKER = "octx771-stderr-marker\n";

const BIG_STUB = [
  '"use strict";',
  `const data = Buffer.alloc(${STDOUT_BYTES});`,
  "for (let i = 0; i < data.length; i++) data[i] = i & 0xff;",
  "process.stdout.write(data);",
  `process.stderr.write(${JSON.stringify(STDERR_MARKER)});`,
  "process.exitCode = 7;",
  "",
].join("\n");

const COMBINATIONS = [
  { flags: "00", stdout: "pipe", stderr: "pipe" },
  { flags: "10", stdout: "inherit", stderr: "pipe" },
  { flags: "01", stdout: "pipe", stderr: "inherit" },
  { flags: "11", stdout: "inherit", stderr: "inherit" },
] as const;

interface RunOptions {
  fakeWin32: boolean;
  isatty?: string;
  spawnFails?: boolean;
  platform: string;
  binaryName: string;
  stubScript: string;
}

interface RunResult {
  stdout: Buffer;
  stderr: string;
  code: number;
  binPath: string;
}

let workDir: string;

beforeEach(() => {
  workDir = realpathSync(mkdtempSync(join(tmpdir(), "octx771-")));
});
afterEach(() => {
  rmSync(workDir, { recursive: true, force: true });
});

function runLauncher(options: RunOptions): RunResult {
  const pkgName = `@opum-ai/context-${options.platform}-${process.arch}`;
  const pkgDir = join(workDir, pkgName);
  mkdirSync(join(pkgDir, "bin"), { recursive: true });
  writeFileSync(join(pkgDir, "package.json"), JSON.stringify({ name: pkgName, version: "0.0.0" }));
  const binPath = join(pkgDir, "bin", options.binaryName);
  writeFileSync(binPath, options.stubScript);

  const recorder = join(workDir, "recorder.cjs");
  writeFileSync(recorder, RECORDER);
  const stdioFile = join(workDir, "stdio.json");
  rmSync(stdioFile, { force: true });

  // A copy inside the fixture keeps the repository's node_modules off Node's ancestor lookup path.
  const launcher = join(workDir, "launcher.cjs");
  copyFileSync(LAUNCHER, launcher);

  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) env[key] = value;
  }
  env.NODE_PATH = workDir;
  env.OCTX771_STDIO_FILE = stdioFile;
  env.OCTX771_FAKE_WIN32 = options.fakeWin32 ? "1" : "0";
  env.OCTX771_SPAWN_FAILS = options.spawnFails ? "1" : "0";
  if (options.isatty !== undefined) env.OCTX771_ISATTY = options.isatty;
  else delete env.OCTX771_ISATTY;

  const result = Bun.spawnSync(["node", "--require", recorder, launcher], {
    env,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    stdout: Buffer.from(result.stdout),
    stderr: result.stderr.toString("utf8"),
    code: result.exitCode,
    binPath,
  };
}

function recordedStdio(): unknown {
  const stdioFile = join(workDir, "stdio.json");
  expect(existsSync(stdioFile)).toBe(true);
  return JSON.parse(readFileSync(stdioFile, "utf8"));
}

function runWindows(flags: string, stubScript: string, spawnFails = false): RunResult {
  return runLauncher({
    fakeWin32: true,
    isatty: flags,
    spawnFails,
    platform: "win32",
    binaryName: "opum-context.exe",
    stubScript,
  });
}

describe("OCTX-771 — Windows stdio is decided for each output stream on its own", () => {
  for (const combo of COMBINATIONS) {
    test(`stdout=${combo.stdout}, stderr=${combo.stderr}: stdio is ["inherit", "${combo.stdout}", "${combo.stderr}"]`, () => {
      runWindows(combo.flags, "process.exitCode = 0;\n");
      expect(recordedStdio()).toEqual(["inherit", combo.stdout, combo.stderr]);
    });
  }

  for (const combo of COMBINATIONS) {
    test(`stdout=${combo.stdout}, stderr=${combo.stderr}: 1 MB stdout and stderr arrive complete, exit 7 is passed on`, () => {
      const result = runWindows(combo.flags, BIG_STUB);
      expect(result.code).toBe(7);
      expect(result.stdout.length).toBe(STDOUT_BYTES);
      expect(createHash("sha256").update(result.stdout).digest("hex")).toBe(STDOUT_HASH);
      expect(result.stderr).toBe(STDERR_MARKER);
    });
  }

  test("a program that cannot be started gives the same message and exit code 1 in all four combinations", () => {
    const results = COMBINATIONS.map((combo) => runWindows(combo.flags, "process.exitCode = 0;\n", true));
    for (const result of results) {
      expect(result.code).toBe(1);
      expect(result.stdout.length).toBe(0);
      expect(result.stderr).toStartWith(`opum-context: failed to run the compiled binary at ${result.binPath}: `);
    }
    expect(new Set(results.map((result) => result.stderr)).size).toBe(1);
  });

  test.skipIf(process.platform === "win32")(
    'without the platform change the Mac/Linux path still passes ["inherit","inherit","inherit","pipe"]',
    () => {
      const result = runLauncher({
        fakeWin32: false,
        platform: process.platform,
        binaryName: "opum-context",
        stubScript: "process.exitCode = 0;\n",
      });
      expect(recordedStdio()).toEqual(["inherit", "inherit", "inherit", "pipe"]);
      expect(result.code).toBe(0);
    },
  );
});
