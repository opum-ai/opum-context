/**
 * OCTX-970: a file git ignores is recognised whatever letters its name contains. On macOS git
 * composes names (`core.precomposeunicode`), so the name git reports and the name the folder walk
 * reads from the disk can differ byte for byte.
 */
import { afterAll, describe, expect, spyOn, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { ChildAnswer } from "../src/adapters/child-answer";
import * as childAnswerModule from "../src/adapters/child-answer";
import { gitIgnoredEntries } from "../src/commands/discover";
import { exitCodeFor } from "../src/errors";

const CLI = join(import.meta.dir, "..", "src", "cli.ts");
const BASE = mkdtempSync(join(tmpdir(), "octx970-ignored-names-"));
const HOME = join(BASE, "home");
mkdirSync(HOME, { recursive: true });

afterAll(() => {
  rmSync(BASE, { recursive: true, force: true });
});

const darwin = process.platform === "darwin";
const windows = process.platform === "win32";

const env: Record<string, string | undefined> = {
  ...process.env,
  HOME,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_TERMINAL_PROMPT: "0",
};

function git(root: string, ...args: string[]): void {
  const proc = spawnSync("git", args, { cwd: root, encoding: "utf8", env });
  if (proc.status !== 0) throw new Error(`git ${args.join(" ")}: ${proc.stderr}`);
}

function write(base: string, rel: string, content: string): void {
  const path = join(base, rel);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

/** A Constitution whose rule is `marker` and whose broken link makes `check` name the file. */
const constitution = (marker: string) =>
  `---\ntype: Constitution\ntitle: C\nsummary: C.\nversion: 1.0.0\n---\n\n# C\n\n## Principles\n\n### P1. Marker\n\nIt MUST ${marker}.\n\nSee [gone](gone-${marker}.md).\n`;

const RULE = "zzmarker";

/**
 * A repository at `<root>/<below>` with an ignored Constitution at `docs/<path>`, ignored by
 * `pattern`, and one committed page.
 */
function makeRepo(slug: string, path: string, pattern: string, below = ""): { root: string; project: string } {
  const root = join(BASE, slug);
  const project = join(root, below);
  write(project, ".opum/context/config.toml", 'root = "docs"\n');
  write(project, "docs/index.md", "# Docs\n");
  write(project, "docs/.gitignore", `${pattern}\n`);
  write(project, `docs/${path}`, constitution(RULE));
  git(root, "init", "-q");
  git(root, "config", "user.email", "t@example.test");
  git(root, "config", "user.name", "T");
  if (darwin) git(root, "config", "core.precomposeunicode", "true");
  git(root, "add", "-A");
  git(root, "commit", "-qm", "c");
  return { root, project };
}

function run(cwd: string, ...args: string[]): { code: number | null; output: string } {
  const proc = spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: "utf8", env });
  return { code: proc.status, output: `${proc.stdout}${proc.stderr}` };
}

/** Neither `agents` nor `check` reads the ignored file. */
function expectUnread(project: string): void {
  const agents = run(project, "agents");
  expect(agents.code).toBe(0);
  const block = join(project, "CLAUDE.md");
  expect(existsSync(block)).toBe(true);
  expect(readFileSync(block, "utf8")).not.toContain(RULE);
  const check = run(project, "check", "--json");
  expect(check.output).not.toContain(RULE);
  expect(check.code).toBe(0);
}

describe("the control of `expectUnread`", () => {
  test("a Constitution that Git does not ignore puts its marker into CLAUDE.md", () => {
    const { project } = makeRepo("not-ignored", "\u00fcber.md", "nothing-of-that-name.md");
    expect(run(project, "agents").code).toBe(0);
    expect(readFileSync(join(project, "CLAUDE.md"), "utf8")).toContain(RULE);
  });
});

describe("a decomposed name on the disk, composed by git", () => {
  const name = "pr\u00e9cis";

  test.skipIf(!darwin)("an ignored file is not read (macOS only: git composes names there)", () => {
    const { project } = makeRepo("nfd-file", `${name.normalize("NFD")}.md`, `${name}.md`);
    expectUnread(project);
  });

  test.skipIf(!darwin)("a plain file in an ignored folder is not read (macOS only: git composes names there)", () => {
    const { project } = makeRepo("nfd-folder", `${name.normalize("NFD")}/plain.md`, `${name}/`);
    expectUnread(project);
  });

  test.skipIf(!darwin)(
    "a folder asked of `check` by name is reported as ignored (macOS only: git composes names there)",
    () => {
      const { project } = makeRepo("nfd-scoped", `${name.normalize("NFD")}/plain.md`, `${name}/`);
      // Only a bundle that declares OKF 0.3 narrows a folder to its bundle and asks about the folder.
      write(project, "docs/index.md", '---\nokf_version: "0.3"\n---\n\n# Docs\n');
      const check = run(project, "check", `docs/${name.normalize("NFD")}`, "--json");
      expect(check.output).toContain("is git-ignored");
      expect(check.output).not.toContain(RULE);
    },
  );

  test.skipIf(!darwin)(
    "a bundle below a decomposed folder still sees what is ignored (macOS only: git composes names there)",
    () => {
      const { project } = makeRepo("nfd-above", "secret.md", "secret.md", name.normalize("NFD"));
      expectUnread(project);
    },
  );
});

