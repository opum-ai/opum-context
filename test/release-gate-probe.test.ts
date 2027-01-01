/**
 * release-gate-probe.test.ts — proves the release gate probe both ways (LCLI-738, DEC-204 (b);
 * moved to what is new since 1.0.2: documents in a stored form are reported as unread).
 *
 * The probe demands OPPOSITE outcomes from two binaries on a branch with one stored document, and
 * the SAME outcome on a branch of healthy pages. Every arm runs through the injected `spawn` seam
 * (Git itself runs for real); one group runs this checkout's CLI for real.
 *
 * The 1.0.2 line was measured with the published 1.0.2 program on darwin-arm64 on 2026-12-30.
 */

import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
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

const HEALTHY: SpawnResult = { status: 0, stdout: `${HIT_OUTPUT}${ABSENT_SIGNATURE}\n`, stderr: "" };

const UNREAD = "error: cross-ref read no refs at all: stored";

/** The reason the fresh release's --json error gives for the stored branch. */
const STORED_REASON = "docs/stored.md is kept in Git LFS's stored form at this ref, so it cannot be read here";

/** The --json drift envelope the new release prints on stderr for the stored branch. */
function freshEnvelope(reason = STORED_REASON): string {
  return JSON.stringify({
    error_type: "drift",
    message: "cross-ref read no refs at all: stored",
    hint: "no answer is possible with nothing read; fix the refs named above",
    input: {
      coverage: {
        complete: false,
        population: "explicit",
        discoveredAt: "2000-01-01T00:00:00Z",
        refsRead: [],
        refsUnreadable: [{ ref: "stored", pullRequest: null, reason }],
      },
    },
    principal: null,
  });
}

/** What the new release prints for the stored branch when asked with --json. */
const FRESH: SpawnResult = { status: 6, stdout: "", stderr: `${freshEnvelope()}\n` };

/** What 1.0.2 prints for it: the same as for the healthy branch. */
const PREVIOUS: SpawnResult = HEALTHY;

/** A seam that answers the two queries: `stored` for that branch, `healthy` for the control. */
function seam(stored: SpawnResult, healthy: SpawnResult = HEALTHY) {
  const calls: Call[] = [];
  const spawn: SpawnLike = (binary, args, options) => {
    const cwd = options.cwd as string;
    calls.push({ binary, args, cwd, env: options.env, files: readdirSync(join(cwd, "docs")).sort() });
    return args.at(-1) === "--across-refs=healthy" ? healthy : stored;
  };
  return { spawn, calls };
}

function invoke(args: string[], io: { spawn: SpawnLike }): RunResult {
  const out: string[] = [];
  const err: string[] = [];
  const code = main(args, { out: (line) => out.push(line), err: (line) => err.push(line), ...io });
  return { code, out, err };
}

const present = (stored: SpawnResult, healthy?: SpawnResult): RunResult =>
  invoke(["--binary", "/fresh/bin", "--expect", "present"], seam(stored, healthy));
const absent = (stored: SpawnResult, healthy?: SpawnResult): RunResult =>
  invoke(["--binary", "/previous/bin", "--expect", "absent"], seam(stored, healthy));

