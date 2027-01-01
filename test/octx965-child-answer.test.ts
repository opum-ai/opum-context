/**
 * OCTX-965 build 2: every synchronous child writes its answer into a file.
 *
 * Covers the child-answer seam itself (streams, input, exit/signal/pid, maxBuffer, temp files),
 * the temp-folder error reaching `check` and `migrate`, TMPDIR inside the repository, the sweep
 * where a git wrapper drops one call's stdout at every position, and a source guard so no
 * synchronous pipe can come back unnoticed.
 */
import { afterAll, describe, expect, spyOn, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  cpSync,
  fstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative } from "node:path";
import * as childAnswerModule from "../src/adapters/child-answer";
import { childAnswer, TempFolderError, writeAfterChild } from "../src/adapters/child-answer";
import { FIXED_QUESTION_CONFIG, gitTrackedState } from "../src/adapters/git";
import { realGitPreflight } from "../src/adapters/git-preflight";
import { runAgent } from "../src/commands/agent";
import { runCheck } from "../src/commands/check";
import { gitIgnoredEntries } from "../src/commands/discover";
import { stripRetrievalBackend } from "../src/core/retrieval";
import { loadWorkspaceProjection } from "../src/core/workspace-source";
import { exitCodeFor, LoreError } from "../src/errors";
import { VERSION } from "../src/meta";
import { capture } from "./helpers";

const CLI = join(import.meta.dir, "..", "src", "cli.ts");
const REAL_GIT = Bun.which("git") as string;
const BASE = mkdtempSync(join(tmpdir(), "octx965-child-answer-"));
const HOME = join(BASE, "home");
mkdirSync(HOME, { recursive: true });
/** Root ignores a folder's write permission. */
const IS_ROOT = typeof process.getuid === "function" && process.getuid() === 0;

afterAll(() => {
  rmSync(BASE, { recursive: true, force: true });
});

