import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { commandHandlerNames, run } from "../src/cli";
import { runExport } from "../src/commands/export";
import { type HelpOptions, renderTopLevelHelp, runHelp } from "../src/commands/help";
import { LORE_COMMANDS } from "../src/core/agent-bridge";
import { inStartedName, setStartedName } from "../src/core/command-name";
import { LEGACY_ALIAS_MARKER } from "../src/core/legacy-alias";
import {
  buildManifest,
  findManifestCommand,
  type Manifest,
  type ManifestCommand,
  type ManifestFlag,
  manifestCommandNames,
} from "../src/core/manifest";
import { PROJECTION_SCHEMA_VERSION } from "../src/core/projection";
import { EXIT_CODES, EXIT_OK, EXIT_UNCAUGHT, LoreError } from "../src/errors";
import { VERSION } from "../src/meta";
import type { OutputContext } from "../src/output";
import { capture, expectError } from "./helpers";

const JSON_CTX: OutputContext = { mode: "json", color: false };
const PLAIN_CTX: OutputContext = { mode: "plain", color: false };

afterEach(() => {
  setStartedName(false);
});

/** Run `help` in JSON mode and return the parsed manifest `data` plus the exit code. */
function helpJson(args: string[], options?: Partial<HelpOptions>): { code: number; data: Manifest } {
  const stdout = capture();
  const code = runHelp({ output: JSON_CTX, args, stdout, ...options });
  const envelope = JSON.parse(stdout.text()) as { kind: string; data: Manifest };
  expect(envelope.kind).toBe("help.manifest");
  return { code, data: envelope.data };
}

