/**
 * OCTX-992: the read warning names what is not shown. When `.lore/` and `.opum/context/` both
 * exist, every read that reads a repository prints one stderr line naming the files that are only
 * in `.lore/` — the records the answer does not use — and a `--json` read carries the same names
 * in a `bothFolders` envelope key. A FAILED read prints the warning too in text mode; under
 * `--json` stderr stays one error object. Exit codes never change.
 *
 * The fixture files are the same fixed copies the OCTX-991 tests use (see there for provenance):
 * 0.15.1's config.toml against 1.0.1's, plus the user's own agent profile and template that exist
 * only in `.lore/`.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { run } from "../src/cli";
import { commandInputHash } from "../src/core/advisory-lock";
import { setStartedName } from "../src/core/command-name";
import { leftoverReadKey, surveyLeftoverFolders } from "../src/core/leftover-folder";
import { LEGACY_ALIAS_MARKER } from "../src/core/legacy-alias";

const roots: string[] = [];
afterEach(() => {
  // The alias run below leaves the process-wide started name behind; other files read it.
  setStartedName(false);
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function write(root: string, rel: string, contents: string): void {
  const path = join(root, rel);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, contents);
}

function sink() {
  const chunks: string[] = [];
  return { write: (s: string) => void chunks.push(s), text: () => chunks.join("") };
}

async function invoke(root: string, args: readonly string[], legacy = false) {
  const stdout = sink();
  const stderr = sink();
  const argv = legacy ? ["node", "lore", LEGACY_ALIAS_MARKER, ...args] : ["bun", "opum-context", ...args];
  const code = await run(argv, { cwd: root, stdout, stderr, isTTY: false });
  return { code, stdout: stdout.text(), stderr: stderr.text() };
}

const CONFIG_0151 = "# lore configuration — committed, team-shared knobs for `lore sync` / `lore check`.\n";
const CONFIG_101 =
  "# lore configuration — committed, team-shared knobs for `opum-context sync` / `opum-context check`.\n";
const AGENT_X =
  'schema_version = 1\nname = "x"\ndescription = "The old-folder agent."\nkind = "specialist"\npinned = []\n';
const STORY_TEMPLATE = "# {{title}}\n\n## Summary\n\n{{summary}}\n";

const WARNING =
  "warning: both .lore/ and .opum/context/ exist; reading .opum/context/ only. 2 files are only in .lore/ and are not used: agents/x.toml, templates/story.md. Merge them by hand. Contents and links were not compared, so remove nothing because of this.";

function bothFoldersFixture(): string {
  const root = mkdtempSync(join(tmpdir(), "octx992-both-"));
  roots.push(root);
  write(root, ".opum/context/config.toml", CONFIG_101);
  write(root, ".lore/config.toml", CONFIG_0151);
  write(root, ".lore/agents/x.toml", AGENT_X);
  write(root, ".lore/templates/story.md", STORY_TEMPLATE);
  // A minimal bundle, so a failed `agent show` reaches its "not found" refusal instead of
  // failing to read docs/ first.
  write(root, "docs/reference/rules.md", "---\ntype: Reference\ntitle: Rules\nsummary: Rules.\n---\n# Rules\n");
  return root;
}

describe("OCTX-992 the read warning names what is not shown", () => {
  test("text mode: the count and the paths, exactly one stderr line", async () => {
    const root = bothFoldersFixture();
    const result = await invoke(root, ["types"]);
    expect(result.code).toBe(0);
    expect(result.stderr).toBe(`${WARNING}\n`);
    expect(result.stdout).not.toContain(".lore/");
  });

  test("with no unique files the warning says so", async () => {
    const root = mkdtempSync(join(tmpdir(), "octx992-none-"));
    roots.push(root);
    write(root, ".opum/context/config.toml", CONFIG_101);
    write(root, ".lore/config.toml", CONFIG_101); // the same name in both: nothing is hidden from a read
    const result = await invoke(root, ["types"]);
    expect(result.code).toBe(0);
    expect(result.stderr).toBe(
      "warning: both .lore/ and .opum/context/ exist; reading .opum/context/ only; every name in .lore/ is also in .opum/context/; contents and links were not compared, so remove nothing because of this.\n",
    );
  });

  test("--json: the envelope is valid and carries bothFolders; one folder carries no key", async () => {
    const root = bothFoldersFixture();
    const result = await invoke(root, ["types", "--json"]);
    expect(result.code).toBe(0);
    const envelope = JSON.parse(result.stdout);
    expect(envelope.kind).toBe("types.report");
    expect(envelope.bothFolders).toEqual({ count: 2, onlyInOld: ["agents/x.toml", "templates/story.md"] });
    expect(envelope.principal).toBeNull();

    const oneFolder = mkdtempSync(join(tmpdir(), "octx992-one-"));
    roots.push(oneFolder);
    write(oneFolder, ".opum/context/config.toml", CONFIG_101);
    const plain = await invoke(oneFolder, ["types", "--json"]);
    expect(plain.code).toBe(0);
    expect(Object.hasOwn(JSON.parse(plain.stdout), "bothFolders")).toBe(false);
  });

  test("a failed read: text mode prints the warning too; --json stderr stays one error object", async () => {
    const root = bothFoldersFixture();
    const text = await invoke(root, ["agent", "show", "ghost"]);
    expect(text.code).toBe(3);
    expect(text.stderr).toContain('error: agent profile "ghost" was not found');
    expect(text.stderr.endsWith(`${WARNING}\n`)).toBe(true);
    // Exactly one warning line: the error and its hint come first, nothing repeats.
    expect(text.stderr.split("\n").filter((line) => line === WARNING)).toHaveLength(1);

    const json = await invoke(root, ["agent", "show", "ghost", "--json"]);
    expect(json.code).toBe(3);
    const envelope = JSON.parse(json.stderr);
    expect(envelope.error_type).toBe("not_found");
    expect(json.stderr.split("\n").filter((line) => line !== "")).toHaveLength(1);
  });

  test("check names a file added to .lore/ between two runs, and the replay key follows the folder state", async () => {
    // The key half: the advisory-lock input hash must change when the folder state changes, or a
    // concurrent check would replay a stored result whose warning names the OLD files. The added
    // file is GIT-IGNORED on purpose: a tracked or untracked file already changes the tree inputs,
    // and the gap the folder fields close is exactly the file git does not count.
    const gitRoot = mkdtempSync(join(tmpdir(), "octx992-hash-"));
    roots.push(gitRoot);
    write(gitRoot, "README.md", "hello\n");
    write(gitRoot, ".gitignore", "*.tmp\n");
    write(gitRoot, ".opum/context/config.toml", CONFIG_101);
    write(gitRoot, ".lore/agents/x.toml", AGENT_X);
    const git = (args: string[]) =>
      Bun.spawnSync(["git", "-c", "user.email=test@example.com", "-c", "user.name=Test", ...args], {
        cwd: gitRoot,
        stdout: "pipe",
        stderr: "pipe",
      });
    expect(git(["init", "--initial-branch=main"]).exitCode).toBe(0);
    expect(git(["add", "-A"]).exitCode).toBe(0);
    expect(git(["commit", "-m", "init"]).exitCode).toBe(0);
    const base = {
      root: gitRoot,
      command: "check",
      args: [],
      mode: "plain",
      stdoutColor: false,
      stderrColor: false,
      env: {},
    };
    // The router takes one look per run and hands it to both the answer and the key.
    const key = () => {
      const survey = surveyLeftoverFolders(gitRoot, false);
      const bothFolders = survey === null ? undefined : leftoverReadKey(survey);
      return commandInputHash({ ...base, bothFolders } as Parameters<typeof commandInputHash>[0]);
    };
    const first = key();
    expect(first).not.toBeNull();
    write(gitRoot, ".lore/agents/ghost.tmp", AGENT_X.replaceAll('"x"', '"ghost"'));
    const second = key();
    expect(second).not.toBe(first);

    // The run half: `check` twice, with a file added to `.lore/` in between, names it the second
    // time — and check keeps its exit code, 0 for a clean freshly-initialised bundle. The
    // both-present state is the router's own stderr line, not part of check's report.
    const root = mkdtempSync(join(tmpdir(), "octx992-check-"));
    roots.push(root);
    const init = await invoke(root, ["init", "--allow-no-git", "--yes", "--tracker", "none"]);
    expect(init.code).toBe(0);
    write(root, ".lore/agents/x.toml", AGENT_X);
    const before = await invoke(root, ["check"]);
    expect(before.code).toBe(0);
    expect(before.stderr).toContain("1 file is only in .lore/ and is not used: agents/x.toml. Merge it by hand.");
    write(root, ".lore/agents/ghost.toml", AGENT_X.replaceAll('"x"', '"ghost"'));
    const after = await invoke(root, ["check"]);
    expect(after.code).toBe(0);
    expect(after.stderr).toContain(
      "2 files are only in .lore/ and are not used: agents/ghost.toml, agents/x.toml. Merge them by hand.",
    );
  });

  test("started as lore: the hints say lore and the warning prints no fixed name", async () => {
    const root = bothFoldersFixture();
    const result = await invoke(root, ["agent", "show", "ghost"], true);
    expect(result.code).toBe(3);
    expect(result.stderr).toContain("run `lore agent list`");
    expect(result.stderr).not.toContain("`opum-context agent list`");
    expect(result.stderr.endsWith(`${WARNING}\n`)).toBe(true);
    expect(result.stderr).not.toContain("opum-context");
    // The successful read under the alias prints the same fixed warning, one line.
    const read = await invoke(root, ["types"], true);
    expect(read.code).toBe(0);
    expect(read.stderr).toBe(`${WARNING}\n`);
  });
});
