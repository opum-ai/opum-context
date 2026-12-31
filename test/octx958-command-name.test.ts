import { afterEach, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { TRACKER_INSTALL_REMEDY } from "../src/adapters/quest.ts";
import { run } from "../src/cli.ts";
import { commandInputHash, type GitRunner } from "../src/core/advisory-lock.ts";
import { inStartedName, setStartedName, startedName } from "../src/core/command-name.ts";
import { LEGACY_ALIAS_MARKER } from "../src/core/legacy-alias.ts";
import { VERSION } from "../src/meta.ts";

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

test("inStartedName takes command text, not whole documents: a bare opum-context in prose is rewritten too", () => {
  const identifiers = [
    "@opum-ai/context",
    "/opum-context:context dashboard",
    "mcp__opum-context__dashboard",
    "opum-context@opum",
    ".opum/context/config.toml",
    "opum-context.cjs",
  ].join(" | ");
  expect(inStartedName(identifiers)).toBe(identifiers);
  setStartedName(true);
  expect(startedName()).toBe("lore");
  expect(inStartedName(identifiers)).toBe(identifiers);

  const prose =
    "Run opum-context check before merging; keep @opum-ai/context, .opum/context/ and opum-context.cjs unchanged.";
  expect(inStartedName(prose)).toBe(
    "Run lore check before merging; keep @opum-ai/context, .opum/context/ and opum-context.cjs unchanged.",
  );
});

const fakeGit: GitRunner = (root, args) => {
  const invocation = args.join(" ");
  if (invocation === "rev-parse --show-toplevel") return { ok: true, stdout: root };
  if (invocation === "rev-parse HEAD") return { ok: true, stdout: "abc123\n" };
  if (invocation === "show -s --format=%cI HEAD") return { ok: true, stdout: "2026-12-22T00:00:00Z\n" };
  if (invocation === "rev-parse --show-object-format") return { ok: true, stdout: "sha1\n" };
  if (invocation === "config --null --name-only --get-regexp ^filter\\.") return { ok: true, stdout: "" };
  if (invocation === "diff-index --cached --raw -z --no-renames --full-index HEAD") return { ok: true, stdout: "" };
  if (invocation === "ls-files -s -z") return { ok: true, stdout: "" };
  if (invocation.startsWith("diff-files ")) return { ok: true, stdout: "" };
  if (invocation === "ls-files --others --exclude-standard -z") return { ok: true, stdout: "" };
  if (invocation === "ls-files --others --ignored --exclude-standard -z -- :(glob)docs/**/*.md") {
    return { ok: true, stdout: "" };
  }
  return { ok: false, stdout: "" };
};

test("the advisory input hash uses the fixed new name, never the started name", () => {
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
  expect(commandInputHash(options)).toBe(modern);
});

test("the launcher repeats the legacy marker constant and chooses its name from it", () => {
  const launcher = readFileSync(join(import.meta.dir, "..", "bin", "opum-context.cjs"), "utf8");
  expect(launcher).toContain(`const LEGACY_ALIAS_MARKER = ${JSON.stringify(LEGACY_ALIAS_MARKER)};`);
  expect(launcher).toContain("process.argv[2] === LEGACY_ALIAS_MARKER");
});

test("README.md has no old package on an install line and no old command anywhere, including prose", () => {
  const readme = readFileSync(join(import.meta.dir, "..", "README.md"), "utf8");
  const lines = readme.split("\n");
  const oldPackageInstall = lines.filter((line) => /@opum-ai\/lore/.test(line) && /\b(?:npm|npx|bunx?)\b/.test(line));
  expect(oldPackageInstall).toEqual([]);
  const OLD_COMMAND_VERBS =
    "agents|check|context|export|graph|help|init|instructions|link|migrate|new|orphans|pack|query|rename|replace|rollup|scaffold|supersede|sync|tasks|unlink|validate";
  const oldCommand = new RegExp("(?:^|[\\s`'(])(?:lore|quest)\\s+(?:" + OLD_COMMAND_VERBS + ")\\b");
  const oldCommands = lines
    .map((line) => line.trim().replace(/^\$\s+/, ""))
    .filter((line) => /^(?:lore|quest)\s/.test(line) || oldCommand.test(line));
  expect(oldCommands).toEqual([]);
  // Positive controls: the new names are what the README actually carries.
  expect(readme).toContain("npm install -g @opum-ai/context");
  expect(lines.some((line) => line.trim() === "opum-context sync")).toBe(true);
  expect(lines.some((line) => line.trim().startsWith("opum-tasks init "))).toBe(true);
});

test("README pins the Opum Tasks install to the version the program's own hint names", () => {
  const readme = readFileSync(join(import.meta.dir, "..", "README.md"), "utf8");
  const hintVersion = /@opum-ai\/tasks@([0-9]+\.[0-9]+\.[0-9]+)/.exec(TRACKER_INSTALL_REMEDY)?.[1];
  expect(hintVersion).toBe(VERSION);
  const readmeVersion = /npm install -g @opum-ai\/tasks@([0-9]+\.[0-9]+\.[0-9]+)/.exec(readme)?.[1];
  expect(readmeVersion).toBe(hintVersion);
  expect(readme).not.toMatch(/npm install -g @opum-ai\/tasks(?!@)/);
  // scripts/readme-quickstart.sh names the same install in both of its refusals.
  const script = readFileSync(join(import.meta.dir, "..", "scripts", "readme-quickstart.sh"), "utf8");
  const scriptVersions = [...script.matchAll(/@opum-ai\/tasks@([0-9]+\.[0-9]+\.[0-9]+)/g)].map((match) => match[1]);
  expect(scriptVersions).toEqual([VERSION, VERSION]);
});
