import { afterEach, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { run } from "../src/cli.ts";
import { commandInputHash, type GitRunner } from "../src/core/advisory-lock.ts";
import { inStartedName, setStartedName, startedName } from "../src/core/command-name.ts";
import { LEGACY_ALIAS_MARKER } from "../src/core/legacy-alias.ts";

/**
 * OCTX-958: the started name (rule b) through one helper, the exit of the legacy
 * marker into `run()`, the launcher's own error prefixes, the advisory input hash,
 * and the README's new-only command spellings.
 */

afterEach(() => {
  setStartedName(false);
});

function runQuiet(argv: readonly string[]): number | Promise<number> {
  const write = () => {};
  return run(["node", "opum-context", ...argv], {
    stdout: { write },
    stderr: { write },
    isTTY: false,
    env: {},
  });
}

test("the default started name is opum-context", () => {
  expect(startedName()).toBe("opum-context");
});

test("each run() sets the started name from its own marker, so no run leaks into the next", async () => {
  await runQuiet([LEGACY_ALIAS_MARKER, "--version", "--plain"]);
  expect(startedName()).toBe("lore");
  await runQuiet(["--version", "--plain"]);
  expect(startedName()).toBe("opum-context");
  // A second modern run after the legacy one must not inherit the legacy name.
  await runQuiet(["--version", "--plain"]);
  expect(startedName()).toBe("opum-context");
  await runQuiet([LEGACY_ALIAS_MARKER, "--version", "--plain"]);
  expect(startedName()).toBe("lore");
});

test("inStartedName renders static text in the started name and leaves identifiers alone", () => {
  const staticText = "Run `opum-context check` and opum-context --help.\n`opum-context`\nopum-context.";
  expect(inStartedName(staticText)).toBe(staticText);

  setStartedName(true);
  expect(startedName()).toBe("lore");
  expect(inStartedName(staticText)).toBe("Run `lore check` and lore --help.\n`lore`\nlore.");

  const identifiers = [
    "@opum-ai/context",
    "/opum-context:context dashboard",
    "mcp__opum-context__dashboard",
    "opum-context@opum",
    ".opum/context/config.toml",
    "opum-context.cjs",
  ].join(" | ");
  expect(inStartedName(identifiers)).toBe(identifiers);
});

test("a document's own text is never changed by inStartedName", () => {
  const document = [
    "# lore",
    "",
    "A repository keeps its data in `.opum/context/` and uses the package `@opum-ai/context`.",
    "The plugin `opum-context@opum` exposes `/opum-context:context dashboard` and the",
    "`mcp__opum-context__dashboard` tool. Words like lore, explore and folklore are prose.",
  ].join("\n");
  expect(inStartedName(document)).toBe(document);
  setStartedName(true);
  expect(inStartedName(document)).toBe(document);
});

const fakeGit: GitRunner = (root, args) => {
  const invocation = args.join(" ");
  if (invocation === "rev-parse --show-toplevel") return { ok: true, stdout: root };
  if (invocation === "rev-parse HEAD") return { ok: true, stdout: "abc123\n" };
  if (invocation === "show -s --format=%cI HEAD") return { ok: true, stdout: "2026-12-22T00:00:00Z\n" };
  if (invocation.startsWith("diff ")) return { ok: true, stdout: "" };
  if (invocation.startsWith("ls-files ")) return { ok: true, stdout: "" };
  return { ok: false, stdout: "" };
};

test("the started name is part of the advisory input hash", () => {
  const options = {
    root: process.cwd(),
    command: "check",
    args: [] as readonly string[],
    mode: "plain",
    stdoutColor: false,
    stderrColor: false,
    git: fakeGit,
  };
  setStartedName(false);
  const modern = commandInputHash(options);
  expect(modern).not.toBeNull();
  expect(commandInputHash(options)).toBe(modern);
  setStartedName(true);
  const legacy = commandInputHash(options);
  expect(legacy).not.toBeNull();
  expect(legacy).not.toBe(modern);
});

test("the launcher repeats the legacy marker constant and chooses its name from it", () => {
  const launcher = readFileSync(join(import.meta.dir, "..", "bin", "opum-context.cjs"), "utf8");
  expect(launcher).toContain(`const LEGACY_ALIAS_MARKER = ${JSON.stringify(LEGACY_ALIAS_MARKER)};`);
  expect(launcher).toContain("process.argv[2] === LEGACY_ALIAS_MARKER");
});

test("README.md has no old package on an install line and no command line starting lore or quest", () => {
  const readme = readFileSync(join(import.meta.dir, "..", "README.md"), "utf8");
  const lines = readme.split("\n");
  const oldPackageInstall = lines.filter((line) => /@opum-ai\/lore/.test(line) && /\b(?:npm|npx|bunx?)\b/.test(line));
  expect(oldPackageInstall).toEqual([]);
  const oldCommands = lines
    .map((line) => line.trim().replace(/^\$\s+/, ""))
    .filter((line) => /^(?:lore|quest)\s/.test(line));
  expect(oldCommands).toEqual([]);
  // Positive controls: the new names are what the README actually carries.
  expect(readme).toContain("npm install -g @opum-ai/context");
  expect(lines.some((line) => line.trim() === "opum-context sync")).toBe(true);
  expect(lines.some((line) => line.trim().startsWith("opum-tasks init "))).toBe(true);
});
