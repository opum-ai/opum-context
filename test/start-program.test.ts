import { afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import * as ts from "typescript";
import { findProgram, planStart } from "../src/adapters/start-program";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function tempRoot(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  roots.push(dir);
  return dir;
}

function writeExecutable(path: string, body: string): void {
  writeFileSync(path, body);
  chmodSync(path, 0o755);
}

function windowsEnv(entries: readonly string[], extra: Record<string, string> = {}): Record<string, string> {
  return { PATH: entries.join(";"), ...extra };
}

describe("findProgram: the PATH lookup", () => {
  test("skips empty, dot and relative entries and strips quotes around an entry", () => {
    const root = tempRoot("start-program-path-");
    const quoted = join(root, "quoted bin");
    mkdirSync(quoted);
    const tool = join(quoted, "tool.EXE");
    writeFileSync(tool, "");
    const env = windowsEnv(["", ".", "relative-bin", `"${quoted}"`]);
    expect(findProgram("tool", env, "win32")).toBe(tool);
  });

  test("reads PATH under Path and path, and PATH wins when several spellings are present", () => {
    const root = tempRoot("start-program-spellings-");
    const first = join(root, "first");
    const second = join(root, "second");
    mkdirSync(first);
    mkdirSync(second);
    const tool = join(second, "tool.EXE");
    writeFileSync(tool, "");
    expect(findProgram("tool", { PATH: first, Path: second }, "win32")).toBeNull();
    expect(findProgram("tool", { Path: second }, "win32")).toBe(tool);
    expect(findProgram("tool", { path: second }, "win32")).toBe(tool);
  });

  test("the current folder counts only as an absolute PATH entry", () => {
    const root = tempRoot("start-program-cwd-");
    const tool = join(root, "tool.EXE");
    writeFileSync(tool, "");
    const previous = process.cwd();
    process.chdir(root);
    try {
      expect(findProgram("tool", windowsEnv(["."]), "win32")).toBeNull();
      expect(findProgram("tool", windowsEnv([root]), "win32")).toBe(tool);
    } finally {
      process.chdir(previous);
    }
  });

  test("PATHEXT extensions are tried in order and a bare name without an extension is not a hit", () => {
    const root = tempRoot("start-program-pathext-");
    const exe = join(root, "tool.EXE");
    const cmd = join(root, "tool.CMD");
    writeFileSync(exe, "");
    writeFileSync(cmd, "");
    writeFileSync(join(root, "bare"), "");
    const env = windowsEnv([root]);
    expect(findProgram("tool", env, "win32")).toBe(exe);
    expect(findProgram("tool", { ...env, PATHEXT: ".CMD;.EXE" }, "win32")).toBe(cmd);
    expect(findProgram("bare", { ...env, PATHEXT: ".EXE;.CMD" }, "win32")).toBeNull();
  });

  test("a kept answer is checked before it is returned", () => {
    const root = tempRoot("start-program-cache-");
    const tool = join(root, "tool.EXE");
    writeFileSync(tool, "");
    const env = windowsEnv([root]);
    expect(findProgram("tool", env, "win32")).toBe(tool);
    unlinkSync(tool);
    expect(findProgram("tool", env, "win32")).toBeNull();
  });

  test("a command not found on PATH throws ENOENT with Bun's own message", () => {
    const name = "opum-context-no-such-program-969";
    let thrown: unknown;
    try {
      planStart(name, [], { PATH: "" });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(Error);
    expect((thrown as NodeJS.ErrnoException).code).toBe("ENOENT");
    expect((thrown as Error).message).toBe(`Executable not found in $PATH: "${name}"`);
  });

  test.skipIf(process.platform === "win32")(
    "one real start: a program in the current folder with an empty leading PATH entry is not started",
    async () => {
      const root = tempRoot("start-program-real-");
      const bin = join(root, "bin");
      mkdirSync(bin);
      writeExecutable(join(root, "same-name"), "#!/bin/sh\necho from-current-folder\n");
      writeExecutable(join(bin, "same-name"), "#!/bin/sh\necho from-path\n");
      const previous = process.cwd();
      process.chdir(root);
      try {
        const plan = planStart("same-name", [], { PATH: `${delimiter}${bin}` });
        expect(plan.argv[0]).toBe(join(bin, "same-name"));
        const proc = Bun.spawn([...plan.argv], {
          cwd: root,
          env: plan.env,
          stdout: "pipe",
          stderr: "pipe",
        });
        const [stdout, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
        expect(code).toBe(0);
        expect(stdout.trim()).toBe("from-path");
      } finally {
        process.chdir(previous);
      }
    },
  );
});

describe("planStart: Windows command files", () => {
  function newShimBody(reference: string): string {
    return [
      "@ECHO off",
      "GOTO start",
      ":find_dp0",
      "SET dp0=%~dp0",
      "EXIT /b",
      ":start",
      "SETLOCAL",
      "CALL :find_dp0",
      'IF EXIST "%dp0%\\node.exe" (',
      '  SET "_prog=%dp0%\\node.exe"',
      ") ELSE (",
      '  SET "_prog=node"',
      "  SET PATHEXT=%PATHEXT:;.JS;=;%",
      ")",
      `endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\${reference}" %*`,
      "",
    ].join("\r\n");
  }

  const oldShimBody = [
    '@IF EXIST "%~dp0\\node.exe" (',
    '  "%~dp0\\node.exe"  "%~dp0\\..\\pkg\\cli.js" %*',
    ") ELSE (",
    "  @SETLOCAL",
    "  @SET PATHEXT=%PATHEXT:;.JS;=;%",
    '  node  "%~dp0\\..\\pkg\\cli.js" %*',
    ")",
    "",
  ].join("\r\n");

  test("finds the Node program in a new-form cmd-shim body", () => {
    const root = tempRoot("start-program-new-");
    const shimDir = join(root, "node_modules", ".bin");
    const pkgDir = join(root, "node_modules", "pkg");
    mkdirSync(shimDir, { recursive: true });
    mkdirSync(pkgDir, { recursive: true });
    const entry = join(pkgDir, "cli.js");
    writeFileSync(entry, "// cli\n");
    const node = join(shimDir, "node.exe");
    writeFileSync(node, "");
    const shim = join(shimDir, "tool.cmd");
    writeFileSync(shim, newShimBody("..\\pkg\\cli.js"));
    const plan = planStart(shim, ["--flag"], {}, { platform: "win32" });
    expect(plan.argv).toEqual([node, entry, "--flag"]);
  });

  test("finds the Node program in an old-form cmd-shim body, using node from PATH", () => {
    const root = tempRoot("start-program-old-");
    const shimDir = join(root, "node_modules", ".bin");
    const pkgDir = join(root, "node_modules", "pkg");
    const nodeDir = join(root, "node-bin");
    mkdirSync(shimDir, { recursive: true });
    mkdirSync(pkgDir, { recursive: true });
    mkdirSync(nodeDir);
    const entry = join(pkgDir, "cli.js");
    writeFileSync(entry, "// cli\n");
    const node = join(nodeDir, "node.EXE");
    writeFileSync(node, "");
    const shim = join(shimDir, "tool.cmd");
    writeFileSync(shim, oldShimBody);
    const plan = planStart(shim, ["--flag"], windowsEnv([nodeDir]), { platform: "win32" });
    expect(plan.argv).toEqual([node, entry, "--flag"]);
  });

  test("finds the Node program for npm.cmd", () => {
    const root = tempRoot("start-program-npm-");
    const npmBin = join(root, "node_modules", "npm", "bin");
    mkdirSync(npmBin, { recursive: true });
    const cli = join(npmBin, "npm-cli.js");
    writeFileSync(cli, "// npm\n");
    const node = join(root, "node.exe");
    writeFileSync(node, "");
    const shim = join(root, "npm.cmd");
    writeFileSync(shim, '@ECHO off\r\n"%dp0%\\node.exe" "%dp0%\\node_modules\\npm\\bin\\npm-cli.js" %*\r\n');
    const plan = planStart(shim, ["--version"], {}, { platform: "win32" });
    expect(plan.argv).toEqual([node, cli, "--version"]);
  });

  test("arguments arrive whole in the plan for a cmd-shim with a Node program", () => {
    const root = tempRoot("start-program-args-");
    const shimDir = join(root, "node_modules", ".bin");
    const pkgDir = join(root, "node_modules", "pkg");
    mkdirSync(shimDir, { recursive: true });
    mkdirSync(pkgDir, { recursive: true });
    writeFileSync(join(pkgDir, "cli.js"), "// cli\n");
    writeFileSync(join(shimDir, "node.exe"), "");
    const shim = join(shimDir, "tool.cmd");
    writeFileSync(shim, newShimBody("..\\pkg\\cli.js"));
    const args = ["a b", 'a"b', "a&b", "a%b", "a^b", "a|b", "", "a\nb"];
    const plan = planStart(shim, args, {}, { platform: "win32" });
    expect(plan.argv.slice(2)).toEqual(args);
    expect(plan.windowsVerbatimArguments).toBeUndefined();
  });

  test("refuses a command file without a Node program when an argument is not plain, and starts nothing", () => {
    const root = tempRoot("start-program-refuse-");
    const shim = join(root, "plain.cmd");
    writeFileSync(shim, "@echo off\r\necho plain\r\n");
    for (const arg of ["a b", 'a"b', "a&b", "a%b", "a^b", "a|b", "", "a\nb"]) {
      let thrown: unknown;
      try {
        planStart(shim, [arg], {}, { platform: "win32" });
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(Error);
      expect((thrown as Error).message).toContain("Nothing was started");
    }
  });

  test("plans a command file without a Node program through an absolute cmd.exe when arguments are plain", () => {
    const root = tempRoot("start-program-cmd-");
    const shim = join(root, "plain.cmd");
    writeFileSync(shim, "@echo off\r\necho plain\r\n");
    const comspec = "C:\\Windows\\System32\\cmd.exe";
    const plan = planStart(shim, ["plain"], { ComSpec: comspec }, { platform: "win32" });
    expect(plan.argv[0]).toBe(comspec);
    expect(plan.argv.slice(1, 4)).toEqual(["/d", "/s", "/c"]);
    expect(plan.windowsVerbatimArguments).toBe(true);
    const fallback = planStart(shim, ["plain"], {}, { platform: "win32" });
    expect(fallback.argv[0]).toBe("C:\\Windows\\System32\\cmd.exe");
  });

  test("sets NoDefaultCurrentDirectoryInExePath and keeps a caller's own environment", () => {
    const command = process.execPath;
    const env = { PATH: "/only/path", KEEP_ME: "yes" };
    const plan = planStart(command, ["x"], env);
    expect(plan.env.KEEP_ME).toBe("yes");
    expect(plan.env.PATH).toBe("/only/path");
    expect(plan.env.NoDefaultCurrentDirectoryInExePath).toBe("1");
    expect(plan.env.HOME).toBeUndefined();
    expect(env).toEqual({ PATH: "/only/path", KEEP_ME: "yes" });
    expect(plan.argv).toEqual([command, "x"]);
    const defaultPlan = planStart(command, []);
    expect(defaultPlan.env.NoDefaultCurrentDirectoryInExePath).toBe("1");
    expect(defaultPlan.env.PATH).toBe(process.env.PATH);
  });

  test.skipIf(process.platform !== "win32")(
    "a cmd-shim on PATH starts its Node program and every argument arrives whole",
    async () => {
      const root = tempRoot("start-program-win-");
      const bin = join(root, "bin");
      const pkg = join(bin, "node_modules", "pkg");
      mkdirSync(pkg, { recursive: true });
      writeFileSync(join(pkg, "cli.js"), "process.stdout.write(JSON.stringify(process.argv.slice(2)));\n");
      writeFileSync(join(bin, "tool.cmd"), newShimBody("node_modules\\pkg\\cli.js"));
      const pathKey = Object.keys(process.env).find((key) => key.toLowerCase() === "path") ?? "PATH";
      const existing = process.env[pathKey] ?? "";
      const base = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toLowerCase() !== "path"));
      const env = { ...base, PATH: `${bin}${delimiter}${existing}` };
      const args = ["a b", 'a"b', "a&b", "a%b", "a^b", "a|b", "", "a\nb"];
      const plan = planStart("tool", args, env);
      const proc = Bun.spawn([...plan.argv], {
        cwd: root,
        env: plan.env,
        stdout: "pipe",
        stderr: "pipe",
        ...(plan.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
      });
      const [stdout, stderr, code] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      expect(code, stderr).toBe(0);
      expect(JSON.parse(stdout)).toEqual(args);
    },
    30_000,
  );

  test.skipIf(process.platform !== "win32")(
    "a program in the current folder is not started by name",
    async () => {
      const node = findProgram("node");
      expect(node).not.toBeNull();
      const root = tempRoot("start-program-win-cwd-");
      copyFileSync(node as string, join(root, "git.exe"));
      const previous = process.cwd();
      process.chdir(root);
      try {
        const plan = planStart("git", ["--version"]);
        const proc = Bun.spawn([...plan.argv], {
          cwd: root,
          env: plan.env,
          stdout: "pipe",
          stderr: "pipe",
        });
        const [stdout, stderr, code] = await Promise.all([
          new Response(proc.stdout).text(),
          new Response(proc.stderr).text(),
          proc.exited,
        ]);
        expect(code, stderr).toBe(0);
        expect(stdout.toLowerCase()).toContain("git version");
      } finally {
        process.chdir(previous);
      }
    },
    30_000,
  );
});

/**
 * Every start in src/ must be planned by planStart. This scan parses each source file and reports
 * a direct process start whose arguments do not come from a planStart result.
 */
describe("start-program source scan", () => {
  const SRC = join(import.meta.dir, "..", "src");
  const NEW_FILE = resolve(SRC, "adapters", "start-program.ts");
  const SPAWN_IDENTIFIERS = new Set(["spawn", "spawnSync", "exec", "execFile"]);
  const BUN_MEMBERS = new Set(["spawn", "spawnSync", "which", "$"]);

  interface Violation {
    readonly file: string;
    readonly line: number;
    readonly call: string;
  }

  function sourceFiles(directory: string): string[] {
    const files: string[] = [];
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) files.push(...sourceFiles(path));
      else if (entry.isFile() && path.endsWith(".ts")) files.push(path);
    }
    return files;
  }

  function walk(node: ts.Node, visit: (node: ts.Node) => void): void {
    visit(node);
    node.forEachChild((child) => walk(child, visit));
  }

  function bindingNames(name: ts.BindingName, into: Set<string>): void {
    if (ts.isIdentifier(name)) {
      into.add(name.text);
      return;
    }
    for (const element of name.elements) {
      if (ts.isBindingElement(element)) bindingNames(element.name, into);
    }
  }

  function callsPlanStart(node: ts.Node): boolean {
    let found = false;
    walk(node, (child) => {
      if (!ts.isCallExpression(child)) return;
      const callee = child.expression;
      if (ts.isIdentifier(callee) && callee.text === "planStart") found = true;
      if (ts.isPropertyAccessExpression(callee) && callee.name.text === "planStart") found = true;
    });
    return found;
  }

  function referencesAny(node: ts.Node, names: ReadonlySet<string>): boolean {
    let found = false;
    walk(node, (child) => {
      if (ts.isIdentifier(child) && names.has(child.text)) found = true;
    });
    return found;
  }

  function scanFile(path: string): Violation[] {
    if (resolve(path) === NEW_FILE) return [];
    const text = readFileSync(path, "utf8");
    const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
    const localBindings = new Set<string>();
    const declarations: ts.VariableDeclaration[] = [];
    walk(source, (node) => {
      if (ts.isVariableDeclaration(node)) {
        declarations.push(node);
        bindingNames(node.name, localBindings);
      } else if (ts.isParameter(node)) {
        bindingNames(node.name, localBindings);
      } else if (ts.isFunctionDeclaration(node) && node.name !== undefined) {
        localBindings.add(node.name.text);
      } else if (ts.isClassDeclaration(node) && node.name !== undefined) {
        localBindings.add(node.name.text);
      }
    });
    const planned = new Set<string>();
    let changed = true;
    while (changed) {
      changed = false;
      for (const declaration of declarations) {
        if (!ts.isIdentifier(declaration.name) || declaration.initializer === undefined) continue;
        const name = declaration.name.text;
        if (planned.has(name)) continue;
        if (callsPlanStart(declaration.initializer) || referencesAny(declaration.initializer, planned)) {
          planned.add(name);
          changed = true;
        }
      }
    }
    const violations: Violation[] = [];
    walk(source, (node) => {
      if (!ts.isCallExpression(node)) return;
      const callee = node.expression;
      let label: string | null = null;
      if (ts.isPropertyAccessExpression(callee)) {
        if (
          ts.isIdentifier(callee.expression) &&
          callee.expression.text === "Bun" &&
          BUN_MEMBERS.has(callee.name.text)
        ) {
          label = `Bun.${callee.name.text}`;
        }
      } else if (ts.isIdentifier(callee) && SPAWN_IDENTIFIERS.has(callee.text) && !localBindings.has(callee.text)) {
        label = callee.text;
      }
      if (label === null) return;
      const isPlanned = node.arguments.some((argument) => callsPlanStart(argument) || referencesAny(argument, planned));
      if (isPlanned) return;
      violations.push({
        file: path.slice(SRC.length + 1),
        line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1,
        call: label,
      });
    });
    return violations;
  }

  test("no file other than start-program.ts starts a program without planStart", () => {
    const violations = sourceFiles(SRC).flatMap(scanFile);
    expect(violations).toEqual([]);
  });
});
