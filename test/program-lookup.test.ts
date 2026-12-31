import { afterAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, relative } from "node:path";
import {
  findProgram,
  type LookupPlace,
  planStart,
  programRefusal,
  type StartEnvironment,
  startRefusal,
} from "../src/adapters/start-program";
import { throwRefusal } from "../src/errors";

/**
 * The rule for starting programs, case by case. Every folder here is made up below the temporary
 * folder: a home, projects and folders outside them.
 */

const windows = process.platform === "win32";
const posixTest = test.skipIf(windows);
const windowsTest = test.skipIf(!windows);
const macTest = test.skipIf(process.platform !== "darwin");

const made: string[] = [];
afterAll(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
});

function tree() {
  const base = mkdtempSync(join(realpathSync.native(tmpdir()), "opum-lookup-"));
  made.push(base);
  const dir = (...parts: string[]): string => {
    const path = join(base, ...parts);
    mkdirSync(path, { recursive: true });
    return path;
  };
  const home = dir("users", "me");
  const project = dir("users", "me", "work", "project");
  mkdirSync(join(project, ".git"));
  return { base, dir, home, project, outside: dir("tools") };
}

type Tree = ReturnType<typeof tree>;

/** A program that prints its PATH, the kept PATH and its arguments. */
function program(folder: string, name: string): string {
  mkdirSync(folder, { recursive: true });
  const path = join(folder, name);
  writeFileSync(path, '#!/bin/sh\nprintf \'%s\\n\' "$PATH" "${OPUM_ORIGINAL_PATH-unset}" "$@"\n');
  chmodSync(path, 0o755);
  return path;
}

/** One lookup: the PATH and where it is made. */
interface Lookup extends LookupPlace {
  readonly path: string[];
  readonly platform?: NodeJS.Platform;
}

function from(at: { home: string; project: string }, ...path: string[]): Lookup {
  return { path, home: at.home, startFolder: at.project };
}

function environment(look: Lookup): StartEnvironment {
  const env: StartEnvironment = { PATH: look.path.join(look.platform === "win32" ? ";" : delimiter) };
  if (look.platform === "win32") env.PATHEXT = ".cmd";
  return env;
}

const find = (name: string, look: Lookup): string | null =>
  findProgram(name, environment(look), look.platform ?? process.platform, look);

const refused = (name: string, look: Lookup): string | null =>
  programRefusal(name, environment(look), look.platform ?? process.platform, look);

/** The environment a program started from `look` receives. */
const childEnv = (file: string, look: Lookup, base: StartEnvironment): StartEnvironment =>
  planStart(file, [], base, look).env;

function run(command: string, args: string[], env: StartEnvironment, look: LookupPlace): string {
  const plan = planStart(command, args, env, look);
  const [file = "", ...rest] = plan.argv;
  const result = spawnSync(file, rest, { env: plan.env, encoding: "utf8" });
  expect({ status: result.status, stderr: result.status === 0 ? "" : result.stderr }).toEqual({
    status: 0,
    stderr: "",
  });
  return result.stdout;
}

function message(action: () => unknown): string {
  try {
    action();
  } catch (error) {
    return (error as Error).message;
  }
  return "nothing thrown";
}

/** A link at `path`, with its folder. */
function link(target: string, path: string): string {
  mkdirSync(dirname(path), { recursive: true });
  symlinkSync(target, path);
  return path;
}

function refusal(name: string, folder: string): string {
  return `${name} was found only in ${folder}, and Opum doesn't start programs from there; install ${name} globally.`;
}

function packageRefusal(name: string, folder: string, ours: string): string {
  return `${name} was found only in ${folder}, and Opum doesn't start programs from there; install it globally with npm install -g ${ours}, or run it with npx ${ours}.`;
}

const tasksRefusal = (folder: string): string => packageRefusal("opum-tasks", folder, "@opum-ai/tasks");

/** A package in `node_modules/@opum-ai`, with one command. */
function ourPackage(modules: string, id: string, name = `@opum-ai/${id}`): string {
  const root = join(modules, "@opum-ai", id);
  mkdirSync(join(root, "bin"), { recursive: true });
  writeFileSync(join(root, "package.json"), JSON.stringify({ name, bin: { [`opum-${id}`]: "bin/start.cjs" } }));
  writeFileSync(join(root, "bin", "start.cjs"), "process.stdout.write(JSON.stringify(process.argv.slice(2)));\n");
  return join(root, "bin", "start.cjs");
}

/** Where the platform binary of this program lies in a `node_modules`. */
function ownBinary(modules: string): string {
  const folder = join(modules, "@opum-ai", "context-linux-x64", "bin");
  mkdirSync(folder, { recursive: true });
  const file = join(folder, "opum-context");
  writeFileSync(file, "");
  return file;
}

posixTest("1: program in the project root, bin, .bin", () => {
  const at = tree();
  for (const folder of [".", "bin", ".bin", "node_modules/.bin"]) {
    const path = join(at.project, folder);
    program(path, "git");
    expect(find("git", from(at, path))).toBeNull();
    expect(refused("git", from(at, path))).toBe(refusal("git", path));
  }
});

posixTest("2: empty, . and relative PATH entries", () => {
  const at = tree();
  program(at.outside, "git");
  const look = from(at, "", ".", relative(process.cwd(), at.outside));
  expect(find("git", look)).toBeNull();
  expect(refused("git", look)).toBeNull();
  const file = program(at.dir("other"), "gh");
  expect(childEnv(file, look, environment(look)).PATH).toBe("");
});

posixTest("3: outside folder that links into the project", () => {
  const at = tree();
  program(join(at.project, "bin"), "git");
  const linked = link(join(at.project, "bin"), join(at.outside, "link"));
  expect(find("git", from(at, linked))).toBeNull();
});

posixTest("4: outside link to a file in the project", () => {
  const at = tree();
  symlinkSync(program(at.project, "git"), join(at.outside, "git"));
  expect(find("git", from(at, at.outside))).toBeNull();
});

posixTest("5: same program outside starts, arguments intact", () => {
  const at = tree();
  program(at.project, "git");
  const file = program(at.outside, "git");
  const look = from(at, at.project, at.outside);
  expect(find("git", look)).toBe(file);
  const out = run("git", ["a b", "c&d", ""], environment(look), look);
  expect(out.split("\n").slice(2, 5)).toEqual(["a b", "c&d", ""]);
});