describe("core/manifest — shape and invariants", () => {
  test("buildManifest carries the version, taxonomy, global flags, and commands", () => {
    const m = buildManifest();
    expect(m.schemaVersion).toBe(1);
    // A breaking change scoped to one kind is advertised here, not by bumping every kind (LCLI-575, LCLI-680).
    expect(m.kindSchemaVersions).toEqual({ "agent.context.export": 3, "agent.workflow.projection": 2 });
    expect(Object.isFrozen(m.kindSchemaVersions)).toBe(true);
    // Every override must name a kind some command emits: a typo would advertise a bump that the
    // intended envelope never carries.
    const emitted = new Set(m.commands.flatMap((c) => [c.kind, ...(c.resultKinds ?? [])]));
    for (const kind of Object.keys(m.kindSchemaVersions)) expect(emitted.has(kind)).toBe(true);
    expect(m.commands.length).toBeGreaterThan(0);
    expect(m.globalFlags.map((f) => f.name)).toEqual(["json", "plain", "version", "help"]);
  });

  test("the exit-code taxonomy is sourced from errors.ts, so it cannot drift", () => {
    const tax = buildManifest().exitCodes;
    expect(tax.ok).toBe(EXIT_OK);
    expect(tax.uncaught).toBe(EXIT_UNCAUGHT);
    for (const [name, code] of Object.entries(EXIT_CODES)) {
      expect(tax[name]).toBe(code);
    }
  });

  test("the taxonomy has exactly nine keys, with indeterminate at 7 (LCLI-565)", () => {
    // opum-cli-e2e freezes this object; a ninth key is the announced ADR-0005 amendment, not drift.
    expect(buildManifest().exitCodes).toEqual({
      ok: 0,
      uncaught: 1,
      usage: 2,
      not_found: 3,
      denied: 4,
      conflict: 5,
      validation: 6,
      drift: 6,
      indeterminate: 7,
    });
  });

  test("every command name is unique", () => {
    const names = manifestCommandNames();
    expect(new Set(names).size).toBe(names.length);
  });

  test("every command has a non-empty kind, at least one example, and exit code 0", () => {
    for (const command of buildManifest().commands) {
      expect(command.kind.length).toBeGreaterThan(0);
      expect(command.examples.length).toBeGreaterThan(0);
      expect(command.exitCodes).toContain(0);
    }
  });

  test("workspace retrieval flags are exposed only on retrieval commands", () => {
    const workspaceCommands = [
      "graph",
      "path",
      "impact",
      "changed",
      "provenance",
      "explorer",
      "query",
      "pack",
      // LCLI-432: `lore agent context --workspace` compiles a profile-bounded pack across an
      // explicit workspace manifest — the one profile-scoped command in this set.
      "agent",
    ];
    for (const name of workspaceCommands) {
      const command = findManifestCommand(name);
      expect(command?.flags.find((flag) => flag.name === "workspace")).toMatchObject({ takesValue: true });
      expect(command?.flags.find((flag) => flag.name === "repository")).toMatchObject({
        takesValue: true,
        repeatable: true,
      });
    }
    expect(findManifestCommand("snapshot")?.flags.find((flag) => flag.name === "workspace")).toMatchObject({
      takesValue: true,
    });
    for (const command of buildManifest().commands.filter(
      (item) => !workspaceCommands.includes(item.name) && item.name !== "snapshot",
    )) {
      expect(command.flags.some((flag) => flag.name === "workspace" || flag.name === "repository")).toBe(false);
    }
  });

  test("check exposes --as-of as a value-taking deterministic-date flag", () => {
    expect(findManifestCommand("check")?.flags.find((flag) => flag.name === "as-of")).toMatchObject({
      takesValue: true,
    });
  });

  test("every per-command exit code is one of the taxonomy's codes", () => {
    const valid = new Set(Object.values(buildManifest().exitCodes)); // {0,1,2,3,4,5,6,7}
    for (const command of buildManifest().commands) {
      for (const code of command.exitCodes) {
        expect(valid.has(code)).toBe(true);
      }
    }
  });

  test("each command's exitCodes match the call-chain-traced golden set", () => {
    // The golden set is transcribed from an authoritative trace of each command's
    // runX call chain against the shared seams (loadBundle/readSource/loadProfile/
    // fswrite/adapter/git). It is INDEPENDENT of manifest.ts's seam derivation, so a
    // mis-declared seam (the recurring under/over-reporting bug) fails here.
    const golden: Record<string, number[]> = {
      init: [0, 2, 4, 5, 6],
      backlog: [0, 2, 3, 4, 5, 6],
      // OCTX-834, traced independently of manifest.ts's seams: usage (2); read (3/4) for a file
      // that vanishes between plan and write; write (4/5) for a read-only file and for a
      // directory/file that appears where the move needs the other; git (6), because a move that
      // lands but cannot be staged is drift, not a retryable conflict.
      migrate: [0, 2, 3, 4, 5, 6],
      new: [0, 2, 3, 4, 5, 6],
      validate: [0, 2, 3, 4, 6],
      check: [0, 2, 3, 4, 6, 7], // 7 = indeterminate: an unattributable committed schema (LCLI-565)
      replace: [0, 2, 3, 4, 5], // no 6: rewrites raw bytes, never parses frontmatter
      rename: [0, 2, 3, 4, 5, 6],
      supersede: [0, 2, 3, 4, 5, 6],
      link: [0, 2, 3, 4, 5, 6],
      unlink: [0, 2, 3, 4, 5, 6],
      sync: [0, 2, 3, 4, 5, 6],
      rollup: [0, 2, 3, 4, 6], // bundle (3/4/6) + backlog (3/6); no write seam → no 5
      orphans: [0, 2, 3, 4, 6], // same seams as tasks: bundle + backlog; a report, not a gate
      schema: [0, 2, 4, 5, 6], // no 3: no read seam / no id lookup
      types: [0, 2, 6], // profile (6) only: read-only introspection, no write/read/bundle seam
      scaffold: [0, 2, 4, 5, 6], // profile (6) + write (4/5); no 3: no read seam / no id lookup
      graph: [0, 2, 3, 4, 6],
      path: [0, 2, 3, 4, 6],
      impact: [0, 2, 3, 4, 6],
      cache: [0, 2, 3, 4], // read seam (3/4) only: stats and removes one .lore/cache; refusals are 4
      snapshot: [0, 2, 3, 4, 5, 6],
      changed: [0, 2, 3, 4, 5, 6],
      provenance: [0, 2, 3, 4, 5, 6],
      explorer: [0, 2, 3, 4, 5, 6],
      export: [0, 2, 3, 4, 6],
      query: [0, 2, 3, 4, 6],
      pack: [0, 2, 3, 4, 6],
      read: [0, 2, 3, 4, 6],
      agent: [0, 2, 3, 4, 5, 6],
      instructions: [0, 2, 3],
      agents: [0, 2, 4, 5, 6], // no 3: readFileIfPresent maps ENOENT→undefined
      help: [0, 2, 3],
    };
    expect(Object.keys(golden).sort()).toEqual([...manifestCommandNames()].sort());
    for (const command of buildManifest().commands) {
      // Key by name so a mismatch names the offending command in the failure output.
      expect({ [command.name]: [...command.exitCodes] }).toEqual({ [command.name]: golden[command.name] as number[] });
    }
  });

  test("each command's declared kind matches an independently transcribed golden (manifest-drift cross-check)", () => {
    // NAME CORRECTED (LCLI-365). This test used to be called "matches the live handler's emitted
    // kind", which it does NOT do and never did. The golden set below is TRANSCRIBED BY HAND from
    // each handler's own `kind: "…"` literal (e.g. src/commands/check.ts's `kind: "check.report"`,
    // src/commands/link.ts's `reportRenderable("link.result", …)` call site). Nothing here runs a
    // handler or reads an emitted envelope.
    //
    // What it therefore DOES catch: a manifest entry hand-edited, or left stale, to a kind that
    // disagrees with the handler source — one-sided drift between two independent transcriptions,
    // which is real and is LCLI-350's exact failure. Worth keeping.
    //
    // What it CANNOT catch: a handler whose `kind:` literal changes. The manifest and this golden
    // then go stale together and agree with each other, and two documents agreeing prove nothing
    // about what the command emits. That is the "gate validating the claim instead of the artifact"
    // shape in CLAUDE.md, and it fails GREEN.
    //
    // Live coverage — a real envelope compared against the manifest — exists for exactly TWO of the
    // 30 commands (`init` and `new`, in test/cli.test.ts). The other 28 are covered only by the
    // transcription below. LCLI-365 tracks closing that; until it does, do not read a pass here as
    // evidence that a command emits what it declares.
    const golden: Record<string, string> = {
      init: "init.result",
      backlog: "backlog.adoption.preview",
      // OCTX-834: transcribed from src/commands/migrate.ts's own `kind:` literal.
      migrate: "context.migrated",
      new: "new.result",
      validate: "validate.report",
      check: "check.report",
      replace: "replace.result",
      rename: "rename.result",
      supersede: "supersede.result",
      link: "link.result",
      unlink: "unlink.result",
      sync: "sync.result",
      rollup: "tasks.rollup",
      orphans: "orphans.report",
      schema: "schema.result",
      types: "types.report",
      scaffold: "scaffold.result",
      graph: "graph.export",
      path: "path.result",
      impact: "impact.result",
      cache: "cache.result",
      snapshot: "snapshot.result",
      changed: "changed.result",
      provenance: "provenance.result",
      explorer: "explorer.artifact",
      export: "projection.export",
      query: "query.results",
      pack: "context.export",
      read: "read.concept",
      agent: "agent.profiles",
      instructions: "instructions.text",
      agents: "agents.result",
      help: "help.manifest",
    };
    expect(Object.keys(golden).sort()).toEqual([...manifestCommandNames()].sort());
    for (const command of buildManifest().commands) {
      // Key by name so a mismatch names the offending command in the failure output.
      expect({ [command.name]: command.kind }).toEqual({ [command.name]: golden[command.name] as string });
      expect(command.kind).toMatch(/^[a-z][a-z0-9-]*\.[a-z][a-z0-9.-]*$/);
      for (const kind of command.resultKinds ?? []) expect(kind).toMatch(/^[a-z][a-z0-9-]*\.[a-z][a-z0-9.-]*$/);
    }
    expect(buildManifest().commands.find((command) => command.name === "backlog")?.resultKinds).toEqual([
      "backlog.adoption.preview",
      "backlog.adoption.apply",
      "backlog.adoption.status",
      "backlog.adoption.rollback",
    ]);
    expect(buildManifest().commands.find((command) => command.name === "agent")?.resultKinds).toEqual([
      "agent.profiles",
      "agent.profile",
      "agent.context.export",
      "agent.workflow.projection",
    ]);
  });

  test("--json is universally available (self-describing per entry)", () => {
    for (const command of buildManifest().commands) {
      expect(command.json).toBe(true);
    }
  });
});

