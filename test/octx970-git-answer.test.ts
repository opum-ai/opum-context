/**
 * OCTX-970: one judgement of a finished git child's answer.
 *
 * For every git question this change touches — history, the commit count, HEAD, the unborn-branch
 * disambiguator, HEAD's date, tracked-state, the ignored-files list, and the lock's common-folder,
 * top-folder, HEAD, date, diff and untracked-list questions — a killed answer and an impossible
 * empty answer end the command with the `drift` error (exit 6) before anything is written, while
 * an empty answer that IS a real answer (an exit-0 diff, a clean backlog/, nothing ignored where
 * the question answers by exit code), a correct answer, and the unchanged conditions (no git
 * installed, not a repository, the unborn branch, refused ownership) behave exactly as before.
 *
 * Part 2 extends the same judgement to every other caller: the init preflight (never `git init`
 * on a lost answer), the agents/init bridge discovery (nothing written on a lost ignored-files
 * answer, including a damaged index), the backlog commit questions and the archive-readiness
 * status, the workspace member branch question (never skipped), the cross-ref view's reads and
 * the forge origin read (unreadable refs naming the killed git, in the --json coverage too), the
 * decision-id origin question (the same usage refusal, exit 2), and the indexed-retrieval
 * fallback warning, which names the killed git while exit 0 stays for a complete reference
 * answer. Migrate's ignored-file questions live in test/octx970-migrate.test.ts.
 *
 * Two transports: the POSIX-only tests run the real CLI with a shell-script git stand-in that
 * kills itself; the childAnswer-injection tests run in-process on every platform, including
 * Windows, where the shell stand-ins cannot run.
 */
import { afterAll, describe, expect, spyOn, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { createBacklogAdapter } from "../src/adapters/backlog";
import type { ChildAnswer } from "../src/adapters/child-answer";
import * as childAnswerModule from "../src/adapters/child-answer";
import { realForgeAdapter } from "../src/adapters/forge";
import { gitTrackedState, realGitAdapter, resolveHeadCommitDate, resolveHeadSha } from "../src/adapters/git";
import { GitAnswerError, judgeGitAnswer } from "../src/adapters/git-answer";
import { realGitPreflight } from "../src/adapters/git-preflight";
import { runLockedCommand } from "../src/commands/advisory-run";
import { runAgents } from "../src/commands/agents";
import { runCheck } from "../src/commands/check";
import { gitIgnoredEntries } from "../src/commands/discover";
import { runGraph } from "../src/commands/graph";
import { runInit } from "../src/commands/init";
import { runQuery } from "../src/commands/query";
import { advisoryLockPath, advisoryResultPath, commandInputHash, realGitRunner } from "../src/core/advisory-lock";
import { loadCrossRef } from "../src/core/cross-ref";
import { resolveDecisionQualifier } from "../src/core/decision-ref";
import { loadRetrievalGraph } from "../src/core/retrieval";
import { loadWorkspaceProjection } from "../src/core/workspace-source";
import { exitCodeFor, LoreError, WarningCollector } from "../src/errors";
import type { OutputContext } from "../src/output";
import { commitBacklogIfDirty, type GitSpawn, type GitSpawnResult } from "../src/state";
import { preflightTrackerPersistence } from "../src/tracker-persistence";
import { capture } from "./helpers";

const CLI = join(import.meta.dir, "..", "src", "cli.ts");
const REAL_GIT = Bun.which("git") as string;
const BASE = mkdtempSync(join(tmpdir(), "octx970-git-answer-"));
const HOME = join(BASE, "home");
mkdirSync(HOME, { recursive: true });

afterAll(() => {
  rmSync(BASE, { recursive: true, force: true });
});

const PLAIN: OutputContext = { mode: "plain", color: false };

/** A child killed by SIGKILL: exit code null, no output. */
function killedAnswer(): ChildAnswer {
  return { exitCode: null, signal: "SIGKILL", stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), pid: 1 };
}

/** A child that ended well (exit 0) but answered nothing. */
function emptyAnswer(): ChildAnswer {
  return { exitCode: 0, signal: null, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), pid: 1 };
}

/** A well-formed answer: exit 0 with `stdout`. */
function okAnswer(stdout: string): ChildAnswer {
  return { exitCode: 0, signal: null, stdout: Buffer.from(stdout), stderr: Buffer.alloc(0), pid: 1 };
}

/**
 * Run `work` with every matching `git` child's answer replaced: `answerFor` returning a
 * {@link ChildAnswer} replaces that call's answer, `undefined` lets the real git run. The spy
 * stays installed until the returned promise resolves, so awaited work still sees the injected
 * answers.
 */
async function withInjectedGitAnswer(
  work: () => unknown,
  answerFor: (args: readonly string[], options?: { readonly cwd?: string }) => ChildAnswer | undefined,
): Promise<void> {
  const real = childAnswerModule.childAnswer;
  const spy = spyOn(childAnswerModule, "childAnswer").mockImplementation((command, args, options) => {
    if (command === "git") {
      const answer = answerFor(args, options);
      if (answer !== undefined) return answer;
    }
    return real(command, args, options);
  });
  try {
    await work();
  } finally {
    spy.mockRestore();
  }
}

/** Make `git` unstartable: every git spawn throws the ENOENT childAnswer raises when git is absent. */
async function withMissingGit(work: () => unknown): Promise<void> {
  const spy = spyOn(childAnswerModule, "childAnswer").mockImplementation((command) => {
    if (command === "git") throw Object.assign(new Error("spawnSync git ENOENT"), { code: "ENOENT" });
    throw new Error(`unexpected child ${command}`);
  });
  try {
    await work();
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

function gitRun(root: string, args: string[]): string {
  const proc = spawnSync(REAL_GIT, args, { cwd: root, encoding: "utf8", env: setupEnv });
  if (proc.status !== 0) throw new Error(`git ${args.join(" ")}: ${proc.stderr}`);
  return proc.stdout;
}

function write(base: string, rel: string, content: string): void {
  const path = join(base, rel);
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, content);
}

const REF = (title: string, body: string) =>
  `---\ntype: Reference\ntitle: ${title}\nsummary: A ref.\n---\n\n# ${title}\n\n${body}\n`;

const setupEnv: Record<string, string | undefined> = {
  ...process.env,
  HOME,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_TERMINAL_PROMPT: "0",
};

function envFor(extra: Record<string, string | undefined> = {}): Record<string, string | undefined> {
  return { ...setupEnv, ...extra };
}

function initRepo(root: string): void {
  gitRun(root, ["init", "-q"]);
  gitRun(root, ["config", "user.email", "t@example.test"]);
  gitRun(root, ["config", "user.name", "T"]);
}

function commitAll(root: string, message = "c"): void {
  gitRun(root, ["add", "-A"]);
  gitRun(root, ["commit", "-qm", message]);
}

/** A checked-in bundle: `check` passes with exit 0. */
function makeCheckRepo(root: string): void {
  write(root, ".opum/context/config.toml", 'root = "docs"\n');
  write(root, "docs/index.md", "# Docs\n");
  write(root, "docs/reference/page.md", REF("Page", "Body."));
  initRepo(root);
  commitAll(root);
}

/** A bundle with an ignored file a broken link points at: only a lost ignored-files answer lets `check` pass. */
function makeIgnoredLinkRepo(root: string): void {
  write(root, ".opum/context/config.toml", 'root = "docs"\n');
  write(root, "docs/index.md", "# Docs\n");
  write(root, "docs/.gitignore", "secret.md\n");
  write(root, "docs/reference/page.md", REF("Page", "See [secret](secret.md)."));
  write(root, "docs/reference/secret.md", REF("Secret", "Ignored."));
  initRepo(root);
  commitAll(root);
}

function freshRoot(slug: string): string {
  const root = join(BASE, slug);
  mkdirSync(root, { recursive: true });
  return root;
}

function snapshot(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      const rel = path.slice(root.length + 1);
      if (rel === ".git") continue;
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile()) out[rel] = readFileSync(path, "utf8");
    }
  };
  walk(root);
  return out;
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

describe("the judgement itself", () => {
  const spec = {
    command: "git rev-parse HEAD",
    consequence: "could not resolve the repository's history",
    hint: "check that this is a git repository",
    emptyIsLegitimate: false,
  };

  test("a killed answer and an impossible empty answer are drift errors, exit 6", () => {
    const killed = caught(() => judgeGitAnswer(killedAnswer(), spec));
    expect(killed).toBeInstanceOf(GitAnswerError);
    expect((killed as LoreError).type).toBe("drift");
    expect(exitCodeFor(killed)).toBe(6);
    expect((killed as Error).message).toBe(
      "`git rev-parse HEAD` was terminated by SIGKILL: could not resolve the repository's history",
    );
    const empty = caught(() => judgeGitAnswer(emptyAnswer(), spec));
    expect(empty).toBeInstanceOf(GitAnswerError);
    expect((empty as Error).message).toBe(
      "`git rev-parse HEAD` ended well but gave no answer: could not resolve the repository's history",
    );
  });

  test("a non-zero exit, a legitimate empty answer and a real answer pass through", () => {
    const failed: ChildAnswer = { exitCode: 1, signal: null, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), pid: 1 };
    expect(judgeGitAnswer(failed, spec)).toBe("");
    expect(judgeGitAnswer(emptyAnswer(), { ...spec, emptyIsLegitimate: true })).toBe("");
    expect(judgeGitAnswer(okAnswer("abc\n"), spec)).toBe("abc\n");
  });
});

