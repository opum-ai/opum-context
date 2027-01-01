/**
 * OCTX-970, the last repairs: a killed or empty git answer in workspace retrieval, in an
 * interrupted `migrate`, in the other `migrate` questions, and after `init --migrate-backlog`.
 */
import { afterAll, describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { ChildAnswer } from "../src/adapters/child-answer";
import * as childAnswerModule from "../src/adapters/child-answer";
import { runGraph } from "../src/commands/graph";
import { runInit } from "../src/commands/init";
import { runQuery } from "../src/commands/query";
import { setStartedName } from "../src/core/command-name";
import { supportsLadybugNative } from "../src/core/ladybug-native";
import { MigrationStagingFailure, migrateDataDirectory } from "../src/core/migrate";
import { exitCodeFor, LoreError } from "../src/errors";
import { capture, gitRun } from "./helpers";

const BASE = mkdtempSync(join(tmpdir(), "octx970-lost-"));
afterAll(() => rmSync(BASE, { recursive: true, force: true }));

const identity = ["-c", "user.email=t@example.com", "-c", "user.name=T"];

const fixture = (): string => mkdtempSync(join(BASE, "r-"));

function write(root: string, relPath: string, content: string): void {
  mkdirSync(dirname(join(root, relPath)), { recursive: true });
  writeFileSync(join(root, relPath), content);
}

function commit(root: string): void {
  gitRun(root, [...identity, "add", "-A"]);
  gitRun(root, [...identity, "commit", "-qm", "c"]);
}

const killed = (): ChildAnswer => ({
  exitCode: null,
  signal: "SIGKILL",
  stdout: Buffer.alloc(0),
  stderr: Buffer.alloc(0),
  pid: 1,
});

const empty = (): ChildAnswer => ({
  exitCode: 0,
  signal: null,
  stdout: Buffer.alloc(0),
  stderr: Buffer.alloc(0),
  pid: 1,
});

const LOSSES = [
  { slug: "killed", answer: killed, named: "was terminated by SIGKILL" },
  { slug: "empty", answer: empty, named: "gave no answer" },
] as const;

/** Run `work` with git answers replaced; `lose` sees each call and how often `match` has hit. */
async function losing(
  match: (args: readonly string[]) => boolean,
  answer: () => ChildAnswer,
  work: () => unknown,
  nth?: number,
): Promise<number> {
  const real = childAnswerModule.childAnswer;
  let hits = 0;
  const spy = spyOn(childAnswerModule, "childAnswer").mockImplementation((command, args, options) => {
    if (command === "git" && match(args)) {
      hits += 1;
      if (nth === undefined || hits === nth) return answer();
    }
    return real(command, args, options);
  });
  try {
    await work();
  } finally {
    spy.mockRestore();
  }
  return hits;
}

async function thrownBy(work: () => unknown): Promise<unknown> {
  try {
    await work();
  } catch (error) {
    return error;
  }
  return null;
}

describe.skipIf(!supportsLadybugNative())("workspace retrieval names the lost git answer", () => {
  function workspace(): string {
    const root = fixture();
    for (const member of ["alpha", "beta"]) {
      const at = join(root, "members", member);
      // No tracker: the test is about git, and must not start a tracker program.
      write(at, ".opum/context/config.toml", 'root = "docs"\n\n[tracker]\nbackend = "none"\n');
      write(at, "docs/index.md", "# Docs\n");
      write(at, "docs/reference/page.md", "---\ntype: Reference\ntitle: Page\nsummary: A ref.\n---\n\nBody.\n");
      gitRun(at, ["init", "-q"]);
      commit(at);
    }
    const members = ["alpha", "beta"].map((id) => ({
      memberId: id,
      locator: `members/${id}`,
      displayName: id,
      expectedRef: null,
    }));
    write(
      root,
      "workspace.json",
      JSON.stringify({ schemaVersion: "lore-workspace-manifest/1", workspaceId: "w", members, links: [] }),
    );
    return root;
  }

  for (const loss of LOSSES) {
    for (const command of ["query", "graph"] as const) {
      test(`${command}: a ${loss.slug} symbolic-ref answer keeps exit 0 and is named, also in --json`, async () => {
        const root = workspace();
        for (const mode of ["plain", "json"] as const) {
          const stdout = capture();
          const stderr = capture();
          let code = -1;
          await losing(
            (args) => args.includes("symbolic-ref"),
            loss.answer,
            async () => {
              const common = { root, output: { mode, color: false }, stdout, stderr };
              code =
                command === "query"
                  ? await runQuery({ ...common, args: ["Body", "--workspace", "workspace.json"] })
                  : await runGraph({ ...common, args: ["--workspace", "workspace.json"] });
            },
            1,
          );
          expect(code).toBe(0);
          expect(stdout.text()).toContain("alpha::reference/page");
          expect(stderr.text()).toContain("`git symbolic-ref -q HEAD`");
          expect(stderr.text()).toContain(loss.named);
          expect(stderr.text()).toContain("using the in-memory reference backend");
        }
      });
    }
  }
});

const modeline = (schema: string) => `---\n# yaml-language-server: $schema=${schema}\n---\n`;

function migrateRepo(extra: Record<string, string> = {}, at = ""): { top: string; root: string } {
  const top = fixture();
  const root = join(top, at);
  const tracked: Record<string, string> = {
    ".gitignore": ".lore/ignored.md\n",
    ".lore/schemas/story.schema.json": "{}\n",
    ".lore/config.toml": 'root = "docs"\n',
    "docs/a.md": modeline("../.lore/schemas/story.schema.json"),
    "docs/index.md": "# Docs\n",
    ...extra,
  };
  for (const [path, content] of Object.entries(tracked)) write(root, path, content);
  gitRun(top, ["init", "-q"]);
  commit(top);
  return { top, root };
}

/** The files outside `.git`, and git's index. */
function state(top: string): unknown {
  const files: Record<string, string> = {};
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === ".git") continue;
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else files[path.slice(top.length + 1)] = readFileSync(path, "utf8");
    }
  };
  walk(top);
  const index = Bun.spawnSync(["git", "ls-files", "-s"], { cwd: top }).stdout.toString("utf8");
  return { files, index };
}

