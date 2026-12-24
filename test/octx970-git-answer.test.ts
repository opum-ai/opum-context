/**
 * OCTX-970: one judgement of a finished git child's answer.
 *
 * For every git question this change touches — history, the commit count, HEAD, the unborn-branch
 * disambiguator, HEAD's date, tracked-state, the ignored-files list, and the lock's common-folder,
 * top-folder, HEAD, date, diff and untracked-list questions — a killed answer and an impossible
 * empty answer end the command with the `drift` error (exit 6) before anything is written, while
 * an empty answer that IS a real answer (the ignored-files list, an exit-0 diff), a correct
 * answer, and the four unchanged conditions (no git installed, not a repository, the unborn
 * branch, refused ownership) behave exactly as before.
 *
 * Two transports: the POSIX-only tests run the real CLI with a shell-script git stand-in that
 * kills itself; the childAnswer-injection tests run in-process on every platform, including
 * Windows, where the shell stand-ins cannot run.
 */
import { afterAll, describe, expect, spyOn, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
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
import { join } from "node:path";
import type { ChildAnswer } from "../src/adapters/child-answer";
import * as childAnswerModule from "../src/adapters/child-answer";
import { gitTrackedState, realGitAdapter, resolveHeadCommitDate, resolveHeadSha } from "../src/adapters/git";
import { GitAnswerError, judgeGitAnswer } from "../src/adapters/git-answer";
import { runLockedCommand } from "../src/commands/advisory-run";
import { runCheck } from "../src/commands/check";
import { gitIgnoredEntries } from "../src/commands/discover";
import { advisoryLockPath, advisoryResultPath, commandInputHash, realGitRunner } from "../src/core/advisory-lock";
import { exitCodeFor, LoreError } from "../src/errors";
import type { OutputContext } from "../src/output";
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
  answerFor: (args: readonly string[]) => ChildAnswer | undefined,
): Promise<void> {
  const real = childAnswerModule.childAnswer;
  const spy = spyOn(childAnswerModule, "childAnswer").mockImplementation((command, args, options) => {
    if (command === "git") {
      const answer = answerFor(args);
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
  test("a killed answer is a drift error; an empty answer stays a real empty list", async () => {
    const root = freshRoot("d-ignored");
    makeIgnoredLinkRepo(root);
    const docs = join(root, "docs");
    // Control: the real answer names secret.md as ignored.
    expect(gitIgnoredEntries(docs)?.has("reference/secret.md")).toBe(true);

    await withInjectedGitAnswer(
      () => {
        const error = caught(() => gitIgnoredEntries(docs));
        expect(error).toBeInstanceOf(GitAnswerError);
        expect((error as Error).message).toBe(
          "`git ls-files --others --ignored` was terminated by SIGKILL: could not tell which files git ignores",
        );
        expect(exitCodeFor(error)).toBe(6);
      },
      (args) => (args[0] === "ls-files" ? killedAnswer() : undefined),
    );

    await withInjectedGitAnswer(
      () => {
        expect(gitIgnoredEntries(docs)).toEqual(new Set());
      },
      (args) => (args[0] === "ls-files" ? emptyAnswer() : undefined),
    );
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
      (args) => (args[0] === "ls-files" && args[1] === "--others" ? killedAnswer() : undefined),
    );
    expect(thrown).toBeInstanceOf(GitAnswerError);
    expect(exitCodeFor(thrown)).toBe(6);
    expect(snapshot(root)).toEqual(before);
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
    const result = await runKillCli(root, ["check", "--json"], { pattern: "ls-files --others --ignored" });
    expect(result.code).toBe(6);
    const error = errorEnvelope(result.stderr);
    expect(error.error_type).toBe("drift");
    expect(error.message).toBe(
      "`git ls-files --others --ignored` was terminated by SIGKILL: could not tell which files git ignores",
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
});
