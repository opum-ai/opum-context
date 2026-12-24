/**
 * OCTX-970, migrate's ignored-file questions: a lost answer — a killed child, an exit-0 empty
 * answer, or an answer that names fewer records than paths — must never read as "not ignored".
 * Before the first move every such loss is the staging refusal (exit 6 through the command), and
 * the test compares the WHOLE folder and `git ls-files` before and after. After the move the
 * report completes, treats every moved path as still ignored, names what could not be asked, and
 * never claims that nothing was written.
 */
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { ChildAnswer } from "../src/adapters/child-answer";
import * as childAnswerModule from "../src/adapters/child-answer";
import { MigrationStagingFailure, migrateDataDirectory } from "../src/core/migrate";
import { gitRun } from "./helpers";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture(): string {
  const root = mkdtempSync(join(tmpdir(), "octx970-migrate-"));
  roots.push(root);
  return root;
}

function write(root: string, relPath: string, content: string): void {
  mkdirSync(dirname(join(root, relPath)), { recursive: true });
  writeFileSync(join(root, relPath), content);
}

const read = (root: string, relPath: string): string => readFileSync(join(root, relPath), "utf8");
const identity = ["-c", "user.email=t@example.com", "-c", "user.name=T"];

function output(cwd: string, args: string[]): string {
  const proc = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  if (proc.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${proc.stderr.toString("utf8")}`);
  return proc.stdout.toString("utf8");
}

const modeline = (schema: string) => `---\n# yaml-language-server: $schema=${schema}\n---\n`;

/** A migrate fixture with an IGNORED file under `.lore/`, so every ignored question has work. */
function makeRepo(root: string, extra: Record<string, string> = {}): string {
  const tracked: Record<string, string> = {
    ".gitignore": "node_modules/\n.lore/ignored.md\n",
    "README.md": "# Readme\n",
    "CLAUDE.md": "# C\n\n<!-- lore:agents:begin -->\nData is in .lore/ today.\n<!-- lore:agents:end -->\n",
    ".lore/stories/one.md": modeline("../../.lore/schemas/story.schema.json"),
    ".lore/schemas/story.schema.json": "{}\n",
    ".lore/config.toml": 'root = "docs"\n',
    "docs/a.md": modeline("../.lore/schemas/story.schema.json"),
    "docs/index.md": "# Docs\n",
    ...extra,
  };
  for (const [path, content] of Object.entries(tracked)) {
    write(root, path, content);
  }
  gitRun(root, ["init", "-q"]);
  gitRun(root, [...identity, "add", "-A"]);
  gitRun(root, [...identity, "commit", "-qm", "base"]);
  write(root, ".lore/ignored.md", "# ignored\n");
  return root;
}

/** The folder minus `.git`, and git's view of the index and the tree — the before/after witness. */
function state(root: string): { files: Record<string, string>; index: string; porcelain: string } {
  const files: Record<string, string> = {};
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === ".git") continue;
      const path = join(dir, entry.name);
      const rel = path.slice(root.length + 1);
      if (entry.isDirectory()) walk(path);
      else if (entry.isSymbolicLink()) files[rel] = `<link> ${readlinkSync(path)}`;
      else if (entry.isFile()) files[rel] = readFileSync(path, "utf8");
    }
  };
  walk(root);
  return {
    files,
    index: output(root, ["ls-files", "-s"]),
    porcelain: output(root, ["status", "--porcelain"]),
  };
}

/** Run `work` with every matching `git` child's answer replaced (the sync spy from octx970). */
async function withInjectedGitAnswer(
  work: () => unknown,
  answerFor: (
    args: readonly string[],
    options?: { readonly cwd?: string; readonly input?: string | Buffer },
  ) => ChildAnswer | undefined,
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

function killedAnswer(): ChildAnswer {
  return { exitCode: null, signal: "SIGKILL", stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), pid: 1 };
}

function emptyAnswer(): ChildAnswer {
  return { exitCode: 0, signal: null, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), pid: 1 };
}

// migrate's transport prefixes every invocation with `-C <root>`.
const isStatus = (args: readonly string[]): boolean => args[2] === "status" && args[3] === "--porcelain=v1";
const isCheckIgnore = (args: readonly string[]): boolean => args[2] === "check-ignore" && args[3] === "-v";

