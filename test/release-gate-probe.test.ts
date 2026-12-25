/**
 * release-gate-probe.test.ts — proves the release gate probe both ways (LCLI-738, DEC-204 (b);
 * OCTX-990 moved it to what is new in 1.0.1, OCTX-970).
 *
 * The probe demands OPPOSITE outcomes from two binaries on a Constitution that Git ignores and
 * whose name has a non-ASCII letter, and the SAME outcome on a plain ASCII name. Every arm runs
 * through the injected `spawn` seam; one test runs this checkout's CLI for real.
 *
 * PREVIOUS_OUTPUT is derived from the 1.0.0 SOURCES (`plainActionLabel` in commands/agents.ts),
 * not captured from the published program.
 */

import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import type { SpawnLike, SpawnResult } from "../scripts/release-gate-probe.mjs";
import {
  ABSENT_SIGNATURE,
  MARKER_RULE,
  main,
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
}

/** What 1.0.0 prints for `agents --check --target claude` when it reads the ignored Constitution. */
const PREVIOUS_OUTPUT = `up-to-date .claude/skills/lore/SKILL.md
out-of-date CLAUDE.md
bridge is out of date — run \`opum-context agents\` to regenerate (exit 6)
`;

const WROTE: SpawnResult = { status: 0, stdout: "created CLAUDE.md\n", stderr: "" };
const CLEAN: SpawnResult = { status: 0, stdout: "up-to-date CLAUDE.md\n", stderr: "" };
const REJECTED: SpawnResult = { status: 6, stdout: PREVIOUS_OUTPUT, stderr: "" };

interface Answers {
  /** The answer to the generating calls. */
  written?: SpawnResult;
  /** The answer to the check in the plain ASCII repository. */
  control?: SpawnResult;
  /** The repositories whose written CLAUDE.md carries the marker rule; `null` writes no file at all. */
  marker?: string[] | null;
}

/** A seam that answers the generating calls and the two checking calls; `checked` is the non-ASCII one. */
function seam(checked: SpawnResult, { written = WROTE, control = CLEAN, marker = [] }: Answers = {}) {
  const calls: Call[] = [];
  const spawn: SpawnLike = (binary, args, options) => {
    calls.push({ binary, args, cwd: options.cwd, env: options.env });
    const repo = basename(options.cwd as string);
    if (args.includes("--check")) return repo === "ascii" ? control : checked;
    if (written.status === 0 && marker !== null) {
      writeFileSync(join(options.cwd as string, "CLAUDE.md"), marker.includes(repo) ? MARKER_RULE : "x");
    }
    return written;
  };
  return { spawn, calls };
}

function invoke(args: string[], io: { spawn: SpawnLike; git?: SpawnLike }): RunResult {
  const out: string[] = [];
  const err: string[] = [];
  const code = main(args, { out: (line) => out.push(line), err: (line) => err.push(line), ...io });
  return { code, out, err };
}

const present = (checked: SpawnResult, answers?: Answers): RunResult =>
  invoke(["--binary", "/fresh/lore", "--expect", "present"], seam(checked, answers));
const absent = (checked: SpawnResult, answers?: Answers): RunResult =>
  invoke(["--binary", "/previous/lore", "--expect", "absent", "--fresh-binary", "/fresh/lore"], seam(checked, answers));

describe("release gate probe: --expect present", () => {
  test("a fresh binary whose own file checks clean, without the marker rule, passes", () => {
    const run = present(CLEAN);
    expect(run.code).toBe(0);
    expect(run.out.join("\n")).toContain("exited 0, as required");
    expect(run.err).toEqual([]);
  });

  test("a fresh binary that rejects a file it wrote fails, naming the exit status and output", () => {
    const run = present({ status: 6, stdout: "out-of-date CLAUDE.md\n", stderr: "" });
    expect(run.code).toBe(1);
    const err = run.err.join("\n");
    expect(err).toContain("exited 6, but --expect present requires exit 0");
    expect(err).toContain("out-of-date");
  });

  test.each([
    ["non-ascii"],
    ["ascii"],
  ])("a written file that carries the marker rule (%s) fails, though the check is clean", (repo) => {
    const run = present(CLEAN, { marker: [repo] });
    expect(run.code).toBe(1);
    expect(run.err.join("\n")).toContain("read a Constitution that Git ignores");
  });
});

