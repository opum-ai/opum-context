/**
 * OCTX-970, migrate's ignored-file questions: a lost answer — a killed child, an exit-0 empty
 * answer, or an answer that names fewer records than paths — must never read as "not ignored".
 * Before the first move every such loss is the staging refusal (exit 6 through the command), and
 * the test compares the WHOLE folder and `git ls-files` before and after. After the move the
 * report completes, treats every moved path as still ignored, names what could not be asked, and
 * never claims that nothing was written.
 */
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { ChildAnswer } from "../src/adapters/child-answer";
import * as childAnswerModule from "../src/adapters/child-answer";
import { MigrationConflict, MigrationStagingFailure, migrateDataDirectory } from "../src/core/migrate";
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

// migrate's transport prefixes every invocation with `-C <root>` and the fixed question settings
// (OCTX-1008) put `-c <key>=<value>` pairs in front of those: the subcommand is the first argument
// that is not an option and not the value of a `-c`/`-C` pair.
const subcommandOf = (args: readonly string[]): string => {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? "";
    if (arg === "-c" || arg === "-C") {
      i += 1; // skip the pair's value
      continue;
    }
    if (arg.startsWith("-")) continue;
    return arg;
  }
  return "";
};
const isStatus = (args: readonly string[]): boolean =>
  subcommandOf(args) === "status" && args.includes("--porcelain=v1");
const isCheckIgnore = (args: readonly string[]): boolean =>
  subcommandOf(args) === "check-ignore" && args.includes("-v");
const isPlainCheckIgnore = (args: readonly string[]): boolean =>
  subcommandOf(args) === "check-ignore" && args.includes("-z");

/** A stand-in `-v -n` answer that gives every asked path the record `rule` (empty: no rule matches). */
function ruleAnswer(input: string | Buffer | undefined, rule: readonly [string, string, string]): ChildAnswer {
  const asked = (input ?? "")
    .toString()
    .split("\0")
    .filter((path) => path !== "");
  return {
    exitCode: rule[0] === "" ? 1 : 0,
    signal: null,
    stdout: Buffer.from(asked.map((path) => `${[...rule, path].join("\0")}\0`).join("")),
    stderr: Buffer.alloc(0),
    pid: 1,
  };
}

async function thrownBy(work: () => Promise<unknown>): Promise<unknown> {
  try {
    await work();
  } catch (error) {
    return error;
  }
  return null;
}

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
    { slug: "plain-check-ignore-killed", answer: killedAnswer, match: isPlainCheckIgnore, named: "SIGKILL" },
    { slug: "plain-check-ignore-empty", answer: emptyAnswer, match: isPlainCheckIgnore, named: "gave no answer" },
    {
      slug: "plain-check-ignore-paths-with-exit-1",
      answer: () => ({
        exitCode: 1,
        signal: null,
        stdout: Buffer.from("docs/a.md\0"),
        stderr: Buffer.alloc(0),
        pid: 1,
      }),
      match: isPlainCheckIgnore,
      named: "docs/a.md",
    },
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
    // The control: every `-v -n` question answers one ::-record per path with exit 1, the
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

