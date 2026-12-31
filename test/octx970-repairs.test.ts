/**
 * OCTX-970, repairs after the second review:
 *
 * 1. the interactive `init` asks which files git ignores before its first write, and never after;
 * 2. the private index copy keeps the index's age, so a same-second edit is still read again;
 * 3. the user's hooks and filters keep their character set, and `git add`/`git commit` get the
 *    user's environment untouched;
 * 4. a cross-ref answer that exits 0 names the killed git on stderr and in `--json` `warnings`.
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
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChildAnswer } from "../src/adapters/child-answer";
import * as childAnswerModule from "../src/adapters/child-answer";
import { gitFilterDrivers, gitQuestionEnv } from "../src/adapters/git";
import { GitAnswerError } from "../src/adapters/git-answer";
import { runLockedCommand } from "../src/commands/advisory-run";
import { runCheck } from "../src/commands/check";
import { type InitPrompter, runInit } from "../src/commands/init";
import { runQuery } from "../src/commands/query";
import { exitCodeFor, LoreError } from "../src/errors";
import { bunGitSpawn, commitBacklogIfDirty } from "../src/state";
import { capture } from "./helpers";

const BASE = mkdtempSync(join(tmpdir(), "octx970-repairs-"));
const HOME = join(BASE, "home");
mkdirSync(HOME, { recursive: true });
afterAll(() => rmSync(BASE, { recursive: true, force: true }));

const gitEnv: Record<string, string | undefined> = {
  ...process.env,
  HOME,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_TERMINAL_PROMPT: "0",
};

function git(root: string, args: readonly string[]): string {
  const proc = spawnSync("git", [...args], { cwd: root, encoding: "utf8", env: gitEnv });
  if (proc.status !== 0) throw new Error(`git ${args.join(" ")}: ${proc.stderr}`);
  return proc.stdout;
}

function freshRoot(slug: string): string {
  const root = join(BASE, slug);
  mkdirSync(root, { recursive: true });
  return root;
}

function write(root: string, rel: string, content: string): void {
  mkdirSync(join(root, rel, ".."), { recursive: true });
  writeFileSync(join(root, rel), content);
}

function initRepo(root: string): void {
  git(root, ["init", "-q"]);
  git(root, ["config", "user.email", "t@example.test"]);
  git(root, ["config", "user.name", "T"]);
}

function commitAll(root: string): void {
  git(root, ["add", "-A"]);
  git(root, ["commit", "-qm", "c"]);
}

function snapshot(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === ".git") continue;
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else out[path.slice(root.length + 1)] = readFileSync(path, "utf8");
    }
  };
  walk(root);
  return out;
}

const killedAnswer = (): ChildAnswer => ({
  exitCode: null,
  signal: "SIGKILL",
  stdout: Buffer.alloc(0),
  stderr: Buffer.alloc(0),
  pid: 1,
});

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

const REF = (title: string, body: string) =>
  `---\ntype: Reference\ntitle: ${title}\nsummary: A ref.\n---\n\n# ${title}\n\n${body}\n`;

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

const isIgnoredQuestion = (args: readonly string[]): boolean =>
  args.includes("status") && args.includes("--ignored=matching");

describe("interactive init asks about ignored files before its first write", () => {
  const prompter = (bridges: readonly string[]): InitPrompter => ({
    confirm: async (question, defaultValue) => (question.includes("git repository") ? true : defaultValue),
    choose: async (_question, _choices, defaultValue) => defaultValue,
    ask: async (_question, defaultValue) => defaultValue,
    multiselect: async () => [...bridges],
    close: () => {},
  });

  const wizard = (root: string, bridges: readonly string[]) =>
    runInit({
      root,
      output: { mode: "json", color: false },
      stdout: capture(),
      stderr: capture(),
      stdinIsTTY: true,
      stderrIsTTY: true,
      args: [],
      prompter: prompter(bridges),
      agentAvailability: () => ({ claude: true, codex: true }),
      trackerEnvironment: () => [],
      adapter: {
        probe: async () => ({ version: "9.9.9" }),
      } as never,
    });

  /** `existing`: a bundle with an ignored Constitution. `fresh`: nothing but a repository. */
  function repo(slug: string, kind: "existing" | "fresh"): string {
    const root = freshRoot(slug);
    if (kind === "existing") {
      write(root, ".opum/context/config.toml", 'root = "docs"\n');
      write(root, "docs/index.md", "# Docs\n");
      write(root, "docs/.gitignore", "constitution.md\n");
      write(root, "docs/constitution.md", CONSTITUTION);
    } else {
      write(root, "README.md", "# R\n");
    }
    initRepo(root);
    commitAll(root);
    return root;
  }

  for (const kind of ["existing", "fresh"] as const) {
    for (const bridge of ["claude", "codex"] as const) {
      test(`a killed ignored-files answer: ${kind} folder, ${bridge} ticked, exit 6 and nothing written`, async () => {
        const root = repo(`wiz-${kind}-${bridge}`, kind);
        const before = snapshot(root);
        let thrown: unknown = null;
        await withInjectedGitAnswer(
          async () => {
            try {
              await wizard(root, [bridge]);
            } catch (error) {
              thrown = error;
            }
          },
          (args) => (isIgnoredQuestion(args) ? killedAnswer() : undefined),
        );
        expect(thrown).toBeInstanceOf(GitAnswerError);
        expect(exitCodeFor(thrown)).toBe(6);
        expect(snapshot(root)).toEqual(before);
      });
    }
  }

  test("the one answer is asked before the scaffold and serves both bridges", async () => {
    const root = repo("wiz-once", "existing");
    const askedWithScaffold: boolean[] = [];
    await withInjectedGitAnswer(
      () => wizard(root, ["claude", "codex"]),
      (args) => {
        if (isIgnoredQuestion(args)) askedWithScaffold.push(existsSync(join(root, ".gitattributes")));
        return undefined;
      },
    );
    expect(askedWithScaffold).toEqual([false]);
    expect(readFileSync(join(root, "CLAUDE.md"), "utf8")).not.toContain("P1. Deterministic output");
    expect(readFileSync(join(root, "AGENTS.md"), "utf8")).not.toContain("P1. Deterministic output");
  });

  test("a damaged index refuses the wizard before it writes", async () => {
    const root = repo("wiz-damaged", "fresh");
    writeFileSync(join(root, ".git", "index"), "this is not a git index\n");
    const before = snapshot(root);
    let thrown: unknown = null;
    try {
      await wizard(root, ["claude"]);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(LoreError);
    expect(exitCodeFor(thrown)).toBe(6);
    expect(snapshot(root)).toEqual(before);
  });
});