describe("release gate probe: --expect absent", () => {
  test("the previous release's output (the exact line, exit 6) passes", () => {
    const run = absent(REJECTED);
    expect(run.code).toBe(0);
    expect(run.out.join("\n")).toContain(`carried the exact line ${ABSENT_SIGNATURE}`);
    expect(run.err).toEqual([]);
  });

  test("the signature is read from stderr as well as stdout", () => {
    expect(absent({ status: 6, stdout: "", stderr: PREVIOUS_OUTPUT }).code).toBe(0);
  });

  test("MUTATION CONTROL: a nonzero exit for an UNRELATED reason fails the absent arm", () => {
    const run = absent({ status: 6, stdout: "", stderr: "error: bundle root is unreadable\n" });
    expect(run.code).toBe(1);
    expect(run.err.join("\n")).toContain("does not carry the exact line");
    expect(run.err).toContain(STALE_CONTROL_GUIDANCE);
  });

  test("a previous release that ACCEPTS the feature fails (self-obsolescence), with the update guidance", () => {
    const run = absent(CLEAN);
    expect(run.code).toBe(1);
    expect(run.err.join("\n")).toContain("The previous release ACCEPTED the probed feature");
    expect(run.err).toContain(STALE_CONTROL_GUIDANCE);
  });

  test("exit 0 while carrying the line still fails: acceptance is not rejection", () => {
    expect(absent({ status: 0, stdout: PREVIOUS_OUTPUT, stderr: "" }).code).toBe(1);
  });

  test("a previous release that fails on the plain ASCII name too proves nothing and fails", () => {
    const run = absent(REJECTED, { control: REJECTED });
    expect(run.code).toBe(1);
    expect(run.err.join("\n")).toContain("plain ASCII name");
    expect(run.err.join("\n")).toContain("proves nothing");
  });

  test("a FRESH file that carries the marker rule is not a fixture to judge the previous release by (exit 2)", () => {
    const run = absent(REJECTED, { marker: ["non-ascii"] });
    expect(run.code).toBe(2);
    expect(run.err.join("\n")).toContain("could not write the agent file");
  });
});

describe("release gate probe: the signature is a WHOLE line", () => {
  test.each([
    ["the file named without the out-of-date verb", "leftover CLAUDE.md\n"],
    ["a different file out of date", "out-of-date AGENTS.md\n"],
    ["a near-miss spelling", "out-of-date CLAUDE.MD\n"],
    ["a line that merely CONTAINS the signature", "note: out-of-date CLAUDE.md is mentioned here\n"],
    ["a longer path sharing the prefix", "out-of-date CLAUDE.md.bak\n"],
  ])("%s with a nonzero exit FAILS the absent arm", (_name, text) => {
    expect(absent({ status: 6, stdout: text, stderr: "" }).code).toBe(1);
  });

  test("CRLF output (a win32 binary) still carries the whole line", () => {
    expect(absent({ status: 6, stdout: PREVIOUS_OUTPUT.replace(/\n/g, "\r\n"), stderr: "" }).code).toBe(0);
  });
});

