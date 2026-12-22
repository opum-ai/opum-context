/**
 * OCTX-960: with NO tracker program on PATH, printed advice says what to install before the command
 * to run. Stored text and JSON keep their fixed form, and a found tracker changes nothing.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createQuestAdapter } from "../src/adapters/quest";
import { createConfiguredTrackerAdapter } from "../src/adapters/tracker";
import { inTasksName, setStartedName, TASKS_CONNECT_ADVICE, tasksRunAdvice } from "../src/core/command-name";
import { LEGACY_ALIAS_MARKER } from "../src/core/legacy-alias";
import { formatErrorText, LoreError, toErrorEnvelope } from "../src/errors";
import { VERSION } from "../src/meta";
import { gitRun } from "./helpers";

const CLI_ENTRY = join(import.meta.dir, "..", "src", "cli.ts");
const posixDescribe = process.platform === "win32" ? describe.skip : describe;
const NAMES = [
  [false, "opum-tasks", "@opum-ai/tasks"],
  [true, "quest", "@opum-ai/quest"],
] as const;

const roots: string[] = [];
const originalPath = process.env.PATH;
afterEach(() => {
  process.env.PATH = originalPath;
  setStartedName(false);
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function scratch(): string {
  const root = mkdtempSync(join(tmpdir(), "octx960-install-"));
  roots.push(root);
  return root;
}

function install(pkg: string, command: string, args: string): string {
  return `Opum Tasks is not installed: \`npm install -g ${pkg}@${VERSION}\`, then run \`${command} ${args}\``;
}

function caught(act: () => unknown): LoreError {
  try {
    act();
  } catch (cause) {
    if (cause instanceof LoreError) return cause;
    throw cause;
  }
  throw new Error("expected a LoreError");
}

describe("OCTX-960 printed advice without a tracker", () => {
  for (const [legacy, command, pkg] of NAMES) {
    test(`${command}: the install command comes first, only when none is found`, () => {
      setStartedName(legacy);
      expect(tasksRunAdvice("init", null)).toBe(install(pkg, command, "init"));
      expect(tasksRunAdvice("init", command)).toBe(`run \`${command} init\``);
    });

    test(`${command}: the printed task-link warning differs from the stored one`, () => {
      setStartedName(legacy);
      process.env.PATH = scratch();
      const stored = `task links could not be resolved: why; ${TASKS_CONNECT_ADVICE}`;
      expect(inTasksName(stored)).toBe(
        `task links could not be resolved: why; ${install(pkg, command, "init")} to connect Opum Tasks`,
      );
      expect(stored).toContain("run `opum-tasks init` to connect Opum Tasks");
    });

    for (const [folder, args] of [
      [undefined, "init"],
      [".quest", "migrate"],
    ] as const) {
      test(`${command}: the not-initialized refusal prints the install before ${args}`, async () => {
        setStartedName(legacy);
        const root = scratch();
        if (folder !== undefined) mkdirSync(join(root, folder));
        const refusal = async (which: () => string | null): Promise<LoreError> => {
          const adapter = createQuestAdapter(root, { which, actor: { id: "a", kind: "human" } });
          const error = await adapter.probe().then(
            () => undefined,
            (cause: unknown) => cause,
          );
          expect(error).toBeInstanceOf(LoreError);
          return error as LoreError;
        };
        const error = await refusal(() => null);
        expect(formatErrorText(error)).toContain(`hint: ${install(pkg, command, args)}`);
        // The `--json` envelope is as it was.
        expect(toErrorEnvelope(error).hint).toStartWith(`run \`${command} ${args}\``);
        if (folder !== undefined) {
          const adapter = createQuestAdapter(root, { which: () => null, actor: { id: "a", kind: "human" } });
          const write = caught(() => adapter.assertWriteReady?.());
          expect(formatErrorText(write)).toContain(`hint: ${install(pkg, command, args)}`);
        }
      });

      test(`${command}: a found tracker keeps the not-initialized hint before ${args}`, async () => {
        setStartedName(legacy);
        const root = scratch();
        if (folder !== undefined) mkdirSync(join(root, folder));
        const error = await createQuestAdapter(root, { which: () => "/bin/x" })
          .probe()
          .then(
            () => undefined,
            (cause: unknown) => cause as LoreError,
          );
        expect(formatErrorText(error as LoreError)).toContain("hint: run `opum-tasks ");
        expect(formatErrorText(error as LoreError)).not.toContain("npm install");
      });
    }

    test(`${command}: the legacy Backlog refusal prints the install first`, () => {
      setStartedName(legacy);
      const root = scratch();
      mkdirSync(join(root, "backlog", "tasks"), { recursive: true });
      writeFileSync(join(root, "backlog", "config.yml"), "project_name: x\n");
      process.env.PATH = scratch();
      const error = caught(() => createConfiguredTrackerAdapter(root));
      expect(formatErrorText(error)).toContain(`hint: ${install(pkg, command, "init")}, then \``);
      expect(toErrorEnvelope(error).hint).toStartWith(`run \`${command} init\`, then \``);
    });
  }
});

posixDescribe("OCTX-960 init without a tracker", () => {
  for (const [legacy, command, pkg] of NAMES) {
    test(`${command}: the printed line says what to install, the JSON field does not`, () => {
      const base = scratch();
      const root = join(base, "repo");
      const bin = join(base, "bin");
      mkdirSync(root);
      mkdirSync(bin);
      const git = Bun.which("git");
      if (git === null) throw new Error("git is required");
      writeFileSync(join(bin, "git"), `#!/bin/sh\nexec '${git}' "$@"\n`);
      chmodSync(join(bin, "git"), 0o755);
      gitRun(root, ["init", "-q"]);
      const run = (args: readonly string[]) => {
        const marker = legacy ? [LEGACY_ALIAS_MARKER] : [];
        const result = Bun.spawnSync([process.execPath, CLI_ENTRY, ...marker, ...args], {
          cwd: root,
          env: { ...process.env, PATH: bin },
          stdout: "pipe",
          stderr: "pipe",
        });
        expect(result.exitCode).toBe(0);
        return result.stdout.toString("utf8");
      };
      for (const args of [
        ["init", "--yes"],
        ["init", "--yes", "--plain"],
      ]) {
        expect(run(args)).toContain(`Tasks: none connected yet; ${install(pkg, command, "init")} to create`);
      }
      const data = JSON.parse(run(["init", "--yes", "--json"])).data as { tasksLater: string };
      expect(data.tasksLater).toStartWith("Tasks: none connected yet; run `");
      expect(data.tasksLater).not.toContain("npm install");
    }, 60_000);
  }
});