describe("the check/sync key sees a same-second edit through the private index copy", () => {
  /** A repository whose index is as old as the file it records: Git must read the file again. */
  function racyRepo(slug: string): { root: string; page: string; stamp: number } {
    const root = freshRoot(slug);
    write(root, ".opum/context/config.toml", 'root = "docs"\n');
    write(root, "docs/index.md", "# Docs\n");
    write(root, "docs/reference/other.md", REF("Other", "Body."));
    write(root, "docs/reference/page.md", REF("Page", "See [other](other.md)."));
    initRepo(root);
    // Only whole-second modification time and size are left to notice an edit with.
    git(root, ["config", "core.trustctime", "false"]);
    git(root, ["config", "core.checkStat", "minimal"]);
    const page = join(root, "docs/reference/page.md");
    const stamp = 1_700_000_000;
    utimesSync(page, stamp, stamp);
    commitAll(root);
    utimesSync(join(root, ".git", "index"), stamp, stamp);
    return { root, page, stamp };
  }

  test("the second check computes for itself and reports the broken link", async () => {
    const { root, page, stamp } = racyRepo("racy");
    const indexBefore = readFileSync(join(root, ".git", "index"));
    const check = (out: ReturnType<typeof capture>, during: () => Promise<void> | void) =>
      runLockedCommand({
        root,
        command: "check",
        args: [],
        output: { mode: "json", color: false },
        stdout: out,
        stderr: capture(),
        reusable: true,
        run: async (stdout, stderr) => {
          const code = await runCheck({ root, output: { mode: "json", color: false }, args: [], stdout, stderr });
          await during();
          return code;
        },
      });

    const firstOut = capture();
    const secondOut = capture();
    let second: number | Promise<number> = -1;
    const first = await check(firstOut, async () => {
      // Same length, same second: the link now points at a file that does not exist.
      writeFileSync(page, readFileSync(page, "utf8").replace("(other.md)", "(othex.md)"));
      utimesSync(page, stamp, stamp);
      second = check(secondOut, () => {});
      await Bun.sleep(30);
    });
    expect(first).toBe(0);
    expect(await second).toBe(6);
    expect(secondOut.text()).toContain("othex.md");
    expect(readFileSync(join(root, ".git", "index"))).toEqual(indexBefore);
    // The question never changes the real index's age either.
    expect(statSync(join(root, ".git", "index")).mtimeMs).toBe(stamp * 1000);
  });
});