describe("release gate probe: nothing measured is never a pass", () => {
  const killed: SpawnResult = { status: null, signal: "SIGKILL", stdout: PREVIOUS_OUTPUT, stderr: "" };

  test("a null exit status on either CHECK exits 2 on both arms, even carrying the line", () => {
    expect(absent(killed).code).toBe(2);
    expect(present(killed).code).toBe(2);
    expect(absent(REJECTED, { control: killed }).code).toBe(2);
    expect(present(CLEAN, { control: killed }).code).toBe(2);
  });

  test("the fresh binary failing to write the file, or writing none, exits 2 and names the cause", () => {
    for (const answers of [{ written: { status: 1, stdout: "", stderr: "boom\n" } }, { marker: null }]) {
      for (const run of [absent(REJECTED, answers), present(CLEAN, answers)]) {
        expect(run.code).toBe(2);
        expect(run.err.join("\n")).toContain("could not write the agent file");
      }
    }
  });

  test("a `git init` that fails exits 2", () => {
    const git: SpawnLike = () => ({ status: 128, stderr: "fatal: nope\n" });
    const run = invoke(["--binary", "/fresh/lore", "--expect", "present"], { ...seam(CLEAN), git });
    expect(run.code).toBe(2);
    expect(run.err.join("\n")).toContain("fatal: nope");
  });

  test("a binary that cannot be run exits 2", () => {
    const spawn: SpawnLike = () => ({ status: null, error: new Error("ENOENT") });
    expect(invoke(["--binary", "/nope", "--expect", "present"], { spawn }).code).toBe(2);
  });

  test("POSITIVE CONTROL: the real child_process seam reports an integer status", () => {
    const result = runProbe({
      binary: process.execPath,
      expect: "present",
      spawn: (binary, _args, options) => {
        // The real spawnSync, on a runtime that has no `agents` verb, so the probe sees a real nonzero status.
        const { spawnSync } = require("node:child_process") as typeof import("node:child_process");
        return spawnSync(binary, ["-e", "process.exit(3)"], { ...options, encoding: "utf8" as const });
      },
    });
    expect(result.kind).toBe("fixture-error");
    expect(result.exitCode).toBe(3);
  });
});

describe("release gate probe: where it runs", () => {
  test("every call runs in one scratch directory under the OS temp dir, never the checkout, with plugin detection off, and it is removed", () => {
    const { spawn, calls } = seam(REJECTED);
    const dir = mkdtempSync(join(tmpdir(), "lore-gate-probe-test-"));
    let removed: string | undefined;
    const result = runProbe({
      binary: "/previous/lore",
      freshBinary: "/fresh/lore",
      expect: "absent",
      spawn,
      makeDir: () => dir,
      removeDir: (d) => {
        removed = d;
        rmSync(d, { recursive: true, force: true });
      },
    });
    expect(result.ok).toBe(true);
    const plain = join(dir, "ascii");
    const accented = join(dir, "non-ascii");
    expect(calls.map((c) => [c.binary, c.args.join(" "), c.cwd])).toEqual([
      ["/fresh/lore", "agents --target claude", plain],
      ["/previous/lore", "agents --check --target claude", plain],
      ["/fresh/lore", "agents --target claude", accented],
      ["/previous/lore", "agents --check --target claude", accented],
    ]);
    // Both names: the probe also runs pre-rebrand binaries that read only LORE_AGENT_PLUGINS (DEC-317 Q5).
    expect(calls.every((c) => c.env?.OPUM_CONTEXT_AGENT_PLUGINS === "off")).toBe(true);
    expect(calls.every((c) => c.env?.LORE_AGENT_PLUGINS === "off")).toBe(true);
    // The runner's own Git settings are shut out, so core.quotePath is at its default.
    expect(calls.every((c) => c.env?.GIT_CONFIG_NOSYSTEM === "1")).toBe(true);
    expect(calls.every((c) => c.env?.GIT_CONFIG_GLOBAL?.startsWith(dir))).toBe(true);
    expect(removed).toBe(dir);
    expect(existsSync(dir)).toBe(false);
  });

  test("the fixture: a composed letter in the name, named exactly in .gitignore, which Git quotes", () => {
    const { spawnSync } = require("node:child_process") as typeof import("node:child_process");
    const seen: Record<string, { ignore: string; listed: string; rule: boolean }> = {};
    const inner = seam(CLEAN);
    const spawn: SpawnLike = (binary, args, options) => {
      const cwd = options.cwd as string;
      if (args.includes("--check")) {
        const name = basename(cwd) === "ascii" ? "uber.md" : "\u00fcber.md";
        const listed = spawnSync("git", ["ls-files", "--others", "--ignored", "--exclude-standard"], {
          cwd,
          env: options.env,
          encoding: "utf8",
        }).stdout;
        seen[basename(cwd)] = {
          ignore: readFileSync(join(cwd, ".gitignore"), "utf8"),
          listed,
          rule: readFileSync(join(cwd, "docs", name), "utf8").includes(`- rule: MUST ${MARKER_RULE}\n`),
        };
      }
      return inner.spawn(binary, args, options);
    };
    expect(runProbe({ binary: "/fresh/lore", expect: "present", spawn }).ok).toBe(true);
    expect(seen).toEqual({
      ascii: { ignore: "docs/uber.md\n", listed: "docs/uber.md\n", rule: true },
      "non-ascii": { ignore: "docs/\u00fcber.md\n", listed: '"docs/\\303\\274ber.md"\n', rule: true },
    });
  });

  test("the probe sets BOTH detection-off names itself, not by inheriting them from the suite's own environment", () => {
    // The suite preload sets OPUM_CONTEXT_AGENT_PLUGINS=off in process.env, and the probe spreads
    // process.env, so an inherited value would hide a dropped name. Clear both for the call.
    const saved = {
      next: process.env.OPUM_CONTEXT_AGENT_PLUGINS,
      legacy: process.env.LORE_AGENT_PLUGINS,
    };
    delete process.env.OPUM_CONTEXT_AGENT_PLUGINS;
    delete process.env.LORE_AGENT_PLUGINS;
    try {
      const { spawn, calls } = seam(CLEAN);
      runProbe({ binary: "/fresh/lore", expect: "present", spawn });
      expect(calls).toHaveLength(4);
      expect(calls.every((c) => c.env?.OPUM_CONTEXT_AGENT_PLUGINS === "off")).toBe(true);
      expect(calls.every((c) => c.env?.LORE_AGENT_PLUGINS === "off")).toBe(true);
    } finally {
      if (saved.next === undefined) delete process.env.OPUM_CONTEXT_AGENT_PLUGINS;
      else process.env.OPUM_CONTEXT_AGENT_PLUGINS = saved.next;
      if (saved.legacy === undefined) delete process.env.LORE_AGENT_PLUGINS;
      else process.env.LORE_AGENT_PLUGINS = saved.legacy;
    }
  });

  test("the present arm has the fresh binary write AND check its own files", () => {
    const { spawn, calls } = seam(CLEAN);
    runProbe({ binary: "/fresh/lore", expect: "present", spawn });
    expect(calls.map((c) => c.binary)).toEqual(Array(4).fill("/fresh/lore"));
  });

  test("REAL FRESH CODE: this checkout's CLI does not read the ignored Constitution (the feature itself)", () => {
    const { spawnSync } = require("node:child_process") as typeof import("node:child_process");
    const cli = join(import.meta.dir, "..", "src", "cli.ts");
    const spawn: SpawnLike = (_binary, args, options) =>
      spawnSync(process.execPath, ["run", cli, ...args], { ...options, encoding: "utf8" as const });
    const result = runProbe({ binary: "unused-because-the-seam-maps-it", expect: "present", spawn });
    expect(result.output).toContain("CLAUDE.md");
    expect(result.kind).toBe("ran");
    expect(result.exitCode).toBe(0);
    expect(result.ok).toBe(true);
  });
});

