/**
 * OCTX-991, after review: "can be removed" is said only after a complete survey of two different
 * folders; a path that is taken in the new folder is never listed as only in the old one; and
 * `migrate` carries the same hint and lists as the other writing commands.
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { run } from "../src/cli";
import { runLockedCommand } from "../src/commands/advisory-run";
import {
  advisoryResultPath,
  commandInputHash,
  realGitRunner,
  resolveGitCommonDirChecked,
} from "../src/core/advisory-lock";
import { formatLeftoverPathList, leftoverWriteText } from "../src/core/leftover-folder";

const roots: string[] = [];
const locked: string[] = [];
afterEach(() => {
  for (const path of locked.splice(0)) chmodSync(path, 0o755);
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function temp(): string {
  const root = mkdtempSync(join(tmpdir(), "octx991-removable-"));
  roots.push(root);
  return root;
}

function write(root: string, rel: string, contents: string): void {
  const path = join(root, rel);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, contents);
}

function sink() {
  const chunks: string[] = [];
  return { write: (s: string) => void chunks.push(s), text: () => chunks.join("") };
}

async function invoke(root: string, args: readonly string[]) {
  const stdout = sink();
  const stderr = sink();
  const code = await run(["bun", "opum-context", ...args], { cwd: root, stdout, stderr, isTTY: false });
  return { code, stdout: stdout.text(), stderr: stderr.text() };
}

const LINK = ["link", "adr/0001-a", "TASK-1"];

/** The write refusal in both modes: the whole text and the parsed envelope. */
async function refusal(root: string) {
  const plain = await invoke(root, LINK);
  const json = await invoke(root, [...LINK, "--json"]);
  expect(plain.code).toBe(6);
  expect(json.code).toBe(6);
  return { text: plain.stderr, envelope: JSON.parse(json.stderr) as Record<string, any> };
}

function expectNothingRemovable(result: { text: string; envelope: Record<string, any> }): void {
  expect(result.text).not.toContain("can be removed");
  expect(JSON.stringify(result.envelope)).not.toContain("can be removed");
}