describe("the ignored-files question (discover.ts)", () => {
  test("a killed answer is a drift error naming the status question", async () => {
    const root = freshRoot("d-ignored");
    makeIgnoredLinkRepo(root);
    const docs = join(root, "docs");
    // Control: the real answer names secret.md as ignored, keyed relative to the bundle root.
    expect(gitIgnoredEntries(docs)?.ignoresFile("reference/secret.md")).toBe(true);

    await withInjectedGitAnswer(
      () => {
        const error = caught(() => gitIgnoredEntries(docs));
        expect(error).toBeInstanceOf(GitAnswerError);
        expect((error as Error).message).toBe(
          "`git status --porcelain=v1 --branch --ignored=matching` was terminated by SIGKILL: could not tell which files git ignores",
        );
        expect(exitCodeFor(error)).toBe(6);
      },
      (args) => (args[0] === "status" ? killedAnswer() : undefined),
    );
  });

  test("an empty answer is a drift error: the branch header is always part of the answer", async () => {
    const root = freshRoot("d-empty");
    makeIgnoredLinkRepo(root);
    await withInjectedGitAnswer(
      () => {
        const error = caught(() => gitIgnoredEntries(join(root, "docs")));
        expect(error).toBeInstanceOf(GitAnswerError);
        expect((error as Error).message).toBe(
          "`git status --porcelain=v1 --branch --ignored=matching` ended well but gave no answer: could not tell which files git ignores",
        );
        expect(exitCodeFor(error)).toBe(6);
      },
      (args) => (args[0] === "status" ? emptyAnswer() : undefined),
    );
  });

  test("an answer without the branch header is a drift error, even when it lists entries", async () => {
    const root = freshRoot("d-headerless");
    makeIgnoredLinkRepo(root);
    await withInjectedGitAnswer(
      () => {
        const error = caught(() => gitIgnoredEntries(join(root, "docs")));
        expect(error).toBeInstanceOf(GitAnswerError);
        expect(exitCodeFor(error)).toBe(6);
      },
      (args) => (args[0] === "status" ? okAnswer("!! reference/secret.md\0") : undefined),
    );
  });

  test("an ordinary failure inside a repository is a drift error naming the command and the reason", async () => {
    const root = freshRoot("d-error");
    makeIgnoredLinkRepo(root);
    await withInjectedGitAnswer(
      () => {
        const error = caught(() => gitIgnoredEntries(join(root, "docs")));
        expect(error).toBeInstanceOf(LoreError);
        expect((error as LoreError).type).toBe("drift");
        expect((error as Error).message).toContain(
          "`git status --porcelain=v1 --branch --ignored=matching` exited 128",
        );
        expect((error as Error).message).toContain("fatal: bad index file");
        expect(exitCodeFor(error)).toBe(6);
      },
      (args) =>
        args[0] === "status"
          ? {
              exitCode: 128,
              signal: null,
              stdout: Buffer.alloc(0),
              stderr: Buffer.from("fatal: bad index file\n"),
              pid: 1,
            }
          : undefined,
    );
  });

  test("a nested bundle sees only the ignored files under itself, keyed bundle-relative", async () => {
    // The question is scoped to the bundle root: a repo whose docs/ sits below the top level has an
    // ignored file OUTSIDE the bundle too, and that one must never leak into the bundle's set.
    const root = freshRoot("d-nested");
    makeCheckRepo(root);
    write(root, "docs/.gitignore", "secret.md\n");
    write(root, "docs/reference/secret.md", REF("Secret", "Ignored."));
    write(root, ".gitignore", "outside/\n");
    write(root, "outside/secret.md", "outside\n");
    const ignored = gitIgnoredEntries(join(root, "docs"));
    expect(ignored?.ignoresFile("reference/secret.md")).toBe(true);
    expect(ignored?.ignoresFile("outside/secret.md")).toBe(false);
    expect(ignored?.ignoresFile("../outside/secret.md")).toBe(false);
  });

  test("outside a repository and without git the answer stays null", async () => {
    const plain = freshRoot("d-plain");
    mkdirSync(join(plain, "docs"), { recursive: true });
    expect(gitIgnoredEntries(join(plain, "docs"))).toBeNull();
    const root = freshRoot("d-nogit");
    makeCheckRepo(root);
    await withMissingGit(() => {
      expect(gitIgnoredEntries(join(root, "docs"))).toBeNull();
    });
  });

  test("over the ignored-link bundle, a killed answer exits 6 through check and changes nothing", async () => {
    const root = freshRoot("d-check-killed");
    makeIgnoredLinkRepo(root);
    const before = snapshot(root);
    let thrown: unknown;
    await withInjectedGitAnswer(
      () =>
        (async () => {
          try {
            await runCheck({
              root,
              output: { mode: "json", color: false },
              args: [],
              stdout: capture(),
              stderr: capture(),
            });
          } catch (error) {
            thrown = error;
          }
        })(),
      (args) => (args[0] === "status" && args[1] === "--porcelain=v1" ? killedAnswer() : undefined),
    );
    expect(thrown).toBeInstanceOf(GitAnswerError);
    expect(exitCodeFor(thrown)).toBe(6);
    expect(snapshot(root)).toEqual(before);
  });
});

