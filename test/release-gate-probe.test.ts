/**
 * release-gate-probe.test.ts — proves the release gate probe both ways (LCLI-738, DEC-204 (b);
 * OCTX-1000 moved it to what is new in 1.0.2, OCTX-993).
 *
 * The probe demands OPPOSITE outcomes from two binaries on a bundle with one unreadable page, and
 * the SAME outcome on a bundle of healthy pages. Every arm runs through the injected `spawn` seam;
 * one group runs this checkout's CLI for real.
 *
 * PREVIOUS_STDERR was captured from the published 1.0.1 program on darwin-arm64 on 2026-12-27.
 */

import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import type { SpawnLike, SpawnResult } from "../scripts/release-gate-probe.mjs";
import {
  ABSENT_SIGNATURE,
  main,
  PROBE_WORD,
  parseArgs,
  runProbe,
  STALE_CONTROL_GUIDANCE,
} from "../scripts/release-gate-probe.mjs";

interface RunResult {
  code: number;
  out: string[];
  err: string[];
}

interface Call {
  binary: string;
  args: string[];
  cwd: string | undefined;
  env: Record<string, string | undefined> | undefined;
  files: string[];
}

const HIT_OUTPUT = `query "${PROBE_WORD}": 1 match\n  healthy  [Reference]  (0.29)  — Healthy page.\n`;

const HEALTHY: SpawnResult = { status: 0, stdout: HIT_OUTPUT, stderr: "" };

/** What 1.0.2 prints for the broken bundle. */
const FRESH: SpawnResult = {
  status: 6,
  stdout: `${HIT_OUTPUT}Incomplete: 1 page can't be read.\n`,
  stderr:
    "warning: indexed retrieval failed before it could start; using the in-memory reference backend\nerror: the answer is incomplete: docs/broken.md can't be read (x)\nhint: fix the page\n",
};

/** What 1.0.1 prints for it. */
const PREVIOUS_STDERR = `${ABSENT_SIGNATURE}\nhint: fix the YAML syntax inside the --- frontmatter fences\n`;
const PREVIOUS: SpawnResult = { status: 6, stdout: "", stderr: PREVIOUS_STDERR };

/** A seam that answers the two queries: `broken` for the broken bundle, `healthy` for the control. */
function seam(broken: SpawnResult, healthy: SpawnResult = HEALTHY) {
  const calls: Call[] = [];
  const spawn: SpawnLike = (binary, args, options) => {
    const cwd = options.cwd as string;
    calls.push({ binary, args, cwd, env: options.env, files: readdirSync(join(cwd, "docs")).sort() });
    return basename(cwd) === "healthy" ? healthy : broken;
  };
  return { spawn, calls };
}

function invoke(args: string[], io: { spawn: SpawnLike }): RunResult {
  const out: string[] = [];
  const err: string[] = [];
  const code = main(args, { out: (line) => out.push(line), err: (line) => err.push(line), ...io });
  return { code, out, err };
}

const present = (broken: SpawnResult, healthy?: SpawnResult): RunResult =>
  invoke(["--binary", "/fresh/bin", "--expect", "present"], seam(broken, healthy));
const absent = (broken: SpawnResult, healthy?: SpawnResult): RunResult =>
  invoke(["--binary", "/previous/bin", "--expect", "absent"], seam(broken, healthy));

describe("release gate probe: --expect present", () => {
  test("the hit, the incomplete line, the named page and exit 6 pass", () => {
    const run = present(FRESH);
    expect(run.code).toBe(0);
    expect(run.out.join("\n")).toContain("named the broken page");
    expect(run.err).toEqual([]);
  });

  test("CRLF output (a win32 binary) passes too", () => {
    const crlf = (text: string) => text.replace(/\n/g, "\r\n");
    expect(
      present({ status: 6, stdout: crlf(FRESH.stdout as string), stderr: crlf(FRESH.stderr as string) }).code,
    ).toBe(0);
  });

  test.each([
    ["the previous release's answer", PREVIOUS],
    ["exit 0", { ...FRESH, status: 0 }],
    ["exit 1", { ...FRESH, status: 1 }],
    ["no hit", { ...FRESH, stdout: "Incomplete: 1 page can't be read.\n" }],
    ["no incomplete line", { ...FRESH, stdout: HIT_OUTPUT }],
    ["the broken page not named", { ...FRESH, stderr: "error: something else\n" }],
    ["the page named on stdout only", { status: 6, stdout: `${FRESH.stdout}${FRESH.stderr}`, stderr: "" }],
  ])("%s fails", (_name, answer) => {
    const run = present(answer as SpawnResult);
    expect(run.code).toBe(1);
    expect(run.err.join("\n")).toContain("--expect present requires exit 6");
  });
});

