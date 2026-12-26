/**
 * OCTX-991: when `.lore/` and `.opum/context/` both exist, the write refusal (exit 6, `drift`)
 * and `migrate` (exit 5, `conflict`) name the records that are only in the old folder, the ones
 * that differ between the two, and how to bring them over without losing a file.
 *
 * The fixture reproduces a moved project in which lore 0.15.1's `init` created the old folder
 * again — the cause the spec names — WITHOUT starting 0.15.1. The fixed files are copies from
 * this repository's own history and templates:
 *
 * - `.lore/config.toml` is a fixed copy of the string lore-cli 0.15.1 scaffolded as its
 *   DEFAULT_CONFIG_TOML (this repository's history at the lore-cli import, commit `daab2eb`,
 *   `src/core/scaffold.ts`); `.opum/context/config.toml` is a fixed copy of the same template as
 *   1.0.1 ships it (today's `src/core/scaffold.ts`). The two spell `lore` vs `opum-context`, so
 *   the fixture's config.toml lands in "different in both" exactly as the spec's example shows.
 * - `agents/x.toml` is an agent profile in the shape this repository's agent tests use, and
 *   `templates/story.md` a user template in the shape `new` renders: in a moved project those
 *   are the user's own files, present only in `.lore/` because a re-run 0.15.1 `init` cannot
 *   recreate them in `.opum/context/`. They make up the spec's "only in .lore/" list.
 * - `.lore/cache/` holds the derived cache 0.15.1 wrote on first use; the walk skips it, except
 *   `cache/snapshots/`, which a user retains on purpose and is always listed.
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { run } from "../src/cli";

const onWindows = process.platform === "win32";
const roots: string[] = [];
afterEach(() => {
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

async function invoke(root: string, args: readonly string[]) {
  const stdout = sink();
  const stderr = sink();
  const code = await run(["bun", "opum-context", ...args], { cwd: root, stdout, stderr, isTTY: false });
  return { code, stdout: stdout.text(), stderr: stderr.text() };
}

/** The config.toml lore-cli 0.15.1 scaffolded (fixed copy from history: import commit `daab2eb`). */
const CONFIG_0151 = `# lore configuration — committed, team-shared knobs for \`lore sync\` / \`lore check\`.
# Every setting is OPTIONAL: with this file absent, or every line below commented,
# lore uses the documented defaults. See docs/adr/0013-lore-state-directory.md.

# [reconcile]
# Status roll-up policy applied by \`lore sync\` / \`lore check\`.
# mode = "task-rollup"   # all tasks Done -> done; any In Progress -> in-progress; else todo
`;

/** The config.toml 1.0.1 scaffolds (fixed copy of today's template, `src/core/scaffold.ts`). */
const CONFIG_101 = `# lore configuration — committed, team-shared knobs for \`opum-context sync\` / \`opum-context check\`.
# Every setting is OPTIONAL: with this file absent, or every line below commented,
# lore uses the documented defaults. See docs/adr/0013-lore-state-directory.md.

# [reconcile]
# Status roll-up policy applied by \`opum-context sync\` / \`opum-context check\`.
# mode = "task-rollup"   # all tasks Done -> done; any In Progress -> in-progress; else todo
`;

/** An agent profile in the shape this repository's agent tests and docs use. */
const AGENT_X =
  'schema_version = 1\nname = "x"\ndescription = "The old-folder agent."\nkind = "specialist"\npinned = []\n';

/** A user template in the shape `new` renders (a title and summary placeholders). */
const STORY_TEMPLATE = "# {{title}}\n\n## Summary\n\n{{summary}}\n";

/** The cache .gitignore migrate and init write: identical on both sides, so it is never listed. */
const GITIGNORE = "# lore transient cache\ncache/\n";