const migrate = (root: string) => migrateDataDirectory(root, { dryRun: false });

async function refusal(root: string): Promise<string> {
  const thrown = await thrownBy(() => migrate(root));
  expect(thrown).toBeInstanceOf(MigrationStagingFailure);
  return (thrown as Error).message;
}

describe("interrupted migrate prints no command after a lost answer", () => {
  /** A run stopped after the move: one rewrite on disk, an ignored file, the index unchanged. */
  function interrupted(): string {
    const { root } = migrateRepo();
    write(root, ".lore/ignored.md", "# ignored\n");
    mkdirSync(join(root, ".opum"));
    renameSync(join(root, ".lore"), join(root, ".opum/context"));
    write(root, "docs/a.md", modeline("../.opum/context/schemas/story.schema.json"));
    return root;
  }

  test("the control: the command leaves the ignored file out and takes the rewrite", async () => {
    const message = await refusal(interrupted());
    expect(message).toContain('":(exclude).opum/context/ignored.md"');
    expect(message).toMatch(/Run: git add -A -- .*docs\/a\.md/u);
  });

  const questions = [
    {
      // Which files are new, and which differ from the index: one status answer for both.
      slug: "new and changed files",
      match: (args: readonly string[]) =>
        (args.includes("status") && !args.includes("--ignored=matching")) ||
        (args.includes("ls-files") && args.includes("--others")) ||
        (args.includes("diff") && args.includes("--name-only")),
      nth: undefined,
    },
    {
      // The second listing of the old folder, the one the command is built from.
      slug: "old folder's entries",
      match: (args: readonly string[]) => args.includes("ls-files") && args.includes("-s"),
      nth: 2,
    },
  ];
  for (const question of questions) {
    for (const loss of LOSSES) {
      test(`${question.slug}, ${loss.slug}: refused with no command, nothing changed`, async () => {
        const root = interrupted();
        const before = state(root);
        let message = "";
        await losing(
          question.match,
          loss.answer,
          async () => {
            message = await refusal(root);
          },
          question.nth,
        );
        expect(message).toContain("Could not ask git");
        expect(message).toContain(loss.named);
        expect(message).not.toContain("Run:");
        expect(state(root)).toEqual(before);
      });
    }
  }
});