describe("migrate — a lost ignored-file answer after the move is the exit-6 refusal the ruling names", () => {
  const lost = [
    { slug: "killed", answer: killedAnswer, match: isCheckIgnore, named: "was terminated by SIGKILL" },
    { slug: "empty", answer: emptyAnswer, match: isCheckIgnore, named: "ended well but gave no answer" },
    { slug: "plain-killed", answer: killedAnswer, match: isPlainCheckIgnore, named: "was terminated by SIGKILL" },
    { slug: "plain-empty", answer: emptyAnswer, match: isPlainCheckIgnore, named: "ended well but gave no answer" },
  ] as const;

  for (const entry of lost) {
    test(`a ${entry.slug} answer after the move ends with exit 6: the folder WAS moved, and the command that shows the files is named`, async () => {
      const root = makeRepo(fixture());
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
        (args, options) => {
          // The LAST ignored question runs after the move: its stdin names the moved ignored file.
          if (entry.match(args) && options?.input?.toString().includes("ignored.md")) {
            return entry.answer();
          }
          return undefined;
        },
      );
      expect(thrown).toBeInstanceOf(MigrationStagingFailure);
      const message = (thrown as Error).message;
      // The report says the folder WAS moved and staged, that migrate could not tell which files
      // git no longer ignores, and names the command that shows them — before anything is added.
      expect(message).toContain("Moved .lore/ to .opum/context/ and rewrote");
      expect(message).toContain("staged with git, not committed");
      expect(message).toContain("migrate could not tell which files git no longer ignores");
      expect(message).toContain(entry.named);
      expect(message).toContain(
        "Run before you add anything to git: git status --porcelain --untracked-files=all -- .opum/context",
      );
      expect(message).not.toContain("Nothing was written.");
      // The reason ends with one full stop, not two.
      expect(message).not.toMatch(/\.\.(\s|$)/);
      // The move really happened and is staged.
      expect(read(root, ".opum/context/ignored.md")).toBe("# ignored\n");
      expect(read(root, ".opum/context/stories/one.md")).toContain("../schemas/story.schema.json");
      expect(output(root, ["ls-files"])).toContain(".opum/context/stories/one.md");
      expect(output(root, ["ls-files"])).not.toContain(".lore/");

      // A second run must still end well: the index holds the move, so migrate reports
      // "already migrated" instead of refusing again.
      const second = await migrateDataDirectory(root, { dryRun: false });
      expect(second.outcome).toBe("already-migrated");
      expect(second.message).toContain("Already migrated");
    });
  }
});