describe("release gate probe: --expect absent", () => {
  test("the previous release's answer (exit 6, nothing on stdout, the exact line) passes", () => {
    const run = absent(PREVIOUS);
    expect(run.code).toBe(0);
    expect(run.out.join("\n")).toContain("exact line of the previous release");
    expect(run.err).toEqual([]);
  });

  test("CRLF output (a win32 binary) still carries the whole line", () => {
    expect(absent({ status: 6, stdout: "", stderr: PREVIOUS_STDERR.replace(/\n/g, "\r\n") }).code).toBe(0);
  });

  test.each([
    ["a release that has the feature", FRESH],
    ["an UNRELATED failure", { status: 6, stdout: "", stderr: "error: bundle root is unreadable\n" }],
    ["a crash with nothing printed", { status: 1, stdout: "", stderr: "" }],
    ["a line that merely contains the signature", { status: 6, stdout: "", stderr: `note: ${ABSENT_SIGNATURE}\n` }],
    ["a longer line", { status: 6, stdout: "", stderr: `${ABSENT_SIGNATURE} more\n` }],
    ["the line on stdout", { status: 6, stdout: PREVIOUS_STDERR, stderr: "" }],
    ["the line beside output on stdout", { status: 6, stdout: HIT_OUTPUT, stderr: PREVIOUS_STDERR }],
    ["exit 0 with the line", { status: 0, stdout: "", stderr: PREVIOUS_STDERR }],
  ])("%s FAILS, with the update guidance", (_name, answer) => {
    const run = absent(answer as SpawnResult);
    expect(run.code).toBe(1);
    expect(run.err).toContain(STALE_CONTROL_GUIDANCE);
  });
});

describe("release gate probe: the healthy bundle is the control for the control", () => {
  test.each([
    ["fails", PREVIOUS],
    ["exits 0 without the hit", { status: 0, stdout: "", stderr: "" }],
    ["prints the hit and exits nonzero", { ...HEALTHY, status: 6 }],
  ])("a binary that %s there fails both arms and proves nothing", (_name, healthy) => {
    const fresh = present(FRESH, healthy as SpawnResult);
    const previous = absent(PREVIOUS, healthy as SpawnResult);
    for (const run of [fresh, previous]) {
      expect(run.code).toBe(1);
      expect(run.err.join("\n")).toContain("only healthy pages");
    }
    expect(fresh.err.join("\n")).toContain("this release qualified");
    expect(fresh.err).not.toContain(STALE_CONTROL_GUIDANCE);
    expect(previous.err.join("\n")).toContain("proves nothing");
    expect(previous.err).toContain(STALE_CONTROL_GUIDANCE);
  });
});

describe("release gate probe: nothing measured is never a pass", () => {
  const killed: SpawnResult = { status: null, signal: "SIGKILL", stdout: "", stderr: PREVIOUS_STDERR };

  test("a null exit status on either query exits 2 on both arms, even carrying the line", () => {
    expect(absent(killed).code).toBe(2);
    expect(present(killed).code).toBe(2);
    expect(absent(PREVIOUS, killed).code).toBe(2);
    expect(present(FRESH, killed).code).toBe(2);
  });

  test("a binary that cannot be run exits 2", () => {
    const spawn: SpawnLike = () => ({ status: null, error: new Error("ENOENT") });
    const run = invoke(["--binary", "/nope", "--expect", "present"], { spawn });
    expect(run.code).toBe(2);
    expect(run.err.join("\n")).toContain("could not run a binary");
    expect(run.err.join("\n")).toContain("ENOENT");
  });

  test("POSITIVE CONTROL: the real child_process seam reports an integer status", () => {
    const result = runProbe({
      binary: process.execPath,
      expect: "present",
      spawn: (binary, _args, options) => {
        // The real spawnSync, on a call that ends 3, so the probe sees a real nonzero status.
        const { spawnSync } = require("node:child_process") as typeof import("node:child_process");
        return spawnSync(binary, ["-e", "process.exit(3)"], { ...options, encoding: "utf8" as const });
      },
    });
    expect(result.kind).toBe("control-failed");
    expect(result.exitCode).toBe(3);
  });
});