describe.skipIf(process.platform === "win32")("the user's hooks and filters keep their character set", () => {
  const LOCALE_NAMES = ["LANG", "LANGUAGE", "LC_ALL", "LC_CTYPE", "LC_MESSAGES", "GIT_OPTIONAL_LOCKS"] as const;

  async function withLocale(env: Record<string, string>, work: () => unknown): Promise<void> {
    const saved = LOCALE_NAMES.map((name) => [name, process.env[name]] as const);
    for (const name of LOCALE_NAMES) delete process.env[name];
    Object.assign(process.env, env);
    try {
      await work();
    } finally {
      for (const [name, value] of saved) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  }

  function hookRepo(slug: string): { root: string; record: string } {
    const root = freshRoot(slug);
    write(root, "backlog/tasks/a.md", "a\n");
    initRepo(root);
    commitAll(root);
    const record = join(BASE, `${slug}.env`);
    write(root, ".git/hooks/pre-commit", `#!/bin/sh\nenv > '${record}'\n`);
    chmodSync(join(root, ".git/hooks/pre-commit"), 0o755);
    write(root, "backlog/tasks/a.md", "changed é\n");
    return { root, record };
  }

  const envOf = (record: string): Map<string, string> =>
    new Map(
      readFileSync(record, "utf8")
        .split("\n")
        .filter((line) => line.includes("="))
        .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]),
    );

  for (const locale of [
    { slug: "lang", env: { LANG: "en_US.UTF-8" } },
    { slug: "lc-all", env: { LC_ALL: "en_US.UTF-8", LANGUAGE: "de" } },
  ] as ReadonlyArray<{ slug: string; env: Record<string, string> }>) {
    test(`git commit's hook gets the user's environment untouched (${locale.slug})`, async () => {
      const { root, record } = hookRepo(`hook-${locale.slug}`);
      await withLocale(locale.env, () => commitBacklogIfDirty(bunGitSpawn(root), "c"));
      const seen = envOf(record);
      for (const name of LOCALE_NAMES) {
        expect([name, seen.get(name)]).toEqual([name, locale.env[name]]);
      }
    });
  }

  test("a question's environment has English messages, the user's character set and the fixed settings", () => {
    expect(
      gitQuestionEnv({ LANG: "de_DE.UTF-8", LC_ALL: "fr_FR.UTF-8", LANGUAGE: "de", LC_NUMERIC: "C", X: "1" }),
    ).toEqual({
      LANG: "fr_FR.UTF-8",
      LC_CTYPE: "fr_FR.UTF-8",
      LC_MESSAGES: "C",
      GIT_OPTIONAL_LOCKS: "0",
      GIT_NO_LAZY_FETCH: "1",
      GIT_ATTR_NOSYSTEM: "1",
      X: "1",
    });
    expect(gitQuestionEnv({ LANG: "de_DE.UTF-8", LC_CTYPE: "en_US.UTF-8", LC_ALL: "" })).toEqual({
      LANG: "de_DE.UTF-8",
      LC_CTYPE: "en_US.UTF-8",
      LC_MESSAGES: "C",
      GIT_OPTIONAL_LOCKS: "0",
      GIT_NO_LAZY_FETCH: "1",
      GIT_ATTR_NOSYSTEM: "1",
    });
  });
});