/** The moved-project fixture the spec describes: `.lore/` as 0.15.1's `init` left it again. */
function movedProject(): string {
  const root = mkdtempSync(join(tmpdir(), "octx991-moved-"));
  roots.push(root);
  // The moved side: what the project holds under the new folder (1.0.1's config, the shared
  // .gitignore, the empty templates marker), plus a minimal bundle so a write after the hint works.
  write(root, ".opum/context/config.toml", CONFIG_101);
  write(root, ".opum/context/.gitignore", GITIGNORE);
  write(root, ".opum/context/templates/.gitkeep", "");
  write(root, "docs/reference/rules.md", "---\ntype: Reference\ntitle: Rules\nsummary: Rules.\n---\n# Rules\n");
  // The re-created old side: 0.15.1's scaffold (config with the old wording, the same .gitignore,
  // the same empty templates marker, a used cache) plus the user's own files that only live here.
  write(root, ".lore/config.toml", CONFIG_0151);
  write(root, ".lore/.gitignore", GITIGNORE);
  write(root, ".lore/templates/.gitkeep", "");
  write(root, ".lore/cache/graph/ladybug/0", "derived cache bytes\n");
  write(root, ".lore/agents/x.toml", AGENT_X);
  write(root, ".lore/templates/story.md", STORY_TEMPLATE);
  return root;
}

const HEAD =
  "both .lore/ and .opum/context/ exist; Opum Context uses .opum/context/ and will not write until .lore/ is gone";
const HINT =
  "by hand: 1. copy the files that are only in .lore/ to the same place in .opum/context/; don't replace a file that is already there. 2. compare the different ones; keep the .opum/context/ version unless you changed the old one on purpose. 3. rename .lore/ to .lore-old, and delete it only when everything works.";