posixTest("6: started in a subfolder, .git as folder and as file", () => {
  for (const kind of ["folder", "file"]) {
    const at = tree();
    if (kind === "file") {
      rmSync(join(at.project, ".git"), { recursive: true });
      writeFileSync(join(at.project, ".git"), "gitdir: elsewhere\n");
    }
    program(join(at.project, "bin"), "git");
    const below = join(at.project, "src", "deep");
    mkdirSync(below, { recursive: true });
    const look = { ...from(at, join(at.project, "bin")), startFolder: below };
    expect({ kind, hit: find("git", look) }).toEqual({ kind, hit: null });
  }
});

posixTest("7: .git in home or above is not the project", () => {
  for (const where of ["home", "above"]) {
    const at = tree();
    mkdirSync(join(where === "home" ? at.home : dirname(at.home), ".git"));
    const start = at.dir("users", "me", "notes");
    const file = program(join(at.home, "bin"), "git");
    const look = { ...from(at, join(at.home, "bin")), startFolder: start };
    expect({ where, hit: find("git", look) }).toEqual({ where, hit: file });
  }
});

posixTest(
  "8: started in home, and in /: the usual places are found, a program lying directly in the folder is not",
  () => {
    const at = tree();
    const nvm = join(at.home, ".nvm", "versions", "node", "v22.0.0", "bin");
    const npm = program(nvm, "npm");
    const git = program(at.outside, "git");
    program(at.home, "gh");
    const home = { ...from(at, at.home, nvm, at.outside), startFolder: at.home };
    expect(find("npm", home)).toBe(npm);
    expect(find("git", home)).toBe(git);
    expect(find("gh", home)).toBeNull();

    const root = { ...home, startFolder: "/" };
    expect(find("npm", root)).toBe(npm);
    expect(find("git", root)).toBe(git);
    expect(childEnv(git, root, { PATH: ["/", at.outside].join(delimiter) }).PATH).toBe(at.outside);
    // The same without a home folder, as in some containers.
    expect(find("git", { ...root, home: join(at.base, "missing") })).toBe(git);

    // Above home: the folder itself stays out, the folders below it do not.
    const above = dirname(at.home);
    program(above, "claude");
    const look = { ...home, path: [above, nvm], startFolder: above };
    expect(find("claude", look)).toBeNull();
    expect(find("npm", look)).toBe(npm);
  },
);

posixTest("9: .bin above the start folder, with and without .git", () => {
  for (const git of [true, false]) {
    const at = tree();
    if (!git) rmSync(join(at.project, ".git"), { recursive: true });
    const bin = join(dirname(at.project), "node_modules", ".bin");
    program(bin, "git");
    expect({ git, hit: find("git", from(at, bin)) }).toEqual({ git, hit: null });
  }
});

posixTest("10: global link to a file in a node_modules above starts", () => {
  const at = tree();
  const script = program(join(at.home, "node_modules", "npm", "bin"), "npm-cli.js");
  const linked = link(script, join(at.outside, "npm"));
  expect(find("npm", from(at, at.outside))).toBe(linked);
});

macTest("11: other letter case", () => {
  const at = tree();
  program(join(at.project, "bin"), "git");
  const spelled = join(dirname(at.project), "PROJECT", "bin");
  expect(find("git", from(at, spelled))).toBeNull();
});

posixTest("12: child's PATH is cleaned", () => {
  const at = tree();
  const file = program(at.outside, "git");
  mkdirSync(join(at.project, "bin"));
  const look = from(at, join(at.project, "bin"), "relative", at.outside);
  expect(run(file, ["rev-parse"], environment(look), look).split("\n")[0]).toBe(at.outside);
});

posixTest("13: a program of ours gets the PATH as received, which hooks take their folders from", () => {
  const at = tree();
  const tasks = program(at.outside, "opum-tasks");
  const gh = program(at.outside, "gh");
  const look = from(at);
  const received = [join(at.project, "bin"), at.outside].join(delimiter);
  const own = childEnv(tasks, look, { PATH: received });
  expect(own.PATH).toBe(at.outside);
  expect(own.OPUM_ORIGINAL_PATH).toBe(received);
  // An earlier one is handed on, and no other program receives it.
  const kept = { PATH: at.outside, OPUM_ORIGINAL_PATH: received };
  expect(childEnv(tasks, look, kept).OPUM_ORIGINAL_PATH).toBe(received);
  expect(childEnv(gh, look, kept).OPUM_ORIGINAL_PATH).toBeUndefined();
});

posixTest("14: the lookup reads PATH, never the kept PATH", () => {
  const at = tree();
  program(at.outside, "git");
  const env = { PATH: "", OPUM_ORIGINAL_PATH: at.outside };
  expect(findProgram("git", env, process.platform, from(at))).toBeNull();
  expect(message(() => planStart("git", ["commit"], env, from(at)))).toBe('Executable not found in $PATH: "git"');
});

posixTest("16: only in the project: message names the folder", () => {
  const at = tree();
  const bin = join(at.project, "bin");
  for (const name of ["opum-tasks", "quest", "gh"]) program(bin, name);
  const look = from(at, bin);
  const start = (name: string) => message(() => planStart(name, [], environment(look), look));
  expect(start("opum-tasks")).toBe(tasksRefusal(bin));
  expect(start("quest")).toBe(refusal("quest", bin));
  expect(start("gh")).toBe(refusal("gh", bin));
  expect(start("claude")).toBe('Executable not found in $PATH: "claude"');
  expect(refused("claude", look)).toBeNull();

  let thrown: unknown;
  try {
    planStart("gh", [], environment(look), look);
  } catch (error) {
    thrown = error;
  }
  expect(startRefusal(thrown)).toBe(refusal("gh", bin));
  expect(message(() => throwRefusal(thrown))).toBe(refusal("gh", bin));
  expect(() => throwRefusal(new Error("other"))).not.toThrow();
});