describe("release gate probe: --expect present", () => {
  test("exit 6, nothing on stdout and a --json reason naming the page and Git LFS pass", () => {
    const run = present(FRESH);
    expect(run.code).toBe(0);
    expect(run.out.join("\n")).toContain("reported the branch as unread");
    expect(run.err).toEqual([]);
  });

  test("the stored query is asked with --json; the healthy control is not", () => {
    const { spawn, calls } = seam(FRESH);
    invoke(["--binary", "/fresh/bin", "--expect", "present"], { spawn });
    expect(calls.map((call) => call.args)).toEqual([
      ["query", PROBE_WORD, "--across-refs=healthy"],
      ["query", PROBE_WORD, "--across-refs=stored", "--json"],
    ]);
  });

  test("CRLF output (a win32 binary) passes too", () => {
    expect(present({ ...FRESH, stderr: (FRESH.stderr as string).replace(/\n/g, "\r\n") }).code).toBe(0);
  });

  test("the same branch failing because its archive cannot be read is red, even with the plain line", () => {
    // Without --json such a binary prints the plain read-no-refs line; with --json its reason
    // names the unreadable archive, not the stored page and Git LFS.
    const archiveReason = "stored's archive could not be read: failed to extract";
    const plain: SpawnResult = { status: 6, stdout: "", stderr: `${UNREAD}\n` };
    const json: SpawnResult = { status: 6, stdout: "", stderr: `${freshEnvelope(archiveReason)}\n` };
    const calls: string[][] = [];
    const spawn: SpawnLike = (_binary, args) => {
      calls.push(args);
      if (args.includes("--across-refs=healthy")) return HEALTHY;
      return args.includes("--json") ? json : plain;
    };
    const run = invoke(["--binary", "/fresh/bin", "--expect", "present"], { spawn });
    expect(run.code).toBe(1);
    expect(calls.at(-1)).toContain("--json");
  });

  test.each([
    ["the previous release's answer (an old program, or one without the stored-form check)", PREVIOUS],
    ["exit 0", { ...FRESH, status: 0 }],
    ["exit 1", { ...FRESH, status: 1 }],
    ["a crash with nothing printed", { status: 1, stdout: "", stderr: "" }],
    ["output on stdout", { ...FRESH, stdout: HIT_OUTPUT }],
    ["another error", { ...FRESH, stderr: "error: something else\n" }],
    ["the plain read-no-refs line without a --json envelope", { status: 6, stdout: "", stderr: `${UNREAD}\n` }],
    [
      "an unread reason for another cause (its archive cannot be read)",
      { status: 6, stdout: "", stderr: `${freshEnvelope("stored's archive could not be read: failed to extract")}\n` },
    ],
    [
      "a reason naming the page but not Git LFS",
      { status: 6, stdout: "", stderr: `${freshEnvelope("docs/stored.md could not be read")}\n` },
    ],
    [
      "a reason naming Git LFS but another page",
      {
        status: 6,
        stdout: "",
        stderr: `${freshEnvelope("docs/other.md is kept in Git LFS's stored form at this ref, so it cannot be read here")}\n`,
      },
    ],
    [
      "a --json envelope with no coverage",
      { status: 6, stdout: "", stderr: `${JSON.stringify({ error_type: "drift" })}\n` },
    ],
    [
      "a binary that rejects --json as an unknown option",
      { status: 2, stdout: "", stderr: "error: unknown option --json\n" },
    ],
  ])("%s fails", (_name, answer) => {
    const run = present(answer as SpawnResult);
    expect(run.code).toBe(1);
    expect(run.err.join("\n")).toContain("--expect present requires exit 6");
  });
});

describe("release gate probe: --expect absent", () => {
  test("the previous release's answer (exit 0, the hit, the exact line) passes", () => {
    const run = absent(PREVIOUS);
    expect(run.code).toBe(0);
    expect(run.out.join("\n")).toContain("exact line of the previous release");
    expect(run.err).toEqual([]);
  });

  test("CRLF output (a win32 binary) still carries the whole line", () => {
    expect(absent({ ...PREVIOUS, stdout: (PREVIOUS.stdout as string).replace(/\n/g, "\r\n") }).code).toBe(0);
  });

  test.each([
    ["a release that has the feature", FRESH],
    ["an UNRELATED failure", { status: 6, stdout: "", stderr: "error: bundle root is unreadable\n" }],
    ["a crash with nothing printed", { status: 1, stdout: "", stderr: "" }],
    ["the hit and the line with exit 1", { ...PREVIOUS, status: 1 }],
    ["exit 0 without the hit", { status: 0, stdout: `${ABSENT_SIGNATURE}\n`, stderr: "" }],
    ["exit 0 without the line", { status: 0, stdout: HIT_OUTPUT, stderr: "" }],
    ["a line that merely contains the signature", { status: 0, stdout: `${HIT_OUTPUT}note: ${ABSENT_SIGNATURE}\n` }],
    ["a longer line", { status: 0, stdout: `${HIT_OUTPUT}${ABSENT_SIGNATURE}, 1 skipped\n` }],
    ["the line on stderr", { status: 0, stdout: HIT_OUTPUT, stderr: `${ABSENT_SIGNATURE}\n` }],
  ])("%s FAILS, with the update guidance", (_name, answer) => {
    const run = absent(answer as SpawnResult);
    expect(run.code).toBe(1);
    expect(run.err).toContain(STALE_CONTROL_GUIDANCE);
  });
});