describe("OCTX-991 the write refusal names the old folder's contents", () => {
  test("a moved project re-initialised by 0.15.1: the JSON input and the text carry both lists", async () => {
    const root = movedProject();
    const json = await invoke(root, ["link", "adr/0001-a", "TASK-1", "--json"]);
    expect(json.code).toBe(6);
    expect(json.stdout).toBe("");
    const envelope = JSON.parse(json.stderr);
    expect(envelope.error_type).toBe("drift");
    expect(envelope.message).toBe(HEAD);
    expect(envelope.hint).toBe(HINT);
    expect(envelope.input).toEqual({
      reason: "both_folders",
      onlyInOld: ["agents/x.toml", "templates/story.md"],
      different: ["config.toml"],
    });

    const plain = await invoke(root, ["link", "adr/0001-a", "TASK-1"]);
    expect(plain.code).toBe(6);
    expect(plain.stderr).toBe(
      `error: ${HEAD}\n  only in .lore/ (2): agents/x.toml, templates/story.md\n  different in both (1): config.toml\nhint: ${HINT}\n`,
    );
  });

  test("the text shows five paths per list and then 'and N more'; JSON has all", async () => {
    const root = mkdtempSync(join(tmpdir(), "octx991-many-"));
    roots.push(root);
    for (let index = 1; index <= 7; index += 1) {
      write(root, `.lore/agents/a${index}.toml`, "profile\n");
      write(root, `.opum/context/other/b${index}.toml`, "new\n");
    }
    for (let index = 1; index <= 7; index += 1) {
      write(root, `.lore/other/b${index}.toml`, "old\n");
    }
    const json = await invoke(root, ["link", "adr/0001-a", "TASK-1", "--json"]);
    expect(json.code).toBe(6);
    const input = (JSON.parse(json.stderr) as { input: { onlyInOld: string[]; different: string[] } }).input;
    expect(input.onlyInOld).toHaveLength(7);
    expect(input.different).toHaveLength(7);
    const plain = await invoke(root, ["link", "adr/0001-a", "TASK-1"]);
    expect(plain.stderr).toContain(
      "only in .lore/ (7): agents/a1.toml, agents/a2.toml, agents/a3.toml, agents/a4.toml, agents/a5.toml, and 2 more",
    );
    expect(plain.stderr).toContain(
      "different in both (7): other/b1.toml, other/b2.toml, other/b3.toml, other/b4.toml, other/b5.toml, and 2 more",
    );
  });

  test("a retained snapshot is listed and is never called a removable cache", async () => {
    const root = mkdtempSync(join(tmpdir(), "octx991-snapshot-"));
    roots.push(root);
    write(root, ".lore/cache/graph/ladybug/0", "derived\n");
    write(root, ".lore/cache/snapshots/2026-01-01T00-00-00Z.json", '{"kind":"snapshot"}\n');
    write(root, ".opum/context/config.toml", CONFIG_101);
    const plain = await invoke(root, ["link", "adr/0001-a", "TASK-1"]);
    expect(plain.code).toBe(6);
    expect(plain.stderr).toContain("only in .lore/ (1): cache/snapshots/2026-01-01T00-00-00Z.json");
    expect(plain.stderr).not.toContain("holds only a cache");
    expect(plain.stderr).not.toContain("every file in .lore/");
  });

  test("a cache-only .lore/ is called exactly that, and a truly identical .lore/ is called removable", async () => {
    const cacheOnly = mkdtempSync(join(tmpdir(), "octx991-cache-only-"));
    roots.push(cacheOnly);
    write(cacheOnly, ".lore/cache/graph/ladybug/0", "derived\n");
    write(cacheOnly, ".opum/context/config.toml", CONFIG_101);
    const cacheRefusal = await invoke(cacheOnly, ["link", "adr/0001-a", "TASK-1"]);
    expect(cacheRefusal.code).toBe(6);
    expect(cacheRefusal.stderr).toContain(`${HEAD}\n.lore/ holds only a cache and can be removed`);

    const identical = mkdtempSync(join(tmpdir(), "octx991-identical-"));
    roots.push(identical);
    write(identical, ".lore/config.toml", CONFIG_101);
    write(identical, ".opum/context/config.toml", CONFIG_101);
    const identicalRefusal = await invoke(identical, ["link", "adr/0001-a", "TASK-1"]);
    expect(identicalRefusal.code).toBe(6);
    expect(identicalRefusal.stderr).toContain(
      `${HEAD}\nevery file in .lore/ is also in .opum/context/ with the same content; .lore/ can be removed`,
    );
  });

  const noModes = process.platform === "win32" || process.getuid?.() === 0;
  if (noModes) console.warn("NOT TESTED HERE: an unreadable file, permissions do not bind here");
  test.skipIf(noModes)("an unreadable file counts as different, never as 'nothing unique'", async () => {
    const root = mkdtempSync(join(tmpdir(), "octx991-unreadable-"));
    roots.push(root);
    write(root, ".lore/config.toml", CONFIG_101);
    write(root, ".opum/context/config.toml", CONFIG_101);
    chmodSync(join(root, ".lore/config.toml"), 0o000);
    const plain = await invoke(root, ["link", "adr/0001-a", "TASK-1"]);
    expect(plain.code).toBe(6);
    expect(plain.stderr).toContain("different in both (1): config.toml");
    expect(plain.stderr).not.toContain("every file in .lore/");
  });

  // Windows forbids control characters in file names.
  test.skipIf(onWindows)("a control character in a file name is stripped from text and escaped in JSON", async () => {
    const root = mkdtempSync(join(tmpdir(), "octx991-control-"));
    roots.push(root);
    write(root, ".opum/context/config.toml", CONFIG_101);
    write(root, ".lore/weird\x1b[2Jname.md", "body\n");
    const plain = await invoke(root, ["link", "adr/0001-a", "TASK-1"]);
    expect(plain.code).toBe(6);
    expect(plain.stderr).toContain("only in .lore/ (1): weirdname.md");
    expect(plain.stderr).not.toContain("\x1b");
    const json = await invoke(root, ["link", "adr/0001-a", "TASK-1", "--json"]);
    const input = (JSON.parse(json.stderr) as { input: { onlyInOld: string[] } }).input;
    expect(input.onlyInOld).toEqual(["weird\x1b[2Jname.md"]);
  });

  test.skipIf(onWindows)("a link is listed, never followed, and its target is never read", async () => {
    const root = mkdtempSync(join(tmpdir(), "octx991-link-"));
    roots.push(root);
    write(root, ".opum/context/config.toml", CONFIG_101);
    mkdirSync(join(root, ".lore"), { recursive: true });
    // A link pointing OUTSIDE the repository at a directory with a file in it: following the link
    // would list the foreign file as if it lived in .lore/; the walk must list the link itself
    // only. (The target is a real directory so the "follow links" break turns this test red.)
    const target = mkdtempSync(join(tmpdir(), "octx991-outside-"));
    roots.push(target);
    write(target, "foreign.md", "outside\n");
    symlinkSync(target, join(root, ".lore", "outside.md"));
    // Same-named links compare by target, again without following either: different targets list
    // as different, equal targets as nothing.
    symlinkSync("first-target", join(root, ".lore", "twice.md"));
    symlinkSync("second-target", join(root, ".opum/context", "twice.md"));
    symlinkSync("same-target", join(root, ".lore", "same.md"));
    symlinkSync("same-target", join(root, ".opum/context", "same.md"));
    const json = await invoke(root, ["link", "adr/0001-a", "TASK-1", "--json"]);
    expect(json.code).toBe(6);
    const input = (JSON.parse(json.stderr) as { input: { onlyInOld: string[]; different: string[] } }).input;
    expect(input.onlyInOld).toEqual(["outside.md"]);
    expect(input.different).toEqual(["twice.md"]);
  });

  test("following the hint brings every file over and the next write works", async () => {
    const root = movedProject();
    const refusal = await invoke(root, ["link", "adr/0001-a", "TASK-1"]);
    expect(refusal.code).toBe(6);
    expect(refusal.stderr).toContain(`hint: ${HINT}`);
    // Step 1: copy the files that are only in .lore/ to the same place in .opum/context/.
    write(root, ".opum/context/agents/x.toml", readFileSync(join(root, ".lore/agents/x.toml"), "utf8"));
    write(root, ".opum/context/templates/story.md", readFileSync(join(root, ".lore/templates/story.md"), "utf8"));
    // Step 2: keep the .opum/context/ version of the different file (do nothing).
    // Step 3: rename .lore/ away instead of deleting it.
    renameSync(join(root, ".lore"), join(root, ".lore-old"));
    const created = await invoke(root, ["new", "adr", "After hint", "--json"]);
    expect(created.code).toBe(0);
    expect(readFileSync(join(root, ".opum/context/agents/x.toml"), "utf8")).toBe(AGENT_X);
    expect(readFileSync(join(root, ".opum/context/templates/story.md"), "utf8")).toBe(STORY_TEMPLATE);
    expect(readFileSync(join(root, ".opum/context/config.toml"), "utf8")).toBe(CONFIG_101);
    // No file was lost: the old folder still holds its copies.
    expect(readFileSync(join(root, ".lore-old/agents/x.toml"), "utf8")).toBe(AGENT_X);
    expect(readFileSync(join(root, ".lore-old/templates/story.md"), "utf8")).toBe(STORY_TEMPLATE);
  });
});