test("17: .cmd leading into the project", () => {
  const at = tree();
  const entry = join(at.project, "cli.js");
  writeFileSync(entry, "");
  mkdirSync(join(at.outside, "node_modules", "npm", "bin"), { recursive: true });
  const shim = (name: string, target: string): void =>
    writeFileSync(join(at.outside, `${name}.cmd`), `@node  "%~dp0\\${target}" %*\r\n`);
  shim("opum-tasks", relative(at.outside, entry).split("/").join("\\"));
  writeFileSync(join(at.outside, "local.js"), "");
  shim("gh", "local.js");
  writeFileSync(join(at.outside, "npm.cmd"), "@echo off\r\n");
  symlinkSync(entry, join(at.outside, "node_modules", "npm", "bin", "npm-cli.js"));
  const look: Lookup = { ...from(at, at.outside), platform: "win32" };
  expect(find("opum-tasks", look)).toBeNull();
  expect(find("npm", look)).toBeNull();
  expect(find("gh", look)).toBe(join(at.outside, "gh.cmd"));
});

windowsTest("18: real .cmd start", () => {
  const at = tree();
  writeFileSync(join(at.outside, "echo.js"), "process.stdout.write(JSON.stringify(process.argv.slice(2)));\n");
  writeFileSync(join(at.outside, "opum-x.cmd"), '@node  "%~dp0\\echo.js" %*\r\n');
  const env = { ...process.env, PATH: [at.outside, process.env.PATH].join(delimiter) };
  const look = { home: at.home, startFolder: at.project };
  expect(JSON.parse(run("opum-x", ["a b", "%PATH%"], env, look))).toEqual(["a b", "%PATH%"]);
});

windowsTest("19: short name (PROGRA~1 style)", () => {
  const at = tree();
  const project = at.dir("users", "me", "work", "a project with a long name");
  mkdirSync(join(project, ".git"));
  writeFileSync(join(project, "git.cmd"), "@echo off\r\n");
  const short = spawnSync("cmd.exe", ["/d", "/c", `for %I in ("${project}") do @echo %~sI`], {
    encoding: "utf8",
    windowsVerbatimArguments: true,
  }).stdout.trim();
  // A volume without short names cannot show this case.
  expect(short).toContain("~");
  expect(find("git", { path: [short], home: at.home, startFolder: project, platform: "win32" })).toBeNull();
});

test("20: our partner package in a project install starts", () => {
  const at = tree();
  const modules = join(at.project, "node_modules");
  const script = ourPackage(modules, "tasks");
  const look = { home: at.home, startFolder: at.project, self: ownBinary(modules) };
  const env = { ...process.env };
  expect(findProgram("opum-tasks", env, process.platform, look)).toBe(script);
  expect(run("opum-tasks", ["a b"], env, look)).toBe('["a b"]');

  // A global install never does this, only our package counts, and only for the module.
  const global = { ...look, self: ownBinary(at.dir("opt", "lib", "node_modules")) };
  expect(findProgram("opum-tasks", { PATH: "" }, process.platform, global)).toBeNull();
  expect(findProgram("quest", { PATH: "" }, process.platform, look)).toBeNull();
  ourPackage(modules, "tasks", "someone-else");
  expect(findProgram("opum-tasks", { PATH: "" }, process.platform, look)).toBeNull();
});

posixTest("21: project install layouts of npm and pnpm", () => {
  const at = tree();
  const modules = join(at.project, "node_modules");
  const store = join(modules, ".pnpm");
  const self = ownBinary(join(store, "@opum-ai+context-linux-x64@1.0.0", "node_modules"));
  const script = ourPackage(join(store, "@opum-ai+tasks@1.0.0", "node_modules"), "tasks");
  link(dirname(dirname(script)), join(modules, "@opum-ai", "tasks"));
  const look = (startFolder: string, binary: string) =>
    findProgram("opum-tasks", { PATH: "" }, process.platform, { home: at.home, startFolder, self: binary });
  expect(look(at.project, self)).toBe(script);

  // npm's flat layout, started in a folder below the project's root.
  rmSync(join(modules, "@opum-ai", "tasks"));
  const flat = ourPackage(modules, "tasks");
  const below = join(at.project, "docs");
  mkdirSync(below);
  expect(look(below, ownBinary(modules))).toBe(flat);
});

posixTest("22: a start with another cwd keeps the start folder", () => {
  const at = tree();
  const file = program(at.outside, "git");
  mkdirSync(join(at.project, "bin"));
  const look = from(at, join(at.project, "bin"), at.outside);
  const plan = planStart("git", [], environment(look), { ...look, cwd: at.outside });
  expect(plan.argv).toEqual([file]);
  expect(plan.env.PATH).toBe(at.outside);
});