describe("migrate — a lost ignored-file answer refuses before the first move", () => {
  const lost = [
    { slug: "status-killed", answer: killedAnswer, match: isStatus, named: "was terminated by SIGKILL" },
    { slug: "status-empty", answer: emptyAnswer, match: isStatus, named: "ended well but gave no answer" },
    {
      slug: "status-headerless",
      answer: () => ({
        exitCode: 0,
        signal: null,
        stdout: Buffer.from("!! .lore/ignored.md\0"),
        stderr: Buffer.alloc(0),
        pid: 1,
      }),
      match: isStatus,
      named: "ended well but gave no answer",
    },
    { slug: "check-ignore-killed", answer: killedAnswer, match: isCheckIgnore, named: "was terminated by SIGKILL" },
    { slug: "check-ignore-empty", answer: emptyAnswer, match: isCheckIgnore, named: "ended well but gave no answer" },
  ] as const;

  for (const entry of lost) {
    test(`a ${entry.slug} answer ends with the refusal naming the question, and NOTHING changed`, async () => {
      const root = makeRepo(fixture());
      const before = state(root);
      let thrown: unknown = null;
      await withInjectedGitAnswer(
        () =>
          (async () => {
            try {
              await migrateDataDirectory(root, { dryRun: false });
            } catch (error) {
              thrown = error;
            }
          })(),
        (args) => (entry.match(args) ? entry.answer() : undefined),
      );
      expect(thrown).toBeInstanceOf(MigrationStagingFailure);
      // The command maps the refusal to exit 6; pinned by the octx965 sweep through the real CLI.
      expect((thrown as Error).message).toContain("Could not ask git");
      expect((thrown as Error).message).toContain(entry.named);
      expect((thrown as Error).message).toContain("Nothing was written.");
      expect(state(root)).toEqual(before);
    });
  }

  test("an answer with fewer records than asked paths is refused too, never 'not ignored'", async () => {
    const root = makeRepo(fixture());
    const before = state(root);
    let thrown: unknown = null;
    await withInjectedGitAnswer(
      () =>
        (async () => {
          try {
            await migrateDataDirectory(root, { dryRun: false });
          } catch (error) {
            thrown = error;
          }
        })(),
      (args) =>
        isCheckIgnore(args)
          ? {
              // One four-field record for a question that asked several paths.
              exitCode: 1,
              signal: null,
              stdout: Buffer.from("\0\0\0CLAUDE.md\0"),
              stderr: Buffer.alloc(0),
              pid: 1,
            }
          : undefined,
    );
    expect(thrown).toBeInstanceOf(MigrationStagingFailure);
    expect((thrown as Error).message).toContain("Could not ask git");
    expect(state(root)).toEqual(before);
  });

  test("an exit-1 answer that names every path is the real 'nothing ignored': the migrate succeeds", async () => {
    // The control: every check-ignore question answers one ::-record per path with exit 1, the
    // truthful "nothing is ignored" — a completed migration with the ignored file left unstaged.
    const root = makeRepo(fixture());
    let recorded: string[] | null = null;
    await withInjectedGitAnswer(
      () =>
        (async () => {
          await migrateDataDirectory(root, { dryRun: false });
        })(),
      (args, options) => {
        if (!isCheckIgnore(args)) return undefined;
        const asked = (options?.input ?? "")
          .toString()
          .split("\0")
          .filter((path) => path !== "");
        recorded = asked;
        return {
          exitCode: 1,
          signal: null,
          stdout: Buffer.from(asked.map((path) => `\0\0\0${path}\0`).join("")),
          stderr: Buffer.alloc(0),
          pid: 1,
        };
      },
    );
    expect(recorded).not.toBeNull();
    expect(read(root, ".opum/context/stories/one.md")).toContain("../schemas/story.schema.json");
    expect(read(root, "docs/a.md")).toContain("../.opum/context/schemas/story.schema.json");
    expect(output(root, ["ls-files"])).toContain(".opum/context/stories/one.md");
    // The ignore rule named the OLD path, so the moved file is untracked but no longer ignored —
    // which the report says, and which is exactly the sentence the report builds from these answers.
    expect(output(root, ["ls-files", "--others", "--exclude-standard"])).toContain(".opum/context/ignored.md");
  });
});

describe("migrate — a lost ignored-file answer after the move names what could not be asked", () => {
  test("the report completes, treats the moved paths as still ignored, and never claims nothing was written", async () => {
    const root = makeRepo(fixture());
    let report: unknown = null;
    await withInjectedGitAnswer(
      () =>
        (async () => {
          report = await migrateDataDirectory(root, { dryRun: false });
        })(),
      (args, options) => {
        // The LAST ignored question runs after the move: its stdin names the moved ignored file.
        if (isCheckIgnore(args) && options?.input?.toString().includes("ignored.md")) {
          return killedAnswer();
        }
        return undefined;
      },
    );
    const message = (report as { message: string }).message;
    expect(message).toContain("Moved .lore/ to .opum/context/");
    expect(message).toContain("Could not check whether git still ignores what it ignored under .lore/");
    expect(message).toContain("`git check-ignore -v -n` was terminated by SIGKILL");
    expect(message).not.toContain("Nothing was written.");
    // The move happened and is staged; the ignored file is not claimed to be unignored.
    expect(message).not.toContain("no longer does under");
    expect(read(root, ".opum/context/ignored.md")).toBe("# ignored\n");
    expect(output(root, ["ls-files"])).toContain(".opum/context/stories/one.md");
  });
});