describe("release gate probe: where it runs", () => {
  test("two bundles in one scratch directory under the OS temp dir, plugin detection off, removed", () => {
    const { spawn, calls } = seam(PREVIOUS);
    const dir = mkdtempSync(join(tmpdir(), "lore-gate-probe-test-"));
    const saved = [process.env.OPUM_CONTEXT_AGENT_PLUGINS, process.env.LORE_AGENT_PLUGINS];
    // The suite preload sets one of these, and the probe spreads process.env: clear both.
    delete process.env.OPUM_CONTEXT_AGENT_PLUGINS;
    delete process.env.LORE_AGENT_PLUGINS;
    try {
      const result = runProbe({
        binary: "/previous/bin",
        expect: "absent",
        spawn,
        makeDir: () => dir,
        removeDir: (d) => rmSync(d, { recursive: true, force: true }),
      });
      expect(result.ok).toBe(true);
    } finally {
      if (saved[0] !== undefined) process.env.OPUM_CONTEXT_AGENT_PLUGINS = saved[0];
      if (saved[1] !== undefined) process.env.LORE_AGENT_PLUGINS = saved[1];
    }
    expect(calls.map((c) => [c.binary, c.args.join(" "), c.cwd, c.files])).toEqual([
      ["/previous/bin", `query ${PROBE_WORD}`, join(dir, "healthy"), ["healthy.md", "index.md"]],
      ["/previous/bin", `query ${PROBE_WORD}`, join(dir, "broken"), ["broken.md", "healthy.md", "index.md"]],
    ]);
    // Both names: the probe also runs pre-rebrand binaries that read only LORE_AGENT_PLUGINS (DEC-317 Q5).
    expect(calls.every((c) => c.env?.OPUM_CONTEXT_AGENT_PLUGINS === "off")).toBe(true);
    expect(calls.every((c) => c.env?.LORE_AGENT_PLUGINS === "off")).toBe(true);
    expect(existsSync(dir)).toBe(false);
  });
});

const CLI = join(import.meta.dir, "..", "src", "cli.ts");

describe("release gate probe: REAL code", () => {
  const realCli: SpawnLike = (_binary, args, options) => {
    const { spawnSync } = require("node:child_process") as typeof import("node:child_process");
    return spawnSync(process.execPath, ["run", CLI, ...args], { ...options, encoding: "utf8" as const });
  };

  test("this checkout's CLI passes --expect present (the feature itself)", () => {
    const run = invoke(["--binary", "unused", "--expect", "present"], { spawn: realCli });
    expect(run.err).toEqual([]);
    expect(run.code).toBe(0);
  });

  test("this checkout's CLI is refused by --expect absent", () => {
    expect(invoke(["--binary", "unused", "--expect", "absent"], { spawn: realCli }).code).toBe(1);
  });
});

describe("release gate probe: usage is never a pass", () => {
  test("usage errors exit 2", () => {
    const { spawn } = seam(FRESH);
    expect(invoke([], { spawn }).code).toBe(2);
    expect(invoke(["--binary", "/x"], { spawn }).code).toBe(2);
    expect(invoke(["--binary", "/x", "--expect", "sometimes"], { spawn }).code).toBe(2);
    expect(invoke(["--binary", "/x", "--expect", "present", "--cwd", "/y"], { spawn }).code).toBe(2);
    expect(invoke(["--wat"], { spawn }).code).toBe(2);
  });

  test("parseArgs resolves the binary", () => {
    const parsed = parseArgs(["--binary", "a/bin", "--expect", "absent"]);
    expect(parsed.binary).toBe(resolve("a/bin"));
  });
});