test("23: no start outside the shared code", () => {
  const source = join(__dirname, "..", "src");
  const files = (readdirSync(source, { recursive: true }) as string[])
    .filter((name) => name.endsWith(".ts"))
    .map((name) => [name.split("\\").join("/"), readFileSync(join(source, name), "utf8")] as const);
  const matching = (pattern: RegExp) =>
    files
      .filter(([, text]) => pattern.test(text))
      .map(([name]) => name)
      .sort();
  const starting = matching(/Bun\.spawn(?:Sync)?\(|\bspawnSync\(/);
  expect(starting).toEqual([
    "adapters/agent-plugins.ts",
    "adapters/backlog.ts",
    "adapters/child-answer.ts",
    "adapters/forge.ts",
    "adapters/jira.ts",
    "adapters/quest.ts",
    "core/lifeline.ts",
    "state.ts",
  ]);
  // Each of them calls planStart, or gitPlan, which is planStart for git; the process list of
  // lifeline is read by its full path.
  expect(starting.filter((name) => !matching(/\b(?:planStart|gitPlan)\(/).includes(name))).toEqual([]);
  expect(matching(/from "node:child_process"/)).toEqual(["adapters/child-answer.ts", "core/lifeline.ts"]);
  expect(matching(/Bun\.which\(|Bun\.\$|\bexecFile|\bexecSync\(/)).toEqual([]);
});

/** Each way ends in `opum-x`; it returns the PATH folder and, if not the project, the start folder. */
const WAYS: Array<[string, (at: Tree) => { folder: string; startFolder?: string }]> = [
  [
    "a link to a .bin entry, started in home",
    (at) => {
      program(join(at.home, "node_modules", "x", "bin"), "cli.js");
      const entry = link("../x/bin/cli.js", join(at.home, "node_modules", ".bin", "opum-x"));
      link(entry, join(at.outside, "opum-x"));
      return { folder: at.outside, startFolder: at.home };
    },
  ],
  [
    "a link to a .bin entry above the project",
    (at) => {
      const modules = join(dirname(at.project), "node_modules");
      program(join(modules, "x", "bin"), "cli.js");
      link(link("../x/bin/cli.js", join(modules, ".bin", "opum-x")), join(at.outside, "opum-x"));
      return { folder: at.outside };
    },
  ],
  [
    "links through the project that end outside",
    (at) => {
      const end = program(at.dir("opt", "x"), "opum-x");
      link(link(end, join(at.project, "bin", "opum-x")), join(at.outside, "opum-x"));
      return { folder: at.outside };
    },
  ],
  [
    "links through the start folder without .git",
    (at) => {
      const startFolder = at.dir("users", "me", "notes");
      const end = program(at.dir("opt", "x"), "opum-x");
      link(link(end, join(startFolder, "opum-x")), join(at.outside, "opum-x"));
      return { folder: at.outside, startFolder };
    },
  ],
  [
    "a PATH folder through the project that ends outside",
    (at) => {
      program(at.dir("opt", "x"), "opum-x");
      const inner = link(at.dir("opt", "x"), join(at.project, "tools"));
      return { folder: link(inner, join(at.outside, "bin")) };
    },
  ],
  [
    "a linked folder within the PATH folder",
    (at) => {
      program(at.dir("opt", "x", "bin"), "opum-x");
      const inner = link(at.dir("opt", "x"), join(at.project, "x"));
      return { folder: join(link(inner, join(at.outside, "x")), "bin") };
    },
  ],
  [
    "a linked folder within a link's target",
    (at) => {
      program(at.dir("opt", "x", "bin"), "opum-x");
      const inner = link(at.dir("opt", "x"), join(at.project, "x"));
      link(join(inner, "bin", "opum-x"), join(at.outside, "opum-x"));
      return { folder: at.outside };
    },
  ],
  [
    "a program directly in home, started there",
    (at) => {
      program(at.home, "opum-x");
      return { folder: at.home, startFolder: at.home };
    },
  ],
  [
    "a link that lies directly in home, started there",
    (at) => {
      const end = program(at.dir("opt", "x"), "opum-x");
      link(link(end, join(at.home, "opum-x")), join(at.outside, "opum-x"));
      return { folder: at.outside, startFolder: at.home };
    },
  ],
];

for (const [label, build] of WAYS)
  posixTest(`24: every step counts: ${label}`, () => {
    const at = tree();
    const { folder, startFolder = at.project } = build(at);
    const look = { ...from(at, folder), startFolder };
    expect(find("opum-x", look)).toBeNull();
    expect(refused("opum-x", look)).toBe(refusal("opum-x", folder));

    // A refused hit doesn't end the search.
    const path = program(at.dir("later"), "opum-x");
    const more = { ...look, path: [folder, at.dir("later")] };
    expect(find("opum-x", more)).toBe(path);
    expect(refused("opum-x", more)).toBeNull();
  });

/** Lines of a command file outside that lead to a file of the project. */
const COMMAND_FILES: Array<[string, (toProject: string, project: string) => string]> = [
  ["another command file, by %~dp0", (to) => `@"%~dp0${to}\\node_modules\\.bin\\x.cmd" %*`],
  ["another command file, by %dp0%", (to) => `@CALL "%dp0%\\${to}\\node_modules\\.bin\\x.cmd" %*`],
  ["a name without its extension", (to) => `@call "%~dp0${to}\\node_modules\\.bin\\x" %*`],
  ["a line without %*", (to) => `@"%~dp0${to}\\node_modules\\.bin\\x.cmd" %1 %2`],
  ["a variable that is set first", (to) => `SET "CLI=%~dp0${to}\\cli.js"\r\nnode "%CLI%" %*`],
  ["an absolute Node entry", (_to, project) => `@node "${project}/cli.js" %*`],
  ["an absolute Node entry without quotes", (_to, project) => `@node ${project}/cli.js %*`],
  ["a name relative to the current folder", () => "@node cli.js %*"],
  ["a path relative to the current folder", () => "@node_modules\\.bin\\x.cmd %*"],
  ["a path below %CD%", () => '@"%CD%\\node_modules\\.bin\\x.cmd" %*'],
  ["a second command file outside", () => '@"%~dp0next\\step.cmd" %*'],
];

for (const [label, line] of COMMAND_FILES)
  test(`25: every step of a command file counts: ${label}`, () => {
    const at = tree();
    mkdirSync(join(at.project, "node_modules", ".bin"), { recursive: true });
    writeFileSync(join(at.project, "node_modules", ".bin", "x.cmd"), "@echo off\r\n");
    writeFileSync(join(at.project, "cli.js"), "");
    const toProject = relative(at.outside, at.project).split(/[\\/]/).join("\\");
    writeFileSync(join(at.dir("tools", "next"), "step.cmd"), `@node "%~dp0..\\${toProject}\\cli.js" %*\r\n`);
    writeFileSync(join(at.outside, "opum-x.cmd"), `${line(toProject, at.project)}\r\n`);
    const look: Lookup = { ...from(at, at.outside), platform: "win32" };
    expect(find("opum-x", look)).toBeNull();
    expect(refused("opum-x", look)).toBe(refusal("opum-x", at.outside));

    const later = at.dir("later");
    writeFileSync(join(later, "cli.js"), "");
    writeFileSync(join(later, "opum-x.cmd"), '@node  "%~dp0\\cli.js" %*\r\n');
    expect(find("opum-x", { ...look, path: [at.outside, later] })).toBe(join(later, "opum-x.cmd"));

    // Started elsewhere, the same command file is found.
    const elsewhere = { ...look, startFolder: at.dir("users", "me", "notes") };
    expect(find("opum-x", elsewhere)).toBe(join(at.outside, "opum-x.cmd"));
  });

test("26: command files behind one another are followed 40 steps, and one may name itself", () => {
  const at = tree();
  const look: Lookup = { ...from(at, at.outside), platform: "win32" };
  const chain = (name: string, files: number): void => {
    for (let index = 0; index < files; index++) {
      const own = index === 0 ? name : `${name}-${index}`;
      const next = index === files - 1 ? "%~dp0cli.js" : `%~dp0${name}-${index + 1}.cmd`;
      writeFileSync(join(at.outside, `${own}.cmd`), `@"${next}" %*\r\n`);
    }
  };
  writeFileSync(join(at.outside, "cli.js"), "");
  chain("short", 39);
  chain("long", 40);
  writeFileSync(join(at.outside, "self.cmd"), '@"%~dp0self.cmd" %*\r\n');
  expect(find("short", look)).not.toBeNull();
  expect(find("long", look)).toBeNull();
  expect(find("self", look)).not.toBeNull();
});

test("27: the start folder no longer exists", () => {
  const at = tree();
  const look = { ...from(at, at.outside), startFolder: join(at.base, "gone") };
  const file = program(at.outside, "opum-x");
  expect(find("opum-x", look)).toBeNull();
  expect(refused("opum-x", look)).toBeNull();
  for (const command of ["opum-x", "git", file])
    expect(message(() => planStart(command, [], environment(look), look))).toBe(
      "The current folder no longer exists. Change to another folder and try again.",
    );
});

/** What a layout provides: PATH, and where git, npm and our partner are found. */
interface Layout {
  readonly path: string[];
  readonly git: string;
  readonly npm: string;
  readonly tasks: string;
  readonly startFolder?: string;
  readonly self?: string;
}

/** The usual folders: git and npm outside the project. */
function usual(at: Tree) {
  const git = program(at.dir("usr", "bin"), "git");
  const cli = program(at.dir("usr", "lib", "node_modules", "npm", "bin"), "npm-cli.js");
  return { path: [at.dir("usr", "bin")], git, npm: link(cli, join(at.dir("usr", "bin"), "npm")) };
}

/** Our partner as a global package below `prefix`, with its link in `bin`. */
function globalModule(prefix: string): string {
  const script = ourPackage(join(prefix, "lib", "node_modules"), "tasks");
  chmodSync(script, 0o755);
  return link(relative(join(prefix, "bin"), script), join(prefix, "bin", "opum-tasks"));
}

/** Context and Tasks installed in the project, with the `.bin` entries of its folders on PATH. */
function inProject(at: Tree) {
  const modules = join(at.project, "node_modules");
  const tasks = ourPackage(modules, "tasks");
  const self = ownBinary(modules);
  for (const name of ["npm", "git", "opum-tasks"]) program(join(modules, ".bin"), name);
  const bins = [at.project, dirname(at.project), at.home].map((folder) => join(folder, "node_modules", ".bin"));
  return { tasks, self, bins };
}

const LAYOUTS: Array<[string, (at: Tree) => Layout]> = [
  ["npm global", (at) => ({ ...usual(at), tasks: globalModule(at.dir("usr")) })],
  [
    "npx, installed in the project",
    (at) => {
      const { bins, ...own } = inProject(at);
      const more = usual(at);
      return { ...more, ...own, path: [...bins, at.dir("usr", "lib", "node-gyp-bin"), ...more.path] };
    },
  ],
  [
    "npx, not installed",
    (at) => {
      const modules = at.dir("users", "me", ".npm", "_npx", "0a1b", "node_modules");
      const script = ourPackage(modules, "tasks");
      chmodSync(script, 0o755);
      const tasks = link("../@opum-ai/tasks/bin/start.cjs", join(modules, ".bin", "opum-tasks"));
      const more = usual(at);
      return { ...more, path: [join(modules, ".bin"), ...more.path], tasks, self: ownBinary(modules) };
    },
  ],
  [
    "npm run, in a folder below the project's root",
    (at) => {
      const { bins, ...own } = inProject(at);
      const more = usual(at);
      const startFolder = join(at.project, "packages", "one");
      mkdirSync(startFolder, { recursive: true });
      return { ...more, ...own, startFolder, path: [...bins, ...more.path] };
    },
  ],
  [
    "pnpm",
    (at) => {
      const modules = join(at.project, "node_modules");
      const store = (id: string) => join(modules, ".pnpm", `@opum-ai+${id}@1.0.0`, "node_modules");
      const tasks = ourPackage(store("tasks"), "tasks");
      link(dirname(dirname(tasks)), join(modules, "@opum-ai", "tasks"));
      program(join(modules, ".bin"), "opum-tasks");
      const more = usual(at);
      return {
        ...more,
        path: [join(modules, ".bin"), ...more.path],
        tasks,
        self: ownBinary(store("context-linux-x64")),
      };
    },
  ],
  [
    "Yarn 1, with its folder of node and yarn",
    (at) => {
      const { bins, ...own } = inProject(at);
      const more = usual(at);
      const wrappers = at.dir("tmp", "yarn--1-0.5");
      for (const name of ["node", "yarn"]) program(wrappers, name);
      return { ...more, ...own, path: [wrappers, ...bins, ...more.path] };
    },
  ],
  [
    "Yarn Berry, with its folder of wrappers",
    (at) => {
      const wrappers = at.dir("tmp", "xfs-0a1b");
      const more = usual(at);
      const tasks = program(wrappers, "opum-tasks");
      return { ...more, path: [wrappers, ...more.path], tasks };
    },
  ],
  [
    "nvm, started in home",
    (at) => {
      const prefix = at.dir("users", "me", ".nvm", "versions", "node", "v22.0.0");
      const cli = program(join(prefix, "lib", "node_modules", "npm", "bin"), "npm-cli.js");
      const npm = link(relative(join(prefix, "bin"), cli), join(prefix, "bin", "npm"));
      const more = usual(at);
      const tasks = globalModule(prefix);
      return { ...more, path: [join(prefix, "bin"), ...more.path], npm, tasks, startFolder: at.home };
    },
  ],
  [
    "Volta, started in home",
    (at) => {
      const bin = at.dir("users", "me", ".volta", "bin");
      program(bin, "volta-shim");
      const npm = link("volta-shim", join(bin, "npm"));
      const tasks = link("volta-shim", join(bin, "opum-tasks"));
      const more = usual(at);
      return { ...more, path: [bin, ...more.path], npm, tasks, startFolder: at.home };
    },
  ],
  [
    "bun in home, started there",
    (at) => {
      const install = at.dir("users", "me", ".bun");
      const script = ourPackage(join(install, "install", "global", "node_modules"), "tasks");
      chmodSync(script, 0o755);
      const tasks = link(relative(join(install, "bin"), script), join(install, "bin", "opum-tasks"));
      const more = usual(at);
      return { ...more, path: [join(install, "bin"), ...more.path], tasks, startFolder: at.home };
    },
  ],
  [
    "Homebrew",
    (at) => {
      const brew = at.dir("opt", "homebrew");
      program(join(brew, "Cellar", "git", "2.50.0", "bin"), "git");
      program(join(brew, "lib", "node_modules", "npm", "bin"), "npm-cli.js");
      const git = link("../Cellar/git/2.50.0/bin/git", join(brew, "bin", "git"));
      const npm = link("../lib/node_modules/npm/bin/npm-cli.js", join(brew, "bin", "npm"));
      return { path: [join(brew, "bin")], git, npm, tasks: globalModule(brew) };
    },
  ],
  ["started in /, as in a container", (at) => ({ ...usual(at), tasks: globalModule(at.dir("usr")), startFolder: "/" })],
];

for (const [label, build] of LAYOUTS)
  posixTest(`28: normal installation: ${label}`, () => {
    const at = tree();
    const { path, git, npm, tasks, ...rest } = build(at);
    const look = { ...from(at, ...path), ...rest };
    expect({ git: find("git", look), npm: find("npm", look), tasks: find("opum-tasks", look) }).toEqual({
      git,
      npm,
      tasks,
    });
  });

const CLI = join(__dirname, "..", "src", "cli.ts");

posixTest(
  "29: the real command says the refusal and starts no other name instead",
  () => {
    const at = tree();
    const bin = join(at.project, "bin");
    program(bin, "opum-tasks");
    const marker = join(at.base, "quest-ran");
    writeFileSync(join(at.outside, "quest"), `#!/bin/sh\necho ran > "${marker}"\n`);
    chmodSync(join(at.outside, "quest"), 0o755);
    const env = { HOME: at.home, PATH: [bin, at.outside, "/usr/bin", "/bin"].join(delimiter) };
    const result = spawnSync(process.execPath, [CLI, "init", "--tracker", "quest", "--json"], {
      cwd: at.project,
      env,
      encoding: "utf8",
    });
    expect(result.status).toBe(3);
    expect(result.stderr).toContain(JSON.stringify(tasksRefusal(bin)).slice(1, -1));
    expect(existsSync(marker)).toBe(false);
  },
  60_000,
);

/** A git folder outside the project whose hooks each note the PATH they see. */
function hookedRepository(at: Tree) {
  const git = findProgram("git");
  expect(git).not.toBeNull();
  const hooks = at.dir("hooks");
  const log = join(at.base, "hooks.log");
  for (const hook of ["pre-commit", "post-commit", "reference-transaction", "post-index-change", "fsmonitor"]) {
    writeFileSync(join(hooks, hook), `#!/bin/sh\nprintf '%s %s\\n' ${hook} "$PATH" >> "${log}"\n`);
    chmodSync(join(hooks, hook), 0o755);
  }
  const mine = join(at.project, "mine");
  mkdirSync(mine);
  program(mine, "git");
  const path = [mine, dirname(git as string), "/usr/bin", "/bin"].join(delimiter);
  const env = {
    PATH: path,
    HOME: at.home,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_COUNT: "5",
    GIT_CONFIG_KEY_0: "core.hooksPath",
    GIT_CONFIG_VALUE_0: hooks,
    GIT_CONFIG_KEY_1: "core.fsmonitor",
    GIT_CONFIG_VALUE_1: join(hooks, "fsmonitor"),
    GIT_CONFIG_KEY_2: "user.name",
    GIT_CONFIG_VALUE_2: "Test",
    GIT_CONFIG_KEY_3: "user.email",
    GIT_CONFIG_VALUE_3: "test@example.com",
    GIT_CONFIG_KEY_4: "init.defaultBranch",
    GIT_CONFIG_VALUE_4: "main",
  };
  const look = { home: at.home, startFolder: at.project };
  const call = (cwd: string, ...args: string[]) => run("git", ["-C", cwd, ...args], env, look);
  /** The hooks one call ran, each with whether it saw the folder of the project on PATH. */
  const seen = (cwd: string, ...args: string[]) => {
    rmSync(log, { force: true });
    call(cwd, ...args);
    const lines = existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [];
    return new Map(lines.map((line) => [line.split(" ")[0] ?? "", line.includes(mine)]));
  };
  return { env, look, call, seen, mine };
}

posixTest("31: git hooks see the folders outside the project first, and git itself is found there", () => {
  const at = tree();
  const { env, look, call, seen, mine } = hookedRepository(at);
  expect(planStart("git", ["commit"], env, look).argv[0]).not.toBe(join(mine, "git"));
  const repo = at.dir("repo");
  const other = at.dir("other");
  call(repo, "init", "-q");
  call(other, "init", "-q");
  call(other, "commit", "-q", "--allow-empty", "-m", "one");
  writeFileSync(join(repo, "a"), "a\n");
  call(repo, "add", "a");
  const committed = seen(repo, "commit", "-q", "-m", "two");
  expect(committed.get("pre-commit")).toBe(true);
  expect(committed.get("post-commit")).toBe(true);
  writeFileSync(join(repo, "b"), "b\n");
  expect(seen(repo, "-c", "core.quotePath=false", "add", "b").get("post-index-change")).toBe(true);
  expect(seen(repo, "status", "--porcelain").get("fsmonitor")).toBe(true);
  expect(seen(repo, "fetch", "-q", other, "main").get("reference-transaction")).toBe(true);
  // A call that runs no hook gets the cleaned PATH.
  expect(planStart("git", ["-C", repo, "rev-parse", "HEAD"], env, look).env.PATH).not.toContain(mine);
});

posixTest("32: a hook call's PATH has the allowed folders first, then the others, each once", () => {
  const at = tree();
  const mine = at.dir("users", "me", "work", "project", "node_modules", ".bin");
  const own = at.dir("users", "me", "work", "project", "bin");
  const other = at.dir("other");
  const git = program(other, "git");
  const user = [mine, "", at.outside, own, "rel", other, at.outside, mine, ""];
  const expected = [at.outside, other, mine, own, "", "rel"].join(delimiter);
  const look = from(at);
  const path = (env: StartEnvironment, ...args: string[]) => planStart(git, args, env, look).env.PATH;
  expect(path({ PATH: user.join(delimiter) }, "commit")).toBe(expected);
  const cleaned = [at.outside, other].join(delimiter);
  expect(path({ PATH: cleaned, OPUM_ORIGINAL_PATH: user.join(delimiter) }, "commit")).toBe(expected);
  // The allowed folders of PATH, then those of the kept PATH, then what is left of both.
  expect(
    path({ PATH: [own, other].join(delimiter), OPUM_ORIGINAL_PATH: [mine, at.outside].join(delimiter) }, "commit"),
  ).toBe([other, at.outside, own, mine].join(delimiter));
  expect(path({ PATH: other, OPUM_ORIGINAL_PATH: "" }, "commit")).toBe(other);
  const ours = planStart(program(other, "opum-x"), [], { PATH: other, OPUM_ORIGINAL_PATH: "" }, look).env;
  expect(ours.OPUM_ORIGINAL_PATH).toBe(other);
  for (const command of ["hash-object", "archive"])
    expect(path({ PATH: user.join(delimiter) }, command)).toBe(expected);
});

posixTest("38: each git command that can run a hook or a filter gets the user's folders, others don't", () => {
  const at = tree();
  const own = at.dir("users", "me", "work", "project", "bin");
  const git = program(at.outside, "git");
  const env = { PATH: [own, at.outside].join(delimiter) };
  const user = [at.outside, own].join(delimiter);
  const path = (command: string, ...args: string[]) => planStart(command, args, env, from(at)).env.PATH;
  const commands = "add archive check-ignore commit diff fetch hash-object init ls-files status update-index";
  for (const command of commands.split(" ")) expect([command, path(git, command)]).toEqual([command, user]);
  for (const command of ["rev-parse", "log", "show", "cat-file", "config"])
    expect([command, path(git, "-C", at.outside, command)]).toEqual([command, at.outside]);
  expect(path(program(at.outside, "gh"), "commit")).toBe(at.outside);
});

test("32: on Windows each folder counts once in any letter case, under one PATH key", () => {
  const at = tree();
  const own = at.dir("users", "me", "work", "project", "bin");
  const git = join(at.outside, "git.exe");
  writeFileSync(git, "");
  const user = [own, at.outside, at.outside.toUpperCase(), own.toUpperCase()].join(";");
  const env = planStart(git, ["commit"], { Path: user, path: "x" }, { ...from(at), platform: "win32" }).env;
  expect(Object.keys(env).filter((key) => key.toUpperCase() === "PATH")).toEqual(["Path"]);
  expect(env.Path).toBe([at.outside, own].join(";"));

  const other = at.dir("other");
  const path = (base: StartEnvironment) =>
    planStart(git, ["commit"], base, { ...from(at), platform: "win32" }).env.Path;
  expect(path({ Path: [own, other].join(";"), OPUM_ORIGINAL_PATH: [own, at.outside].join(";") })).toBe(
    [other, at.outside, own].join(";"),
  );
  expect(path({ Path: other, OPUM_ORIGINAL_PATH: "" })).toBe(other);
});

/** A shell program that notes where it ran from, then does `body`. */
function noting(folder: string, name: string, log: string, place: string, body = ""): void {
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, name), `#!/bin/sh\necho "${name} ${place}" >> "${log}"\n${body}\n`);
  chmodSync(join(folder, name), 0o755);
}

posixTest(
  "33: git takes ssh, gpg, a credential helper and a hook tool from outside the project first",
  () => {
    const at = tree();
    const git = findProgram("git");
    expect(git).not.toBeNull();
    const mine = at.dir("users", "me", "work", "project", "node_modules", ".bin");
    const log = join(at.base, "ran.log");
    const signed =
      "cat >/dev/null\nprintf '[GNUPG:] BEGIN_SIGNING\\n[GNUPG:] SIG_CREATED x\\n' >&2\n" +
      "printf -- '-----BEGIN PGP SIGNATURE-----\\nstub\\n-----END PGP SIGNATURE-----\\n'";
    for (const [folder, place] of [
      [mine, "project"],
      [at.outside, "outside"],
    ] as const) {
      noting(folder, "ssh", log, place, "exit 1");
      noting(folder, "gpg", log, place, signed);
      noting(folder, "git-credential-stub", log, place, "echo username=u\necho password=p");
      noting(folder, "tool", log, place);
    }
    noting(mine, "only", log, "project");
    // A made-up transport that asks for a credential, so that nothing leaves this computer.
    const ask = "printf 'protocol=https\\nhost=host.invalid\\n\\n' | git credential fill >/dev/null\nexit 1";
    noting(at.outside, "git-remote-stub", log, "outside", ask);
    const hooks = at.dir("hooks");
    noting(hooks, "pre-commit", log, "hooks", "tool\nonly");
    const config = {
      "core.hooksPath": hooks,
      "commit.gpgsign": "true",
      "credential.helper": "stub",
      "user.name": "Test",
      "user.email": "test@example.com",
    };
    const env: StartEnvironment = {
      PATH: [mine, at.outside, dirname(git as string), "/usr/bin", "/bin"].join(delimiter),
      HOME: at.home,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_TERMINAL_PROMPT: "0",
      GIT_CONFIG_COUNT: String(Object.keys(config).length),
    };
    for (const [index, [key, value]] of Object.entries(config).entries()) {
      env[`GIT_CONFIG_KEY_${index}`] = key;
      env[`GIT_CONFIG_VALUE_${index}`] = value;
    }
    const repo = at.dir("repo");
    let kept: StartEnvironment = {};
    const ran = (...args: string[]): string[] => {
      rmSync(log, { force: true });
      const plan = planStart("git", ["-C", repo, ...args], { ...env, ...kept }, from(at));
      const [file = "", ...rest] = plan.argv;
      spawnSync(file, rest, { env: plan.env, encoding: "utf8" });
      return existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [];
    };
    ran("init", "-q");
    expect(ran("commit", "-q", "--allow-empty", "-m", "one")).toEqual([
      "pre-commit hooks",
      "tool outside",
      "only project",
      "gpg outside",
    ]);
    expect(ran("fetch", "-q", "ssh://git@host.invalid/repo.git")).toEqual(["ssh outside"]);
    expect(ran("fetch", "-q", "stub://host.invalid/repo")).toEqual([
      "git-remote-stub outside",
      "git-credential-stub outside",
    ]);
    for (const value of [mine, ""]) {
      kept = { OPUM_ORIGINAL_PATH: value };
      expect(ran("commit", "-q", "--allow-empty", "-m", "two")).toEqual([
        "pre-commit hooks",
        "tool outside",
        "only project",
        "gpg outside",
      ]);
      expect(ran("fetch", "-q", "ssh://git@host.invalid/repo.git")).toEqual(["ssh outside"]);
    }
  },
  60_000,
);

posixTest("34: a filter that is only in the project still runs", () => {
  const at = tree();
  const git = findProgram("git");
  const mine = at.dir("users", "me", "work", "project", "node_modules", ".bin");
  writeFileSync(join(mine, "mine-clean"), "#!/bin/sh\ncat >/dev/null\necho cleaned\n");
  chmodSync(join(mine, "mine-clean"), 0o755);
  const env = {
    PATH: [mine, dirname(git as string), "/usr/bin", "/bin"].join(delimiter),
    HOME: at.home,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "filter.mine.clean",
    GIT_CONFIG_VALUE_0: "mine-clean",
  };
  const repo = at.dir("repo");
  run("git", ["-C", repo, "init", "-q"], env, from(at));
  writeFileSync(join(repo, ".gitattributes"), "a filter=mine\n");
  writeFileSync(join(repo, "a"), "cleaned\n");
  const hash = () => {
    const plan = planStart("git", ["-C", repo, "hash-object", "--stdin-paths"], env, from(at));
    const [file = "", ...rest] = plan.argv;
    return spawnSync(file, rest, { env: plan.env, input: "a\n", encoding: "utf8" }).stdout;
  };
  const expected = hash();
  writeFileSync(join(repo, "a"), "as written\n");
  expect(hash()).toBe(expected);
  expect(expected).not.toBe("");
});

posixTest(
  "35: a query says why git did not start",
  () => {
    const at = tree();
    mkdirSync(join(at.project, "docs"));
    writeFileSync(join(at.project, "docs", "a.md"), "---\ntype: Reference\ntitle: A\n---\n\n# A\n\nhello\n");
    const bin = join(at.project, "bin");
    program(bin, "git");
    const result = spawnSync(process.execPath, [CLI, "query", "hello"], {
      cwd: at.project,
      env: { HOME: at.home, PATH: bin },
      encoding: "utf8",
    });
    expect(result.status).toBe(0);
    expect(result.stderr).toContain(`using the in-memory reference backend (${refusal("git", bin)})`);
  },
  60_000,
);

test("36: node.exe beside a command file is judged too", () => {
  const at = tree();
  writeFileSync(join(at.outside, "cli.js"), "");
  writeFileSync(join(at.outside, "opum-x.cmd"), '@node  "%~dp0\\cli.js" %*\r\n');
  writeFileSync(join(at.project, "node.exe"), "");
  symlinkSync(join(at.project, "node.exe"), join(at.outside, "node.exe"));
  const later = at.dir("later");
  writeFileSync(join(later, "node.exe"), "");
  const look: Lookup = { ...from(at, at.outside, later), platform: "win32" };
  const plan = planStart("opum-x", [], { ...environment(look), PATHEXT: ".cmd;.exe" }, look);
  expect(plan.argv[0]).toBe(join(later, "node.exe"));
});

test("37: a partner's script lies inside its own package", () => {
  const at = tree();
  const modules = join(at.project, "node_modules");
  ourPackage(modules, "tasks");
  writeFileSync(join(at.project, "elsewhere.cjs"), "");
  writeFileSync(
    join(modules, "@opum-ai", "tasks", "package.json"),
    JSON.stringify({ name: "@opum-ai/tasks", bin: { "opum-tasks": "../../../elsewhere.cjs" } }),
  );
  expect(find("opum-tasks", { ...from(at), self: ownBinary(modules) })).toBeNull();
});

posixTest(
  "39: cross-ref, workspace, agents and migrate say why git did not start",
  () => {
    const at = tree();
    const bin = join(at.project, "bin");
    mkdirSync(bin);
    program(bin, "git");
    mkdirSync(join(at.project, ".lore"));
    writeFileSync(join(at.project, ".lore", "config.toml"), "\n");
    for (const docs of [join(at.project, "docs"), join(at.project, "members", "alpha", "docs")]) {
      mkdirSync(docs, { recursive: true });
      writeFileSync(join(docs, "a.md"), "---\ntype: Reference\ntitle: A\n---\n\n# A\n\nhello\n");
    }
    const member = { memberId: "solo", locator: "members/alpha", displayName: "Solo", expectedRef: "refs/heads/main" };
    writeFileSync(
      join(at.project, "ws.json"),
      JSON.stringify({ schemaVersion: "lore-workspace-manifest/1", workspaceId: "w", members: [member], links: [] }),
    );
    const cli = (...args: string[]) =>
      spawnSync(process.execPath, [CLI, ...args], {
        cwd: at.project,
        env: { HOME: at.home, PATH: bin },
        encoding: "utf8",
      });
    const said = refusal("git", bin);
    for (const refs of ["--across-refs", "--across-refs=main"]) {
      const result = cli("query", "hello", refs);
      expect([result.status, result.stderr.includes(said)]).toEqual([3, true]);
    }
    expect(cli("query", "hello", "--workspace", "ws.json").stderr).toContain(said);
    for (const args of [["agents"], ["agents", "--check"]]) {
      const result = cli(...args);
      expect(result.stderr).toContain(`warning: ${said}`);
      expect(result.status).toBe(0);
    }
    const migrate = cli("migrate").stderr;
    expect(migrate).toContain(`${said} Nothing was written.`);
    expect(migrate).not.toContain("..");
  },
  120_000,
);