describe("migrate — a negated ignore rule is never read as 'ignored' (real git, real migrate)", () => {
  test("the private file: a `!` rule as the last match means 'no longer ignored', and the report says so", async () => {
    // `private.md` ignores the file by name; the negation re-includes ONLY the new path, so the
    // moved file's deciding match is the `!` rule — migrate must not count it as still ignored.
    const root = makeRepo(fixture(), {
      ".gitignore": "private.md\n!.opum/context/private.md\n.lore/ignored.md\n",
    });
    write(root, ".lore/private.md", "# private\n");
    const report = await migrateDataDirectory(root, { dryRun: false });
    expect(report.outcome).toBe("migrated");
    expect(report.staged).toBe(true);
    // The private file's last matching rule under the NEW name is the negation: it is NOT ignored,
    // and the report names it as no longer ignored — the next `git add -A` would commit it.
    expect(report.message).toContain("no longer does under .opum/context/");
    expect(report.message).toContain(".opum/context/private.md");
    expect(output(root, ["ls-files", "--others", "--exclude-standard"])).toContain(".opum/context/private.md");
  });

  test("the false refusal: `!.opum/**` as the last match does not stop the migration", async () => {
    // `!.lore/` re-includes the legacy directory itself (a negation cannot re-include through an
    // excluded parent), so migrate's rewrite questions read every file as un-ignored; the stray
    // untracked `.lore/ignored.md` is ignored by its own later rule.
    const root = makeRepo(fixture(), {
      ".gitignore": ".*\n!.opum/\n!.opum/**\n!.lore/\n!.lore/**\n.lore/ignored.md\n",
    });
    const report = await migrateDataDirectory(root, { dryRun: false });
    expect(report.outcome).toBe("migrated");
    expect(report.staged).toBe(true);
    expect(report.message).not.toContain("git ignores");
    expect(read(root, ".opum/context/config.toml")).toContain('root = "docs"');
    expect(output(root, ["ls-files"])).toContain(".opum/context/stories/one.md");
    expect(output(root, ["ls-files"])).not.toContain(".lore/");
  });

  test("a literal `\\!` pattern is not a negation: the file it names is still refused as ignored", async () => {
    const root = makeRepo(fixture(), { ".gitignore": "\\!private.md\n.lore/ignored.md\n" });
    // The rule matches a file literally named `!private.md`; migrate rewrites the docs bundle, and
    // a rewrite of that file must be refused (git cannot back it up or stage it).
    write(root, "docs/!private.md", modeline("../.lore/schemas/story.schema.json"));
    const before = state(root);
    let thrown: unknown = null;
    try {
      await migrateDataDirectory(root, { dryRun: false });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(MigrationConflict);
    expect((thrown as Error).message).toContain("docs/!private.md");
    expect((thrown as Error).message).toContain("gitignored");
    expect(state(root)).toEqual(before);
  });
});

describe("migrate — the plain check-ignore answer alone decides what is ignored", () => {
  test("`-v -n` says 'ignored' for paths the plain answer does not name: nothing is ignored", async () => {
    const root = makeRepo(fixture());
    let message = "";
    await withInjectedGitAnswer(
      async () => {
        message = (await migrateDataDirectory(root, { dryRun: false })).message;
      },
      (args, options) => (isCheckIgnore(args) ? ruleAnswer(options?.input, [".gitignore", "1", "*"]) : undefined),
    );
    expect(message).toContain("Moved .lore/ to .opum/context/");
    expect(message).toContain("add them to .gitignore: .opum/context/ignored.md.");
  });

  test("the plain answer names a file that `-v -n` gives no rule: it is refused as ignored", async () => {
    const root = makeRepo(fixture(), { ".gitignore": "docs/private.md\n.lore/ignored.md\n" });
    write(root, "docs/private.md", modeline("../.lore/schemas/story.schema.json"));
    const before = state(root);
    let thrown: unknown = null;
    await withInjectedGitAnswer(
      async () => {
        thrown = await thrownBy(() => migrateDataDirectory(root, { dryRun: false }));
      },
      (args, options) => (isCheckIgnore(args) ? ruleAnswer(options?.input, ["", "", ""]) : undefined),
    );
    expect(thrown).toBeInstanceOf(MigrationConflict);
    expect((thrown as Error).message).toContain("gitignored");
    expect((thrown as Error).message).toContain("docs/private.md");
    expect(state(root)).toEqual(before);
  });

  for (const [slug, rule] of [
    ["no rule", ["", "", ""]],
    ["a `!` rule", [".gitignore", "2", "!.opum/"]],
  ] as const) {
    test(`an ignored new folder for which \`-v -n\` gives ${slug}: refused, with the rule left out`, async () => {
      const root = makeRepo(fixture(), { ".gitignore": ".opum/\n.lore/ignored.md\n" });
      const before = state(root);
      let thrown: unknown = null;
      await withInjectedGitAnswer(
        async () => {
          thrown = await thrownBy(() => migrateDataDirectory(root, { dryRun: false }));
        },
        (args, options) => (isCheckIgnore(args) ? ruleAnswer(options?.input, rule) : undefined),
      );
      expect(thrown).toBeInstanceOf(MigrationStagingFailure);
      expect((thrown as Error).message).toContain("git ignores .opum/context/, so it could not record the move.");
      expect(state(root)).toEqual(before);
    });
  }
});

/** Run a migration with git answers replaced, and give back the refusal, or the report. */
async function migrateWith(
  root: string,
  answerFor: Parameters<typeof withInjectedGitAnswer>[1],
): Promise<{ thrown: unknown; outcome?: string; message?: string }> {
  let result: { thrown: unknown; outcome?: string; message?: string } = { thrown: null };
  await withInjectedGitAnswer(async () => {
    try {
      const report = await migrateDataDirectory(root, { dryRun: false });
      result = { thrown: null, outcome: report.outcome, message: report.message };
    } catch (error) {
      result = { thrown: error };
    }
  }, answerFor);
  return result;
}

const isListStaged = (args: readonly string[]): boolean => subcommandOf(args) === "ls-files" && args.includes("-s");
const isListNames = (args: readonly string[]): boolean =>
  subcommandOf(args) === "ls-files" && args.includes("-z") && !args.includes("-s") && !args.includes("-v");
const isListFlags = (args: readonly string[]): boolean => subcommandOf(args) === "ls-files" && args.includes("-v");
const isIgnoreCase = (args: readonly string[]): boolean => args.includes("core.ignorecase");
const isHead = (args: readonly string[]): boolean => subcommandOf(args) === "rev-parse" && args.includes("HEAD");
const isHeadTree = (args: readonly string[]): boolean => subcommandOf(args) === "ls-tree";
const isStagedDeletions = (args: readonly string[]): boolean => subcommandOf(args) === "diff-index";

const isLegacyListNames = (args: readonly string[]): boolean =>
  isListNames(args) && args.some((arg) => arg.endsWith(".lore"));

/** The two index listings both answer empty: only HEAD still says the folder is tracked. */
const isAnyIndexListing = (args: readonly string[]): boolean =>
  (isListStaged(args) || isListNames(args)) && args.some((arg) => arg.endsWith(".lore"));

describe("migrate — a lost index, flag or setting answer refuses before the move", () => {
  const refusals = [
    { slug: "ls-files -s killed", answer: killedAnswer, match: isListStaged, named: "was terminated by SIGKILL" },
    { slug: "ls-files -s empty", answer: emptyAnswer, match: isListStaged, named: "gave no answer" },
    { slug: "both index listings empty", answer: emptyAnswer, match: isAnyIndexListing, named: "gave no answer" },
    { slug: "ls-files -v killed", answer: killedAnswer, match: isListFlags, named: "was terminated by SIGKILL" },
    { slug: "ls-files -v empty", answer: emptyAnswer, match: isListFlags, named: "gave no answer" },
    { slug: "core.ignorecase killed", answer: killedAnswer, match: isIgnoreCase, named: "was terminated by SIGKILL" },
    { slug: "core.ignorecase empty", answer: emptyAnswer, match: isIgnoreCase, named: "gave no answer" },
  ] as const;

  for (const entry of refusals) {
    test(`${entry.slug}: exit 6 before the move, and NOTHING changed`, async () => {
      const root = makeRepo(fixture());
      const before = state(root);
      const { thrown } = await migrateWith(root, (args) => (entry.match(args) ? entry.answer() : undefined));
      expect(thrown).toBeInstanceOf(MigrationStagingFailure);
      expect((thrown as Error).message).toContain("Could not ask git");
      expect((thrown as Error).message).toContain(entry.named);
      expect((thrown as Error).message).toContain("Nothing was written.");
      expect(state(root)).toEqual(before);
    });
  }

  // The questions that confirm an empty `ls-files -s`; they are asked only then.
  const confirming = [
    { slug: "ls-files -z killed", answer: killedAnswer, match: isLegacyListNames },
    { slug: "rev-parse HEAD killed", answer: killedAnswer, match: isHead },
    { slug: "rev-parse HEAD empty", answer: emptyAnswer, match: isHead },
    { slug: "ls-tree killed", answer: killedAnswer, match: isHeadTree },
  ] as const;

  for (const entry of confirming) {
    test(`${entry.slug} while confirming an untracked folder: exit 6, NOTHING changed`, async () => {
      const root = untrackedRepo();
      const before = state(root);
      const { thrown } = await migrateWith(root, (args) => (entry.match(args) ? entry.answer() : undefined));
      expect(thrown).toBeInstanceOf(MigrationStagingFailure);
      expect((thrown as Error).message).toContain("Could not ask git");
      expect(state(root)).toEqual(before);
    });
  }

  /** A repository whose `.lore/` git really does not track: it is ignored. */
  function untrackedRepo(): string {
    const root = fixture();
    write(root, ".gitignore", ".lore/\n");
    write(root, "README.md", "# Readme\n");
    write(root, "docs/index.md", "# Docs\n");
    gitRun(root, ["init", "-q"]);
    gitRun(root, [...identity, "add", "-A"]);
    gitRun(root, [...identity, "commit", "-qm", "base"]);
    write(root, ".lore/config.toml", 'root = "docs"\n');
    return root;
  }

  test("an untracked .lore/ migrates as before, and so does one in a repository with no commit", async () => {
    const unborn = fixture();
    gitRun(unborn, ["init", "-q"]);
    write(unborn, ".gitignore", ".lore/\n");
    gitRun(unborn, ["add", ".gitignore"]);
    write(unborn, ".lore/config.toml", 'root = "docs"\n');
    for (const root of [untrackedRepo(), unborn]) {
      const { thrown, outcome, message } = await migrateWith(root, () => undefined);
      expect(thrown).toBeNull();
      expect(outcome).toBe("migrated");
      expect(message).toContain("git does not track .lore/");
    }
  });

  test("after the move, an empty listing is refused until the deletions are staged, then 'already migrated'", async () => {
    const root = makeRepo(fixture());
    expect((await migrateWith(root, () => undefined)).outcome).toBe("migrated");
    // The real second run: HEAD still holds .lore/, and every path of it is a staged deletion.
    expect((await migrateWith(root, () => undefined)).outcome).toBe("already-migrated");
    const lost = [
      { answer: killedAnswer, match: isStagedDeletions },
      { answer: emptyAnswer, match: isStagedDeletions },
      { answer: emptyAnswer, match: isHeadTree },
      { answer: killedAnswer, match: isHeadTree },
    ];
    const outcomes: boolean[] = [];
    for (const entry of lost) {
      const { thrown } = await migrateWith(root, (args) => (entry.match(args) ? entry.answer() : undefined));
      outcomes.push(thrown instanceof MigrationStagingFailure);
    }
    // An empty `ls-tree` is a real answer ("HEAD holds nothing here"), so that run still succeeds.
    expect(outcomes).toEqual([true, true, false, true]);
  });

  test("a second run with an empty listing while git still lists .lore/ is never 'already migrated'", async () => {
    const root = makeRepo(fixture());
    gitRun(root, ["config", "core.quotePath", "false"]);
    mkdirSync(join(root, ".opum"), { recursive: true });
    renameSync(join(root, ".lore"), join(root, ".opum/context"));
    const before = state(root);
    const { thrown } = await migrateWith(root, (args) => (isListStaged(args) ? emptyAnswer() : undefined));
    expect(thrown).toBeInstanceOf(MigrationStagingFailure);
    expect((thrown as Error).message).toContain("Could not ask git");
    expect(state(root)).toEqual(before);
  });
});

describe("migrate — a lost status or prefix answer refuses before the move", () => {
  const isPlainStatus = (args: readonly string[]): boolean =>
    subcommandOf(args) === "status" && args.includes("--porcelain=v1") && !args.includes("--ignored=matching");
  const isPrefix = (args: readonly string[]): boolean =>
    subcommandOf(args) === "rev-parse" && args.includes("--show-prefix");

  const lost = [
    { slug: "status-killed", answer: killedAnswer, match: isPlainStatus, named: "was terminated by SIGKILL" },
    {
      slug: "status-empty",
      answer: emptyAnswer,
      match: isPlainStatus,
      named: "`git status --porcelain=v1 --branch` ended well but gave no answer",
    },
    { slug: "prefix-killed", answer: killedAnswer, match: isPrefix, named: "was terminated by SIGKILL" },
    {
      slug: "prefix-empty",
      answer: emptyAnswer,
      match: isPrefix,
      named: "`git rev-parse --show-prefix` ended well but gave no answer",
    },
  ] as const;

  for (const entry of lost) {
    test(`a ${entry.slug} answer ends with exit 6 before the move, and NOTHING changed`, async () => {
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
      expect((thrown as Error).message).toContain("Could not ask git");
      expect((thrown as Error).message).toContain(entry.named);
      expect((thrown as Error).message).toContain("Nothing was written.");
      expect(state(root)).toEqual(before);
    });
  }
});