describe("release gate probe: usage is never a pass", () => {
  test("usage errors exit 2", () => {
    const { spawn } = seam(CLEAN);
    expect(invoke([], { spawn }).code).toBe(2);
    expect(invoke(["--binary", "/x"], { spawn }).code).toBe(2);
    expect(invoke(["--binary", "/x", "--expect", "sometimes"], { spawn }).code).toBe(2);
    expect(invoke(["--binary", "/x", "--expect", "absent"], { spawn }).code).toBe(2);
    expect(invoke(["--binary", "/x", "--expect", "present", "--cwd", "/y"], { spawn }).code).toBe(2);
    expect(invoke(["--wat"], { spawn }).code).toBe(2);
  });

  test("parseArgs resolves both binaries and requires --fresh-binary for absent", () => {
    const parsed = parseArgs(["--binary", "a/lore", "--expect", "absent", "--fresh-binary", "b/lore"]);
    expect(parsed.binary).toBe(join(process.cwd(), "a/lore"));
    expect(parsed.freshBinary).toBe(join(process.cwd(), "b/lore"));
    expect(() => parseArgs(["--binary", "a", "--expect", "absent"])).toThrow("--fresh-binary is required");
    expect(parseArgs(["--binary", "a", "--expect", "present"]).freshBinary).toBeNull();
  });
});