describe("core/manifest — deep immutability (LORE-220 AC#1/#2)", () => {
  // These tests exercise the exact hazard the task describes: a type-bypassing
  // (`as any`) or plain-JS consumer mutating the singleton the `readonly` TS
  // modifiers alone can't stop. `bun test` runs ESM, which is strict-mode by
  // default, so a mutation on a frozen object throws a TypeError rather than
  // silently no-op'ing.

  test("mutating the top-level envelope throws and leaves it unaffected", () => {
    const m = buildManifest();
    expect(() => {
      (m as unknown as { schemaVersion: number }).schemaVersion = 999;
    }).toThrow(TypeError);
    expect(m.schemaVersion).toBe(1);
  });

  test("pushing onto the commands array throws and leaves the array unaffected", () => {
    const m = buildManifest();
    const before = m.commands.length;
    expect(() => {
      (m.commands as unknown[]).push({ ...m.commands[0] });
    }).toThrow(TypeError);
    expect(m.commands.length).toBe(before);
  });

  test("reassigning a command's kind throws and leaves it unaffected", () => {
    const m = buildManifest();
    const command = m.commands.find((c) => c.name === "new");
    expect(command).toBeDefined();
    expect(() => {
      (command as unknown as { kind: string }).kind = "poisoned";
    }).toThrow(TypeError);
    expect(command?.kind).toBe("new.result");
  });

  test("mutating a command's flags array/entry throws and leaves it unaffected", () => {
    const m = buildManifest();
    const command = m.commands.find((c) => c.name === "new");
    expect(command?.flags.length).toBeGreaterThan(0);
    const flagsBefore = command?.flags.length;
    expect(() => {
      (command?.flags as unknown[] | undefined)?.push({ name: "bogus", takesValue: false, summary: "x" });
    }).toThrow(TypeError);
    expect(command?.flags.length).toBe(flagsBefore);

    const flag = command?.flags[0];
    expect(() => {
      (flag as unknown as { name: string }).name = "poisoned";
    }).toThrow(TypeError);
    expect(flag?.name).not.toBe("poisoned");
  });

  test("mutating globalFlags array/entry throws and leaves it unaffected", () => {
    const m = buildManifest();
    const before = m.globalFlags.length;
    expect(() => {
      (m.globalFlags as unknown[]).push({ name: "bogus", takesValue: false, summary: "x" });
    }).toThrow(TypeError);
    expect(m.globalFlags.length).toBe(before);

    const flag = m.globalFlags[0];
    expect(() => {
      (flag as unknown as { takesValue: boolean }).takesValue = true;
    }).toThrow(TypeError);
    expect(flag?.takesValue).toBe(false);
  });

  test("a mutation attempt on one buildManifest() call cannot poison a subsequent call", () => {
    const first = buildManifest();
    expect(() => {
      (first.commands as unknown[]).push({ ...first.commands[0], name: "poisoned" });
    }).toThrow(TypeError);
    expect(() => {
      (first.commands[0] as unknown as { kind: string }).kind = "poisoned";
    }).toThrow(TypeError);

    const second = buildManifest();
    expect(second.commands.map((c) => c.name)).toEqual(manifestCommandNames() as string[]);
    expect(second.commands.find((c) => c.name === first.commands[0]?.name)?.kind).toBe(first.commands[0]?.kind);
    expect(second.commands.some((c) => c.name === "poisoned")).toBe(false);
  });
});

describe("core/manifest — additive-only contract (AC#2)", () => {
  test("the manifest carries its required top-level keys", () => {
    const keys = Object.keys(buildManifest());
    for (const required of ["schemaVersion", "kindSchemaVersions", "exitCodes", "globalFlags", "commands"]) {
      expect(keys).toContain(required);
    }
  });

  test("every command entry carries its required keys", () => {
    for (const command of buildManifest().commands) {
      const keys = Object.keys(command);
      for (const required of ["name", "summary", "args", "flags", "json", "kind", "exitCodes", "examples"]) {
        expect(keys).toContain(required);
      }
    }
  });
});