function sha256(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function write(base: string, rel: string, content: string): void {
  const path = join(base, rel);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

function withTmpDir<T>(dir: string, fn: () => T): T {
  const keys = ["TMPDIR", "TMP", "TEMP"] as const;
  const saved = keys.map((key) => [key, process.env[key]] as const);
  for (const key of keys) process.env[key] = dir;
  try {
    return fn();
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

function leftoverFiles(dir: string): string[] {
  return readdirSync(dir).filter((name) => name.startsWith("opum-context-"));
}

const setupEnv: Record<string, string | undefined> = {
  ...process.env,
  HOME,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_TERMINAL_PROMPT: "0",
  OPUM_CONTEXT_QUEST_ACTOR: "octx965",
  OPUM_CONTEXT_QUEST_ACTOR_KIND: "human",
  OPUM_CONTEXT_QUEST_ACCOUNTABLE_HUMAN: "octx965",
};

function envFor(extra: Record<string, string | undefined> = {}): Record<string, string | undefined> {
  return { ...setupEnv, ...extra };
}

function tempEnv(dir: string): Record<string, string> {
  return { TMPDIR: dir, TMP: dir, TEMP: dir };
}

function gitRun(root: string, args: string[], env = envFor()): string {
  const proc = spawnSync(REAL_GIT, args, { cwd: root, env, encoding: "utf8" });
  if (proc.status !== 0) throw new Error(`git ${args.join(" ")}: ${proc.stderr}`);
  return proc.stdout;
}

function initRepo(root: string): void {
  gitRun(root, ["init", "-q"]);
}

function commitAll(root: string, message = "c"): void {
  gitRun(root, ["add", "-A"]);
  gitRun(root, ["-c", "user.email=t@example.test", "-c", "user.name=T", "commit", "-qm", message]);
}

function snapshot(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      const rel = relative(root, path);
      if (rel === ".git") continue;
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile()) out[rel] = sha256(readFileSync(path));
    }
  };
  walk(root);
  return out;
}

function indexSignature(root: string, env = envFor()): string {
  return gitRun(root, ["ls-files", "-s"], env);
}

async function runCli(
  root: string,
  args: readonly string[],
  extraEnv: Record<string, string | undefined> = {},
): Promise<{ code: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn([process.execPath, CLI, ...args], {
    cwd: root,
    env: envFor(extraEnv),
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, stdout, stderr };
}

function errorEnvelope(stderr: string): { error_type?: string; message?: string; hint?: string } {
  const line = stderr
    .trim()
    .split("\n")
    .filter((candidate) => candidate.startsWith("{"))
    .at(-1);
  if (line === undefined) throw new Error(`no JSON error envelope in stderr: ${stderr}`);
  return JSON.parse(line) as { error_type?: string; message?: string; hint?: string };
}

const REF = (title: string, body: string) =>
  `---\ntype: Reference\ntitle: ${title}\nsummary: A ref.\n---\n\n# ${title}\n\n${body}\n`;

const CONSTANTS = `---
type: Constants
title: Project constants
summary: Named concrete values.
version: 2.1.0
last_reviewed: "2026-09-01"
owner: platform team
---

# Project constants

## Service

### service.http-port

- value: \`8080\`
- meaning: The port the HTTP server listens on.
- source_of_truth: config/app.json#server.port
- status: active
`;

const ARC = `---
type: Arc
title: Work
summary: Work tracked by tasks.
tasks:
  - T-1
---
# Work

## Acceptance criteria

- It works.

<!-- lore:tasks:begin -->
<!-- lore:tasks:end -->
`;
const ARC_NO_TASKS = ARC.replace("tasks:\n  - T-1\n", "");
const ADR =
  "---\ntype: ADR\ntitle: A\n---\n\n# A\n\n## Status\n\nAccepted.\n\n## Context\n\nContext.\n\n## Decision\n\nDecision.\n";

function makeCheckRepo(root: string): void {
  write(root, ".opum/context/config.toml", 'root = "docs"\n');
  write(root, "docs/index.md", "# Docs\n");
  write(root, "docs/reference/page.md", REF("Page", "Body."));
  initRepo(root);
  commitAll(root);
}

function makeMigrateRepo(root: string): void {
  write(root, ".gitignore", "node_modules/\n");
  write(root, ".lore/config.toml", 'root = "docs"\n');
  write(root, ".lore/schemas/reference.schema.json", "{}\n");
  write(
    root,
    "docs/a.md",
    "---\n# yaml-language-server: $schema=../.lore/schemas/reference.schema.json\ntype: Reference\ntitle: A\nsummary: A reference.\n---\n\n# A\n\nBody.\n",
  );
  write(root, "docs/index.md", "# Docs\n");
  initRepo(root);
  commitAll(root);
}

function taskBase(root: string): void {
  write(root, ".opum/tasks/workspace.toml", "schemaVersion = 1\n");
  write(root, ".opum/context/config.toml", 'root = "docs"\n');
}

const MANIFEST = JSON.stringify({
  schemaVersion: 1,
  kind: "manifest.registry",
  data: {
    commands: [
      ["manifest", "manifest.registry", false],
      ["version", null, false],
      ["init", "workspace.initialized", true],
      ["migration backlog preview", "migration.backlog-preview", false],
      ["migration backlog apply", "migration.backlog-applied", true],
      ["migration backlog status", "migration.backlog-status", false],
      ["migration backlog rollback", "migration.backlog-rolled-back", true],
      ["task status-flow", "task.status-flow", false],
      ["task list", "task.list", false],
      ["task view", "task.view", false],
      ["search", "task.search", false],
      ["task create", "task.created", true],
      ["task edit", "task.updated", true],
    ].map(([name, kind, mutates]) => ({ name, schemaVersion: 1, kind, mutates })),
  },
});
const STATUS_FLOW = JSON.stringify({
  schemaVersion: 1,
  kind: "task.status-flow",
  data: { statuses: ["To Do", "In Progress", "Done"], terminalStatuses: ["Done"] },
});
const TASK_LIST = JSON.stringify({
  schemaVersion: 1,
  kind: "task.list",
  data: [
    {
      id: "T-1",
      aliases: [],
      title: "First task",
      status: "In Progress",
      priority: null,
      ordinal: null,
      assignees: [],
      labels: [],
      milestone: null,
      parentId: null,
      dependencies: [],
      documentation: [],
    },
  ],
});
const TASK_VIEW = JSON.stringify({
  schemaVersion: 1,
  kind: "task.view",
  data: {
    id: "T-1",
    aliases: [],
    title: "First task",
    status: "In Progress",
    priority: null,
    ordinal: null,
    assignees: [],
    labels: [],
    milestone: null,
    parentId: null,
    dependencies: [],
    documentation: [],
    file: null,
    subtasks: [],
  },
});
const UPDATED = JSON.stringify({ schemaVersion: 1, kind: "task.updated", data: {} });

function shQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

describe("childAnswer", () => {
  test("stdout and stderr arrive with the right digest at 0, 41, 96 KB and 3 MB", () => {
    for (const size of [0, 41, 96 * 1024, 3 * 1024 * 1024]) {
      const expected = sha256(Buffer.from("x".repeat(size)));
      const out = childAnswer(process.execPath, ["-e", `process.stdout.write("x".repeat(${size}))`]);
      expect(out.exitCode).toBe(0);
      expect(out.stdout.length).toBe(size);
      expect(sha256(out.stdout)).toBe(expected);

      const err = childAnswer(process.execPath, ["-e", `process.stderr.write("x".repeat(${size}))`]);
      expect(err.exitCode).toBe(0);
      expect(err.stderr.length).toBe(size);
      expect(sha256(err.stderr)).toBe(expected);
    }
  });

  test("3 MB of input arrives, as a string and as a Buffer", () => {
    const input = "y".repeat(3 * 1024 * 1024);
    const expected = sha256(Buffer.from(input));
    const script =
      'const c=require("node:crypto"),fs=require("node:fs");const b=fs.readFileSync(0);process.stdout.write(c.createHash("sha256").update(b).digest("hex"));';
    for (const value of [input, Buffer.from(input)]) {
      const out = childAnswer(process.execPath, ["-e", script], { input: value });
      expect(out.exitCode).toBe(0);
      expect(out.stdout.toString()).toBe(expected);
    }
  });

  test("reports the exit code, the signal and the child's pid", () => {
    const out = childAnswer(process.execPath, ["-e", "process.stdout.write(String(process.pid)); process.exit(7)"]);
    expect(out.exitCode).toBe(7);
    expect(out.signal).toBeNull();
    expect(out.pid).toBeGreaterThan(0);
    expect(out.stdout.toString()).toBe(String(out.pid));
  });

  test.skipIf(process.platform === "win32")("a signalled child reports the signal and no exit code", () => {
    const out = childAnswer(process.execPath, ["-e", "process.kill(process.pid, 'SIGTERM')"]);
    expect(out.exitCode).toBeNull();
    expect(out.signal).toBe("SIGTERM");
    expect(out.pid).toBeGreaterThan(0);
  });

  test("an answer over maxBuffer is the ENOBUFS error", () => {
    for (const stream of ["stdout", "stderr"]) {
      let thrown: unknown;
      try {
        childAnswer(process.execPath, ["-e", `process.${stream}.write("x".repeat(2000))`], { maxBuffer: 100 });
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(Error);
      expect((thrown as NodeJS.ErrnoException).code).toBe("ENOBUFS");
      expect((thrown as Error).message).toContain("maxBuffer");
    }
  });

  test("a call without maxBuffer has no limit, and a caller's maxBuffer still applies", async () => {
    const module = (await import("../src/adapters/child-answer")) as unknown as Record<string, unknown>;
    const exceeds = module.exceedsMaxBuffer as ((size: number, maxBuffer: number | undefined) => boolean) | undefined;
    expect(typeof exceeds).toBe("function");
    const oneGiB = 1024 * 1024 * 1024;
    expect(exceeds?.(oneGiB + 1, undefined)).toBe(false);
    expect(exceeds?.(oneGiB + 1, oneGiB)).toBe(true);
    expect(exceeds?.(oneGiB, oneGiB)).toBe(false);
    expect(childAnswer(process.execPath, ["-e", 'process.stdout.write("ok")']).stdout.toString()).toBe("ok");
  });

  test("a missing program throws ENOENT and leaves no temp file", () => {
    const dir = mkdtempSync(join(BASE, "a-missing-"));
    try {
      let thrown: unknown;
      withTmpDir(dir, () => {
        try {
          childAnswer("no-such-program-octx965", []);
        } catch (error) {
          thrown = error;
        }
      });
      expect((thrown as NodeJS.ErrnoException).code).toBe("ENOENT");
      expect(leftoverFiles(dir)).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("no opum-context- file is left after success, a non-zero exit or an error", () => {
    const dir = mkdtempSync(join(BASE, "a-leftovers-"));
    try {
      withTmpDir(dir, () => {
        expect(childAnswer(process.execPath, ["-e", 'process.stdout.write("ok")']).stdout.toString()).toBe("ok");
        expect(leftoverFiles(dir)).toEqual([]);

        expect(childAnswer(process.execPath, ["-e", "process.exit(3)"]).exitCode).toBe(3);
        expect(leftoverFiles(dir)).toEqual([]);

        expect(() => childAnswer("no-such-program-octx965", [])).toThrow();
        expect(leftoverFiles(dir)).toEqual([]);
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test.skipIf(process.platform === "win32")("while the child runs no opum-context- file is visible", () => {
    const dir = mkdtempSync(join(BASE, "a-visible-"));
    try {
      const script =
        'const fs=require("node:fs"),os=require("node:os");process.stdout.write(JSON.stringify(fs.readdirSync(os.tmpdir()).filter((n)=>n.startsWith("opum-context-"))));';
      // The control proves the child listed `dir`: a child does not see a TMPDIR set in this process
      // after its start, so it gets the folder through `env`.
      writeFileSync(join(dir, "opum-context-control"), "");
      const out = withTmpDir(dir, () =>
        childAnswer(process.execPath, ["-e", script], { env: { ...process.env, ...tempEnv(dir) } }),
      );
      expect(JSON.parse(out.stdout.toString())).toEqual(["opum-context-control"]);
      expect(leftoverFiles(dir)).toEqual(["opum-context-control"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test.skipIf(process.platform === "win32")("a temp file is created with mode 0600", () => {
    const modes: number[] = [];
    const out = childAnswer(process.execPath, ["-e", "process.stdout.write('ok')"], {
      afterWrite: (fd, size) => {
        modes.push(fstatSync(fd).mode & 0o777);
        writeAfterChild(fd, size);
      },
    });
    expect(out.stdout.toString()).toBe("ok");
    expect(modes).toEqual([0o600]);
  });
});

describe("temp folder trouble", () => {
  test("a failure of the after-write full-disk check is the same denied error", () => {
    const dir = mkdtempSync(join(BASE, "b-full-"));
    try {
      let thrown: unknown;
      withTmpDir(dir, () => {
        try {
          childAnswer(process.execPath, ["-e", "process.stdout.write('ok')"], {
            afterWrite: () => {
              throw Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
            },
          });
        } catch (error) {
          thrown = error;
        }
      });
      expect(thrown).toBeInstanceOf(LoreError);
      const error = thrown as LoreError;
      expect(error.type).toBe("denied");
      expect(exitCodeFor(error)).toBe(4);
      expect(error.message).toContain(dir);
      expect(error.message).toContain("no space left on device");
      expect(leftoverFiles(dir)).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a read ending before the measured size is the same denied error, naming how far it got", () => {
    const dir = mkdtempSync(join(BASE, "b-short-read-"));
    try {
      let thrown: unknown;
      withTmpDir(dir, () => {
        try {
          childAnswer(process.execPath, ["-e", "process.stdout.write('abcdef')"], {
            read: (fd, buffer, offset, length, position) => {
              if (offset > 0) return 0;
              return readSync(fd, buffer, offset, Math.min(1, length), position);
            },
          });
        } catch (error) {
          thrown = error;
        }
      });
      expect(thrown).toBeInstanceOf(LoreError);
      const error = thrown as LoreError;
      expect(error.type).toBe("denied");
      expect(exitCodeFor(error)).toBe(4);
      expect(error.message).toContain(dir);
      expect(error.message).toContain("the file ended at 1 of 6 bytes");
      expect(leftoverFiles(dir)).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a missing temp folder is a denied error naming it, for check and migrate, and migrate changes nothing", async () => {
    const caseRoot = join(BASE, "b-missing-tmp");
    const missing = join(caseRoot, "no-such-tmp");
    const checkRoot = join(caseRoot, "check");
    makeCheckRepo(checkRoot);
    const check = await runCli(checkRoot, ["check", "--json"], tempEnv(missing));
    expect(check.code).toBe(4);
    const checkError = errorEnvelope(check.stderr);
    expect(checkError.error_type).toBe("denied");
    expect(checkError.message).toContain(missing);
    expect(checkError.message).toMatch(/ENOENT/);

    const migrateRoot = join(caseRoot, "migrate");
    makeMigrateRepo(migrateRoot);
    const beforeFiles = snapshot(migrateRoot);
    const beforeIndex = indexSignature(migrateRoot);
    const migrate = await runCli(migrateRoot, ["migrate", "--json"], tempEnv(missing));
    expect(migrate.code).toBe(4);
    const migrateError = errorEnvelope(migrate.stderr);
    expect(migrateError.error_type).toBe("denied");
    expect(migrateError.message).toContain(missing);
    expect(migrateError.message).toMatch(/ENOENT/);
    expect(snapshot(migrateRoot)).toEqual(beforeFiles);
    expect(indexSignature(migrateRoot)).toBe(beforeIndex);
  });

  test.skipIf(process.platform === "win32" || IS_ROOT)(
    "a read-only temp folder is a denied error naming it, for check and migrate, and migrate changes nothing",
    async () => {
      const caseRoot = join(BASE, "b-readonly-tmp");
      const readonly = join(caseRoot, "readonly");
      mkdirSync(readonly, { recursive: true });
      chmodSync(readonly, 0o500);
      try {
        const checkRoot = join(caseRoot, "check");
        makeCheckRepo(checkRoot);
        const check = await runCli(checkRoot, ["check", "--json"], tempEnv(readonly));
        expect(check.code).toBe(4);
        const checkError = errorEnvelope(check.stderr);
        expect(checkError.error_type).toBe("denied");
        expect(checkError.message).toContain(readonly);
        expect(checkError.message).toMatch(/EACCES|EPERM|EROFS/);

        const migrateRoot = join(caseRoot, "migrate");
        makeMigrateRepo(migrateRoot);
        const beforeFiles = snapshot(migrateRoot);
        const beforeIndex = indexSignature(migrateRoot);
        const migrate = await runCli(migrateRoot, ["migrate", "--json"], tempEnv(readonly));
        expect(migrate.code).toBe(4);
        const migrateError = errorEnvelope(migrate.stderr);
        expect(migrateError.error_type).toBe("denied");
        expect(migrateError.message).toContain(readonly);
        expect(migrateError.message).toMatch(/EACCES|EPERM|EROFS/);
        expect(snapshot(migrateRoot)).toEqual(beforeFiles);
        expect(indexSignature(migrateRoot)).toBe(beforeIndex);
      } finally {
        chmodSync(readonly, 0o700);
      }
    },
  );
});

// The git wrappers are shell scripts, so none of these can run on Windows. They take away a
// folder's write permission, so none of them can run as root either.
describe.skipIf(process.platform === "win32" || IS_ROOT)("temp folder trouble after the move", () => {
  function makeMigrateRepoWithIgnored(root: string): void {
    makeMigrateRepo(root);
    write(root, ".gitignore", "node_modules/\n.lore/ignored.txt\n");
    write(root, ".lore/ignored.txt", "ignored\n");
    commitAll(root, "ignore");
  }

  async function runWithWrapper(
    slug: string,
    wrapperBody: string,
    build: (root: string) => void = makeMigrateRepo,
  ): Promise<{ root: string; baseline: string; tmp: string; code: number; stdout: string; stderr: string }> {
    const caseRoot = join(BASE, slug);
    const template = join(caseRoot, "template");
    build(template);
    const baseline = join(caseRoot, "baseline");
    const root = join(caseRoot, "run");
    cpSync(template, baseline, { recursive: true });
    cpSync(template, root, { recursive: true });
    const bin = join(caseRoot, "bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, "git"), `#!/bin/sh\n${wrapperBody}\n`);
    chmodSync(join(bin, "git"), 0o755);
    const tmp = join(caseRoot, "tmp");
    mkdirSync(tmp, { recursive: true });
    const clean = await runCli(baseline, ["migrate", "--json"]);
    expect(clean.code).toBe(0);
    try {
      const proc = Bun.spawn([process.execPath, CLI, "migrate", "--json"], {
        cwd: root,
        env: envFor({
          PATH: `${bin}:${process.env.PATH ?? ""}`,
          OCTX965_TMP_BREAK: tmp,
          OCTX965_WRAPPER_STATE: join(caseRoot, "wrapper-state"),
          ...tempEnv(tmp),
        }),
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      });
      const [stdout, stderr, code] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      return { root, baseline, tmp, code, stdout, stderr };
    } finally {
      chmodSync(tmp, 0o700);
    }
  }

  const realGit = shQuote(REAL_GIT);

  test("temp folder unusable just before the move still says the workspace was moved", async () => {
    // OCTX-970: the ignored-file questions are asked in the one-record-per-path form
    // (`check-ignore -v -n -z --stdin`), and the SECOND such call is the last git question before
    // the move — break the temp folder there, as the old `check-ignore --stdin` wrapper did.
    const wrapper = `case "$*" in
  *"check-ignore -v -n -z --stdin"*)
    printf 'x\\n' >> "$OCTX965_WRAPPER_STATE"
    n=$(wc -l < "$OCTX965_WRAPPER_STATE" | tr -d ' ')
    if [ "$n" = "2" ]; then
      ${realGit} "$@"
      status=$?
      /bin/chmod 500 "$OCTX965_TMP_BREAK"
      exit $status
    fi
    ;;
esac
exec ${realGit} "$@"`;
    const result = await runWithWrapper("d-before-index-touch", wrapper);
    expect(result.code).toBe(6);
    const error = errorEnvelope(result.stderr);
    expect(error.error_type).toBe("drift");
    expect(error.message).toContain("Moved .lore/ to .opum/context/");
    expect(error.message).toContain(result.tmp);
    expect(error.message).toContain("cannot write a temporary file");
    expect(error.message).toMatch(/EACCES|EPERM|EROFS/);
    const files = snapshot(result.root);
    expect(files).toEqual(snapshot(result.baseline));
    expect(Object.keys(files).some((path) => path.startsWith(".lore/"))).toBe(false);
    expect(files[".opum/context/config.toml"]).toBeDefined();
    expect(files[".opum/context/schemas/reference.schema.json"]).toBeDefined();
  });

  test("temp folder unusable when update-index runs still says the workspace was moved", async () => {
    const wrapper = `case "$*" in
  *"update-index -z"*)
    /bin/chmod 500 "$OCTX965_TMP_BREAK"
    exec ${realGit} "$@"
    ;;
esac
exec ${realGit} "$@"`;
    const result = await runWithWrapper("d-staging-step", wrapper);
    expect(result.code).toBe(6);
    const error = errorEnvelope(result.stderr);
    expect(error.error_type).toBe("drift");
    expect(error.message).toContain("Moved .lore/ to .opum/context/");
    expect(error.message).toContain(result.tmp);
    expect(error.message).toContain("cannot write a temporary file");
    expect(error.message).toMatch(/EACCES|EPERM|EROFS/);
    const files = snapshot(result.root);
    expect(files).toEqual(snapshot(result.baseline));
    expect(Object.keys(files).some((path) => path.startsWith(".lore/"))).toBe(false);
    expect(files[".opum/context/config.toml"]).toBeDefined();
    expect(files[".opum/context/schemas/reference.schema.json"]).toBeDefined();
  });

  test("temp folder unusable while ignoredAmong prepares the report still reports the move", async () => {
    const wrapper = `case "$*" in
  *"update-index -z"*)
    ${realGit} "$@"
    status=$?
    : > "$OCTX965_WRAPPER_STATE"
    exit $status
    ;;
esac
if [ -e "$OCTX965_WRAPPER_STATE" ]; then
  case "$*" in
    *"ls-files -s"*docs*)
      ${realGit} "$@"
      status=$?
      /bin/chmod 500 "$OCTX965_TMP_BREAK"
      exit $status
      ;;
  esac
fi
exec ${realGit} "$@"`;
    const result = await runWithWrapper("d-ignored-among", wrapper, makeMigrateRepoWithIgnored);
    expect(result.code).toBe(0);
    const report = JSON.parse(result.stdout).data as { outcome: string; message: string };
    expect(report.outcome).toBe("migrated");
    expect(report.message).toContain("Moved .lore/ to .opum/context/");
    expect(report.message).toContain("Could not check whether git still ignores what it ignored under .lore/");
    expect(report.message).toContain(`cannot write a temporary file in ${result.tmp}`);
    expect(result.stderr).toBe("");
    expect(snapshot(result.root)).toEqual(snapshot(result.baseline));
  });
});

/** Run `work` with every child answer's file read failing with EIO. */
function withBrokenRead(work: () => void): void {
  const real = childAnswerModule.childAnswer;
  const spy = spyOn(childAnswerModule, "childAnswer").mockImplementation((command, args, options) =>
    real(command, args, {
      ...options,
      read: () => {
        throw Object.assign(new Error("EIO: i/o error, read"), { code: "EIO" });
      },
    }),
  );
  try {
    work();
  } finally {
    spy.mockRestore();
  }
}

function caught(work: () => unknown): unknown {
  try {
    return { returned: work() };
  } catch (error) {
    return error;
  }
}

function makeIgnoredLinkRepo(root: string): void {
  write(root, ".opum/context/config.toml", 'root = "docs"\n');
  write(root, "docs/index.md", "# Docs\n");
  write(root, "docs/.gitignore", "secret.md\n");
  write(root, "docs/reference/page.md", REF("Page", "See [secret](secret.md)."));
  write(root, "docs/reference/secret.md", REF("Secret", "Ignored."));
  initRepo(root);
  commitAll(root);
}

describe("an error of our own temp files reaches the user", () => {
  test("a read failing with EIO is this error for ignored, tracked, preflight and check, never an answer", () => {
    const root = join(BASE, "e-eio");
    makeIgnoredLinkRepo(root);
    const run = (): unknown =>
      runCheck({
        root,
        output: { mode: "json", color: false },
        args: [],
        stdout: capture(),
        stderr: capture(),
      });
    // Control: with a working read every one of them answers.
    expect(gitIgnoredEntries(join(root, "docs"))?.ignoresFile("reference/secret.md")).toBe(true);
    expect(gitTrackedState(root, "docs/index.md")).toBe("tracked");
    expect(realGitPreflight(root).isRepository()).toBe(true);
    expect(run()).toBe(6);

    withBrokenRead(() => {
      for (const work of [
        () => gitIgnoredEntries(join(root, "docs")),
        () => gitTrackedState(root, "docs/index.md"),
        () => realGitPreflight(root).isRepository(),
        () => realGitPreflight(root).initialize(),
        run,
      ]) {
        const error = caught(work);
        expect(error).toBeInstanceOf(TempFolderError);
        expect((error as Error).message).toContain("EIO");
        expect(exitCodeFor(error as LoreError)).toBe(4);
      }
    });
  });

  test.skipIf(process.platform === "win32")("the full-disk write runs after the child when none is injected", () => {
    const dir = mkdtempSync(join(BASE, "e-after-write-"));
    const script = join(dir, "child.ts");
    writeFileSync(
      script,
      `import { childAnswer, TempFolderError } from ${JSON.stringify(join(import.meta.dir, "..", "src", "adapters", "child-answer.ts"))};
try {
  process.stdout.write("answered " + childAnswer("/bin/sh", ["-c", "printf ok"]).stdout.toString());
} catch (error) {
  process.stdout.write(error instanceof TempFolderError ? "temp-folder-error" : "other " + String(error));
}
`,
    );
    // One block of file size: the two bytes fit, the 8192-byte write after the child does not.
    const proc = spawnSync("sh", ["-c", 'trap "" XFSZ; ulimit -f 1; exec "$0" "$1"', process.execPath, script], {
      env: envFor(tempEnv(dir)),
      encoding: "utf8",
    });
    expect(proc.stdout).toBe("temp-folder-error");
  });

  const MEMBERS = ["alpha", "beta"] as const;

  function makeWorkspace(slug: string): string {
    const root = join(BASE, slug);
    for (const member of MEMBERS) makeCheckRepo(join(root, "members", member));
    write(
      root,
      "workspace.json",
      JSON.stringify({
        schemaVersion: "lore-workspace-manifest/1",
        workspaceId: "octx965",
        members: MEMBERS.map((memberId) => ({
          memberId,
          locator: `members/${memberId}`,
          displayName: memberId,
          expectedRef: null,
        })),
        links: [],
      }),
    );
    write(
      root,
      ".opum/context/agents/dev.toml",
      'schema_version = 1\nname = "dev"\ndescription = "Development context."\nkind = "specialist"\nmax_tokens = 1200\npinned = []\nsources = ["reference/page"]\n',
    );
    makeCheckRepo(root);
    return root;
  }

  test("query and agent context over a workspace exit 4 and name a temp folder that does not exist", async () => {
    const root = makeWorkspace("e-workspace");
    const missing = join(BASE, "e-workspace-no-such-tmp");
    for (const args of [
      ["query", "Body", "--workspace", "workspace.json", "--json"],
      ["agent", "context", "dev", "--task", "Body", "--workspace", "workspace.json", "--json"],
    ]) {
      const clean = await runCli(root, args);
      expect(clean.code).toBe(0);
      const broken = await runCli(root, args, tempEnv(missing));
      expect(broken.code).toBe(4);
      expect(errorEnvelope(broken.stderr).message).toContain(`cannot write a temporary file in ${missing}`);
    }
  });

  test("one member's temp folder error ends agent context, and no member is skipped for it", async () => {
    const root = makeWorkspace("e-member");
    const run = async (failure: Error): Promise<number> =>
      runAgent({
        root,
        output: { mode: "json", color: false },
        args: ["context", "dev", "--task", "Body", "--workspace", "workspace.json"],
        stdout: capture(),
        stderr: capture(),
        loadWorkspaceProjection: (options) =>
          loadWorkspaceProjection({
            ...options,
            resolveGitRef: (memberRoot) => {
              if (basename(memberRoot) === "beta") throw failure;
              return "refs/heads/main";
            },
          }),
      });
    // Control: any other failure of one member alone is tolerated.
    expect(await run(new Error("broken member"))).toBe(0);
    const failure = new TempFolderError("/no/such/tmp", new Error("ENOENT"));
    await expect(run(failure)).rejects.toBe(failure);
  });

  test("indexed query and graph answer completely without git and name the temp folder in the warning", async () => {
    const template = join(BASE, "e-indexed", "template");
    makeCheckRepo(template);
    const missing = join(BASE, "e-indexed", "no-such-tmp");
    for (const args of [["query", "Body", "--json"], ["graph", "--json"], ["query", "Body"], ["graph"]]) {
      const cleanRoot = join(BASE, "e-indexed", `clean-${args.join("_")}`);
      const brokenRoot = join(BASE, "e-indexed", `broken-${args.join("_")}`);
      cpSync(template, cleanRoot, { recursive: true });
      cpSync(template, brokenRoot, { recursive: true });
      const clean = await runCli(cleanRoot, args);
      const broken = await runCli(brokenRoot, args, tempEnv(missing));
      expect(clean.code).toBe(0);
      expect(broken.code).toBe(0);
      expect(clean.stderr).not.toContain(missing);
      expect(stripRetrievalBackend(broken.stdout)).toBe(stripRetrievalBackend(clean.stdout));
      // On Windows retrieval answers from memory before any git call, so no temp folder is used.
      if (process.platform === "win32") expect(broken.stderr).toBe(clean.stderr);
      else expect(broken.stderr).toContain(`cannot write a temporary file in ${missing}`);
    }
  });
});

describe("TMPDIR inside the repository", () => {
  test("check and migrate give the same output, files and index as with a normal temp folder", async () => {
    const cases = [
      { name: "check", make: makeCheckRepo, args: ["check", "--json"] as const },
      { name: "migrate", make: makeMigrateRepo, args: ["migrate", "--json"] as const },
    ];
    for (const entry of cases) {
      const root = join(BASE, `c-${entry.name}`);
      const template = join(root, "template");
      entry.make(template);
      const baseline = join(root, "baseline");
      const inside = join(root, "inside");
      cpSync(template, baseline, { recursive: true });
      cpSync(template, inside, { recursive: true });

      const clean = await runCli(baseline, entry.args);
      const inner = await runCli(inside, entry.args, tempEnv(inside));
      expect(inner.code).toBe(clean.code);
      expect(inner.stdout).toBe(clean.stdout);
      expect(inner.stderr).toBe(clean.stderr);
      expect(snapshot(inside)).toEqual(snapshot(baseline));
      expect(indexSignature(inside, envFor(tempEnv(inside)))).toBe(indexSignature(baseline));
      const leftovers = Object.keys(snapshot(inside)).filter((path) => basename(path).startsWith("opum-context-"));
      expect(leftovers).toEqual([]);
    }
  });
});

describe("sweep: one git call's stdout dropped at every position", () => {
  const bin = join(BASE, "sweep", "bin");
  mkdirSync(bin, { recursive: true });

  writeFileSync(
    join(bin, "git"),
    `#!/bin/sh
printf 'x\\n' >> "$OCTX965_GIT_COUNT"
for a in "$@"; do printf '%s\\037' "$a"; done >> "$OCTX965_GIT_COUNT.args"
printf '\\036' >> "$OCTX965_GIT_COUNT.args"
n=0
while IFS= read -r _line; do n=$((n + 1)); done < "$OCTX965_GIT_COUNT"
if [ -n "$OCTX965_DROP_CALL" ] && [ "$n" = "$OCTX965_DROP_CALL" ]; then
  exec ${shQuote(REAL_GIT)} "$@" >/dev/null
fi
exec ${shQuote(REAL_GIT)} "$@"
`,
  );
  chmodSync(join(bin, "git"), 0o755);

  writeFileSync(
    join(bin, "opum-tasks"),
    `#!/bin/sh
case "$*" in
  "--version") printf '%s\\n' ${shQuote(VERSION)}; exit 0;;
  "manifest --json") printf '%s\\n' ${shQuote(MANIFEST)}; exit 0;;
  "task status-flow --json") printf '%s\\n' ${shQuote(STATUS_FLOW)}; exit 0;;
  "task list"*) printf '%s\\n' ${shQuote(TASK_LIST)}; exit 0;;
  "task view"*) if [ -n "$OCTX965_TASK_DETAIL" ]; then printf '%s\\n' "$OCTX965_TASK_DETAIL"; else printf '%s\\n' ${shQuote(TASK_VIEW)}; fi; exit 0;;
  "task edit"*) printf '%s\\n' ${shQuote(UPDATED)}; exit 0;;
esac
exit 2
`,
  );
  chmodSync(join(bin, "opum-tasks"), 0o755);

  function withoutTaskCache(files: Record<string, string>): Record<string, string> {
    return Object.fromEntries(Object.entries(files).filter(([path]) => !path.startsWith(".opum/context/cache/")));
  }

  /**
   * The git questions whose empty answer is judged a drift error (OCTX-970): a lost answer to any
   * of these must stop the command with exit 6 and change no file, never match the clean run. The
   * drop wrapper's stdout is empty and its exit code preserved (0), so each is the "ended well but
   * gave no answer" case. Keyed by command prefix, since the same question is asked once for the
   * entry hash and once for the rehash. The diff question is not listed: every scenario's tracked
   * tree is clean when it is asked, so a dropped diff (exit 0, empty) IS the real answer "no
   * differences" and matches the clean run byte for byte; the changed-tree case where exit 1 makes
   * a lost output a drift error is covered by the injected answers in octx970-git-answer.test.ts.
   */
  const JUDGED_LOCK_CALLS: readonly string[] = [
    "rev-parse --git-common-dir",
    "rev-parse --show-toplevel",
    "rev-parse HEAD",
    "show -s --format=%cI HEAD",
    "status --porcelain=v2 --branch --untracked-files=all --no-renames -z",
    // OCTX-970 (discover.ts): the ignored-files question is a status list whose branch header is
    // always part of the answer, and the bundle-prefix question always answers a newline. The
    // ignored question carries the part-2 flags (measured: the `!! ` records stay the same).
    "status --porcelain=v1 -z --branch --untracked-files=all --ignored=matching --ignore-submodules=all --no-renames --no-ahead-behind",
    "rev-parse --show-prefix",
    // OCTX-970 part 2: the index-path question names the index the diff's forced refresh is
    // pointed away from.
    "rev-parse --git-path index",
    // OCTX-1008: the object format decides how the lock hashes the worktree's bytes.
    "rev-parse --show-object-format",
  ];

  interface SweepScenario {
    readonly slug: string;
    readonly args: readonly string[];
    readonly expectedCleanCode: number;
    readonly extraEnv?: Record<string, string>;
    readonly build: (root: string) => void;
    /**
     * The calls whose lost answer does not simply match the clean run, with the outcome asserted
     * today. A key is the git command ({@link gitCommands}), never a position: the series of calls
     * differs per system.
     */
    readonly known?: Readonly<
      Record<string, (result: SweepResult, clean: SweepResult, template: SweepTemplate) => void>
    >;
  }

  /** The outcome for a boolean setting whose answer is lost: migrate refuses before the move. */
  const refusedSetting = (key: string) => (result: SweepResult, _clean: SweepResult, template: SweepTemplate) => {
    expect(result.code).toBe(6);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain(`\`git config --bool ${key}\` ended well but gave no answer`);
    expect(result.files).toEqual(template.files);
    expect(result.index).toBe(template.index);
  };

  /** The outcome for a lost list of flagged entries: a hidden flag cannot be ruled out. */
  const refusedFlags = (result: SweepResult, _clean: SweepResult, template: SweepTemplate) => {
    expect(result.code).toBe(6);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("`git ls-files -v` gave no answer");
    expect(result.files).toEqual(template.files);
    expect(result.index).toBe(template.index);
  };

  /** One `-c` value that switches a filter driver off; see `filterOffArgs`. */
  const FILTER_OFF = /^filter\.[\s\S]*\.(?:clean|smudge|process|required)=(?:false)?$/;

  /**
   * One name per recorded git call: its arguments without the `-C <folder>` pair and the fixed
   * settings, without the paths after `--` and with commit ids replaced, then `#n` for the n-th
   * such call of the run.
   */
  function gitCommands(recorded: string): string[] {
    const seen = new Map<string, number>();
    return recorded
      .split("\x1e")
      .slice(0, -1)
      .map((record) => {
        let args = record.split("\x1f").slice(0, -1);
        // The folder, the fixed settings of a question (OCTX-1008) and the switched-off filter
        // drivers, whose names differ per machine, are no part of the name.
        const setting = (value = "") => FIXED_QUESTION_CONFIG.includes(value) || FILTER_OFF.test(value);
        while (args[0] === "-C" || (args[0] === "-c" && setting(args[1]))) args = args.slice(2);
        const paths = args.indexOf("--");
        if (paths >= 0) args = args.slice(0, paths);
        const command = args
          .join(" ")
          .replace(/--pretty=format:[\s\S]*?(?= [0-9a-f]{40}|$)/, "--pretty=<format>")
          .replace(/[0-9a-f]{40}/g, "<sha>");
        const nth = (seen.get(command) ?? 0) + 1;
        seen.set(command, nth);
        return `${command} #${nth}`;
      });
  }

  interface SweepResult {
    readonly code: number;
    readonly stdout: string;
    readonly stderr: string;
    readonly files: Record<string, string>;
    readonly index: string;
    readonly calls: number;
    readonly commands: readonly string[];
  }

  interface SweepTemplate {
    readonly files: Record<string, string>;
    readonly index: string;
  }

  const scenarios: readonly SweepScenario[] = [
    {
      slug: "check-clean-migrated",
      args: ["check", "--json"],
      expectedCleanCode: 0,
      build: makeCheckRepo,
    },
    {
      slug: "check-const-differs",
      args: ["check", "--json"],
      expectedCleanCode: 6,
      build(root) {
        write(root, "docs/index.md", "# Docs\n");
        write(root, "docs/constants/project.md", CONSTANTS);
        write(root, "config/app.json", '{ "server": { "port": 8081 } }\n');
        initRepo(root);
        commitAll(root);
      },
    },
    {
      slug: "check-const-untracked",
      args: ["check", "--json"],
      expectedCleanCode: 6,
      build(root) {
        write(root, "docs/index.md", "# Docs\n");
        write(root, "docs/constants/project.md", CONSTANTS);
        initRepo(root);
        gitRun(root, ["add", "docs"]);
        gitRun(root, ["-c", "user.email=t@example.test", "-c", "user.name=T", "commit", "-qm", "c"]);
        write(root, "config/app.json", '{ "server": { "port": 8080 } }\n');
      },
    },
    {
      slug: "check-stale-strict",
      args: ["check", "--strict", "--json"],
      expectedCleanCode: 6,
      build(root) {
        write(
          root,
          "docs/index.md",
          '---\ntype: Reference\nokf_version: "0.2"\nsummary: The docs index.\n---\n# Docs\n',
        );
        write(
          root,
          "docs/reference/lifecycle.md",
          "---\ntype: Reference\nstatus: stable\nsummary: A lifecycle reference.\nstale_after: 2020-01-01\n---\n\n# Lifecycle\n",
        );
        initRepo(root);
        commitAll(root);
      },
      known: {
        // OCTX-970: the empty answer is judged at `git rev-parse HEAD` itself, before the lost sha
        // could flow into `git show` (which is what failed under OCTX-965).
        "rev-parse HEAD #3": (result, clean) => {
          expect(result.code).toBe(6);
          expect(result.stdout).toBe("");
          expect(result.stderr).toContain(
            "`git rev-parse HEAD` ended well but gave no answer: could not resolve the repository's history",
          );
          expect(result.files).toEqual(clean.files);
          expect(result.index).toBe(clean.index);
        },
        // OCTX-970: the empty answer is judged before the malformed-date parse could see it.
        "show -s --format=%cI <sha> #1": (result, clean) => {
          expect(result.code).toBe(6);
          expect(result.stdout).toBe("");
          expect(result.stderr).toContain(
            "`git show -s --format=%cI <HEAD>` ended well but gave no answer: could not resolve HEAD's commit date",
          );
          expect(result.files).toEqual(clean.files);
          expect(result.index).toBe(clean.index);
        },
      },
    },
    {
      slug: "check-ignored-link",
      args: ["check", "--json"],
      expectedCleanCode: 6,
      build(root) {
        write(root, "docs/index.md", "# Docs\n");
        write(root, "docs/.gitignore", "secret.md\n");
        write(root, "docs/reference/page.md", REF("Page", "See [secret](secret.md)."));
        write(root, "docs/reference/secret.md", REF("Secret", "Ignored."));
        initRepo(root);
        gitRun(root, ["add", "-A"]);
        gitRun(root, ["-c", "user.email=t@example.test", "-c", "user.name=T", "commit", "-qm", "c"]);
      },
      // OCTX-970: the ignored-files question is the judged status list above, so a dropped answer
      // is a drift error with the TEMPLATE's files and index — the old fault (a dropped
      // `ls-files --others --ignored` answer walked secret.md and ended 0) is closed.
    },
    {
      slug: "migrate",
      args: ["migrate", "--json"],
      expectedCleanCode: 0,
      build: makeMigrateRepo,
      known: {
        // OCTX-970 part 2: migrate's `repositoryPrefix` question IS judged — its real answer is a
        // newline, so the dropped (zero-byte) answer is a lost one, refused with exit 6 before
        // anything is written.
        "rev-parse --show-prefix #1": (result, _clean, template) => {
          expect(result.code).toBe(6);
          expect(result.stdout).toBe("");
          expect(result.stderr).toContain("`git rev-parse --show-prefix` ended well but gave no answer");
          expect(result.stderr).toContain("Nothing was written.");
          expect(result.files).toEqual(template.files);
          expect(result.index).toBe(template.index);
        },
        // OCTX-1013: migrate asks which content filters apply to the paths it will move, and a lost
        // answer is refused before anything is written.
        "check-attr -z --stdin filter #1": (result, _clean, template) => {
          expect(result.code).toBe(6);
          expect(result.stdout).toBe("");
          expect(result.stderr).toContain("`git check-attr -z --stdin filter` ended well but gave no answer");
          expect(result.stderr).toContain("Nothing was written.");
          expect(result.files).toEqual(template.files);
          expect(result.index).toBe(template.index);
        },
        // OCTX-970 part 2: the clean-tree status question is asked with `--branch --no-ahead-behind`,
        // whose header is always part of the answer — a dropped (empty) answer is a lost one.
        "status --porcelain=v1 -z --branch --no-ahead-behind --untracked-files=all #1": (result, _clean, template) => {
          expect(result.code).toBe(6);
          expect(result.stdout).toBe("");
          expect(result.stderr).toContain("`git status --porcelain=v1 --branch` ended well but gave no answer");
          expect(result.stderr).toContain("Nothing was written.");
          expect(result.files).toEqual(template.files);
          expect(result.index).toBe(template.index);
        },
        // OCTX-970: the ignored-file questions are asked in the one-record-per-path form; the drop
        // keeps the REAL exit code (1: nothing ignored in this fixture) while erasing every record,
        // so the count proof refuses before the first move.
        "check-ignore -v -n -z --stdin #1": (result, _clean, template) => {
          expect(result.code).toBe(6);
          expect(result.stdout).toBe("");
          expect(result.stderr).toContain("answered for 0 of");
          expect(result.files).toEqual(template.files);
          expect(result.index).toBe(template.index);
        },
        "check-ignore -v -n -z --stdin #2": (result, _clean, template) => {
          expect(result.code).toBe(6);
          expect(result.stdout).toBe("");
          expect(result.stderr).toContain("answered for 0 of");
          expect(result.files).toEqual(template.files);
          expect(result.index).toBe(template.index);
        },
        "rev-parse --is-inside-work-tree #1": (result, _clean, template) => {
          expect(result.code).toBe(6);
          expect(result.stdout).toBe("");
          expect(errorEnvelope(result.stderr).message).toContain('git answered ""');
          expect(result.files).toEqual(template.files);
          expect(result.index).toBe(template.index);
        },
        // OCTX-970: an empty list of tracked files is confirmed against HEAD and a second listing
        // of the index, so the lost answer is refused before the move (it used to move the folder
        // and report that git does not track it).
        // OCTX-970: a set boolean always prints, so its lost answer is not "false". Git sets both
        // only on macOS; where one is unset (exit 1) a dropped answer changes nothing.
        ...(process.platform === "darwin"
          ? {
              "config --bool core.precomposeunicode #1": refusedSetting("core.precomposeunicode"),
              "config --bool core.ignorecase #1": refusedSetting("core.ignorecase"),
            }
          : {}),
        "ls-files -v -z #1": refusedFlags,
        "ls-files -v -z #2": refusedFlags,
        "ls-files -s -z #1": (result, _clean, template) => {
          expect(result.code).toBe(6);
          expect(result.stdout).toBe("");
          expect(result.stderr).toContain("`git ls-files -s` gave no answer");
          expect(result.stderr).toContain("Nothing was written.");
          expect(result.files).toEqual(template.files);
          expect(result.index).toBe(template.index);
        },
        "ls-files -z #1": (result, _clean, template) => {
          expect(result.code).toBe(5);
          expect(result.stdout).toBe("");
          expect(result.stderr).toContain("The tree has uncommitted changes under the paths migrate would touch");
          expect(result.files).toEqual(template.files);
          expect(result.index).toBe(template.index);
        },
        "ls-files -z #2": (result, clean) => {
          expect(result.code).toBe(6);
          expect(result.stdout).toBe("");
          expect(result.stderr).toContain("staging them failed");
          expect(result.stderr).toContain("does not hold the move");
          expect(result.files).toEqual(clean.files);
          expect(result.index).toBe(clean.index);
        },
        "ls-files -s -z #3": (result, clean) => {
          expect(result.code).toBe(6);
          expect(result.stdout).toBe("");
          expect(result.stderr).toContain("staging them failed");
          expect(result.stderr).toContain("does not hold what migrate wrote to docs/a.md");
          expect(result.files).toEqual(clean.files);
          expect(result.index).toBe(clean.index);
        },
      },
    },
    {
      slug: "sync-task",
      args: ["sync", "--json"],
      expectedCleanCode: 0,
      build(root) {
        taskBase(root);
        write(root, "docs/stories/work.md", ARC);
        initRepo(root);
        commitAll(root);
      },
      known: {
        // OCTX-970: the empty answer is judged at `git rev-parse HEAD` itself, before the lost sha
        // could flow into `git log` (which is what failed under OCTX-965).
        "rev-parse HEAD #3": (result, clean, template) => {
          expect(result.code).toBe(6);
          expect(result.stdout).toBe("");
          expect(result.stderr).toContain(
            "`git rev-parse HEAD` ended well but gave no answer: could not resolve the repository's history",
          );
          expect(withoutTaskCache(result.files)).toEqual(template.files);
          expect(result.files[".opum/context/cache/quest/task-list.json"]).toBe(
            clean.files[".opum/context/cache/quest/task-list.json"],
          );
          expect(result.index).toBe(template.index);
        },
        "-c core.quotePath=false log --name-only --relative --pretty=<format> <sha> #1": (result, clean, template) => {
          expect(result.code).toBe(6);
          expect(result.stdout).toBe("");
          expect(result.stderr).toContain("`git log` parsing produced 0 commit(s)");
          expect(withoutTaskCache(result.files)).toEqual(template.files);
          expect(result.files[".opum/context/cache/quest/task-list.json"]).toBe(
            clean.files[".opum/context/cache/quest/task-list.json"],
          );
          expect(result.index).toBe(template.index);
        },
        "rev-list --count <sha> #1": (result, clean, template) => {
          expect(result.code).toBe(6);
          expect(result.stdout).toBe("");
          // OCTX-970: the empty answer is judged at the count itself, no longer a parsed NaN.
          expect(result.stderr).toContain(
            "`git rev-list --count` ended well but gave no answer: could not build log.md",
          );
          expect(withoutTaskCache(result.files)).toEqual(template.files);
          expect(result.files[".opum/context/cache/quest/task-list.json"]).toBe(
            clean.files[".opum/context/cache/quest/task-list.json"],
          );
          expect(result.index).toBe(template.index);
        },
      },
    },
    {
      slug: "link-task",
      args: ["link", "stories/work", "T-1", "--json"],
      expectedCleanCode: 0,
      build(root) {
        taskBase(root);
        write(root, "docs/stories/work.md", ARC_NO_TASKS);
        initRepo(root);
        commitAll(root);
      },
    },
    {
      slug: "unlink-task",
      args: ["unlink", "stories/work", "T-1", "--json"],
      expectedCleanCode: 0,
      extraEnv: {
        OCTX965_TASK_DETAIL: JSON.stringify({
          schemaVersion: 1,
          kind: "task.view",
          data: {
            id: "T-1",
            aliases: [],
            title: "First task",
            status: "In Progress",
            priority: null,
            ordinal: null,
            assignees: [],
            labels: ["doc:stories/work"],
            milestone: null,
            parentId: null,
            dependencies: [],
            documentation: ["docs/stories/work.md"],
            file: null,
            subtasks: [],
          },
        }),
      },
      build(root) {
        taskBase(root);
        write(root, "docs/stories/work.md", ARC);
        initRepo(root);
        commitAll(root);
      },
    },
    {
      slug: "link-decision",
      args: ["link", "adr/0001-a", "--decision", "DEC-1", "--json"],
      expectedCleanCode: 0,
      build(root) {
        write(root, "docs/index.md", "# Docs\n");
        write(root, "docs/adr/0001-a.md", ADR);
        initRepo(root);
        commitAll(root);
        const config = join(root, ".git/config");
        writeFileSync(
          config,
          `${readFileSync(config, "utf8")}\n[remote "origin"]\n\turl = git@github.com:opum-ai/lore-cli.git\n`,
        );
      },
      known: {
        "remote get-url origin #1": (result, _clean, template) => {
          expect(result.code).toBe(2);
          expect(result.stdout).toBe("");
          expect(result.stderr).toContain("cannot qualify a decision id");
          expect(result.files).toEqual(template.files);
          expect(result.index).toBe(template.index);
        },
      },
    },
  ];

  async function runSweepOne(
    templateDir: string,
    runDir: string,
    countFile: string,
    scenario: SweepScenario,
    drop: number | undefined,
  ): Promise<SweepResult> {
    rmSync(runDir, { recursive: true, force: true });
    rmSync(countFile, { force: true });
    cpSync(templateDir, runDir, { recursive: true });
    writeFileSync(countFile, "");
    writeFileSync(`${countFile}.args`, "");
    const env: Record<string, string | undefined> = {
      ...setupEnv,
      PATH: `${bin}:${process.env.PATH ?? ""}`,
      OCTX965_GIT_COUNT: countFile,
      OCTX965_DROP_CALL: drop === undefined ? "" : String(drop),
      ...scenario.extraEnv,
    };
    const proc = Bun.spawn([process.execPath, CLI, ...scenario.args], {
      cwd: runDir,
      env,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    const calls = readFileSync(countFile, "utf8")
      .split("\n")
      .filter((line) => line.length > 0).length;
    const commands = gitCommands(readFileSync(`${countFile}.args`, "utf8"));
    const result: SweepResult = {
      code,
      stdout,
      stderr,
      files: snapshot(runDir),
      index: indexSignature(runDir),
      calls,
      commands,
    };
    rmSync(runDir, { recursive: true, force: true });
    rmSync(countFile, { force: true });
    rmSync(`${countFile}.args`, { force: true });
    return result;
  }

  test.skipIf(process.platform === "win32")(
    "drops git call N's stdout at every position",
    async () => {
      const sweepRoot = join(BASE, "sweep");
      const templatesRoot = join(sweepRoot, "templates");
      const runsRoot = join(sweepRoot, "runs");
      const countsRoot = join(sweepRoot, "counts");
      mkdirSync(templatesRoot, { recursive: true });
      mkdirSync(runsRoot, { recursive: true });
      mkdirSync(countsRoot, { recursive: true });

      for (const scenario of scenarios) {
        const template = join(templatesRoot, scenario.slug);
        rmSync(template, { recursive: true, force: true });
        scenario.build(template);
        const templateFiles = snapshot(template);
        const templateIndex = indexSignature(template);
        const templateSnapshot: SweepTemplate = { files: templateFiles, index: templateIndex };

        const clean = await runSweepOne(
          template,
          join(runsRoot, `${scenario.slug}-clean`),
          join(countsRoot, `${scenario.slug}-clean`),
          scenario,
          undefined,
        );
        expect(clean.code).toBe(scenario.expectedCleanCode);
        expect(clean.commands).toHaveLength(clean.calls);
        if (scenario.slug === "link-task") {
          // With the Quest stub, link's back-reference write is not git-backed, so it starts no
          // git child at all: there is no position to drop.
          expect(clean.calls).toBe(0);
          expect(JSON.parse(clean.stdout).data.tasks[0].status).toBe("added");
          continue;
        }
        if (scenario.slug === "unlink-task") {
          expect(clean.calls).toBe(0);
          expect(JSON.parse(clean.stdout).data.tasks[0].status).toBe("removed");
          continue;
        }

        const positions = Array.from({ length: clean.calls }, (_, index) => index + 1);
        let next = 0;
        const met: string[] = [];
        const worker = async (): Promise<void> => {
          for (;;) {
            const position = positions[next];
            next += 1;
            if (position === undefined) return;
            const result = await runSweepOne(
              template,
              join(runsRoot, `${scenario.slug}-n${position}`),
              join(countsRoot, `${scenario.slug}-n${position}`),
              scenario,
              position,
            );
            const command = clean.commands[position - 1] as string;
            // The call that lost its answer is the one the clean run makes at this position.
            expect(result.commands[position - 1]).toBe(command);
            const known = scenario.known?.[command];
            if (known !== undefined) {
              met.push(command);
              known(result, clean, templateSnapshot);
            } else if (JUDGED_LOCK_CALLS.some((prefix) => command.startsWith(`${prefix} #`))) {
              // OCTX-970: a lost answer to an impossible-empty lock question is a drift judgement,
              // never the clean result — the run stops with exit 6 before anything is written, so
              // its files and index are the TEMPLATE's (the clean run of a writing command differs).
              expect(result.code).toBe(6);
              expect(result.stdout).toBe("");
              expect(result.stderr).toContain("ended well but gave no answer");
              expect(result.files).toEqual(templateSnapshot.files);
              expect(result.index).toBe(templateSnapshot.index);
            } else {
              expect(result.code).toBe(clean.code);
              expect(result.stdout).toBe(clean.stdout);
              expect(result.stderr).toBe(clean.stderr);
              expect(result.files).toEqual(clean.files);
              expect(result.index).toBe(clean.index);
            }
          }
        };
        await Promise.all(Array.from({ length: Math.min(4, positions.length) }, () => worker()));
        // The control: every known answer was met exactly once; a renamed call cannot pass unnoticed.
        expect(met.sort()).toEqual(Object.keys(scenario.known ?? {}).sort());
        rmSync(template, { recursive: true, force: true });
      }
    },
    // About 47 s on a busy machine; the limit only stops a hang.
    150_000,
  );
});

describe("source guard", () => {
  function spawnSyncCalls(text: string): string[] {
    const calls: string[] = [];
    let at = 0;
    for (;;) {
      const start = text.indexOf("spawnSync(", at);
      if (start < 0) break;
      let depth = 0;
      let quote: string | null = null;
      let i = start + "spawnSync".length;
      for (; i < text.length; i++) {
        const ch = text[i] as string;
        if (quote !== null) {
          if (ch === "\\") i += 1;
          else if (ch === quote) quote = null;
          continue;
        }
        if (ch === '"' || ch === "'" || ch === "`") quote = ch;
        else if (ch === "(") depth += 1;
        else if (ch === ")") {
          depth -= 1;
          if (depth === 0) {
            calls.push(text.slice(start, i + 1));
            break;
          }
        }
      }
      at = i + 1;
    }
    return calls;
  }

  function sourceFiles(dir: string): string[] {
    const out: string[] = [];
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) out.push(...sourceFiles(path));
      else if (entry.isFile() && path.endsWith(".ts")) out.push(path);
    }
    return out;
  }

  test("no spawnSync outside child-answer.ts and lifeline.ts, no execSync or execFileSync anywhere in src/", () => {
    const srcRoot = join(import.meta.dir, "..", "src");
    const offenders: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(path);
        } else if (entry.isFile() && path.endsWith(".ts")) {
          const rel = relative(srcRoot, path).split("\\").join("/");
          // The two exempt files may use spawnSync only; the next test counts their pipes.
          const exempt = rel === "adapters/child-answer.ts" || rel === "core/lifeline.ts";
          const text = readFileSync(path, "utf8");
          for (const token of exempt ? ["execSync", "execFileSync"] : ["spawnSync", "execSync", "execFileSync"]) {
            if (text.includes(token)) offenders.push(`${rel}: ${token}`);
          }
        }
      }
    };
    walk(srcRoot);
    expect(offenders).toEqual([]);
  });

  test("exactly one spawnSync with a pipe in lifeline.ts, none anywhere else", () => {
    const srcRoot = join(import.meta.dir, "..", "src");
    const piped: string[] = [];
    for (const path of sourceFiles(srcRoot)) {
      const rel = relative(srcRoot, path).split("\\").join("/");
      for (const call of spawnSyncCalls(readFileSync(path, "utf8"))) {
        // No pipe only with three named stdio entries: a missing or undefined one is a pipe too.
        const entries = /\bstdio\s*:\s*\[([^\]]*)\]/.exec(call)?.[1]?.split(",") ?? [];
        const usesPipe =
          entries.length !== 3 || entries.some((entry) => /pipe|overlapped|undefined|null|^\s*$/.test(entry));
        if (usesPipe) piped.push(`${rel}: ${call.replace(/\s+/g, " ")}`);
      }
    }
    expect(piped).toHaveLength(1);
    expect(piped[0]).toContain("core/lifeline.ts:");
    expect(piped[0]).toContain('encoding: "utf8"');
  });
});