describe("OCTX-991 migrate exits 5 with the same lists", () => {
  test("migrate refuses with the head, both lists and 'Nothing was written.'", async () => {
    const root = movedProject();
    const json = await invoke(root, ["migrate", "--json"]);
    expect(json.code).toBe(5);
    expect(json.stdout).toBe("");
    const envelope = JSON.parse(json.stderr);
    expect(envelope.error_type).toBe("conflict");
    expect(envelope.message).toBe(`${HEAD}. Nothing was written.`);
    expect(envelope.hint).toBe(HINT);
    expect(envelope.input).toEqual({
      reason: "both_folders",
      onlyInOld: ["agents/x.toml", "templates/story.md"],
      different: ["config.toml"],
    });
    const plain = await invoke(root, ["migrate"]);
    expect(plain.code).toBe(5);
    expect(plain.stderr).toBe(
      `error: ${HEAD}\n  only in .lore/ (2): agents/x.toml, templates/story.md\n  different in both (1): config.toml\nNothing was written.\nhint: ${HINT}\nwarning: both .lore/ and .opum/context/ exist; reading .opum/context/ only. 2 files are only in .lore/ and are not used: agents/x.toml, templates/story.md. Merge them by hand. Contents and links were not compared, so remove nothing because of this.\n`,
    );
    // Refusing wrote nothing: both folders keep every file.
    expect(readFileSync(join(root, ".lore/agents/x.toml"), "utf8")).toBe(AGENT_X);
    expect(readFileSync(join(root, ".opum/context/config.toml"), "utf8")).toBe(CONFIG_101);
  });
});