describe("manifest ⇔ router — bidirectional lockstep guard", () => {
  function argv(...args: string[]): string[] {
    return ["bun", "lore", ...args];
  }

  test("forward: every manifest command is a real dispatch case", () => {
    // A bogus flag on a real command is an "unknown option"; only a command the
    // router does not dispatch produces "unknown command". So no advertised
    // command may ever trigger that message (the LORE-37 phantom-command trap).
    for (const name of manifestCommandNames()) {
      const stdout = capture();
      const stderr = capture();
      run(argv(name, "--zzz-not-a-flag"), { stdout, stderr, isTTY: false, env: {} });
      expect(stderr.text()).not.toContain("unknown command");
    }
  });

  test("reverse: every Commander handler appears in the manifest", () => {
    const dispatched = commandHandlerNames();
    expect(dispatched.length).toBeGreaterThan(10);
    expect([...manifestCommandNames()]).toEqual([...dispatched]);
  });

  test("each command's summary is sourced from LORE_COMMANDS (no re-transcription drift)", () => {
    // The manifest derives name+summary from LORE_COMMANDS rather than re-declaring
    // them, so the SKILL.md and `lore help` catalogs can't drift; guard that here.
    for (const command of LORE_COMMANDS) {
      expect(findManifestCommand(command.name)?.summary).toBe(inStartedName(command.summary));
    }
  });
});

describe("runHelp — command resolution", () => {
  test("no args emits the full manifest", () => {
    const { code, data } = helpJson([]);
    expect(code).toBe(0);
    expect(data.commands.map((c) => c.name)).toEqual(manifestCommandNames() as string[]);
  });

  test("a command positional scopes the manifest to that one command, keeping the full shape", () => {
    const { code, data } = helpJson(["new"]);
    expect(code).toBe(0);
    expect(data.commands.map((c) => c.name)).toEqual(["new"]);
    // Same envelope shape as the full manifest, so `lore help <cmd> --json` and `lore help --json` parse identically.
    expect(data.schemaVersion).toBe(1);
    expect(data.exitCodes.ok).toBe(0);
    expect(data.globalFlags.length).toBeGreaterThan(0);
  });

  test("an unknown command is a not_found error whose hint lists valid names", () => {
    const err = expectError("not_found", () => runHelp({ output: JSON_CTX, args: ["frobnicate"] }));
    expect(err.message).toContain("frobnicate");
    expect(err.hint).toContain("init");
    expect(err.hint).toContain("help");
  });

  test("a second positional is a usage error", () => {
    expectError("usage", () => runHelp({ output: JSON_CTX, args: ["new", "extra"] }));
  });

  test("an unknown flag is a usage error", () => {
    expectError("usage", () => runHelp({ output: JSON_CTX, args: ["--bogus"] }));
  });
});

describe("runHelp — text rendering", () => {
  test("top-level --plain lists every command and the Usage header", () => {
    const stdout = capture();
    const code = runHelp({ output: PLAIN_CTX, args: [], stdout });
    expect(code).toBe(0);
    const text = stdout.text();
    expect(text).not.toContain("\x1b[");
    expect(text).toContain("Usage:");
    for (const name of manifestCommandNames()) {
      expect(text).toContain(name);
    }
  });

  test("per-command --plain shows the flags, output kind, and exit codes", () => {
    const stdout = capture();
    runHelp({ output: PLAIN_CTX, args: ["query"], stdout });
    const text = stdout.text();
    expect(text).toContain("opum-context query");
    expect(text).toContain("--tag");
    expect(text).toContain("query.results");
    expect(text).toContain("Exit codes:");
  });

  test("an OPTIONAL-value flag renders as [value], not as a required one (LCLI-652)", () => {
    // An agent reads `--help` as the contract: rendered `<value>`, a bare `--across-refs` looks
    // invalid and the open-pull-request population is never used. Both halves are asserted, so a
    // regression to the required form — or to no value at all — fails here.
    const stdout = capture();
    runHelp({ output: PLAIN_CTX, args: ["query"], stdout });
    const text = stdout.text();
    expect(text).toContain("--across-refs [value]");
    expect(text).not.toContain("--across-refs <value>");
  });

  test("renderTopLevelHelp defaults to the built manifest and names the command surface", () => {
    const text = renderTopLevelHelp();
    expect(text).toContain("Usage:");
    expect(text).toContain("help");
    expect(text).toContain(findManifestCommand("agents")?.summary as string);
  });
});