describe("agents and init --agents/--codex: no write on a lost ignored-files answer", () => {
  const CONSTITUTION = `---
type: Constitution
title: Project constitution
summary: The principles this project holds.
version: 1.2.0
---

# Project constitution

## Principles

### P1. Deterministic output

Lore MUST produce identical output for identical input.
`;

  /** A bundle whose Constitution is gitignored: only a lost ignored-files answer renders it into a bridge file. */
  function makeIgnoredConstitutionRepo(root: string): void {
    write(root, ".opum/context/config.toml", 'root = "docs"\n');
    write(root, "docs/index.md", "# Docs\n");
    write(root, "docs/.gitignore", "constitution.md\n");
    write(root, "docs/constitution.md", CONSTITUTION);
    initRepo(root);
    commitAll(root);
  }

  const agents = (root: string): number | Promise<number> =>
    runAgents({ root, output: { mode: "json", color: false }, args: [], stdout: capture() });

  test("a killed or empty ignored-files answer ends agents with 6 and writes nothing", async () => {
    for (const [slug, answer] of [
      ["killed", killedAnswer],
      ["empty", emptyAnswer],
    ] as const) {
      const root = freshRoot(`ag-${slug}`);
      makeIgnoredConstitutionRepo(root);
      const before = snapshot(root);
      let thrown: unknown = null;
      await withInjectedGitAnswer(
        () => {
          try {
            agents(root);
          } catch (error) {
            thrown = error;
          }
        },
        (args) => (args[0] === "status" && args[1] === "--porcelain=v1" ? answer() : undefined),
      );
      expect(thrown).toBeInstanceOf(GitAnswerError);
      expect(exitCodeFor(thrown)).toBe(6);
      expect(snapshot(root)).toEqual(before);
    }
  });

  test("an ordinary git failure and a damaged index end agents with 6 and write nothing", async () => {
    const broken = freshRoot("ag-error");
    makeIgnoredConstitutionRepo(broken);
    const before = snapshot(broken);
    let thrown: unknown = null;
    await withInjectedGitAnswer(
      () => {
        try {
          agents(broken);
        } catch (error) {
          thrown = error;
        }
      },
      (args) =>
        args[0] === "status" && args[1] === "--porcelain=v1"
          ? {
              exitCode: 128,
              signal: null,
              stdout: Buffer.alloc(0),
              stderr: Buffer.from("fatal: bad index file\n"),
              pid: 1,
            }
          : undefined,
    );
    expect(thrown).toBeInstanceOf(LoreError);
    expect(exitCodeFor(thrown)).toBe(6);
    expect((thrown as Error).message).toContain("git status --porcelain=v1");
    expect((thrown as Error).message).toContain("fatal: bad index file");
    expect(snapshot(broken)).toEqual(before);

    // The published-1.0.0 worst case: a DAMAGED index makes the old `ls-files` question answer
    // "nothing ignored" with exit 0, and the ignored draft reaches CLAUDE.md. The new question
    // fails loud instead.
    const damaged = freshRoot("ag-damaged");
    makeIgnoredConstitutionRepo(damaged);
    writeFileSync(join(damaged, ".git", "index"), "this is not a git index\n");
    const beforeDamage = snapshot(damaged);
    thrown = null;
    try {
      agents(damaged);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(LoreError);
    expect(exitCodeFor(thrown)).toBe(6);
    expect(snapshot(damaged)).toEqual(beforeDamage);
  });

  test("without a repository and without git, agents writes as before, unfiltered", async () => {
    const plain = freshRoot("ag-plain");
    write(plain, ".opum/context/config.toml", 'root = "docs"\n');
    write(plain, "docs/index.md", "# Docs\n");
    write(plain, "docs/constitution.md", CONSTITUTION);
    expect(await agents(plain)).toBe(0);
    expect(readFileSync(join(plain, "CLAUDE.md"), "utf8")).toContain("P1. Deterministic output");

    const noGit = freshRoot("ag-nogit");
    makeIgnoredConstitutionRepo(noGit);
    let code: number | Promise<number> = 0;
    await withMissingGit(() => {
      code = agents(noGit);
    });
    expect(await code).toBe(0);
    expect(readFileSync(join(noGit, "CLAUDE.md"), "utf8")).toContain("P1. Deterministic output");
  });

  test("init --agents and init --codex ask before the scaffold is written", async () => {
    for (const args of [["--agents"], ["--codex"]] as const) {
      const root = freshRoot(`in-${args[0].slice(2)}`);
      makeIgnoredConstitutionRepo(root);
      const before = snapshot(root);
      let thrown: unknown = null;
      await withInjectedGitAnswer(
        () =>
          (async () => {
            try {
              await runInit({
                root,
                output: { mode: "json", color: false },
                args: [...args, "--no-tracker"],
                stdout: capture(),
                stderr: capture(),
              });
            } catch (error) {
              thrown = error;
            }
          })(),
        (initArgs) => (initArgs[0] === "status" && initArgs[1] === "--porcelain=v1" ? killedAnswer() : undefined),
      );
      expect(thrown).toBeInstanceOf(GitAnswerError);
      expect(exitCodeFor(thrown)).toBe(6);
      expect(snapshot(root)).toEqual(before);

      // Control: the real answer keeps the ignored draft out of the written block.
      const clean = freshRoot(`in-${args[0].slice(2)}-clean`);
      makeIgnoredConstitutionRepo(clean);
      const code = await runInit({
        root: clean,
        output: { mode: "json", color: false },
        args: [...args, "--no-tracker"],
        stdout: capture(),
        stderr: capture(),
      });
      expect(code).toBe(0);
      const written = readFileSync(join(clean, args[0] === "--codex" ? "AGENTS.md" : "CLAUDE.md"), "utf8");
      expect(written).not.toContain("P1. Deterministic output");
    }
  });
});

describe("the backlog/ commit questions (state.ts and tracker-persistence.ts)", () => {
  /** A scripted fake {@link GitSpawn}: each call consumes the next canned result in order. */
  function scriptedSpawn(results: readonly GitSpawnResult[]): GitSpawn & { calls: string[][] } {
    const calls: string[][] = [];
    let i = 0;
    const spawn = (async (args: readonly string[]): Promise<GitSpawnResult> => {
      calls.push([...args]);
      const result = results[i++];
      if (result === undefined) throw new Error(`scriptedSpawn: no result queued for call ${i} (${args.join(" ")})`);
      return result;
    }) as GitSpawn & { calls: string[][] };
    spawn.calls = calls;
    return spawn;
  }

  test("the branch header of the status answer is not read as a path", async () => {
    const spawn = scriptedSpawn([
      { exitCode: 0, stdout: "", stderr: "" }, // show-prefix: top level
      { exitCode: 0, stdout: "## main\0 M backlog/tasks/x.md\0", stderr: "" },
      { exitCode: 0, stdout: "", stderr: "" }, // add
      { exitCode: 0, stdout: "", stderr: "" }, // commit
    ]);
    const result = await commitBacklogIfDirty(spawn, "chore(backlog): sync task changes");
    expect(result.committed).toBe(true);
    expect(result.files).toEqual(["backlog/tasks/x.md"]);
    expect(spawn.calls[1]).toEqual([
      "status",
      "--porcelain=v1",
      "-z",
      "--branch",
      "--no-ahead-behind",
      "--untracked-files=all",
      "--",
      ":(literal)backlog/",
    ]);
  });

  test("an empty status answer is a drift error, never a clean tree", async () => {
    const spawn = scriptedSpawn([
      { exitCode: 0, stdout: "", stderr: "" },
      { exitCode: 0, stdout: "", stderr: "" },
    ]);
    const error = await commitBacklogIfDirty(spawn).catch((thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(GitAnswerError);
    expect(exitCodeFor(error)).toBe(6);
    expect((error as Error).message).toContain("git status");
    expect(spawn.calls).toHaveLength(2); // never reached add/commit
  });

  test("a status answer with entries but no branch header is a drift error too", async () => {
    const spawn = scriptedSpawn([
      { exitCode: 0, stdout: "", stderr: "" },
      { exitCode: 0, stdout: " M backlog/tasks/x.md\0", stderr: "" },
    ]);
    const error = await commitBacklogIfDirty(spawn).catch((thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(GitAnswerError);
    expect(exitCodeFor(error)).toBe(6);
    expect(spawn.calls).toHaveLength(2);
  });

  test("a killed show-prefix or status answer in the commit path is a drift error naming the signal", async () => {
    const killed = (): GitSpawnResult => ({ exitCode: 0, stdout: "", stderr: "", answer: killedAnswer() });

    const prefix = scriptedSpawn([killed()]);
    const prefixError = await commitBacklogIfDirty(prefix).catch((thrown: unknown) => thrown);
    expect(prefixError).toBeInstanceOf(GitAnswerError);
    expect(exitCodeFor(prefixError)).toBe(6);
    expect((prefixError as Error).message).toBe(
      "`git rev-parse --show-prefix` was terminated by SIGKILL: lore could not commit backlog/ changes",
    );
    expect(prefix.calls).toHaveLength(1);

    const status = scriptedSpawn([
      { exitCode: 0, stdout: "", stderr: "" }, // show-prefix: top level
      killed(), // status killed
    ]);
    const statusError = await commitBacklogIfDirty(status).catch((thrown: unknown) => thrown);
    expect(statusError).toBeInstanceOf(GitAnswerError);
    expect(exitCodeFor(statusError)).toBe(6);
    expect((statusError as Error).message).toBe(
      "`git status` was terminated by SIGKILL: lore could not commit backlog/ changes",
    );
    expect(status.calls).toHaveLength(2);
  });

  test.skipIf(process.platform === "win32")(
    "a killed or empty work-tree answer is judged by the real transport",
    async () => {
      const bin = join(BASE, "state-bin");
      mkdirSync(bin, { recursive: true });
      const shQuote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`;
      writeFileSync(
        join(bin, "git"),
        `#!/bin/sh
if [ -n "$OCTX970_STATE_MODE" ] && [ "$1" = "rev-parse" ] && [ "$2" = "--is-inside-work-tree" ]; then
  if [ "$OCTX970_STATE_MODE" = "kill" ]; then kill -INT $$; fi
  if [ "$OCTX970_STATE_MODE" = "empty" ]; then exit 0; fi
fi
exec ${shQuote(REAL_GIT)} "$@"
`,
      );
      chmodSync(join(bin, "git"), 0o755);
      const withPath = async (mode: string | undefined, work: () => Promise<unknown>): Promise<unknown> => {
        const original = process.env.PATH;
        const originalMode = process.env.OCTX970_STATE_MODE;
        process.env.PATH = `${bin}:${original ?? ""}`;
        process.env.OCTX970_STATE_MODE = mode;
        try {
          return await work();
        } finally {
          process.env.PATH = original;
          if (originalMode === undefined) delete process.env.OCTX970_STATE_MODE;
          else process.env.OCTX970_STATE_MODE = originalMode;
        }
      };

      const root = freshRoot("state-real");
      makeCheckRepo(root);

      // Control: the real answer still parses into the ticket.
      const ticket = await preflightTrackerPersistence("backlog", { root });
      expect(ticket.gitPrefix).toBe("");
      expect(ticket.gitPorcelain?.addPaths).toEqual([]);

      const killed = await withPath("kill", () =>
        preflightTrackerPersistence("backlog", { root }).catch((thrown: unknown) => thrown),
      );
      expect(killed).toBeInstanceOf(GitAnswerError);
      expect((killed as Error).message).toBe(
        "`git rev-parse --is-inside-work-tree --show-prefix` was terminated by SIGINT: lore could not commit backlog/ changes",
      );

      const empty = await withPath("empty", () =>
        preflightTrackerPersistence("backlog", { root }).catch((thrown: unknown) => thrown),
      );
      expect(empty).toBeInstanceOf(GitAnswerError);
      expect((empty as Error).message).toContain("ended well but gave no answer");
    },
  );
});

describe("the init preflight questions (git-preflight.ts)", () => {
  test("an empty work-tree answer is a drift error, never 'no repository'", () => {
    const root = freshRoot("pf-empty");
    makeCheckRepo(root);
    const preflight = realGitPreflight(root, () => ({ exitCode: 0, stdout: "", stderr: "", answer: emptyAnswer() }));
    const error = caught(() => preflight.isRepository());
    expect(error).toBeInstanceOf(GitAnswerError);
    expect((error as Error).message).toBe(
      "`git rev-parse --is-inside-work-tree` ended well but gave no answer: could not tell whether this directory is a git work tree",
    );
    expect(exitCodeFor(error)).toBe(6);
  });

  test("a killed work-tree answer is a drift error naming the signal", () => {
    const root = freshRoot("pf-killed");
    makeCheckRepo(root);
    const preflight = realGitPreflight(root, () => ({ exitCode: 0, stdout: "", stderr: "", answer: killedAnswer() }));
    const error = caught(() => preflight.isRepository());
    expect(error).toBeInstanceOf(GitAnswerError);
    expect((error as Error).message).toContain("`git rev-parse --is-inside-work-tree` was terminated by SIGKILL");
    expect(exitCodeFor(error)).toBe(6);
  });

  test("a killed git init is a drift error naming the signal; an exit-0 empty one still succeeds (its output is not read)", () => {
    const root = freshRoot("pf-init-killed");
    const killed = realGitPreflight(root, () => ({ exitCode: 0, stdout: "", stderr: "", answer: killedAnswer() }));
    const error = caught(() => killed.initialize());
    expect(error).toBeInstanceOf(GitAnswerError);
    expect((error as Error).message).toContain("`git init` was terminated by SIGKILL");

    const empty = realGitPreflight(root, () => ({ exitCode: 0, stdout: "", stderr: "", answer: emptyAnswer() }));
    expect(() => empty.initialize()).not.toThrow();
  });

  test("the real preflight still answers a repository, a plain directory, and a refusal as before", () => {
    const root = freshRoot("pf-real");
    makeCheckRepo(root);
    expect(realGitPreflight(root).isRepository()).toBe(true);
    const plain = freshRoot("pf-plain");
    expect(realGitPreflight(plain).isRepository()).toBe(false);
    const refusing = realGitPreflight(root, () => ({
      exitCode: 128,
      stdout: "",
      stderr: "fatal: detected dubious ownership in repository at '/x'\n",
    }));
    const error = caught(() => refusing.isRepository());
    expect(error).toBeInstanceOf(LoreError);
    expect((error as LoreError).type).toBe("validation");
  });

  test.skipIf(process.platform === "win32")(
    "init with an empty work-tree answer exits 6, writes nothing, and never offers git init",
    async () => {
      const bin = join(BASE, "pf-bin");
      mkdirSync(bin, { recursive: true });
      const shQuote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`;
      writeFileSync(
        join(bin, "git"),
        `#!/bin/sh
if [ "$1" = "rev-parse" ] && [ "$2" = "--is-inside-work-tree" ]; then exit 0; fi
exec ${shQuote(REAL_GIT)} "$@"
`,
      );
      chmodSync(join(bin, "git"), 0o755);
      const plain = freshRoot("pf-cli-empty");
      const result = await runCli(plain, ["init", "--no-tracker", "--json"], {
        PATH: `${bin}:${process.env.PATH ?? ""}`,
      });
      expect(result.code).toBe(6);
      expect(result.stderr).toContain("`git rev-parse --is-inside-work-tree` ended well but gave no answer");
      expect(result.stderr).not.toContain("not a git worktree");
      expect(result.stderr).not.toContain("`git init`");
      expect(snapshot(plain)).toEqual({});
    },
  );
});

describe("the workspace member branch question (workspace-source.ts)", () => {
  /** A two-member workspace fixture: each member is a real repository, the manifest expects no ref. */
  function makeWorkspace(slug: string): string {
    const root = freshRoot(slug);
    for (const member of ["alpha", "beta"]) {
      makeCheckRepo(join(root, "members", member));
    }
    write(
      root,
      "workspace.json",
      JSON.stringify({
        schemaVersion: "lore-workspace-manifest/1",
        workspaceId: slug,
        members: ["alpha", "beta"].map((memberId) => ({
          memberId,
          locator: `members/${memberId}`,
          displayName: memberId,
          expectedRef: null,
        })),
        links: [],
      }),
    );
    return root;
  }

  const load = (root: string, tolerate: boolean) =>
    loadWorkspaceProjection({ root, manifestPath: "workspace.json", tolerateMemberFailures: tolerate });

  test("a killed branch answer ends the load with 6, for the tolerant caller too: no member is skipped", async () => {
    for (const tolerate of [false, true]) {
      const root = makeWorkspace(`ws-killed-${tolerate}`);
      let thrown: unknown = null;
      await withInjectedGitAnswer(
        () =>
          (async () => {
            try {
              await load(root, tolerate);
            } catch (error) {
              thrown = error;
            }
          })(),
        (args, options) =>
          args[0] === "symbolic-ref" && options?.cwd !== undefined && basename(options.cwd) === "beta"
            ? killedAnswer()
            : undefined,
      );
      expect(thrown).toBeInstanceOf(GitAnswerError);
      expect(exitCodeFor(thrown)).toBe(6);
      expect((thrown as Error).message).toBe(
        "`git symbolic-ref -q HEAD` was terminated by SIGKILL: could not tell which branch a workspace member is on",
      );
    }
  });

  test("an empty branch answer is a drift error too: a symbolic HEAD always prints its target", async () => {
    const root = makeWorkspace("ws-empty");
    let thrown: unknown = null;
    await withInjectedGitAnswer(
      () =>
        (async () => {
          try {
            await load(root, false);
          } catch (error) {
            thrown = error;
          }
        })(),
      (args) => (args[0] === "symbolic-ref" ? emptyAnswer() : undefined),
    );
    expect(thrown).toBeInstanceOf(GitAnswerError);
    expect((thrown as Error).message).toContain("ended well but gave no answer");
  });

  test("an ordinary member failure is still skipped by the tolerant caller, and a member without git too", async () => {
    // Control: the new refusal is only for a LOST answer — a broken member remains skippable.
    const root = makeWorkspace("ws-ordinary");
    const loaded = await loadWorkspaceProjection({
      root,
      manifestPath: "workspace.json",
      tolerateMemberFailures: true,
      resolveGitRef: (memberRoot) => {
        if (basename(memberRoot) === "beta") throw new Error("broken member");
        return "refs/heads/main";
      },
    });
    expect(loaded.skippedMembers.map((skipped) => skipped.memberId)).toEqual(["beta"]);
    expect(loaded.members.map((member) => member.memberId)).toEqual(["alpha"]);

    // A member without git is the wrapped validation failure, skipped as before (OCTX-970 keeps it).
    const noGit = makeWorkspace("ws-nogit");
    let skipped: unknown = null;
    await withMissingGit(async () => {
      skipped = await load(noGit, true).catch((thrown: unknown) => thrown);
    });
    expect(skipped).not.toBeInstanceOf(GitAnswerError);
  });
});

describe("the cross-ref view's git questions (cross-ref.ts and forge.ts)", () => {
  /** A repo with `origin` configured and `origin/dev` anchored, so the view's reads run for real. */
  function crossRepo(slug: string): string {
    const root = freshRoot(slug);
    makeCheckRepo(root);
    gitRun(root, ["branch", "-m", "dev"]);
    appendFileSync(
      join(root, ".git", "config"),
      '[remote "origin"]\n\turl = git@github.com:opum-ai/lore-cli.git\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n',
    );
    gitRun(root, ["update-ref", "refs/remotes/origin/dev", "HEAD"]);
    return root;
  }

  /** The same fixture, but `origin` points at an OFFLINE bare repository the view can fetch dev from. */
  function fetchableCrossRepo(slug: string): string {
    const root = freshRoot(slug);
    makeCheckRepo(root);
    const bare = freshRoot(`${slug}-remote`);
    gitRun(bare, ["init", "--bare", "-q"]);
    gitRun(root, ["push", "-q", bare, "HEAD:refs/heads/dev"]);
    appendFileSync(
      join(root, ".git", "config"),
      `[remote "origin"]\n\turl = "${bare.replaceAll("\\", "/")}"\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n`,
    );
    gitRun(root, ["update-ref", "refs/remotes/origin/dev", "HEAD"]);
    return root;
  }

  async function view(root: string, answerFor: Parameters<typeof withInjectedGitAnswer>[1], allowPartial = true) {
    const warnings = new WarningCollector();
    let thrown: unknown = null;
    let result: unknown = null;
    await withInjectedGitAnswer(
      () =>
        (async () => {
          try {
            result = await loadCrossRef({
              root,
              selection: { mode: "explicit", refs: ["origin/dev", "refs/heads/dev"] },
              query: { text: "Body" },
              warnings,
              allowPartial,
            });
          } catch (error) {
            thrown = error;
          }
        })(),
      answerFor,
    );
    return { thrown, result, warnings: warnings.list() };
  }

  /** The second ref's resolve answer is lost: the first ref is read, the view answers partially. */
  test("a killed or empty resolve answer makes the ref unreadable naming the killed git", async () => {
    let resolves = 0;
    const killed = await view(crossRepo("cr-resolve-killed"), (args) => {
      if (args[0] !== "rev-parse" || args[1] !== "--verify") return undefined;
      resolves += 1;
      return resolves === 2 ? killedAnswer() : undefined;
    });
    expect(killed.thrown).toBeNull();
    expect(
      killed.warnings.some((warning) => warning.includes("`git rev-parse --verify --quiet` was terminated by SIGKILL")),
    ).toBe(true);
    const coverage = (killed.result as { coverage: { refsUnreadable: { reason: string }[] } }).coverage;
    expect(
      coverage.refsUnreadable.some((ref) =>
        ref.reason.includes("`git rev-parse --verify --quiet` was terminated by SIGKILL"),
      ),
    ).toBe(true);

    let empties = 0;
    const empty = await view(crossRepo("cr-resolve-empty"), (args) => {
      if (args[0] !== "rev-parse" || args[1] !== "--verify") return undefined;
      empties += 1;
      return empties === 2 ? emptyAnswer() : undefined;
    });
    expect(empty.thrown).toBeNull();
    expect(
      empty.warnings.some((warning) =>
        warning.includes("`git rev-parse --verify --quiet` ended well but gave no answer"),
      ),
    ).toBe(true);
  });

  test("a killed archive makes the ref unreadable naming the killed git", async () => {
    // Only the FIRST ref's docs archive loses its answer; the second ref is still read.
    let archives = 0;
    const { thrown, warnings } = await view(crossRepo("cr-archive"), (args) => {
      if (args[0] !== "archive") return undefined;
      archives += 1;
      return archives === 1 ? killedAnswer() : undefined;
    });
    expect(thrown).toBeNull();
    expect(warnings.some((warning) => warning.includes("`git archive` was terminated by SIGKILL"))).toBe(true);
  });

  test("a killed PROFILE archive makes the ref unreadable too, never silently skipped", async () => {
    // The docs archive answers first; the profile archive is the SECOND archive call.
    let archives = 0;
    const { thrown, warnings } = await view(crossRepo("cr-profile"), (args) => {
      if (args[0] !== "archive") return undefined;
      archives += 1;
      return archives === 2 ? killedAnswer() : undefined;
    });
    expect(thrown).toBeNull();
    expect(archives).toBeGreaterThanOrEqual(2);
    expect(warnings.some((warning) => warning.includes("`git archive` was terminated by SIGKILL"))).toBe(true);
  });

  test("a killed origin answer to the anchor check is the drift error naming it, never 'no origin'", async () => {
    const { thrown } = await openPrs(
      fetchableCrossRepo("cr-hasremote"),
      (args) => (args[0] === "remote" ? killedAnswer() : undefined),
      false,
    );
    expect(thrown).toBeInstanceOf(GitAnswerError);
    expect(exitCodeFor(thrown)).toBe(6);
    expect((thrown as Error).message).toContain("`git remote get-url origin` was terminated by SIGKILL");
  });

  test("an empty origin answer to the anchor check is the drift error too: a configured remote always prints its URL", async () => {
    const { thrown } = await openPrs(
      fetchableCrossRepo("cr-hasremote-empty"),
      (args) => (args[0] === "remote" ? emptyAnswer() : undefined),
      false,
    );
    expect(thrown).toBeInstanceOf(GitAnswerError);
    expect(exitCodeFor(thrown)).toBe(6);
    expect((thrown as Error).message).toContain("`git remote get-url origin` ended well but gave no answer");
  });

  test("a killed or empty ANCHOR resolve is the drift error (exit 6), never 'does not resolve' (exit 3)", async () => {
    for (const [slug, answer, named] of [
      ["killed", killedAnswer, "was terminated by SIGKILL"],
      ["empty", emptyAnswer, "ended well but gave no answer"],
    ] as const) {
      const { thrown } = await openPrs(
        fetchableCrossRepo(`cr-anchor-${slug}`),
        (args) => (args[0] === "rev-parse" && args[1] === "--verify" ? answer() : undefined),
        false,
      );
      expect(thrown).toBeInstanceOf(LoreError);
      expect((thrown as LoreError).type).toBe("drift");
      expect(exitCodeFor(thrown)).toBe(6);
      expect((thrown as Error).message).toContain("the cross-ref view could not resolve its anchor");
      expect((thrown as Error).message).toContain(named);
    }
  });

  test("an empty archive answer makes the ref unreadable naming the question", async () => {
    let archives = 0;
    const { thrown, warnings } = await view(crossRepo("cr-archive-empty"), (args) => {
      if (args[0] !== "archive") return undefined;
      archives += 1;
      return archives === 1 ? emptyAnswer() : undefined;
    });
    expect(thrown).toBeNull();
    expect(warnings.some((warning) => warning.includes("`git archive` ended well but gave no answer"))).toBe(true);
  });

  /** The open-PR population over the fetchable fixture, with one PR whose head is the local commit. */
  async function openPrs(root: string, answerFor: Parameters<typeof withInjectedGitAnswer>[1], allowPartial: boolean) {
    const head = gitRun(root, ["rev-parse", "HEAD"]).trim();
    const warnings = new WarningCollector();
    let thrown: unknown = null;
    let result: unknown = null;
    await withInjectedGitAnswer(
      () =>
        (async () => {
          try {
            result = await loadCrossRef({
              root,
              selection: { mode: "open-prs", refs: [] },
              query: { text: "Body" },
              forge: {
                listOpenPullRequests: async () => ({
                  ok: true,
                  repository: "opum-ai/lore-cli",
                  pullRequests: [{ number: 1, headRefName: "feature-1", headRefOid: head }],
                }),
              },
              warnings,
              allowPartial,
            });
          } catch (error) {
            thrown = error;
          }
        })(),
      answerFor,
    );
    return { thrown, result, warnings: warnings.list() };
  }

  test("a killed has-object answer makes the pull-request ref unreadable naming the killed git", async () => {
    const { thrown, warnings } = await openPrs(
      fetchableCrossRepo("cr-has-object"),
      (args) => (args[0] === "cat-file" ? killedAnswer() : undefined),
      true,
    );
    expect(thrown).toBeNull();
    expect(warnings.some((warning) => warning.includes("`git cat-file -e` was terminated by SIGKILL"))).toBe(true);
  });

  test("an empty has-object answer is the real answer 'local' (the exit code decides), and the view reads the ref", async () => {
    // `cat-file -e` never prints; exit 0 IS "the object is local". An empty answer must not be
    // judged — the view then reads the (local) ref successfully, never a false unreadable.
    const { thrown, result, warnings } = await openPrs(
      fetchableCrossRepo("cr-has-object-empty"),
      (args) => (args[0] === "cat-file" ? emptyAnswer() : undefined),
      true,
    );
    expect(thrown).toBeNull();
    expect(warnings.some((warning) => warning.includes("cat-file"))).toBe(false);
    const coverage = (result as { coverage: { complete: boolean; refsRead: { ref: string }[] } }).coverage;
    expect(coverage.complete).toBe(true);
    expect(coverage.refsRead.map((ref) => ref.ref)).toEqual(["origin/dev", "refs/pull/1/head"]);
  });

  test("a killed fetch answer makes the ref unreadable naming the killed git", async () => {
    const { thrown, warnings } = await openPrs(
      fetchableCrossRepo("cr-fetch"),
      (args) => (args[0] === "fetch" ? killedAnswer() : undefined),
      true,
    );
    expect(thrown).toBeNull();
    expect(warnings.some((warning) => warning.includes("`git fetch` was terminated by SIGKILL"))).toBe(true);
  });

  test("an empty fetch answer is the real answer 'fetched' (--quiet prints nothing; the exit code decides)", async () => {
    // The fetch's stdout is never read, so an empty exit-0 answer is legitimate: the view trusts
    // the exit code and reads FETCH_HEAD (dev's real fetch wrote it). Only the PR's fetch — the
    // second — gets the empty answer, so dev's real fetch still runs.
    let fetches = 0;
    const { thrown, result, warnings } = await openPrs(
      fetchableCrossRepo("cr-fetch-empty"),
      (args) => {
        if (args[0] !== "fetch") return undefined;
        fetches += 1;
        return fetches === 2 ? emptyAnswer() : undefined;
      },
      true,
    );
    expect(thrown).toBeNull();
    expect(warnings.some((warning) => warning.includes("git fetch"))).toBe(false);
    const coverage = (result as { coverage: { complete: boolean; refsRead: { ref: string }[] } }).coverage;
    expect(coverage.complete).toBe(true);
    expect(coverage.refsRead.map((ref) => ref.ref)).toEqual(["origin/dev", "refs/pull/1/head"]);
  });

  /** A fetchable fixture whose pull-request head is NOT local, so the view must fetch it. */
  function fetchedPrFixture(slug: string): { root: string; prSha: string } {
    const root = fetchableCrossRepo(slug);
    const bare = join(BASE, `${slug}-remote`);
    const author = freshRoot(`${slug}-author`);
    gitRun(BASE, ["clone", "-q", bare, author]);
    gitRun(author, ["checkout", "-qb", "feature-1"]);
    write(author, "docs/pr.md", REF("Pr", "The pull request's body."));
    gitRun(author, ["-c", "user.email=pr@example.invalid", "-c", "user.name=pr", "add", "-A"]);
    gitRun(author, ["-c", "user.email=pr@example.invalid", "-c", "user.name=pr", "commit", "-qm", "pr"]);
    const prSha = gitRun(author, ["rev-parse", "HEAD"]).trim();
    gitRun(author, ["push", "-q", bare, "HEAD:refs/pull/1/head"]);
    return { root, prSha };
  }

  /** {@link openPrs}, with a forge head that is NOT local (so the view fetches it). */
  async function openPrsHead(
    root: string,
    head: string,
    answerFor: Parameters<typeof withInjectedGitAnswer>[1],
    allowPartial: boolean,
  ) {
    const warnings = new WarningCollector();
    let thrown: unknown = null;
    let result: unknown = null;
    await withInjectedGitAnswer(
      () =>
        (async () => {
          try {
            result = await loadCrossRef({
              root,
              selection: { mode: "open-prs", refs: [] },
              query: { text: "Body" },
              forge: {
                listOpenPullRequests: async () => ({
                  ok: true,
                  repository: "opum-ai/lore-cli",
                  pullRequests: [{ number: 1, headRefName: "feature-1", headRefOid: head }],
                }),
              },
              warnings,
              allowPartial,
            });
          } catch (error) {
            thrown = error;
          }
        })(),
      answerFor,
    );
    return { thrown, result, warnings: warnings.list() };
  }

  test("a killed or empty FETCH_HEAD answer names the killed git: a warning with --allow-partial, exit 6 without", async () => {
    for (const [slug, answer, named] of [
      ["killed", killedAnswer, "was terminated by SIGKILL"],
      ["empty", emptyAnswer, "ended well but gave no answer"],
    ] as const) {
      const fixture = fetchedPrFixture(`cr-fetchhead-${slug}`);
      // dev's own fetch read-back is the FIRST `rev-parse FETCH_HEAD`; only the pull request's
      // (the second) loses its answer, so dev is still read and --allow-partial can answer.
      let heads = 0;
      const killSecondHead = (args: readonly string[]): ChildAnswer | undefined => {
        if (args[0] !== "rev-parse" || args[1] !== "FETCH_HEAD") return undefined;
        heads += 1;
        return heads === 2 ? answer() : undefined;
      };
      const partial = await openPrsHead(fixture.root, fixture.prSha, killSecondHead, true);
      expect(partial.thrown).toBeNull();
      expect(
        partial.warnings.some((warning) => warning.includes("`git rev-parse FETCH_HEAD`") && warning.includes(named)),
      ).toBe(true);
      const coverage = (partial.result as { coverage: { refsUnreadable: { reason: string }[] } }).coverage;
      expect(
        coverage.refsUnreadable.some(
          (ref) => ref.reason.includes("`git rev-parse FETCH_HEAD`") && ref.reason.includes(named),
        ),
      ).toBe(true);

      const refusedFixture = fetchedPrFixture(`cr-fetchhead-${slug}-refused`);
      let refusedHeads = 0;
      const refused = await openPrsHead(
        refusedFixture.root,
        refusedFixture.prSha,
        (args) => {
          if (args[0] !== "rev-parse" || args[1] !== "FETCH_HEAD") return undefined;
          refusedHeads += 1;
          return refusedHeads === 2 ? answer() : undefined;
        },
        false,
      );
      expect(refused.thrown).toBeInstanceOf(LoreError);
      expect(exitCodeFor(refused.thrown)).toBe(6);
      const input = (refused.thrown as LoreError).input as {
        coverage: { refsUnreadable: { reason: string }[] };
      };
      expect(
        input.coverage.refsUnreadable.some(
          (ref) => ref.reason.includes("`git rev-parse FETCH_HEAD`") && ref.reason.includes(named),
        ),
      ).toBe(true);
    }
  });

  test("with --allow-partial a killed FETCH_HEAD answer is named in the warning and the coverage, also in --json", async () => {
    const fixture = fetchedPrFixture("cr-fetchhead-json");
    const stdout = capture();
    const stderr = capture();
    let code: number | Promise<number> = 0;
    let heads = 0;
    await withInjectedGitAnswer(
      () =>
        (async () => {
          code = runQuery({
            root: fixture.root,
            output: { mode: "json", color: false },
            args: ["Body", "--across-refs", "--allow-partial"],
            stdout,
            stderr,
            crossRef: {
              forge: {
                listOpenPullRequests: async () => ({
                  ok: true,
                  repository: "opum-ai/lore-cli",
                  pullRequests: [{ number: 1, headRefName: "feature-1", headRefOid: fixture.prSha }],
                }),
              },
            },
          });
        })(),
      (args) => {
        if (args[0] !== "rev-parse" || args[1] !== "FETCH_HEAD") return undefined;
        heads += 1;
        return heads === 2 ? killedAnswer() : undefined;
      },
    );
    expect(await code).toBe(0);
    const envelope = JSON.parse(stdout.text()) as {
      coverage: { complete: boolean; refsUnreadable: { reason: string }[] };
    };
    expect(envelope.coverage.complete).toBe(false);
    expect(
      envelope.coverage.refsUnreadable.some((ref) =>
        ref.reason.includes("`git rev-parse FETCH_HEAD` was terminated by SIGKILL"),
      ),
    ).toBe(true);
    expect(stderr.text()).toContain("`git rev-parse FETCH_HEAD` was terminated by SIGKILL");
  });

  test("a killed origin answer inside the forge discovery is incomplete coverage naming the killed git", async () => {
    // The open-PR population: hasRemote and resolve answer for real (anchor checks), then the
    // forge's OWN origin read — the second `remote get-url origin` — loses its answer.
    const run = async (root: string, allowPartial: boolean) => {
      let remoteCalls = 0;
      let thrown: unknown = null;
      let result: unknown = null;
      const warnings = new WarningCollector();
      await withInjectedGitAnswer(
        () =>
          (async () => {
            try {
              result = await loadCrossRef({
                root,
                selection: { mode: "open-prs", refs: [] },
                query: { text: "Body" },
                forge: realForgeAdapter(),
                warnings,
                allowPartial,
              });
            } catch (error) {
              thrown = error;
            }
          })(),
        (args) => {
          if (args[0] !== "remote") return undefined;
          remoteCalls += 1;
          return remoteCalls === 2 ? killedAnswer() : undefined;
        },
      );
      return { thrown, result, warnings: warnings.list(), remoteCalls };
    };

    const partial = await run(fetchableCrossRepo("cr-forge-partial"), true);
    expect(partial.thrown).toBeNull();
    expect(partial.remoteCalls).toBe(2);
    // The discovery failure is carried by the coverage object (the --json vehicle), never as a
    // claim that no origin remote is configured.
    const coverage = (partial.result as { coverage: { refsUnreadable: { reason: string }[] } }).coverage;
    expect(
      coverage.refsUnreadable.some((ref) =>
        ref.reason.includes("`git remote get-url origin` was terminated by SIGKILL"),
      ),
    ).toBe(true);
    expect(coverage.refsUnreadable.some((ref) => ref.reason.includes("no `origin` remote is configured"))).toBe(false);

    const refused = await run(fetchableCrossRepo("cr-forge-refused"), false);
    expect(refused.thrown).toBeInstanceOf(LoreError);
    expect(exitCodeFor(refused.thrown)).toBe(6);
    expect((refused.thrown as Error).message).toContain("`git remote get-url origin` was terminated by SIGKILL");
  });

  test("an empty origin answer inside the forge discovery is incomplete coverage naming it too", async () => {
    // A configured remote always prints its URL, so the forge's own origin read answers nothing
    // only when the answer was lost: incomplete coverage, never "no origin configured".
    let remoteCalls = 0;
    const warnings = new WarningCollector();
    let thrown: unknown = null;
    let result: unknown = null;
    await withInjectedGitAnswer(
      () =>
        (async () => {
          try {
            result = await loadCrossRef({
              root: fetchableCrossRepo("cr-forge-empty"),
              selection: { mode: "open-prs", refs: [] },
              query: { text: "Body" },
              forge: realForgeAdapter(),
              warnings,
              allowPartial: true,
            });
          } catch (error) {
            thrown = error;
          }
        })(),
      (args) => {
        if (args[0] !== "remote") return undefined;
        remoteCalls += 1;
        return remoteCalls === 2 ? emptyAnswer() : undefined;
      },
    );
    expect(thrown).toBeNull();
    expect(remoteCalls).toBe(2);
    const coverage = (result as { coverage: { refsUnreadable: { reason: string }[] } }).coverage;
    expect(
      coverage.refsUnreadable.some((ref) =>
        ref.reason.includes("`git remote get-url origin` ended well but gave no answer"),
      ),
    ).toBe(true);
    expect(coverage.refsUnreadable.some((ref) => ref.reason.includes("no `origin` remote is configured"))).toBe(false);
  });
});

// The indexed backend does not exist on Windows — the product answers "indexed retrieval is
// unsupported on this platform" before it asks git, so the killed-answer fallback never runs there.
// Gate like the other indexed suites do (indexed-retrieval/workspace-retrieval), naming the reason.
const nativeDescribe = process.platform === "win32" ? describe.skip : describe;

nativeDescribe(
  "the indexed fallback names the killed git — where the native indexed backend exists (retrieval.ts)",
  () => {
    test("query and graph answer with exit 0 and a warning naming the killed HEAD answer, also in --json", async () => {
      const root = freshRoot("rt-fallback");
      makeCheckRepo(root);
      for (const mode of ["plain", "json"] as const) {
        const out = capture();
        const err = capture();
        let code: number | Promise<number> = 0;
        await withInjectedGitAnswer(
          () =>
            (async () => {
              code = runQuery({
                root,
                args: ["Body"],
                output: { mode, color: false },
                stdout: out,
                stderr: err,
                retrieval: loadRetrievalGraph,
              });
            })(),
          (args) => (args[0] === "rev-parse" && args[1] === "HEAD" ? killedAnswer() : undefined),
        );
        expect(await code).toBe(0);
        expect(out.text()).toContain("reference/page");
        expect(err.text()).toContain("`git rev-parse HEAD` was terminated by SIGKILL");
        expect(err.text()).toContain("using the in-memory reference backend");
      }

      const graphOut = capture();
      const graphErr = capture();
      let graphCode: number | Promise<number> = 0;
      await withInjectedGitAnswer(
        () =>
          (async () => {
            graphCode = runGraph({
              root,
              output: { mode: "plain", color: false },
              args: [],
              stdout: graphOut,
              stderr: graphErr,
              retrieval: loadRetrievalGraph,
            });
          })(),
        (args) => (args[0] === "rev-parse" && args[1] === "HEAD" ? killedAnswer() : undefined),
      );
      expect(await graphCode).toBe(0);
      expect(graphErr.text()).toContain("`git rev-parse HEAD` was terminated by SIGKILL");
    });

    test("under the indexed policy the lost answer is the drift error, exit 6, nothing published", async () => {
      const root = freshRoot("rt-indexed");
      makeCheckRepo(root);
      let thrown: unknown = null;
      await withInjectedGitAnswer(
        () =>
          (async () => {
            try {
              await loadRetrievalGraph({ root, policy: "indexed" });
            } catch (error) {
              thrown = error;
            }
          })(),
        (args) => (args[0] === "rev-parse" && args[1] === "HEAD" ? killedAnswer() : undefined),
      );
      expect(thrown).toBeInstanceOf(GitAnswerError);
      expect(exitCodeFor(thrown)).toBe(6);
    });
  },
);

describe("the status-before-write question (backlog.ts)", () => {
  test("a killed status answer is a drift error naming the signal; an exit-0 empty one is the real 'clean'", async () => {
    const root = freshRoot("bl-status");
    makeCheckRepo(root);
    const adapter = createBacklogAdapter(() => {
      throw new Error("the backlog binary is never reached");
    }, root);

    await withInjectedGitAnswer(
      () => {
        const error = caught(() => adapter.assertWriteReady?.());
        expect(error).toBeInstanceOf(GitAnswerError);
        expect((error as Error).message).toBe(
          "`git status` was terminated by SIGKILL: lore could not commit backlog/ changes",
        );
        expect(exitCodeFor(error)).toBe(6);
      },
      (args) => (args[0] === "status" ? killedAnswer() : undefined),
    );

    await withInjectedGitAnswer(
      () => {
        // The output is not read and the exit code decides: an exit-0 empty answer IS "clean".
        expect(() => adapter.assertWriteReady?.()).not.toThrow();
      },
      (args) => (args[0] === "status" ? emptyAnswer() : undefined),
    );
  });
});

describe("the origin question (decision-ref.ts)", () => {
  /** A repo whose `origin` remote is written straight into `.git/config` (the fixture ruling: never `git remote add`). */
  function repoWithOrigin(slug: string): string {
    const root = freshRoot(slug);
    makeCheckRepo(root);
    appendFileSync(join(root, ".git", "config"), '[remote "origin"]\n\turl = git@github.com:opum-ai/lore-cli.git\n');
    return root;
  }

  test("a killed origin answer is the usage error naming the killed git, still exit 2", async () => {
    const root = repoWithOrigin("dr-killed");
    await withInjectedGitAnswer(
      () => {
        const error = caught(() => resolveDecisionQualifier({ root }));
        expect(error).toBeInstanceOf(LoreError);
        expect((error as LoreError).type).toBe("usage");
        expect(exitCodeFor(error)).toBe(2);
        expect((error as Error).message).toBe(
          "cannot qualify a decision id: `git remote get-url origin` was terminated by SIGKILL: could not read the repository's `origin` remote",
        );
      },
      (args) => (args[0] === "remote" ? killedAnswer() : undefined),
    );
  });

  test("an empty origin answer is the same usage error, still exit 2", async () => {
    const root = repoWithOrigin("dr-empty");
    await withInjectedGitAnswer(
      () => {
        const error = caught(() => resolveDecisionQualifier({ root }));
        expect(error).toBeInstanceOf(LoreError);
        expect((error as LoreError).type).toBe("usage");
        expect(exitCodeFor(error)).toBe(2);
        expect((error as Error).message).toContain(
          "cannot qualify a decision id: `git remote get-url origin` ended well but gave no answer",
        );
      },
      (args) => (args[0] === "remote" ? emptyAnswer() : undefined),
    );
  });

  test("a readable origin and a missing one still behave as before", () => {
    expect(resolveDecisionQualifier({ root: repoWithOrigin("dr-ok") })).toBe("lore-cli");
    const without = freshRoot("dr-none");
    makeCheckRepo(without);
    const error = caught(() => resolveDecisionQualifier({ root: without }));
    expect(error).toBeInstanceOf(LoreError);
    expect((error as LoreError).type).toBe("usage");
    expect((error as Error).message).toContain("no readable `origin` remote");
  });
});

describe("the history questions (git.ts)", () => {
  test("an empty HEAD answer is a drift error, never an empty sha export could publish", async () => {
    const root = freshRoot("h-head");
    makeCheckRepo(root);
    await withInjectedGitAnswer(
      () => {
        const error = caught(() => resolveHeadSha(root));
        expect(error).toBeInstanceOf(GitAnswerError);
        expect((error as Error).message).toBe(
          "`git rev-parse HEAD` ended well but gave no answer: could not resolve the repository's history",
        );
        expect(exitCodeFor(error)).toBe(6);
      },
      (args) => (args[0] === "rev-parse" && args[1] === "HEAD" ? emptyAnswer() : undefined),
    );
  });

  test("a correct HEAD answer still resolves the sha", () => {
    const root = freshRoot("h-head-ok");
    makeCheckRepo(root);
    expect(resolveHeadSha(root)).toMatch(/^[0-9a-f]{40}$/);
  });

  test("an empty symbolic-ref answer still means the unborn branch (exit code decides)", async () => {
    const root = freshRoot("h-unborn");
    write(root, "docs/index.md", "# Docs\n");
    initRepo(root); // no commits: HEAD is a well-formed symbolic ref whose target does not exist
    await withInjectedGitAnswer(
      () => {
        expect(resolveHeadSha(root)).toBeNull();
      },
      (args) => (args[0] === "symbolic-ref" ? emptyAnswer() : undefined),
    );
  });

  test("without git, HEAD resolution stays the uncaught error (exit 1), not a classified one", async () => {
    const root = freshRoot("h-nogit");
    makeCheckRepo(root);
    await withMissingGit(() => {
      const error = caught(() => resolveHeadSha(root));
      expect(error).not.toBeInstanceOf(LoreError);
      expect(exitCodeFor(error)).toBe(1);
    });
  });

  test("an empty HEAD-date answer is a drift error; a correct answer still resolves the date", async () => {
    const root = freshRoot("h-date");
    makeCheckRepo(root);
    expect(resolveHeadCommitDate(root)).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    await withInjectedGitAnswer(
      () => {
        const error = caught(() => resolveHeadCommitDate(root));
        expect(error).toBeInstanceOf(GitAnswerError);
        expect((error as Error).message).toBe(
          "`git show -s --format=%cI <HEAD>` ended well but gave no answer: could not resolve HEAD's commit date",
        );
        expect(exitCodeFor(error)).toBe(6);
      },
      (args) => (args[0] === "show" ? emptyAnswer() : undefined),
    );
  });

  test("an empty commit count is a drift error, no longer a parsed NaN", async () => {
    const root = freshRoot("h-count");
    makeCheckRepo(root);
    await withInjectedGitAnswer(
      () => {
        const error = caught(() => realGitAdapter(root).history({ to: "HEAD" }));
        expect(error).toBeInstanceOf(GitAnswerError);
        expect((error as Error).message).toBe(
          "`git rev-list --count` ended well but gave no answer: could not build log.md",
        );
        expect(exitCodeFor(error)).toBe(6);
      },
      (args) => (args[0] === "rev-list" ? emptyAnswer() : undefined),
    );
  });

  test("an empty log answer is legitimate exactly when the count says zero commits", async () => {
    const root = freshRoot("h-log");
    makeCheckRepo(root);
    await withInjectedGitAnswer(
      () => {
        expect(realGitAdapter(root).history({ to: "HEAD" })).toEqual([]);
      },
      (args) => (args.includes("log") ? emptyAnswer() : args.includes("rev-list") ? okAnswer("0\n") : undefined),
    );
  });

  test("a correct log answer still builds the one-commit history", () => {
    const root = freshRoot("h-log-ok");
    makeCheckRepo(root);
    const commits = realGitAdapter(root).history({ to: "HEAD" });
    expect(commits).toHaveLength(1);
    expect(commits[0]?.files).toEqual(["docs/index.md", "docs/reference/page.md"]);
  });

  test("an empty tracked-state answer still means tracked (exit code decides)", async () => {
    const root = freshRoot("h-tracked");
    makeCheckRepo(root);
    expect(gitTrackedState(root, "docs/index.md")).toBe("tracked");
    await withInjectedGitAnswer(
      () => {
        expect(gitTrackedState(root, "docs/index.md")).toBe("tracked");
      },
      (args) => (args[0] === "ls-files" ? emptyAnswer() : undefined),
    );
  });
});

describe("the lock questions (advisory-lock.ts)", () => {
  const lockPath = (root: string): string => advisoryLockPath(join(root, ".git"), "check-sync");
  const resultPath = (root: string): string => advisoryResultPath(join(root, ".git"), "check");

  /** Run `runLockedCommand` under the injected answers, recording the run stub's invocation. */
  async function lockedRun(
    root: string,
    answerFor: (args: readonly string[]) => ChildAnswer | undefined,
  ): Promise<{ thrown: unknown; ran: boolean; out: ReturnType<typeof capture>; err: ReturnType<typeof capture> }> {
    let thrown: unknown = null;
    let ran = false;
    const out = capture();
    const err = capture();
    await withInjectedGitAnswer(
      () =>
        (async () => {
          try {
            await runLockedCommand({
              root,
              command: "check",
              args: [],
              output: PLAIN,
              stdout: out,
              stderr: err,
              reusable: true,
              run: () => {
                ran = true;
                return 0;
              },
            });
          } catch (error) {
            thrown = error;
          }
        })(),
      answerFor,
    );
    return { thrown, ran, out, err };
  }

  const impossibleQuestions = [
    {
      slug: "common-dir",
      match: (args: readonly string[]) => args[0] === "rev-parse" && args[1] === "--git-common-dir",
      killedText:
        "`git rev-parse --git-common-dir` was terminated by SIGKILL: could not find the repository's common directory to take the check/sync lock",
    },
    {
      slug: "top-folder",
      match: (args: readonly string[]) => args[0] === "rev-parse" && args[1] === "--show-toplevel",
      killedText:
        "`git rev-parse --show-toplevel` was terminated by SIGKILL: could not compute the tree hash for the check/sync lock",
    },
    {
      slug: "head",
      match: (args: readonly string[]) => args[0] === "rev-parse" && args[1] === "HEAD",
      killedText:
        "`git rev-parse HEAD` was terminated by SIGKILL: could not compute the tree hash for the check/sync lock",
    },
    {
      slug: "date",
      match: (args: readonly string[]) => args[0] === "show" && args[1] === "-s" && args[3] === "HEAD",
      killedText:
        "`git show -s --format=%cI HEAD` was terminated by SIGKILL: could not compute the tree hash for the check/sync lock",
    },
    {
      // OCTX-970 part 2: the index-path question that points the diff's forced refresh away from
      // the real index is judged like every other question.
      slug: "index-path",
      match: (args: readonly string[]) => args[0] === "rev-parse" && args[1] === "--git-path",
      killedText:
        "`git rev-parse --git-path index` was terminated by SIGKILL: could not compute the tree hash for the check/sync lock",
    },
  ] as const;

  for (const question of impossibleQuestions) {
    test(`a killed ${question.slug} answer stops the command before anything is written`, async () => {
      const root = freshRoot(`l-${question.slug}-killed`);
      makeCheckRepo(root);
      const result = await lockedRun(root, (args) => (question.match(args) ? killedAnswer() : undefined));
      expect(result.thrown).toBeInstanceOf(GitAnswerError);
      expect(exitCodeFor(result.thrown)).toBe(6);
      expect((result.thrown as Error).message).toBe(question.killedText);
      expect(result.ran).toBe(false);
      expect(result.out.text()).toBe("");
      expect(result.err.text()).toBe("");
      expect(existsSync(lockPath(root))).toBe(false);
      expect(existsSync(resultPath(root))).toBe(false);
    });

    test(`an empty ${question.slug} answer stops the command before anything is written`, async () => {
      const root = freshRoot(`l-${question.slug}-empty`);
      makeCheckRepo(root);
      const result = await lockedRun(root, (args) => (question.match(args) ? emptyAnswer() : undefined));
      expect(result.thrown).toBeInstanceOf(GitAnswerError);
      expect(exitCodeFor(result.thrown)).toBe(6);
      expect((result.thrown as Error).message).toContain("ended well but gave no answer");
      expect(result.ran).toBe(false);
      expect(result.out.text()).toBe("");
      expect(result.err.text()).toBe("");
      expect(existsSync(lockPath(root))).toBe(false);
      expect(existsSync(resultPath(root))).toBe(false);
    });
  }

  test("an empty top-folder answer on the rehash releases the taken lock and leaves no lock file", async () => {
    const root = freshRoot("l-rehash-empty");
    makeCheckRepo(root);
    let seen = 0;
    const result = await lockedRun(root, (args) => {
      if (args[0] !== "rev-parse" || args[1] !== "--show-toplevel") return undefined;
      seen += 1;
      return seen === 2 ? emptyAnswer() : undefined;
    });
    expect(result.thrown).toBeInstanceOf(GitAnswerError);
    expect(result.ran).toBe(false);
    expect(existsSync(lockPath(root))).toBe(false);
    expect(existsSync(resultPath(root))).toBe(false);
  });

  test("a killed diff or untracked answer is a drift error; the command never runs", async () => {
    for (const [slug, match] of [
      ["diff", (args: readonly string[]) => args[2] === "diff"],
      ["untracked", (args: readonly string[]) => args[0] === "status"],
    ] as const) {
      const root = freshRoot(`l-${slug}-killed`);
      makeCheckRepo(root);
      const result = await lockedRun(root, (args) => (match(args) ? killedAnswer() : undefined));
      expect(result.thrown).toBeInstanceOf(GitAnswerError);
      expect(exitCodeFor(result.thrown)).toBe(6);
      expect((result.thrown as Error).message).toContain("terminated by SIGKILL");
      expect(result.ran).toBe(false);
      expect(result.out.text()).toBe("");
      expect(result.err.text()).toBe("");
      expect(existsSync(resultPath(root))).toBe(false);
      expect(existsSync(lockPath(root))).toBe(false);
    }
  });

  test("an empty exit-0 diff answer reads as 'no differences' even with a changed tracked file", async () => {
    const root = freshRoot("l-diff-empty-ok");
    makeCheckRepo(root);
    writeFileSync(join(root, "docs", "reference", "page.md"), REF("Page", "Body changed."));
    const result = await lockedRun(root, (args) => (args[2] === "diff" ? emptyAnswer() : undefined));
    expect(result.thrown).toBeNull();
    expect(result.ran).toBe(true);
    expect(existsSync(resultPath(root))).toBe(true);
  });

  test("a diff that reports differences (exit 1) but gave no output is a drift error", async () => {
    const root = freshRoot("l-diff-exit1-empty");
    makeCheckRepo(root);
    writeFileSync(join(root, "docs", "reference", "page.md"), REF("Page", "Body changed."));
    const exitOneEmpty: ChildAnswer = {
      exitCode: 1,
      signal: null,
      stdout: Buffer.alloc(0),
      stderr: Buffer.alloc(0),
      pid: 1,
    };
    const result = await lockedRun(root, (args) => (args[2] === "diff" ? exitOneEmpty : undefined));
    expect(result.thrown).toBeInstanceOf(GitAnswerError);
    expect(exitCodeFor(result.thrown)).toBe(6);
    expect((result.thrown as Error).message).toBe(
      "`git diff HEAD --binary --no-color --no-ext-diff --no-textconv --exit-code` reported differences (exit 1) but gave no output: could not compute the tree hash for the check/sync lock",
    );
    expect(result.ran).toBe(false);
    expect(existsSync(resultPath(root))).toBe(false);
    expect(existsSync(lockPath(root))).toBe(false);
  });

  test("on the unborn branch, diff --cached with staged files, exit 1 and no output, is a drift error", async () => {
    const root = freshRoot("l-unborn-diff-exit1-empty");
    write(root, ".opum/context/config.toml", 'root = "docs"\n');
    write(root, "docs/index.md", "# Docs\n");
    initRepo(root); // no commits
    gitRun(root, ["add", "-A"]);
    const exitOneEmpty: ChildAnswer = {
      exitCode: 1,
      signal: null,
      stdout: Buffer.alloc(0),
      stderr: Buffer.alloc(0),
      pid: 1,
    };
    const result = await lockedRun(root, (args) => (args[2] === "diff" ? exitOneEmpty : undefined));
    expect(result.thrown).toBeInstanceOf(GitAnswerError);
    expect(exitCodeFor(result.thrown)).toBe(6);
    expect((result.thrown as Error).message).toBe(
      "`git diff --cached --binary --no-color --no-ext-diff --no-textconv --exit-code` reported differences (exit 1) but gave no output: could not compute the tree hash for the check/sync lock",
    );
    expect(result.ran).toBe(false);
    expect(existsSync(resultPath(root))).toBe(false);
    expect(existsSync(lockPath(root))).toBe(false);
  });

  test("on the unborn branch a killed diff --cached is a drift error; an exit-0 empty one is the empty index", async () => {
    const unborn = (slug: string): string => {
      const root = freshRoot(slug);
      write(root, ".opum/context/config.toml", 'root = "docs"\n');
      write(root, "docs/index.md", "# Docs\n");
      initRepo(root); // no commits: the hash asks for the index diff
      return root;
    };
    const killedRoot = unborn("l-unborn-diff-killed");
    const killed = await lockedRun(killedRoot, (args) => (args[2] === "diff" ? killedAnswer() : undefined));
    expect(killed.thrown).toBeInstanceOf(GitAnswerError);
    expect(exitCodeFor(killed.thrown)).toBe(6);
    expect((killed.thrown as Error).message).toContain("git diff --cached");
    expect(killed.ran).toBe(false);

    const emptyRoot = unborn("l-unborn-diff-empty");
    const empty = await lockedRun(emptyRoot, (args) => (args[2] === "diff" ? emptyAnswer() : undefined));
    expect(empty.thrown).toBeNull();
    expect(empty.ran).toBe(true);
  });

  test("with an untracked file present, a killed, empty or headerless untracked answer is a drift error", async () => {
    const untrackedRoot = (slug: string): string => {
      const root = freshRoot(slug);
      makeCheckRepo(root);
      write(root, "docs/untracked.md", "# New\n");
      return root;
    };
    const killedRoot = untrackedRoot("l-untracked-answers-killed");
    const killed = await lockedRun(killedRoot, (args) => (args[0] === "status" ? killedAnswer() : undefined));
    expect(killed.thrown).toBeInstanceOf(GitAnswerError);
    expect(exitCodeFor(killed.thrown)).toBe(6);
    expect(killed.ran).toBe(false);

    const emptyRoot = untrackedRoot("l-untracked-answers-empty");
    const empty = await lockedRun(emptyRoot, (args) => (args[0] === "status" ? emptyAnswer() : undefined));
    expect(empty.thrown).toBeInstanceOf(GitAnswerError);
    expect(exitCodeFor(empty.thrown)).toBe(6);
    expect((empty.thrown as Error).message).toContain("ended well but gave no answer");
    expect(empty.ran).toBe(false);

    // An answer with entries but without the `# branch.…` header was lost, not "no untracked files".
    const headerlessRoot = untrackedRoot("l-untracked-answers-headerless");
    const headerless = await lockedRun(headerlessRoot, (args) =>
      args[0] === "status" ? okAnswer("? docs/untracked.md\0") : undefined,
    );
    expect(headerless.thrown).toBeInstanceOf(GitAnswerError);
    expect(exitCodeFor(headerless.thrown)).toBe(6);
    expect(headerless.ran).toBe(false);
  });

  test("a clean tree's valid empty diff still runs, publishes, and a concurrent waiter reuses it", async () => {
    const root = freshRoot("l-clean-reuse");
    makeCheckRepo(root);
    let holderRan = false;
    let waiterRan = false;
    let holderComputing: () => void = () => {};
    const computing = new Promise<void>((resolve) => {
      holderComputing = resolve;
    });
    let releaseHolder: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      releaseHolder = resolve;
    });
    const options = {
      root,
      command: "check" as const,
      args: [] as readonly string[],
      output: PLAIN,
      stdout: capture(),
      stderr: capture(),
      reusable: true,
    };
    const holder = runLockedCommand({
      ...options,
      run: async () => {
        holderRan = true;
        holderComputing();
        await gate; // hold the lock while the waiter contends
        return 0;
      },
    });
    await computing; // the holder holds the lock and is computing
    const waiter = runLockedCommand({
      ...options,
      run: () => {
        waiterRan = true;
        return 0;
      },
    });
    await Bun.sleep(150); // let the waiter enter and poll
    releaseHolder();
    expect(await holder).toBe(0);
    expect(await waiter).toBe(0);
    expect(holderRan).toBe(true);
    expect(waiterRan).toBe(false); // the waiter reused the holder's clean-tree result
    expect(existsSync(resultPath(root))).toBe(true);
  });

  test("the unborn branch still hashes the index and runs (exactly as today)", async () => {
    const root = freshRoot("l-unborn");
    write(root, ".opum/context/config.toml", 'root = "docs"\n');
    write(root, "docs/index.md", "# Docs\n");
    initRepo(root); // no commits
    const result = await lockedRun(root, () => undefined);
    expect(result.thrown).toBeNull();
    expect(result.ran).toBe(true);
  });

  test("outside a repository and without git the command still runs unlocked, silently", async () => {
    const plain = freshRoot("l-plain");
    const plainRun = await lockedRun(plain, () => undefined);
    expect(plainRun.thrown).toBeNull();
    expect(plainRun.ran).toBe(true);
    expect(plainRun.err.text()).toBe("");

    const root = freshRoot("l-nogit");
    makeCheckRepo(root);
    let thrown: unknown = null;
    let ran = false;
    await withMissingGit(() =>
      (async () => {
        try {
          await runLockedCommand({
            root,
            command: "check",
            args: [],
            output: PLAIN,
            stdout: capture(),
            stderr: capture(),
            reusable: true,
            run: () => {
              ran = true;
              return 0;
            },
          });
        } catch (error) {
          thrown = error;
        }
      })(),
    );
    expect(thrown).toBeNull();
    expect(ran).toBe(true);
  });

  test("a refused-ownership answer to a hash question stays no-reuse, not an error", async () => {
    // The judged questions only throw for a KILLED child or an exit-0 empty answer; a non-zero
    // exit (safe.directory refusal, permissions) keeps today's "cannot describe the tree" null.
    const root = freshRoot("l-refused");
    makeCheckRepo(root);
    // The common-folder question must answer, so the run really reaches the hash questions, and
    // the top-folder question then refuses as a safe.directory refusal would.
    const refusing = (cwd: string, args: readonly string[]): ReturnType<typeof realGitRunner> => {
      if (args[0] === "rev-parse" && args[1] === "--show-toplevel") {
        return { ok: false, stdout: "", stderr: "fatal: detected dubious ownership in repository at '/x'" };
      }
      return realGitRunner(cwd, args);
    };
    let ran = false;
    const code = await runLockedCommand({
      root,
      command: "check",
      args: [],
      output: PLAIN,
      stdout: capture(),
      stderr: capture(),
      reusable: true,
      git: refusing,
      run: () => {
        ran = true;
        return 0;
      },
    });
    expect(code).toBe(0);
    expect(ran).toBe(true);
  });
});

describe("the untracked paths and the hash they feed", () => {
  /** The untracked paths of the new question: the `? ` records of the porcelain-v2 status list. */
  function statusUntracked(root: string, configArgs: string[] = []): string[] {
    return gitRun(root, [
      ...configArgs,
      "status",
      "--porcelain=v2",
      "--branch",
      "--untracked-files=all",
      "--no-renames",
      "-z",
    ])
      .split("\0")
      .filter((record) => record.startsWith("? "))
      .map((record) => record.slice(2));
  }

  /** The untracked paths of the old question: `git ls-files --others --exclude-standard -z`. */
  function lsUntracked(root: string): string[] {
    return gitRun(root, ["ls-files", "--others", "--exclude-standard", "-z"])
      .split("\0")
      .filter((path) => path !== "");
  }

  const hashOf = (root: string): string =>
    commandInputHash({
      root,
      command: "check",
      args: [],
      mode: "plain",
      stdoutColor: false,
      stderrColor: false,
    }) as string;

  test("the same paths, in the same order, for odd names, ignored folders and user settings", () => {
    const root = freshRoot("paths-parity");
    makeCheckRepo(root);
    write(root, "space name.md", "s\n");
    // Windows does not allow a line break in a file name.
    if (process.platform !== "win32") write(root, "line1\nline2.md", "l\n");
    write(root, "äöü.md", "u\n");
    write(root, "untracked-folder/one.md", "1\n");
    write(root, "untracked-folder/two.md", "2\n");
    write(root, "ignored/secret.md", "i\n");
    write(root, ".gitignore", "ignored/\n");
    const expected = lsUntracked(root);
    expect(expected.length).toBeGreaterThan(0);
    expect(statusUntracked(root)).toEqual(expected);
    expect(statusUntracked(root, ["-c", "status.showUntrackedFiles=no"])).toEqual(expected);
    expect(statusUntracked(root, ["-c", "status.relativePaths=true"])).toEqual(expected);
    expect(statusUntracked(root, ["-c", "status.relativePaths=false"])).toEqual(expected);
    expect(statusUntracked(root, ["-c", "core.quotePath=true"])).toEqual(expected);
    expect(statusUntracked(root, ["-c", "core.quotePath=false"])).toEqual(expected);
  });

  test("with diff.autoRefreshIndex=false, a file with a new time only is no lost answer", async () => {
    const root = freshRoot("hash-new-time");
    makeCheckRepo(root);
    gitRun(root, ["config", "diff.autoRefreshIndex", "false"]);
    const before = hashOf(root);

    utimesSync(join(root, "docs", "reference", "page.md"), new Date("2001-01-01"), new Date("2001-01-01"));
    // Control: without the refresh this Git reports differences and prints nothing, asked with the
    // lock's own flags.
    const control = spawnSync(
      REAL_GIT,
      [
        "-c",
        "diff.autoRefreshIndex=false",
        "diff",
        "HEAD",
        "--binary",
        "--no-color",
        "--no-ext-diff",
        "--no-textconv",
        "--exit-code",
      ],
      { cwd: root, encoding: "utf8", env: setupEnv },
    );
    expect(control.status).toBe(1);
    expect(control.stdout).toBe("");

    const result = await runCli(root, ["check", "--json"]);
    expect(result.stderr).toBe("");
    expect(result.code).toBe(0);
    expect(hashOf(root)).toBe(before);
  });

  test("an unchanged tree hashes the same twice; one changed byte in a tracked or untracked file changes it", () => {
    const root = freshRoot("hash-stable");
    makeCheckRepo(root);
    write(root, "docs/untracked.md", "# New\n");
    const first = hashOf(root);
    expect(
      commandInputHash({ root, command: "check", args: [], mode: "plain", stdoutColor: false, stderrColor: false }),
    ).toBe(first);

    const page = join(root, "docs", "reference", "page.md");
    const original = readFileSync(page, "utf8");
    writeFileSync(page, original.replace("Body.", "Body changed."));
    const edited = hashOf(root);
    expect(edited).not.toBeNull();
    expect(edited).not.toBe(first);

    writeFileSync(page, original);
    expect(hashOf(root)).toBe(first);

    writeFileSync(join(root, "docs", "untracked.md"), "# Changed\n");
    expect(hashOf(root)).not.toBe(first);
  });
});

// The git wrappers are shell scripts, so none of these can run on Windows.
describe.skipIf(process.platform === "win32")("the real CLI with a git stand-in that kills itself", () => {
  const bin = join(BASE, "kill-bin");
  mkdirSync(bin, { recursive: true });
  const shQuote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`;
  writeFileSync(
    join(bin, "git"),
    `#!/bin/sh
if [ -n "$OCTX970_KILL" ]; then
  case "$*" in
    *"$OCTX970_KILL"*)
      n="0"
      if [ -n "$OCTX970_KILL_STATE" ]; then
        printf 'x\\n' >> "$OCTX970_KILL_STATE"
        n=$(wc -l < "$OCTX970_KILL_STATE" | tr -d ' ')
      fi
      if [ -z "$OCTX970_KILL_NTH" ] || [ "$n" = "$OCTX970_KILL_NTH" ]; then
        kill -KILL $$
      fi
      ;;
  esac
fi
exec ${shQuote(REAL_GIT)} "$@"
`,
  );
  chmodSync(join(bin, "git"), 0o755);

  async function runKillCli(
    root: string,
    args: readonly string[],
    kill: { pattern: string; nth?: number },
  ): Promise<{ code: number; stdout: string; stderr: string }> {
    const state = join(BASE, `kill-state-${Math.random().toString(36).slice(2)}`);
    writeFileSync(state, "");
    const result = await runCli(root, args, {
      PATH: `${bin}:${process.env.PATH ?? ""}`,
      OCTX970_KILL: kill.pattern,
      OCTX970_KILL_STATE: state,
      ...(kill.nth === undefined ? {} : { OCTX970_KILL_NTH: String(kill.nth) }),
    });
    rmSync(state, { force: true });
    return result;
  }

  test("a killed ignored-files answer exits 6 and changes nothing", async () => {
    const root = freshRoot("k-ignored");
    makeIgnoredLinkRepo(root);
    const before = snapshot(root);
    const result = await runKillCli(root, ["check", "--json"], { pattern: "status --porcelain=v1" });
    expect(result.code).toBe(6);
    const error = errorEnvelope(result.stderr);
    expect(error.error_type).toBe("drift");
    expect(error.message).toBe(
      "`git status --porcelain=v1 --branch --ignored=matching` was terminated by SIGKILL: could not tell which files git ignores",
    );
    expect(snapshot(root)).toEqual(before);
  });

  test("a killed common-folder answer exits 6, leaves no lock and writes nothing", async () => {
    const root = freshRoot("k-common");
    makeCheckRepo(root);
    const before = snapshot(root);
    const result = await runKillCli(root, ["check", "--json"], { pattern: "rev-parse --git-common-dir" });
    expect(result.code).toBe(6);
    const error = errorEnvelope(result.stderr);
    expect(error.error_type).toBe("drift");
    expect(error.message).toBe(
      "`git rev-parse --git-common-dir` was terminated by SIGKILL: could not find the repository's common directory to take the check/sync lock",
    );
    expect(existsSync(advisoryLockPath(join(root, ".git"), "check-sync"))).toBe(false);
    expect(existsSync(advisoryResultPath(join(root, ".git"), "check"))).toBe(false);
    expect(snapshot(root)).toEqual(before);
  });

  test("a killed top-folder answer exits 6 and writes nothing", async () => {
    const root = freshRoot("k-top");
    makeCheckRepo(root);
    const before = snapshot(root);
    const result = await runKillCli(root, ["check", "--json"], { pattern: "rev-parse --show-toplevel" });
    expect(result.code).toBe(6);
    expect(errorEnvelope(result.stderr).message).toBe(
      "`git rev-parse --show-toplevel` was terminated by SIGKILL: could not compute the tree hash for the check/sync lock",
    );
    expect(snapshot(root)).toEqual(before);
  });

  test("a killed HEAD answer exits 6 and writes nothing", async () => {
    const root = freshRoot("k-head");
    makeCheckRepo(root);
    const before = snapshot(root);
    const result = await runKillCli(root, ["check", "--json"], { pattern: "rev-parse HEAD", nth: 1 });
    expect(result.code).toBe(6);
    expect(errorEnvelope(result.stderr).message).toBe(
      "`git rev-parse HEAD` was terminated by SIGKILL: could not compute the tree hash for the check/sync lock",
    );
    expect(snapshot(root)).toEqual(before);
  });

  test("a killed HEAD-date answer exits 6 and writes nothing", async () => {
    const root = freshRoot("k-date");
    makeCheckRepo(root);
    const before = snapshot(root);
    const result = await runKillCli(root, ["check", "--json"], { pattern: "show -s --format=%cI HEAD", nth: 1 });
    expect(result.code).toBe(6);
    expect(errorEnvelope(result.stderr).message).toBe(
      "`git show -s --format=%cI HEAD` was terminated by SIGKILL: could not compute the tree hash for the check/sync lock",
    );
    expect(snapshot(root)).toEqual(before);
  });

  test("a killed diff HEAD with a changed tracked file exits 6 and writes nothing", async () => {
    const root = freshRoot("k-diff-head");
    makeCheckRepo(root);
    write(root, "docs/reference/page.md", REF("Page", "Body changed."));
    const before = snapshot(root);
    const result = await runKillCli(root, ["check", "--json"], { pattern: "diff HEAD" });
    expect(result.code).toBe(6);
    const error = errorEnvelope(result.stderr);
    expect(error.error_type).toBe("drift");
    expect(error.message).toBe(
      "`git diff HEAD --binary --no-color --no-ext-diff --no-textconv --exit-code` was terminated by SIGKILL: could not compute the tree hash for the check/sync lock",
    );
    expect(existsSync(advisoryResultPath(join(root, ".git"), "check"))).toBe(false);
    expect(existsSync(advisoryLockPath(join(root, ".git"), "check-sync"))).toBe(false);
    expect(snapshot(root)).toEqual(before);
  });

  test("a killed diff --cached on the unborn branch exits 6 and writes nothing", async () => {
    const root = freshRoot("k-diff-cached");
    write(root, ".opum/context/config.toml", 'root = "docs"\n');
    write(root, "docs/index.md", "# Docs\n");
    initRepo(root); // no commits: the hash asks for the index diff
    const before = snapshot(root);
    const result = await runKillCli(root, ["check", "--json"], { pattern: "diff --cached" });
    expect(result.code).toBe(6);
    expect(errorEnvelope(result.stderr).message).toBe(
      "`git diff --cached --binary --no-color --no-ext-diff --no-textconv --exit-code` was terminated by SIGKILL: could not compute the tree hash for the check/sync lock",
    );
    expect(snapshot(root)).toEqual(before);
  });

  test("a killed untracked answer with an untracked file exits 6 and writes nothing", async () => {
    const root = freshRoot("k-untracked");
    makeCheckRepo(root);
    write(root, "docs/untracked.md", "# New\n");
    const before = snapshot(root);
    const result = await runKillCli(root, ["check", "--json"], { pattern: "status --porcelain=v2" });
    expect(result.code).toBe(6);
    expect(errorEnvelope(result.stderr).message).toBe(
      "`git status --porcelain=v2 --branch --untracked-files=all --no-renames -z` was terminated by SIGKILL: could not compute the tree hash for the check/sync lock",
    );
    expect(existsSync(advisoryResultPath(join(root, ".git"), "check"))).toBe(false);
    expect(existsSync(advisoryLockPath(join(root, ".git"), "check-sync"))).toBe(false);
    expect(snapshot(root)).toEqual(before);
  });

  test("a killed HEAD answer publishes nothing from export", async () => {
    const root = freshRoot("k-export");
    makeCheckRepo(root);
    const clean = await runKillCli(root, ["export", "--json"], { pattern: "nothing-matches" });
    expect(clean.code).toBe(0);
    expect(clean.stdout).toContain('"projection.export"');
    const before = snapshot(root);
    const result = await runKillCli(root, ["export", "--json"], { pattern: "rev-parse HEAD" });
    expect(result.code).toBe(6);
    expect(result.stdout).toBe("");
    expect(errorEnvelope(result.stderr).message).toBe(
      "`git rev-parse HEAD` was terminated by SIGKILL: could not resolve the repository's history",
    );
    expect(snapshot(root)).toEqual(before);
  });

  test("a killed ignored-files answer through agents writes no bridge file and exits 6", async () => {
    const root = freshRoot("k-agents");
    makeIgnoredLinkRepo(root);
    write(
      root,
      "docs/constitution.md",
      "---\ntype: Constitution\ntitle: C\nsummary: C.\nversion: 1.0.0\n---\n\n# C\n\n## Principles\n\n### P1\n\n- rule: MUST do right\n",
    );
    write(root, "docs/.gitignore", "secret.md\nconstitution.md\n");
    gitRun(root, ["add", "-A"]);
    gitRun(root, ["commit", "-qm", "constitution ignored"]);
    const before = snapshot(root);
    const result = await runKillCli(root, ["agents", "--json"], { pattern: "status --porcelain=v1" });
    expect(result.code).toBe(6);
    expect(errorEnvelope(result.stderr).message).toContain(
      "`git status --porcelain=v1 --branch --ignored=matching` was terminated by SIGKILL",
    );
    expect(snapshot(root)).toEqual(before);
  });
});
