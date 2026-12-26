/**
 * OCTX-991, second review: files and folders tied together below the two data folders are never
 * called removable, and the steps that move `.lore/` are not given.
 */
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import { run } from "../src/cli";
import { applySyncWritePlan } from "../src/commands/sync";

const roots: string[] = [];
const spies: Array<{ mockRestore: () => void }> = [];
afterEach(() => {
  for (const spy of spies.splice(0)) spy.mockRestore();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

const noLinks = process.platform === "win32";
if (noLinks) console.warn("NOT TESTED HERE: symbolic links, this is win32");

function temp(): string {
  const root = fs.mkdtempSync(join(tmpdir(), "octx991-tied-"));
  roots.push(root);
  return root;
}

function write(root: string, rel: string, contents: string): void {
  const path = join(root, rel);
  fs.mkdirSync(dirname(path), { recursive: true });
  fs.writeFileSync(path, contents);
}

function link(root: string, rel: string, target: string): void {
  fs.mkdirSync(dirname(join(root, rel)), { recursive: true });
  fs.symlinkSync(target, join(root, rel));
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

/** A writing command and `migrate`, each in text and `--json`. */
async function refusals(root: string) {
  const results = [];
  for (const [args, code] of [
    [LINK, 6],
    [["migrate"], 5],
  ] as const) {
    const plain = await invoke(root, args);
    const json = await invoke(root, [...args, "--json"]);
    expect(plain.code).toBe(code);
    expect(json.code).toBe(code);
    results.push({ text: plain.stderr, envelope: JSON.parse(json.stderr) as Record<string, any> });
  }
  return results;
}

async function expectTied(root: string, tied: ReadonlyArray<{ path: string; how: string }>): Promise<void> {
  for (const { text, envelope } of await refusals(root)) {
    for (const all of [text, JSON.stringify(envelope)]) {
      expect(all).not.toContain("can be removed");
      expect(all).not.toContain("rename .lore/ to .lore-old, and delete");
    }
    for (const { path } of tied) {
      expect(text).toContain(path);
      expect(envelope.message).toContain(path);
    }
    expect(text).toContain("remove nothing");
    expect(envelope.hint).toStartWith("by hand: 1. remove nothing.");
    expect(envelope.input.tied).toEqual(tied);
  }
}

/** `path` reports the device and file number of `as`, the way a bind mount does. */
function mountOver(path: string, as: string): void {
  const real = fs.statSync;
  const spy = spyOn(fs, "statSync").mockImplementation(((target: string, options?: any) => {
    const at = String(target);
    const moved = at === path || at.startsWith(`${path}${sep}`) ? as + at.slice(path.length) : at;
    return real(moved, options);
  }) as typeof fs.statSync);
  spies.push(spy);
}

describe("files tied together below the two folders", () => {
  test.skipIf(noLinks)("a linked config.toml", async () => {
    const root = temp();
    write(root, ".lore/config.toml", "a\n");
    link(root, ".opum/context/config.toml", "../../.lore/config.toml");
    await expectTied(root, [{ path: ".opum/context/config.toml", how: "into" }]);
  });

  test.skipIf(noLinks)("a linked templates folder", async () => {
    const root = temp();
    write(root, ".lore/templates/story.md", "a\n");
    link(root, ".opum/context/templates", "../../.lore/templates");
    await expectTied(root, [{ path: ".opum/context/templates", how: "into" }]);
  });

  test.skipIf(noLinks)("a broken link that points into .lore", async () => {
    const root = temp();
    write(root, ".lore/a.md", "a\n");
    link(root, ".opum/context/gone.md", "../../.lore/gone.md");
    await expectTied(root, [{ path: ".opum/context/gone.md", how: "into" }]);
  });

  test.skipIf(noLinks)("a link that goes into .lore through a parent folder outside", async () => {
    const root = temp();
    write(root, ".lore/templates/story.md", "a\n");
    link(root, "shared", ".lore/templates");
    link(root, ".opum/context/story.md", "../../shared/story.md");
    await expectTied(root, [{ path: ".opum/context/story.md", how: "into" }]);
  });

  test.skipIf(noLinks)("a linked folder outside that holds a link into .lore", async () => {
    const root = temp();
    write(root, ".lore/a.md", "a\n");
    link(root, "shared/a.md", "../.lore/a.md");
    link(root, ".opum/context/notes", "../../shared");
    await expectTied(root, [{ path: ".opum/context/notes/a.md", how: "into" }]);
  });

  test.skipIf(noLinks)("a link in .lore that reaches the new file", async () => {
    const root = temp();
    write(root, ".opum/context/config.toml", "a\n");
    link(root, ".lore/config.toml", "../.opum/context/config.toml");
    await expectTied(root, [{ path: ".opum/context/config.toml", how: "same" }]);
  });

  test.skipIf(noLinks)("a .lore link to itself is named where it is", async () => {
    const root = temp();
    link(root, ".lore/x", "x");
    fs.mkdirSync(join(root, ".opum/context"), { recursive: true });
    await expectTied(root, [{ path: ".lore/x", how: "unknown" }]);
    expect((await invoke(root, LINK)).stderr).toContain(
      ".lore/x could not be told apart from what is in .opum/context/",
    );
  });

  test.skipIf(noLinks)("a path tied in two ways is listed once", async () => {
    const root = temp();
    write(root, "outside.md", "a\n");
    link(root, ".lore/x", "../outside.md");
    link(root, ".opum/context/x", "../../.lore/x");
    await expectTied(root, [{ path: ".opum/context/x", how: "into" }]);
  });

  test("a hard link", async () => {
    const root = temp();
    write(root, ".lore/a.md", "a\n");
    fs.mkdirSync(join(root, ".opum/context"), { recursive: true });
    fs.linkSync(join(root, ".lore/a.md"), join(root, ".opum/context/a.md"));
    await expectTied(root, [{ path: ".opum/context/a.md", how: "same" }]);
  });

  test("a bind-mounted file", async () => {
    const root = temp();
    write(root, ".lore/a.md", "a\n");
    write(root, ".opum/context/a.md", "a\n");
    mountOver(join(root, ".opum/context/a.md"), join(root, ".lore/a.md"));
    await expectTied(root, [{ path: ".opum/context/a.md", how: "same" }]);
  });

  test("a bind-mounted folder", async () => {
    const root = temp();
    write(root, ".lore/templates/story.md", "a\n");
    write(root, ".opum/context/templates/story.md", "a\n");
    mountOver(join(root, ".opum/context/templates"), join(root, ".lore/templates"));
    await expectTied(root, [{ path: ".opum/context/templates", how: "same" }]);
  });

  test("a file number of 0 is doubt", async () => {
    const root = temp();
    write(root, ".lore/a.md", "a\n");
    write(root, ".opum/context/a.md", "a\n");
    const real = fs.statSync;
    const target = join(root, ".opum/context/a.md");
    spies.push(
      spyOn(fs, "statSync").mockImplementation(((path: string, options?: any) => {
        const stats = real(path, options) as any;
        if (String(path) === target) stats.ino = 0n;
        return stats;
      }) as typeof fs.statSync),
    );
    await expectTied(root, [{ path: ".opum/context/a.md", how: "unknown" }]);
  });
});

describe("a change during the look", () => {
  test("a file added to .lore/ means doubt", async () => {
    const root = temp();
    write(root, ".lore/a.md", "a\n");
    write(root, ".opum/context/a.md", "a\n");
    const real = fs.readFileSync;
    spies.push(
      spyOn(fs, "readFileSync").mockImplementation(((path: string, options?: any) => {
        if (String(path) === join(root, ".lore/a.md")) write(root, ".lore/late.md", "late\n");
        return real(path, options);
      }) as typeof fs.readFileSync),
    );
    const result = await invoke(root, LINK);
    expect(result.code).toBe(6);
    expect(result.stderr).not.toContain("can be removed");
    expect(result.stderr).toContain("the folders changed while they were looked at; remove nothing");
  });
});

describe("the texts", () => {
  test("identical files beside a skipped cache: removable apart from the cache", async () => {
    const root = temp();
    write(root, ".lore/a.md", "a\n");
    write(root, ".lore/cache/x", "derived\n");
    write(root, ".opum/context/a.md", "a\n");
    const result = await invoke(root, LINK);
    expect(result.stderr).toContain("with the same content, apart from the cache; .lore/ can be removed");
  });

  test.skipIf(noLinks)("a read with a linked .opum/context does not say that every name is in both", async () => {
    const root = temp();
    write(root, ".lore/config.toml", "");
    link(root, ".opum/context", "../.lore");
    const result = await invoke(root, ["types"]);
    expect(result.stderr).not.toContain("every name in");
    expect(result.stderr).not.toContain("nothing is only in");
    expect(result.stderr).toContain(".opum/context is a link to ../.lore; ");
    expect(result.stderr).toContain("remove nothing.");
    const json = await invoke(root, ["types", "--json"]);
    expect(JSON.parse(json.stdout).bothFolders).toEqual({
      count: 0,
      onlyInOld: [],
      links: [{ folder: ".opum/context", target: "../.lore" }],
      relation: "same",
    });
  });

  test.skipIf(noLinks)("a broken link in .opum/context is named, and is not the version to keep", async () => {
    const root = temp();
    write(root, ".lore/config.toml", "a\n");
    link(root, ".opum/context/config.toml", "../../missing.toml");
    for (const { text, envelope } of await refusals(root)) {
      expect(text).toContain("broken link in .opum/context/ (1): config.toml");
      expect(text).not.toContain("different in both");
      expect(text).not.toContain("can be removed");
      expect(envelope.input.brokenLinks).toEqual(["config.toml"]);
      expect(envelope.input.different).toEqual([]);
      expect(envelope.hint).toContain("Where .opum/context/ has a broken link, do not keep it over the .lore/ file");
    }
  });
});

describe("a stored sync plan", () => {
  test("is not applied when both folders exist", async () => {
    const root = temp();
    fs.mkdirSync(join(root, ".lore"));
    fs.mkdirSync(join(root, ".opum/context"), { recursive: true });
    // `null` is "absent", so without the guard this plan WOULD be written.
    const plan = { writes: [{ path: "new.md", after: "x\n", beforeDigest: null }] };
    const refused = await applySyncWritePlan(root, plan).catch((error: unknown) => error);
    expect(fs.existsSync(join(root, "docs/new.md"))).toBe(false);
    expect(refused).toMatchObject({ type: "drift" });
    // The control: with one data folder the same plan is written.
    fs.rmdirSync(join(root, ".lore"));
    expect(await applySyncWritePlan(root, plan)).toBe(true);
    expect(fs.readFileSync(join(root, "docs/new.md"), "utf8")).toBe("x\n");
  });
});