describe("cli — help wiring", () => {
  function argv(...args: string[]): string[] {
    return ["bun", "lore", ...args];
  }

  test("`lore help` runs through the router and exits 0", () => {
    const stdout = capture();
    const stderr = capture();
    const code = run(argv("help"), { stdout, stderr, isTTY: false, env: {} });
    expect(code).toBe(0);
    expect(stdout.text()).toContain("Usage:");
  });

  test("`lore help --json` emits the full manifest envelope through the router", () => {
    const stdout = capture();
    const stderr = capture();
    const code = run(argv("help", "--json"), { stdout, stderr, isTTY: false, env: {} });
    expect(code).toBe(0);
    const envelope = JSON.parse(stdout.text()) as { kind: string; data: Manifest };
    expect(envelope.kind).toBe("help.manifest");
    expect(envelope.data.commands.length).toBe(manifestCommandNames().length);
  });

  test("`lore help <bogus>` exits 3 through the router", () => {
    const stdout = capture();
    const stderr = capture();
    const code = run(argv("help", "bogus"), { stdout, stderr, isTTY: false, env: {} });
    expect(code).toBe(3);
  });

  test("`lore help --zzz` exits 2 through the router", () => {
    const stdout = capture();
    const stderr = capture();
    const code = run(argv("help", "--zzz"), { stdout, stderr, isTTY: false, env: {} });
    expect(code).toBe(2);
  });

  test("`lore help` and `lore --help` render byte-identical text (one source)", () => {
    const viaCommand = capture();
    run(argv("help"), { stdout: viaCommand, stderr: capture(), isTTY: false, env: {} });
    const viaFlag = capture();
    run(argv("--help"), { stdout: viaFlag, stderr: capture(), isTTY: false, env: {} });
    expect(viaCommand.text()).toBe(viaFlag.text());
  });

  test("`lore <command> --help` renders that command's own help, not the top-level catalog (LORE-107)", () => {
    const viaFlag = capture();
    const code = run(argv("query", "--help"), { stdout: viaFlag, stderr: capture(), isTTY: false, env: {} });
    expect(code).toBe(0);
    const viaHelpCommand = capture();
    run(argv("help", "query"), { stdout: viaHelpCommand, stderr: capture(), isTTY: false, env: {} });
    expect(viaFlag.text()).toBe(viaHelpCommand.text());
    // Guard against the regression: the generic catalog's usage line must not appear.
    expect(viaFlag.text()).not.toContain("opum-context <command> [options]");
    expect(viaFlag.text()).toContain("opum-context query");
  });

  test("`lore <command> -h` behaves the same as `lore <command> --help`", () => {
    const viaShort = capture();
    const code = run(argv("query", "-h"), { stdout: viaShort, stderr: capture(), isTTY: false, env: {} });
    expect(code).toBe(0);
    const viaLong = capture();
    run(argv("query", "--help"), { stdout: viaLong, stderr: capture(), isTTY: false, env: {} });
    expect(viaShort.text()).toBe(viaLong.text());
  });

  test("`lore --help` and `lore help` (no command token) keep rendering the top-level catalog unchanged", () => {
    const viaFlag = capture();
    run(argv("--help"), { stdout: viaFlag, stderr: capture(), isTTY: false, env: {} });
    const viaCommand = capture();
    run(argv("help"), { stdout: viaCommand, stderr: capture(), isTTY: false, env: {} });
    expect(viaFlag.text()).toContain("opum-context <command> [options]");
    expect(viaCommand.text()).toContain("opum-context <command> [options]");
  });
});

describe("the kinds the docker E2E observes from the real binary are manifest-declared (LCLI-365)", () => {
  /**
   * The missing edge. `docker/e2e/run-e2e.sh` asserts `.kind == "..."` against the REAL binary's
   * `--json` output, so those literals are content-derived: CI proves the binary emits them.
   * `manifest.ts` separately declares a kind per command. Nothing compared the two sets, so a
   * handler could change and both literals be updated while the manifest went stale — two
   * documents agreeing with each other, the shape CLAUDE.md records as "validating the claim
   * instead of the artifact".
   *
   * This closes that direction: every kind the harness observes must be one the manifest declares.
   * It is deliberately ONE direction — the reverse (every declared kind is observed) would need a
   * per-case command mapping the harness does not expose, and guessing one would be more fragile
   * than useful. LCLI-365 tracks the stronger form, where the harness reads the declared kind from
   * `lore --json help` at run time instead of from a literal.
   */
  const E2E_SCRIPT = join(import.meta.dir, "..", "docker", "e2e", "run-e2e.sh");

  /**
   * Every kind the manifest declares, across the WHOLE contract — not just `commands[]`.
   *
   * Reading only `commands[]` is what made the first version of this test unable to notice
   * LCLI-366 being fixed: the fix declares the kind on `globalFlags[].kind`, so a commands-only
   * set stayed unchanged and the "self-expiring" exemption would have quietly outlived its reason.
   * An incomplete view of the contract turns an exemption into a permanent carve-out, which is the
   * failure the exemption was supposed to be protected against. Keep this function the single
   * definition of "declared", and widen it whenever the contract grows a new place to declare one.
   */
  function declaredKinds(): Set<string> {
    const manifest = buildManifest();
    const declared = new Set<string>();
    for (const command of manifest.commands) {
      declared.add(command.kind);
      for (const extra of command.resultKinds ?? []) declared.add(extra);
    }
    for (const flag of manifest.globalFlags) {
      if (flag.kind !== undefined) declared.add(flag.kind);
    }
    return declared;
  }

  test("every kind asserted against the real binary is declared by the manifest", () => {
    const script = readFileSync(E2E_SCRIPT, "utf8");
    const observed = new Set([...script.matchAll(/\.kind == "([a-z][a-z.]*)"/g)].map((m) => m[1] as string));
    // Non-vacuity: a regex that silently stopped matching would make this pass while asserting
    // nothing, which is the exact defect this test exists to prevent.
    expect(observed.size).toBeGreaterThanOrEqual(15);

    const undeclared = [...observed].filter((k) => !declaredKinds().has(k)).sort();
    expect(undeclared).toEqual([]);
  });

  test("the exemption set is empty — LCLI-366 closed the only gap, and a new one must be argued for", () => {
    // There is no exemption list any more, and that is the assertion. Reintroducing one means
    // adding a carve-out to a gate, which should be a visible, reviewed change rather than a
    // constant quietly gaining an entry.
    expect(declaredKinds().has("version")).toBe(true);
  });
});