describe("release gate probe: the healthy branch is the control for the control", () => {
  test.each([
    ["fails", FRESH],
    ["exits 0 without the hit", { status: 0, stdout: "", stderr: "" }],
    ["prints the hit and exits nonzero", { ...HEALTHY, status: 6 }],
    ["prints the hit without the coverage line", { status: 0, stdout: HIT_OUTPUT, stderr: "" }],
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
  const killed: SpawnResult = { ...PREVIOUS, status: null, signal: "SIGKILL" };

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

  test("a Git command that cannot be run exits 2 on both arms and queries nothing", () => {
    const names = Object.keys(process.env).filter((name) => name.toUpperCase() === "PATH");
    const saved = names.map((name) => [name, process.env[name]] as const);
    const empty = mkdtempSync(join(tmpdir(), "lore-gate-probe-nogit-"));
    for (const name of names) process.env[name] = empty;
    try {
      for (const run of [present(FRESH), absent(PREVIOUS)]) {
        expect(run.code).toBe(2);
        expect(run.err.join("\n")).toContain("measured nothing");
        expect(run.err.join("\n")).toContain("git init");
      }
    } finally {
      for (const [name, value] of saved) process.env[name] = value;
      rmSync(empty, { recursive: true, force: true });
    }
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
  test("the two branches differ by the stored document only, kept as plain text", () => {
    const seen: string[] = [];
    const spawn: SpawnLike = (_binary, args, options) => {
      const { spawnSync } = require("node:child_process") as typeof import("node:child_process");
      const git = (...command: string[]) => spawnSync("git", command, { ...options, encoding: "utf8" as const }).stdout;
      const ref = args.at(-1)?.split("=")[1] as string;
      seen.push(git("ls-tree", "-r", "--name-only", ref).trim().split("\n").join(" "));
      if (ref === "stored") seen.push(git("show", "stored:docs/stored.md"));
      return HEALTHY;
    };
    runProbe({ binary: "/previous/bin", expect: "absent", spawn });
    const files = ".opum/context/config.toml docs/healthy.md docs/index.md";
    expect(seen).toEqual([
      files,
      `${files} docs/stored.md`,
      expect.stringMatching(
        /^version https:\/\/git-lfs\.github\.com\/spec\/v1\noid sha256:[0-9a-f]{64}\nsize 12345\n$/,
      ),
    ]);
  });

  test("one Git repository in a scratch directory under the OS temp dir, plugin detection off, removed", () => {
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
    const root = join(dir, "project");
    expect(calls.map((c) => [c.binary, c.args.join(" "), c.cwd, c.files])).toEqual([
      ["/previous/bin", `query ${PROBE_WORD} --across-refs=healthy`, root, ["healthy.md", "index.md"]],
      ["/previous/bin", `query ${PROBE_WORD} --across-refs=stored`, root, ["healthy.md", "index.md"]],
    ]);
    expect(calls.every((c) => c.env?.GIT_CONFIG_NOSYSTEM === "1")).toBe(true);
    expect(calls.every((c) => c.env?.GIT_CONFIG_GLOBAL === join(dir, "no-settings"))).toBe(true);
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