describe("migrate's other questions", () => {
  async function refusedBeforeWriting(
    top: string,
    root: string,
    match: (args: readonly string[]) => boolean,
    answer: () => ChildAnswer,
  ): Promise<string> {
    const before = state(top);
    let message = "";
    const hits = await losing(match, answer, async () => {
      message = await refusal(root);
    });
    expect(hits).toBeGreaterThan(0);
    expect(message).toContain("Nothing was written.");
    expect(state(top)).toEqual(before);
    return message;
  }

  /** A killed run had already rewritten one file, so its indexed bytes are read. */
  function halfRewritten(): string {
    const { root } = migrateRepo();
    write(root, "docs/a.md", modeline("../.opum/context/schemas/story.schema.json"));
    return root;
  }

  for (const flag of ["--batch-check", "--batch"]) {
    for (const loss of LOSSES) {
      test(`cat-file ${flag}, ${loss.slug}: named, never taken for uncommitted changes`, async () => {
        const root = halfRewritten();
        const message = await refusedBeforeWriting(
          root,
          root,
          (args) => args.includes("cat-file") && args.includes(flag),
          loss.answer,
        );
        expect(message).toContain(`git cat-file ${flag}`);
        expect(message).toContain(loss.named);
      });
    }
  }

  test("the control: the half rewritten tree migrates", async () => {
    expect((await migrate(halfRewritten())).outcome).toBe("migrated");
  });

  /** CRLF on disk and LF in the index, so the index is checked with `hash-object`. */
  function filtered(): string {
    const top = fixture();
    gitRun(top, ["init", "-q"]);
    gitRun(top, ["config", "core.autocrlf", "true"]);
    write(top, ".lore/schemas/story.schema.json", "{}\n");
    write(top, "docs/a.md", modeline("../.lore/schemas/story.schema.json").replaceAll("\n", "\r\n"));
    commit(top);
    return top;
  }

  for (const loss of LOSSES) {
    test(`hash-object, ${loss.slug}: the failure names it, never a wrong index`, async () => {
      const root = filtered();
      let message = "";
      const hits = await losing(
        (args) => args.includes("hash-object"),
        loss.answer,
        async () => {
          message = await refusal(root);
        },
      );
      expect(hits).toBe(1);
      expect(message).toContain("`git hash-object --stdin-paths`");
      expect(message).toContain(loss.named);
      expect(message).not.toContain("does not hold");
      expect(message).not.toContain("Nothing was written.");
    });
  }

  /** A cone-mode sparse checkout of `included`, with the workspace at `at`. */
  function sparse(included: readonly string[], at = ""): { top: string; root: string } {
    const repo = migrateRepo({}, at);
    gitRun(repo.top, ["sparse-checkout", "set", "--cone", ...included]);
    return repo;
  }

  const isCheckRules = (args: readonly string[]) => args.includes("check-rules");

  test("check-rules, killed: named, and no advice to switch the sparse checkout off", async () => {
    const { top, root } = sparse([".lore", "docs", ".opum/context"]);
    const message = await refusedBeforeWriting(top, root, isCheckRules, killed);
    expect(message).toContain("`git sparse-checkout check-rules` was terminated by SIGKILL");
    expect(message).not.toContain("sparse-checkout disable");
  });

  // No paths is a real answer of `check-rules`, so an empty one cannot be told from a lost one.
  test("check-rules, empty: refused before writing", async () => {
    const { top, root } = sparse([".lore", "docs", ".opum/context"]);
    const message = await refusedBeforeWriting(top, root, isCheckRules, empty);
    expect(message).toContain("does not include .opum/context/");
  });

  for (const loss of LOSSES) {
    test(`show-toplevel, ${loss.slug}: named, and no command for an unknown folder`, async () => {
      const { top, root } = sparse(["ws/.lore", "ws/docs"], "ws");
      const message = await refusedBeforeWriting(
        top,
        root,
        (args) => args.includes("rev-parse") && args.includes("--show-toplevel"),
        loss.answer,
      );
      expect(message).toContain("`git rev-parse --show-toplevel`");
      expect(message).toContain(loss.named);
      expect(message).not.toContain('git -C ""');
    });
  }

  test("the worktree question, killed: named with its signal", async () => {
    const { root } = migrateRepo();
    const message = await refusedBeforeWriting(root, root, (args) => args.includes("--is-inside-work-tree"), killed);
    expect(message).toContain("`git rev-parse --is-inside-work-tree` was terminated by SIGKILL");
    expect(message).not.toContain("status 1");
  });
});

describe("init --migrate-backlog, the ignored-files answer lost after the migration", () => {
  const migration = {
    digest: "sha256:reviewed",
    sourceFingerprint: "sha256:source",
    mappings: [],
    survivors: [],
    excluded: [],
    taskFingerprints: {},
    state: "applied" as const,
  };

  for (const loss of LOSSES) {
    test(`a ${loss.slug} answer says the migration is complete and names agents`, async () => {
      const root = fixture();
      write(root, "backlog/config.yml", "project_name: x\n");
      write(root, "docs/index.md", "# Docs\n");
      gitRun(root, ["init", "-q"]);
      commit(root);
      let thrown: unknown = null;
      setStartedName(true);
      try {
        await losing(
          (args) => args.includes("--ignored=matching"),
          loss.answer,
          async () => {
            thrown = await thrownBy(() =>
              runInit({
                root,
                output: { mode: "json", color: false },
                stdout: capture(),
                stderr: capture(),
                args: ["--tracker", "quest", "--migrate-backlog", "--claude", "--codex"],
                migrateBacklog: async () => migration,
                trackerEnvironment: () => [],
              }),
            );
          },
          // The first is asked before the scaffold; the second for the agent files.
          2,
        );
      } finally {
        setStartedName(false);
      }
      expect(thrown).toBeInstanceOf(LoreError);
      expect(exitCodeFor(thrown)).toBe(6);
      const message = (thrown as Error).message;
      expect(message).toContain(loss.named);
      expect(message).toContain("The migration is complete");
      expect(message).toContain("`lore agents --target claude`");
      expect(message).toContain("`lore agents --target codex`");
    });
  }
});
