/**
 * The bundles of OCTX-954's last OKF slice: a root index whose first lines can hide the version it
 * declares, and the reading commands that must not mind.
 */

import { mkdirSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { RunContext } from "../../src/cli";
import { capture, fakeAdapter, makeTask } from "../helpers";

const KEYS = "type: Reference\ntitle: Root\ndescription: Root.\nsummary: Root.\n";
const BODY = "# Root\n\n<!-- lore:index:begin -->\n<!-- lore:index:end -->\n";

function index(version: string | undefined, open = "---", close = "---"): string {
  const declared = version === undefined ? "" : `okf_version: "${version}"\n`;
  return `${open}\n${declared}${KEYS}${close}\n${BODY}`;
}

/** The ways a root index's first lines can be other than a plain fence. */
const SHAPES: Readonly<Record<string, (version: string | undefined) => string>> = {
  "blank after the opening fence": (version) => index(version, "--- "),
  "blank after the closing fence": (version) => index(version, "---", "--- "),
  "empty first line": (version) => `\n${index(version)}`,
  "indented fence": (version) => index(version, "  ---"),
  "two empty lines": (version) => `\n\n${index(version)}`,
  "BOM and blank": (version) => `\uFEFF${index(version, "--- ")}`,
};

export interface RootInput {
  readonly name: string;
  readonly index: string;
}

/** Every shape declaring 0.3: a writer refuses each of them. */
export const HIDDEN: readonly RootInput[] = Object.entries(SHAPES).map(([name, make]) => ({
  name: `${name}, 0.3`,
  index: make("0.3"),
}));

/** The first three shapes without a 0.3 declaration: nothing is ever refused. */
export const HARMLESS: readonly RootInput[] = Object.entries(SHAPES)
  .slice(0, 3)
  .flatMap(([name, make]) =>
    ["0.2", "0.1", undefined].map((version) => ({
      name: `${name}, ${version ?? "no declaration"}`,
      index: make(version),
    })),
  );

const STORY = `---
type: Story
title: Story
description: A story.
summary: A story.
status: draft
tasks:
  - LORE-1
---
# Story

## Acceptance criteria

- It works.

<!-- lore:tasks:begin -->
<!-- lore:tasks:end -->
`;

const OTHER = `---
type: Story
title: Other
description: Another story.
summary: Another story.
status: draft
---
# Other

## Acceptance criteria

- It works. See [the story](story.md).
`;

const LOG = "# Log\n\n## 2026-06-25\n\n- 2026-06-25T12:00:00Z 0000000 A note\n\nA hand-written line.\n";

export function writeRel(root: string, rel: string, text: string): void {
  const abs = join(root, rel);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, text);
}

export function writeBundle(root: string, rootIndex: string): void {
  writeRel(root, "docs/index.md", rootIndex);
  writeRel(root, "docs/stories/story.md", STORY);
  writeRel(root, "docs/stories/other.md", OTHER);
  writeRel(root, "docs/log.md", LOG);
  writeRel(
    root,
    "workspace.json",
    `${JSON.stringify({
      schemaVersion: "lore-workspace-manifest/1",
      workspaceId: "single",
      members: [{ memberId: "solo", locator: ".", displayName: "Solo", expectedRef: "refs/heads/main" }],
      links: [],
    })}\n`,
  );
}

/** A repository on `main` with one commit at a fixed date, so what a reader prints is reproducible. */
export function commitBundle(root: string): void {
  const date = "2026-12-22T12:00:00Z";
  const env = { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date };
  for (const args of [
    ["init", "-q", "-b", "main"],
    ["config", "user.name", "Test"],
    ["config", "user.email", "test@example.invalid"],
    ["config", "commit.gpgsign", "false"],
    ["config", "core.autocrlf", "false"],
    ["add", "-A"],
    ["commit", "-q", "-m", "start"],
  ]) {
    const result = Bun.spawnSync(["git", ...args], { cwd: root, env });
    if (result.exitCode !== 0) throw new Error(`git ${args[0]}: ${result.stderr.toString()}`);
  }
}

export interface Reader {
  readonly name: string;
  readonly args: readonly string[];
  readonly setup?: (root: string) => void;
}

const AGENT_PROFILE =
  'schema_version = 1\nname = "dev"\ndescription = "Dev."\nkind = "specialist"\nsources = ["stories/other"]\n';

export const READERS: readonly Reader[] = [
  { name: "query", args: ["query", "story"] },
  { name: "query --workspace", args: ["query", "story", "--workspace", "workspace.json"] },
  { name: "read", args: ["read", "stories/story"] },
  { name: "export", args: ["export"] },
  { name: "graph", args: ["graph"] },
  { name: "pack", args: ["pack", "stories/story"] },
  { name: "rollup", args: ["rollup", "stories/story"] },
  { name: "orphans", args: ["orphans"] },
  { name: "explorer", args: ["explorer", "--out", "explorer.html"] },
  { name: "check", args: ["check"] },
  { name: "check a folder", args: ["check", "docs/stories"] },
  { name: "check a file", args: ["check", "docs/index.md"] },
  {
    name: "check with an agent profile",
    args: ["check"],
    setup: (root) => writeRel(root, ".lore/agents/dev.toml", AGENT_PROFILE),
  },
  {
    name: "check with the root index a link inside the bundle",
    args: ["check"],
    setup: (root) => {
      mkdirSync(join(root, "docs/real"), { recursive: true });
      renameSync(join(root, "docs/index.md"), join(root, "docs/real/root.md"));
      symlinkSync("real/root.md", join(root, "docs/index.md"));
    },
  },
];

export interface Outcome {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

/** Run one command through `run`, with the temporary root replaced in what it prints. */
export async function invoke(
  run: (argv: readonly string[], context: RunContext) => number | Promise<number>,
  root: string,
  args: readonly string[],
): Promise<Outcome> {
  const stdout = capture();
  const stderr = capture();
  const code = await run(["bun", "cli", ...args, "--json"], {
    cwd: root,
    env: {},
    stdout,
    stderr,
    adapter: fakeAdapter([makeTask("LORE-1", { status: "Done" }), makeTask("LORE-2")], {
      listTasks: "ok",
      probe: "ok",
    }),
    headCommitDate: () => "2026-12-22",
  });
  const clean = (text: string): string => text.replaceAll(root, "<root>");
  return { code, stdout: clean(stdout.text()), stderr: clean(stderr.text()) };
}
