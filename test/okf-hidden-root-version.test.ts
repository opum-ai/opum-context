/**
 * OCTX-954 H3, last slice: a writing command refuses when it would take the bundle's OKF version to
 * be another than `check` does and one of the two is 0.3 or newer; a reading command never refuses.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run } from "../src/cli";
import { applyKnowledgeAdoption } from "../src/commands/backlog";
import { LoreError } from "../src/errors";
import {
  commitBundle,
  HARMLESS,
  HIDDEN,
  invoke,
  type Outcome,
  READERS,
  type Reader,
  type RootInput,
  writeBundle,
  writeRel,
} from "./helpers/hidden-root-version";

const REFUSAL = "hide the declared version";

const WRITERS: Readonly<Record<string, readonly string[]>> = {
  sync: ["sync"],
  new: ["new", "Reference", "A new page"],
  link: ["link", "stories/story", "LORE-2", "--no-back-ref"],
  unlink: ["unlink", "stories/story", "LORE-1", "--no-back-ref"],
  rename: ["rename", "stories/story", "stories/renamed"],
  supersede: ["supersede", "stories/story", "stories/other"],
  replace: ["replace", "draft", "stable"],
  "scaffold mkdocs": ["scaffold", "mkdocs"],
  "scaffold docusaurus": ["scaffold", "docusaurus"],
  "scaffold obsidian": ["scaffold", "obsidian"],
  init: ["init"],
};

let root: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "octx954-hidden-version-")));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function setUp(input: RootInput, setup?: (root: string) => void): void {
  writeBundle(root, input.index);
  setup?.(root);
  commitBundle(root);
}

/** Every file outside `.git`, with its bytes base64-encoded, sorted by path. */
function snapshot(): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (dir: string, prefix: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (prefix === "" && entry.name === ".git") continue;
      const rel = `${prefix}${entry.name}`;
      if (entry.isDirectory()) {
        out[`${rel}/`] = "dir";
        walk(join(dir, entry.name), `${rel}/`);
      } else if (entry.isFile()) {
        out[rel] = readFileSync(join(dir, entry.name)).toString("base64");
      }
    }
  };
  walk(root, "");
  return out;
}

function expectRefused(outcome: Outcome): void {
  expect(outcome.code).toBe(6);
  const error = JSON.parse(outcome.stderr.trim().split("\n").at(-1) ?? "") as { message: string; hint: string };
  expect(error.message).toStartWith("docs/index.md: its first lines hide the declared version");
  expect(error.hint).toContain("must begin with `---`, without a blank line, a space or an indent before or after it");
}

/**
 * The exit codes of the readers as recorded at 165507a. A blank after the closing fence is a
 * malformed fence there for every reader; a blank after the opening fence ends `check` on a link or
 * on an older version with an uncaught error.
 */
function readerCode(input: RootInput, reader: Reader): number {
  if (reader.name === "check a file") return 2;
  if (input.name.startsWith("blank after the closing fence")) return 6;
  if (!reader.name.startsWith("check")) return 0;
  const openingBlank = /^(blank after the opening fence|BOM and blank)/.test(input.name);
  if (!openingBlank) return 6;
  if (reader.name.endsWith("a link inside the bundle")) return 1;
  return input.name.endsWith(", 0.3") || reader.name === "check a folder" ? 6 : 1;
}

describe.each([...HIDDEN])("$name", (input) => {
  test.each(Object.keys(WRITERS))("%s refuses and changes nothing", async (writer) => {
    setUp(input);
    const before = snapshot();
    expectRefused(await invoke(run, root, WRITERS[writer] as readonly string[]));
    expect(snapshot()).toEqual(before);
  });

  test("backlog adopt apply refuses and changes nothing", () => {
    setUp(input);
    const before = snapshot();
    let caught: unknown;
    try {
      applyKnowledgeAdoption(root, "manifest.json", "digest");
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(LoreError);
    expect((caught as LoreError).type).toBe("validation");
    expect((caught as LoreError).message).toContain(REFUSAL);
    expect(snapshot()).toEqual(before);
  });
});

describe.each([...HARMLESS])("$name", (input) => {
  test.each(Object.keys(WRITERS))("%s is not refused", async (writer) => {
    setUp(input);
    const outcome = await invoke(run, root, WRITERS[writer] as readonly string[]);
    expect(outcome.stdout + outcome.stderr).not.toContain(REFUSAL);
  });
});

describe.each([...HIDDEN, ...HARMLESS])("$name", (input) => {
  test.each(READERS.map((reader) => reader.name))("%s reads as before", async (name) => {
    const reader = READERS.find((candidate) => candidate.name === name) as Reader;
    setUp(input, reader.setup);
    const outcome = await invoke(run, root, reader.args);
    expect(outcome.stdout + outcome.stderr).not.toContain(REFUSAL);
    expect(outcome.code).toBe(readerCode(input, reader));
  });
});

describe("the edges of the rule", () => {
  const rootIndex = (version: string): string =>
    `---\nokf_version: ${version}\ntype: Reference\ntitle: Root\ndescription: Root.\nsummary: Root.\n---\n# Root\n`;

  test.each(Object.keys(WRITERS))("%s is not refused on a plain 0.3 fence", async (writer) => {
    setUp({ name: "plain", index: rootIndex('"0.3"') });
    const outcome = await invoke(run, root, WRITERS[writer] as readonly string[]);
    expect(outcome.stdout + outcome.stderr).not.toContain(REFUSAL);
  });

  test.each([["sync"], ["rename"], ["supersede"], ["replace"]])("%s --dry-run only reads", async (writer) => {
    setUp(HIDDEN[2] as RootInput);
    const outcome = await invoke(run, root, [...(WRITERS[writer] as readonly string[]), "--dry-run"]);
    expect(outcome.stdout + outcome.stderr).not.toContain(REFUSAL);
  });

  test("the refusal names the line", async () => {
    setUp(HIDDEN[1] as RootInput);
    const outcome = await invoke(run, root, ["sync"]);
    expectRefused(outcome);
    expect(outcome.stderr).toContain("(see line 7)");
  });

  test("on unparseable 0.3 frontmatter sync keeps its own error and replace refuses", async () => {
    setUp({ name: "broken", index: '---\nokf_version: "0.3"\nbroken: [\n---\n# Root\n' });
    writeRel(root, "docs/note.md", "draft\n");
    const sync = await invoke(run, root, ["sync"]);
    expect(sync.code).toBe(6);
    expect(sync.stderr).not.toContain(REFUSAL);
    expectRefused(await invoke(run, root, ["replace", "draft", "stable"]));
  });
});