describe("GIT_CONFIG in the caller's environment", () => {
  test("filter names are read from the settings every other Git command uses (OCTX-1013)", () => {
    const root = freshRoot("git-config");
    write(root, "page.md", "text\n");
    initRepo(root);
    git(root, ["config", "filter.probe.clean", "cat"]);
    write(root, "other.cfg", "");
    const saved = process.env.GIT_CONFIG;
    process.env.GIT_CONFIG = join(root, "other.cfg");
    try {
      expect(gitQuestionEnv()).not.toHaveProperty("GIT_CONFIG");
      expect(gitQuestionEnv({ git_config: "x", X: "1" })).not.toHaveProperty("git_config");
      const drivers = gitFilterDrivers(root);
      expect(drivers.kind === "names" ? drivers.names : []).toContain("probe");
    } finally {
      if (saved === undefined) delete process.env.GIT_CONFIG;
      else process.env.GIT_CONFIG = saved;
    }
  });
});

describe("a cross-ref answer that exits 0 names the killed git", () => {
  test("a killed `remote get-url` in the forge: named on stderr and in --json warnings", async () => {
    const root = freshRoot("forge");
    write(root, ".opum/context/config.toml", 'root = "docs"\n');
    write(root, "docs/index.md", "# Docs\n");
    write(root, "docs/reference/page.md", REF("Page", "Body."));
    initRepo(root);
    commitAll(root);
    appendFileSync(join(root, ".git", "config"), '[remote "origin"]\n\turl = git@github.com:opum-ai/x.git\n');
    git(root, ["update-ref", "refs/remotes/origin/dev", "HEAD"]);
    const bare = freshRoot("forge-remote");
    git(bare, ["init", "--bare", "-q"]);
    git(root, ["push", "-q", bare, "HEAD:refs/heads/dev"]);

    for (const mode of ["json", "plain"] as const) {
      const stdout = capture();
      const stderr = capture();
      let asked = 0;
      let code = -1;
      await withInjectedGitAnswer(
        async () => {
          code = await runQuery({
            root,
            output: { mode, color: false },
            args: ["Body", "--across-refs", "--allow-partial"],
            stdout,
            stderr,
          });
        },
        (args) => {
          if (args.includes("remote") && !args.includes("fetch")) {
            asked += 1;
            // The first ask is the view's own "is there an origin"; the second is the forge's.
            return asked === 2 ? killedAnswer() : undefined;
          }
          if (args.includes("fetch")) {
            return { exitCode: 0, signal: null, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), pid: 1 };
          }
          if (args.includes("rev-parse") && args.includes("FETCH_HEAD")) {
            const sha = git(root, ["rev-parse", "HEAD"]);
            return { exitCode: 0, signal: null, stdout: Buffer.from(sha), stderr: Buffer.alloc(0), pid: 1 };
          }
          return undefined;
        },
      );
      const named = "`git remote get-url origin` was terminated by SIGKILL";
      expect(code).toBe(0);
      expect(stderr.text()).toContain(named);
      if (mode === "json") {
        const warnings = (JSON.parse(stdout.text()) as { warnings?: string[] }).warnings ?? [];
        expect(warnings.join("\n")).toContain(named);
      }
    }
  });
});