describe("manifest ⇔ parser — required-flag lockstep guard (LCLI-479)", () => {
  /**
   * A valid value for every flag the manifest marks `required`. Declared rather than derived: the
   * manifest carries each flag's summary but not its enum, and scraping a choice out of prose
   * ("outbound, inbound, or either") would make this guard fail for reasons that have nothing to do
   * with the invariant it exists to hold. The coverage assertion below is what stops the table from
   * silently rotting — mark a new flag required without adding a value here and the suite fails.
   */
  const REQUIRED_FLAG_VALUES: Readonly<Record<string, string>> = {
    kind: "task",
    "from-kind": "task",
    "to-kind": "task",
    direction: "outbound",
    snapshot: "lcli-479-absent-snapshot",
  };

  /** Every manifest command carrying at least one required flag, with those flags. */
  function commandsWithRequiredFlags(): { command: ManifestCommand; required: readonly ManifestFlag[] }[] {
    return buildManifest()
      .commands.map((command) => ({
        command,
        required: command.flags.filter((flag) => flag.required === true),
      }))
      .filter((entry) => entry.required.length > 0);
  }

  /**
   * Placeholder positionals synthesized from the command's `args` spec (`"<from> <to>"` → two).
   * They only have to get the parser past its arity check: every assertion here is about flag
   * parsing, which runs before the command touches a bundle.
   */
  function positionals(command: ManifestCommand): string[] {
    return (command.args ?? "")
      .split(/\s+/u)
      .filter((token) => token.startsWith("<"))
      .map((_, index) => `lcli-479-absent-${index}`);
  }

  /** Run `lore <argv>` against an empty cwd and return what it wrote to stderr. */
  async function stderrOf(args: string[]): Promise<string> {
    const stderr = capture();
    const cwd = mkdtempSync(join(tmpdir(), "lcli-479-"));
    try {
      await run(["bun", "lore", ...args], { stdout: capture(), stderr, cwd, isTTY: false, env: {} });
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
    return stderr.text();
  }

  test("the value table covers exactly the flags the manifest marks required", () => {
    const marked = new Set(commandsWithRequiredFlags().flatMap(({ required }) => required.map((f) => f.name)));
    expect([...marked].sort()).toEqual(Object.keys(REQUIRED_FLAG_VALUES).sort());
  });

  test("at least one command declares a required flag (the guard is not vacuous)", () => {
    expect(commandsWithRequiredFlags().length).toBeGreaterThan(0);
  });

  test("forward: every flag marked required is actually refused when absent", async () => {
    for (const { command, required } of commandsWithRequiredFlags()) {
      for (const omitted of required) {
        const args = [command.name, ...positionals(command)];
        for (const flag of required) {
          if (flag.name !== omitted.name) args.push(`--${flag.name}`, REQUIRED_FLAG_VALUES[flag.name] as string);
        }
        expect(await stderrOf(args)).toContain(`--${omitted.name} is required`);
      }
    }
  });

  test("reverse: EVERY command's marked set is COMPLETE — nothing else is secretly required", async () => {
    // The direction that catches the LCLI-479 defect itself, and it sweeps the whole command
    // surface rather than only commands that already declare one. Scoping it to the latter is the
    // mistake this guard was first written with: `lore provenance` required BOTH its flags while
    // marking neither, so a guard that iterated "commands with required flags" could not see it —
    // the blind spot was exactly the unfixed shape. `requiredOptionValue` in `commands/args.ts` is
    // the single producer of this message, so a new absolute requirement lands here by default.
    for (const command of buildManifest().commands) {
      const args = [command.name, ...positionals(command)];
      for (const flag of command.flags) {
        if (flag.required === true) args.push(`--${flag.name}`, REQUIRED_FLAG_VALUES[flag.name] as string);
      }
      // The message line only: a hint legitimately names flags the caller did not pass.
      expect(await stderrOf(args).then((text) => text.split("\n")[0])).not.toContain("is required");
    }
  });

  test("help renders the requirement in the usage line, not only in the flag list", () => {
    for (const { command, required } of commandsWithRequiredFlags()) {
      const stdout = capture();
      runHelp({ output: PLAIN_CTX, args: [command.name], stdout });
      const usageLine = stdout.text().split("\n")[3] as string;
      for (const flag of required) expect(usageLine).toContain(`--${flag.name}`);
    }
  });
});

describe("manifest — advertised values must not go stale (LCLI-512)", () => {
  test("no manifest example or flag summary names a projection schema version lore rejects", () => {
    // `lore export --help` advertised `--schema-version 1.0` and shipped it as a worked EXAMPLE
    // while the exporter had moved to 1.1 -- so running the tool's own documented example exited 2.
    // The version now derives from PROJECTION_SCHEMA_VERSION everywhere; this asserts nobody
    // re-hardcodes one, in any command, not just `export`.
    const stale: string[] = [];
    for (const command of buildManifest().commands) {
      // Two different shapes, so two different scans. An EXAMPLE names the flag, so the version is
      // only meaningful when it follows `--schema-version`. A flag SUMMARY is prose ("Projection
      // schema version (currently 1.1)") and names no flag, so any version-shaped token in it is
      // the advertised value. An earlier revision of this test scanned both with the flag-anchored
      // pattern and therefore never covered summaries at all -- caught by mutation-testing it,
      // which is the only reason this comment exists rather than a silently weaker test.
      for (const example of command.examples) {
        for (const [, version] of example.matchAll(/--schema-version[ =]+"?(\d+\.\d+)"?/g)) {
          if (version !== PROJECTION_SCHEMA_VERSION) stale.push(`${command.name} example: ${example}`);
        }
      }
      for (const flag of command.flags.filter((f) => f.name === "schema-version")) {
        for (const [version] of flag.summary.matchAll(/\d+\.\d+/g)) {
          if (version !== PROJECTION_SCHEMA_VERSION) stale.push(`${command.name} --${flag.name}: ${flag.summary}`);
        }
      }
    }
    expect(stale).toEqual([]);
  });

  test("every `lore export` manifest example is accepted, not merely advertised", async () => {
    // Stronger than string-matching the version: it RUNS each advertised example and requires it
    // not to be a usage error (exit 2). An example that is wrong for some OTHER reason is caught
    // too, which a version comparison alone could never do.
    const root = mkdtempSync(join(tmpdir(), "lore-export-manifest-"));
    try {
      const command = findManifestCommand("export") as ManifestCommand;
      expect(command).toBeDefined();
      for (const example of command.examples) {
        const args = example.split(/\s+/).slice(2); // drop "lore" and the command name
        // The assertion is specifically "not a USAGE error". Running in an empty directory means
        // the example legitimately fails later, on the missing bundle -- so the check is on the
        // error's TYPE, not on success. A stale `--schema-version` is rejected during argument
        // parsing and would surface here as `usage`, which is exactly the defect being guarded.
        let outcome: string;
        try {
          outcome = String(await runExport({ root, args, output: PLAIN_CTX, stdout: capture(), stderr: capture() }));
        } catch (err) {
          outcome = err instanceof LoreError ? err.type : "non-lore-error";
        }
        expect({ example, outcome }).not.toMatchObject({ outcome: "usage" });
        expect({ example, outcome }).not.toMatchObject({ outcome: String(EXIT_CODES.usage) });
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("OCTX-958 — help and manifest follow the started command name", () => {
  /** The manifest with every text field replaced by a marker: keys, ids, kinds and exit codes remain. */
  function machineShape(manifest: Manifest): unknown {
    const copy = JSON.parse(JSON.stringify(manifest)) as {
      globalFlags: { summary: string }[];
      commands: { summary: string; examples: string[]; flags: { summary: string }[] }[];
    };
    for (const flag of copy.globalFlags) flag.summary = "<text>";
    for (const command of copy.commands) {
      command.summary = "<text>";
      command.examples = command.examples.map(() => "<text>");
      for (const flag of command.flags) flag.summary = "<text>";
    }
    return copy;
  }

  function runText(argv: readonly string[]): { code: number | Promise<number>; stdout: string; stderr: string } {
    const stdout = capture();
    const stderr = capture();
    const code = run(["bun", "lore", ...argv], { stdout, stderr, isTTY: false, env: {} });
    return { code, stdout: stdout.text(), stderr: stderr.text() };
  }

  test("the manifest keeps its machine shape under both names and changes only texts", () => {
    for (const legacy of [false, true]) {
      setStartedName(false);
      const modern = buildManifest(legacy);
      setStartedName(true);
      const old = buildManifest(legacy);
      expect(Object.keys(old)).toEqual(Object.keys(modern));
      expect(machineShape(old)).toEqual(machineShape(modern));

      const modernQuery = modern.commands.find((c) => c.name === "query");
      const oldQuery = old.commands.find((c) => c.name === "query");
      expect(modernQuery?.examples).toContain('opum-context query "soft delete retention"');
      expect(oldQuery?.examples).toContain('lore query "soft delete retention"');

      const modernInit = modern.commands.find((c) => c.name === "init");
      const oldInit = old.commands.find((c) => c.name === "init");
      expect(modernInit?.examples).toContain("opum-tasks init && opum-context init --tracker quest --migrate-backlog");
      expect(oldInit?.examples).toContain("quest init && lore init --tracker quest --migrate-backlog");
      expect(modernInit?.flags.find((f) => f.name === "allow-no-git")?.summary).toContain(
        "opum-context sync and opum-tasks init",
      );
      expect(oldInit?.flags.find((f) => f.name === "allow-no-git")?.summary).toContain("lore sync and quest init");

      const modernSchema = modern.commands.find((c) => c.name === "schema");
      const oldSchema = old.commands.find((c) => c.name === "schema");
      expect(modernSchema?.summary).toContain("`opum-context check`");
      expect(oldSchema?.summary).toContain("`lore check`");
    }
    setStartedName(false);
  });

  test("findManifestCommand renders its texts in the started name", () => {
    expect(findManifestCommand("query")?.examples[0]).toMatch(/^opum-context query/);
    setStartedName(true);
    expect(findManifestCommand("query")?.examples[0]).toMatch(/^lore query/);
    expect(findManifestCommand("context", true)?.examples[0]).toMatch(/^lore context/);
    setStartedName(false);
  });

  test("--help and help print the started name, and the legacy marker is honored", () => {
    const modernHelp = runText(["--help", "--plain"]);
    expect(modernHelp.code).toBe(0);
    expect(modernHelp.stdout).toContain(`opum-context ${VERSION} — OKF-native documentation CLI`);
    expect(modernHelp.stdout).toContain("  opum-context <command> [options]");
    expect(modernHelp.stdout).toContain("Run `opum-context help <command>`");
    expect(modernHelp.stdout).toContain("(opum-context query");
    expect(modernHelp.stdout).not.toContain("lore <command> [options]");
    expect(modernHelp.stdout).not.toContain("(lore query");

    const legacyHelp = runText([LEGACY_ALIAS_MARKER, "--help", "--plain"]);
    expect(legacyHelp.code).toBe(0);
    expect(legacyHelp.stdout).toContain(`lore ${VERSION} — OKF-native documentation CLI`);
    expect(legacyHelp.stdout).toContain("  lore <command> [options]");
    expect(legacyHelp.stdout).toContain("Run `lore help <command>`");
    expect(legacyHelp.stdout).toContain("(lore query");
    expect(legacyHelp.stdout).toContain("(lore context");
    expect(legacyHelp.stdout).not.toContain("opum-context <command> [options]");

    const modernQuery = runText(["help", "query", "--plain"]);
    expect(modernQuery.code).toBe(0);
    expect(modernQuery.stdout).toContain("opum-context query —");
    expect(modernQuery.stdout).toContain('opum-context query "soft delete retention"');
    const legacyQuery = runText([LEGACY_ALIAS_MARKER, "help", "query", "--plain"]);
    expect(legacyQuery.code).toBe(0);
    expect(legacyQuery.stdout).toContain("lore query —");
    expect(legacyQuery.stdout).toContain('lore query "soft delete retention"');
  });

  test("the marker reaches the help command's own hints", () => {
    const modernUnknown = runText(["help", "frobnicate", "--plain"]);
    expect(modernUnknown.code).toBe(3);
    expect(modernUnknown.stderr).toContain("run `opum-context help` to list them");
    const legacyUnknown = runText([LEGACY_ALIAS_MARKER, "help", "frobnicate", "--plain"]);
    expect(legacyUnknown.code).toBe(3);
    expect(legacyUnknown.stderr).toContain("run `lore help` to list them");

    const modernUsage = runText(["help", "query", "extra", "--plain"]);
    expect(modernUsage.code).toBe(2);
    expect(modernUsage.stderr).toContain("run `opum-context help [<command>]`");
    const legacyUsage = runText([LEGACY_ALIAS_MARKER, "help", "query", "extra", "--plain"]);
    expect(legacyUsage.code).toBe(2);
    expect(legacyUsage.stderr).toContain("run `lore help [<command>]`");
  });

  test("`help --json` keeps the manifest shape under both names, with only texts and the alias verbs differing", () => {
    const modernResult = runText(["help", "--json"]);
    expect(modernResult.code).toBe(0);
    const modern = (JSON.parse(modernResult.stdout) as { data: Manifest }).data;
    const legacyResult = runText([LEGACY_ALIAS_MARKER, "help", "--json"]);
    expect(legacyResult.code).toBe(0);
    const legacy = (JSON.parse(legacyResult.stdout) as { data: Manifest }).data;

    expect(Object.keys(legacy)).toEqual(Object.keys(modern));
    const modernShape = machineShape(modern) as {
      schemaVersion: number;
      kindSchemaVersions: Record<string, number>;
      exitCodes: Record<string, number>;
      globalFlags: unknown[];
      commands: { name: string }[];
    };
    const legacyShape = machineShape(legacy) as typeof modernShape;
    expect(legacyShape.schemaVersion).toBe(modernShape.schemaVersion);
    expect(legacyShape.kindSchemaVersions).toEqual(modernShape.kindSchemaVersions);
    expect(legacyShape.exitCodes).toEqual(modernShape.exitCodes);
    expect(legacyShape.globalFlags).toEqual(modernShape.globalFlags);
    expect(legacyShape.commands.slice(0, modernShape.commands.length)).toEqual(modernShape.commands);
    expect(legacyShape.commands.slice(modernShape.commands.length).map((c) => c.name)).toEqual(["context", "tasks"]);

    const modernQuery = modern.commands.find((c) => c.name === "query");
    const legacyQuery = legacy.commands.find((c) => c.name === "query");
    const modernInit = modern.commands.find((c) => c.name === "init");
    const legacyInit = legacy.commands.find((c) => c.name === "init");
    const modernSchema = modern.commands.find((c) => c.name === "schema");
    const legacySchema = legacy.commands.find((c) => c.name === "schema");
    expect(modernQuery?.examples).toContain('opum-context query "soft delete retention"');
    expect(legacyQuery?.examples).toContain('lore query "soft delete retention"');
    expect(modernInit?.examples).toContain("opum-tasks init && opum-context init --tracker quest --migrate-backlog");
    expect(legacyInit?.examples).toContain("quest init && lore init --tracker quest --migrate-backlog");
    expect(modernSchema?.summary).toContain("`opum-context check`");
    expect(legacySchema?.summary).toContain("`lore check`");
  });
});

describe("OCTX-958 printed help names the data folder in use", () => {
  const rows = [
    { command: "schema", flag: "out", stored: ".lore/schemas/" },
    { command: "new", flag: "template", stored: ".lore/templates/" },
    { command: "init", flag: "remove-backlog", stored: ".lore/archive/" },
  ] as const;

  test("flag summaries resolve in plain text and --json, in a new, legacy and outside repository", () => {
    for (const layout of ["new", "legacy", "outside"] as const) {
      const root = mkdtempSync(join(tmpdir(), `octx958-help-paths-${layout}-`));
      try {
        if (layout === "new") mkdirSync(join(root, ".opum/context"), { recursive: true });
        if (layout === "legacy") mkdirSync(join(root, ".lore"), { recursive: true });
        for (const row of rows) {
          const expected =
            layout === "legacy" ? row.stored : `.opum/context/${row.stored.slice(".lore/".length)}`;
          const stdout = capture();
          const code = runHelp({ root, output: PLAIN_CTX, args: [row.command], stdout });
          expect(code).toBe(0);
          expect(stdout.text()).toContain(expected);
          if (layout === "legacy") expect(stdout.text()).not.toContain(".opum/context/");
          else expect(stdout.text()).not.toContain(".lore/");
          const { data } = helpJson([row.command], { root });
          const summary = data.commands[0]?.flags.find((flag) => flag.name === row.flag)?.summary ?? "";
          expect(summary).toContain(expected);
          if (expected !== row.stored) expect(summary).not.toContain(row.stored);
        }
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }
  });
});