describe("names with other letters and marks", () => {
  const cases = [
    { label: "a composed accent", slug: "accent", name: "pr\u00e9cis", posixOnly: false },
    { label: "an umlaut", slug: "umlaut", name: "\u00fcber", posixOnly: false },
    { label: "a quote", slug: "quote", name: 'say"so', posixOnly: true },
    { label: "a tab", slug: "tab", name: "a\ttab", posixOnly: true },
  ];
  for (const { label, slug, name, posixOnly } of cases) {
    const where = posixOnly ? " (not on Windows: no such file name there)" : "";
    test.skipIf(posixOnly && windows)(`an ignored file with ${label} in its name is not read${where}`, () => {
      const { project } = makeRepo(`file-${slug}`, `${name}.md`, `${name}.md`);
      expectUnread(project);
    });
    test.skipIf(posixOnly && windows)(`an ignored folder with ${label} in its name is not read${where}`, () => {
      const { project } = makeRepo(`folder-${slug}`, `${name}/plain.md`, `${name}/`);
      expectUnread(project);
    });
  }
});

describe("two files whose names differ only in composition", () => {
  test.skipIf(darwin)("ignoring one leaves the other read (not on macOS: both names are one file there)", () => {
    const composed = "pr\u00e9cis";
    const { project } = makeRepo("two-files", `${composed}.md`, `${composed}.md`);
    write(project, `docs/${composed.normalize("NFD")}.md`, constitution("zzother"));
    const check = run(project, "check", "--json");
    expect(check.output).toContain("zzother");
    expect(check.output).not.toContain(RULE);
  });
});

describe("the core.precomposeunicode question", () => {
  const isSetting = (args: readonly string[]) => args.includes("core.precomposeunicode");

  /** Run `work` with the setting question answered by `answer` (the real git where it is `undefined`). */
  function withSetting(answer: ChildAnswer | undefined, work: () => void): number {
    const real = childAnswerModule.childAnswer;
    let asked = 0;
    const spy = spyOn(childAnswerModule, "childAnswer").mockImplementation((command, args, options) => {
      if (command === "git" && isSetting(args)) {
        asked++;
        if (answer !== undefined) return answer;
      }
      return real(command, args, options);
    });
    try {
      work();
    } finally {
      spy.mockRestore();
    }
    return asked;
  }

  const none = Buffer.alloc(0);
  const lost = [
    { label: "killed", signal: "SIGKILL" as const, exitCode: null, reason: "was terminated by SIGKILL" },
    { label: "empty", signal: null, exitCode: 0, reason: "ended well but gave no answer" },
  ];
  for (const { label, signal, exitCode, reason } of lost) {
    test.skipIf(!darwin)(`the answer ${label}: exit 6 (macOS only: asked only there)`, () => {
      const { project } = makeRepo(`setting-${label}`, "\u00fcber.md", "\u00fcber.md");
      withSetting({ exitCode, signal, stdout: none, stderr: none, pid: 1 }, () => {
        let caught: unknown;
        try {
          gitIgnoredEntries(join(project, "docs"));
        } catch (error) {
          caught = error;
        }
        expect((caught as Error | undefined)?.message).toBe(
          `\`git config --bool core.precomposeunicode\` ${reason}: could not tell which files git ignores`,
        );
        expect(exitCodeFor(caught)).toBe(6);
      });
    });
  }

  test("it is not asked when every ignored name is plain ASCII", () => {
    const { project } = makeRepo("setting-ascii", "secret.md", "secret.md");
    write(project, "docs/\u00fcber.md", "# tracked\n");
    expect(withSetting(undefined, () => void gitIgnoredEntries(join(project, "docs")))).toBe(0);
  });

  test("it is asked once for one memo, and only on macOS", () => {
    const { project } = makeRepo("setting-once", "\u00fcber.md", "\u00fcber.md");
    const memo = new Map();
    const asked = withSetting(undefined, () => {
      gitIgnoredEntries(join(project, "docs"), memo);
      gitIgnoredEntries(join(project, "docs"), memo);
    });
    expect(asked).toBe(darwin ? 1 : 0);
  });
});