/** Whether two spellings of one name reach one file in the temp folder. */
function folds(first: string, second: string): boolean {
  const root = mkdtempSync(join(tmpdir(), "octx991-probe-"));
  try {
    writeFileSync(join(root, first), "x");
    return existsSync(join(root, second));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
const CASE_INSENSITIVE = folds("Probe", "probe");
const NFC_NAME = "\u00e9.md";
const NFD_NAME = "e\u0301.md";
const NORMALIZATION_INSENSITIVE = folds(NFC_NAME, NFD_NAME);
if (!CASE_INSENSITIVE) console.warn("NOT TESTED HERE: letter case, this disk is case-sensitive");
if (!NORMALIZATION_INSENSITIVE) console.warn("NOT TESTED HERE: NFC/NFD, this disk keeps both spellings apart");

const noLinks = process.platform === "win32";
const noModes = process.platform === "win32" || process.getuid?.() === 0;
if (noLinks) console.warn("NOT TESTED HERE: symbolic links, this is win32");
if (noModes) console.warn("NOT TESTED HERE: unlistable folders, permissions do not bind here");

describe("nothing is called removable when the folders are not two separate places", () => {
  test.skipIf(noLinks)(".opum/context is a link to .lore", async () => {
    const root = temp();
    write(root, ".lore/config.toml", "a\n");
    mkdirSync(join(root, ".opum"));
    symlinkSync("../.lore", join(root, ".opum/context"));
    const result = await refusal(root);
    expectNothingRemovable(result);
    expect(result.text).toContain(".opum/context is a link to ../.lore");
    expect(result.text).toContain("remove nothing");
    expect(result.envelope.message).toContain(".opum/context is a link to ../.lore");
    expect(result.envelope.input.links).toEqual([{ folder: ".opum/context", target: "../.lore" }]);
    expect(result.envelope.input.onlyInOld).toBeUndefined();
  });

  test.skipIf(noLinks)(".lore is a link to .opum/context", async () => {
    const root = temp();
    write(root, ".opum/context/config.toml", "a\n");
    symlinkSync(".opum/context", join(root, ".lore"));
    const result = await refusal(root);
    expectNothingRemovable(result);
    expect(result.text).toContain(".lore is a link to .opum/context");
  });

  test.skipIf(noLinks)(".opum/context lies inside .lore", async () => {
    const root = temp();
    write(root, ".lore/cache/x", "derived\n");
    mkdirSync(join(root, ".lore/context"), { recursive: true });
    symlinkSync(".lore", join(root, ".opum"));
    const result = await refusal(root);
    expectNothingRemovable(result);
    expect(result.text).toContain("lies inside the other");
    expect(result.text).toContain(".opum is a link to .lore");
  });

  test.skipIf(noLinks)("a link inside .lore is not a file that was read and found identical", async () => {
    const root = temp();
    mkdirSync(join(root, ".lore"));
    mkdirSync(join(root, ".opum/context"), { recursive: true });
    symlinkSync("../notes", join(root, ".lore/notes"));
    symlinkSync("../notes", join(root, ".opum/context/notes"));
    const result = await refusal(root);
    expectNothingRemovable(result);
    expect(result.envelope.input.linksNotFollowed).toEqual(["notes"]);
  });

  test("a folder that vanished between the two looks removes nothing", () => {
    const answer = leftoverWriteText(null);
    expect(answer.printed).not.toContain("can be removed");
    expect(answer.printed).toContain("remove nothing");
    expect(answer.input).toEqual({ reason: "both_folders", incomplete: true });
  });

  test.skipIf(noModes)("an unlistable .opum/context/ is the folder that is named, in text and JSON", async () => {
    const root = temp();
    write(root, ".lore/cache/x", "derived\n");
    mkdirSync(join(root, ".opum/context"), { recursive: true });
    chmodSync(join(root, ".opum/context"), 0o000);
    locked.push(join(root, ".opum/context"));
    const result = await refusal(root);
    expectNothingRemovable(result);
    expect(result.text).toContain("could not be listed: .opum/context/");
    expect(result.envelope.input.unlisted).toEqual([".opum/context/"]);
    expect(result.envelope.input.incomplete).toBe(true);
  });
});

describe("a path that is taken in the new folder is never only in the old one", () => {
  test("a folder of the same name sits there", async () => {
    const root = temp();
    write(root, ".lore/notes", "old\n");
    write(root, ".opum/context/notes/kept.md", "new\n");
    const { envelope } = await refusal(root);
    expect(envelope.input.onlyInOld).toEqual([]);
    expect(envelope.input.different).toEqual(["notes"]);
  });

  test.skipIf(!CASE_INSENSITIVE)("letter case (needs a case-insensitive disk)", async () => {
    const root = temp();
    write(root, ".lore/templates/Story.md", "old\n");
    write(root, ".opum/context/templates/story.md", "newer\n");
    const { envelope } = await refusal(root);
    expect(envelope.input.onlyInOld).toEqual([]);
    expect(envelope.input.different).toEqual(["templates/Story.md"]);
    expect((await invoke(root, ["types"])).stderr).toContain(
      "every name in .lore/ is also in .opum/context/; contents and links were not compared, so remove nothing because of this",
    );
  });

  test.skipIf(!NORMALIZATION_INSENSITIVE)("NFC and NFD (needs a disk that folds them)", async () => {
    const root = temp();
    write(root, `.lore/${NFC_NAME}`, "old\n");
    write(root, `.opum/context/${NFD_NAME}`, "newer\n");
    const { envelope } = await refusal(root);
    expect(envelope.input.onlyInOld).toEqual([]);
    expect(envelope.input.different).toHaveLength(1);
  });

  test("step 1 of the hint says not to replace a file", async () => {
    const root = temp();
    write(root, ".lore/a.md", "old\n");
    mkdirSync(join(root, ".opum/context"), { recursive: true });
    const { envelope } = await refusal(root);
    expect(envelope.hint).toContain("don't replace a file that is already there");
  });
});

describe("migrate and the printed text", () => {
  test("migrate carries the hint and both lists, in text and in --json", async () => {
    const root = temp();
    write(root, ".lore/a.md", "old\n");
    write(root, ".lore/b.md", "old\n");
    write(root, ".opum/context/b.md", "new\n");
    const other = await refusal(root);
    const plain = await invoke(root, ["migrate"]);
    const json = await invoke(root, ["migrate", "--json"]);
    expect(plain.code).toBe(5);
    expect(json.code).toBe(5);
    const envelope = JSON.parse(json.stderr);
    expect(envelope.hint).toBe(other.envelope.hint);
    expect(envelope.input).toEqual({ reason: "both_folders", onlyInOld: ["a.md"], different: ["b.md"] });
    expect(plain.stderr).toContain("only in .lore/ (1): a.md");
    expect(plain.stderr).toContain("different in both (1): b.md");
    expect(plain.stderr).toContain(`hint: ${other.envelope.hint}`);
    expect(readFileSync(join(root, ".lore/a.md"), "utf8")).toBe("old\n");
  });

  test("migrate in text says that only names were compared, and never contradicts itself", async () => {
    const sentence =
      "every name in .lore/ is also in .opum/context/; contents and links were not compared, so remove nothing because of this";
    const differing = temp();
    write(differing, ".lore/a.md", "old\n");
    write(differing, ".opum/context/a.md", "new\n");
    const plain = await invoke(differing, ["migrate"]);
    expect(plain.code).toBe(5);
    expect(plain.stderr).toContain("different in both (1): a.md");
    expect(plain.stderr).toContain(sentence);
    expect(plain.stderr).not.toContain("nothing is only in");
    expect(plain.stderr).not.toContain("can be removed");

    const identical = temp();
    write(identical, ".lore/a.md", "old\n");
    write(identical, ".opum/context/a.md", "old\n");
    const removable = await invoke(identical, ["migrate"]);
    expect(removable.code).toBe(5);
    expect(removable.stderr).toContain(".lore/ can be removed");
    expect(removable.stderr).not.toContain("remove nothing");
    expect(removable.stderr).not.toContain("not compared");
  });

  test("a file named like the removable sentence does not hide the read warning", async () => {
    const root = temp();
    write(root, ".lore/x can be removed", "old\n");
    mkdirSync(join(root, ".opum/context"), { recursive: true });
    const result = await invoke(root, ["migrate"]);
    expect(result.code).toBe(5);
    expect(result.stderr).toContain("only in .lore/ (1): x can be removed\nNothing was written.\n");
    expect(result.stderr).toContain("is not used: x can be removed. Merge it by hand.");
    expect(result.stderr).toContain("Contents and links were not compared, so remove nothing because of this.\n");
  });

  test.skipIf(noModes)("a read that could not list a folder says to remove nothing", async () => {
    const root = temp();
    write(root, ".lore/locked/a.md", "a\n");
    mkdirSync(join(root, ".opum/context"), { recursive: true });
    chmodSync(join(root, ".lore/locked"), 0o000);
    locked.push(join(root, ".lore/locked"));
    const result = await invoke(root, ["types"]);
    expect(result.stderr).toContain("could not be listed: .lore/locked/; remove nothing.\n");
  });

  test.skipIf(noModes)("a read names the known file beside the folder it could not list", async () => {
    const root = temp();
    write(root, ".lore/a.md", "a\n");
    write(root, ".lore/locked/b.md", "b\n");
    mkdirSync(join(root, ".opum/context"), { recursive: true });
    chmodSync(join(root, ".lore/locked"), 0o000);
    locked.push(join(root, ".lore/locked"));
    const result = await invoke(root, ["types"]);
    expect(result.stderr).toContain(
      "could not be listed: .lore/locked/; known to be only in .lore/: a.md; remove nothing.\n",
    );
  });

  test("a cut list says that --json has all, and a name of control characters stays visible", () => {
    expect(formatLeftoverPathList(["a", "b", "c", "d", "e", "f"])).toBe(
      "a, b, c, d, e, and 1 more (`--json` lists all)",
    );
    expect(formatLeftoverPathList(["dir/\x01\x7f"])).toBe("dir/\\u0001\\u007f");
  });
});

describe("the replay key and the stored answer come from one look", () => {
  function gitRepo(): string {
    const root = temp();
    write(root, "README.md", "hello\n");
    write(root, ".gitignore", "*.tmp\n");
    const git = (args: string[]) =>
      Bun.spawnSync(["git", "-c", "user.email=test@example.com", "-c", "user.name=Test", ...args], {
        cwd: root,
        stdout: "pipe",
        stderr: "pipe",
      });
    expect(git(["init", "--initial-branch=main"]).exitCode).toBe(0);
    expect(git(["add", "-A"]).exitCode).toBe(0);
    expect(git(["commit", "-m", "init"]).exitCode).toBe(0);
    return root;
  }
  const base = { command: "check", args: [], mode: "json", stdoutColor: false, stderrColor: false, env: {} };
  const look = (...names: string[]) => ({ count: names.length, onlyInOld: names });

  test("the key follows the look it is given, not a second look at the disk", () => {
    const root = gitRepo();
    write(root, ".opum/context/a.tmp", "x\n");
    write(root, ".lore/a.tmp", "x\n");
    const first = commandInputHash({ ...base, root, bothFolders: look() });
    write(root, ".lore/added.tmp", "x\n");
    expect(commandInputHash({ ...base, root, bothFolders: look() })).toBe(first as string);
    expect(commandInputHash({ ...base, root, bothFolders: look("added.tmp") })).not.toBe(first);
  });

  test("a locked run keys its stored result by the look its output carries", async () => {
    const root = gitRepo();
    const common = resolveGitCommonDirChecked(root, realGitRunner);
    if (common.kind !== "dir") throw new Error(`no common directory: ${common.kind}`);
    const storedKey = async (names: string[]): Promise<string> => {
      await runLockedCommand({
        root,
        command: "check",
        args: [],
        output: { mode: "json", color: false, bothFolders: look(...names) },
        stdout: sink(),
        stderr: sink(),
        reusable: true,
        run: () => 0,
      });
      return JSON.parse(readFileSync(advisoryResultPath(common.dir, "check"), "utf8")).inputHash as string;
    };
    expect(await storedKey(["a"])).not.toBe(await storedKey(["b"]));
  });
});
