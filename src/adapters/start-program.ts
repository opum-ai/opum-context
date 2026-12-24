/**
 * adapters/start-program.ts — one lookup and one start plan for every program a command starts.
 *
 * Programs are started by their full path, and arguments arrive whole: a Windows command file that
 * names a Node program is started through that Node program, and any other command file runs through
 * cmd.exe only with arguments made of the plain character set below.
 */

import { accessSync, constants, readFileSync, statSync } from "node:fs";
import { basename, delimiter, dirname, isAbsolute, join, posix, relative, resolve, sep, win32 } from "node:path";

/** The environment a lookup reads and a start receives. */
export type StartEnvironment = Record<string, string | undefined>;

/** How one program is started: the full argv, the environment, and the cmd.exe flag when used. */
export interface StartPlan {
  readonly argv: readonly string[];
  readonly env: StartEnvironment;
  readonly windowsVerbatimArguments?: boolean;
}

/** Optional per-call settings; callers normally leave them unset. */
export interface StartOptions {
  readonly platform?: NodeJS.Platform;
  readonly cwd?: string;
}

const DEFAULT_PATHEXT = ".COM;.EXE;.BAT;.CMD";
const CMD_META = /([()\][%!^"`<>&|;, *?])/g;
const CMD_SAFE_ARGUMENT = /^[A-Za-z0-9@._/=:+-]+$/;

const PROGRAM_CACHE = new Map<string, string>();
const MAX_CACHE_ENTRIES = 64;

function readEnv(env: StartEnvironment, name: string): string | undefined {
  const direct = env[name];
  if (typeof direct === "string") return direct;
  const lower = name.toLowerCase();
  for (const key of Object.keys(env)) {
    if (key.toLowerCase() === lower && typeof env[key] === "string") return env[key];
  }
  return undefined;
}

/** PATH under any spelling; PATH itself decides when several spellings are present. */
function pathValue(env: StartEnvironment): string | undefined {
  for (const key of ["PATH", "Path", "path"]) {
    const value = env[key];
    if (typeof value === "string") return value;
  }
  return readEnv(env, "PATH");
}

/** True only for a drive-rooted path (`C:\...`) or a UNC path (`\\server\share...`). */
function isStrictWindowsAbsolute(value: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(value) || /^[\\/]{2}[^\\/]+[\\/][^\\/]+/.test(value);
}

function isAbsoluteFolder(entry: string, windows: boolean): boolean {
  if (windows) {
    if (isStrictWindowsAbsolute(entry)) return true;
    return process.platform !== "win32" && posix.isAbsolute(entry);
  }
  return posix.isAbsolute(entry);
}

function stripQuotes(entry: string): string {
  return entry.length >= 2 && entry.startsWith('"') && entry.endsWith('"') ? entry.slice(1, -1) : entry;
}

function pathDirectories(env: StartEnvironment, windows: boolean): readonly string[] {
  const raw = pathValue(env);
  if (raw === undefined) return [];
  const separator = windows ? ";" : delimiter;
  const directories: string[] = [];
  for (const part of raw.split(separator)) {
    const entry = windows ? stripQuotes(part) : part;
    if (entry === "" || entry === ".") continue;
    if (!isAbsoluteFolder(entry, windows)) continue;
    directories.push(entry);
  }
  return directories;
}

function windowsExtensions(env: StartEnvironment): readonly string[] {
  const raw = readEnv(env, "PATHEXT");
  return (raw ?? DEFAULT_PATHEXT).split(";").filter((extension) => extension.length > 0);
}

function matchingExtension(name: string, extensions: readonly string[]): string | undefined {
  const upper = name.toUpperCase();
  return extensions.find((extension) => upper.endsWith(extension.toUpperCase()));
}

function suffixesFor(name: string, env: StartEnvironment): readonly string[] {
  const extensions = windowsExtensions(env);
  return matchingExtension(name, extensions) === undefined ? extensions : ["", ...extensions];
}

function isExecutableFile(candidate: string, windows: boolean): boolean {
  try {
    if (!statSync(candidate).isFile()) return false;
    if (!windows) accessSync(candidate, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function remember(key: string, path: string): void {
  if (PROGRAM_CACHE.size >= MAX_CACHE_ENTRIES) {
    const oldest = PROGRAM_CACHE.keys().next().value;
    if (oldest !== undefined) PROGRAM_CACHE.delete(oldest);
  }
  PROGRAM_CACHE.set(key, path);
}

/**
 * Find a command on PATH and return its full path, or null. Only absolute PATH folders are read,
 * so the current folder counts only when it stands on PATH as an absolute path. On Windows the
 * PATHEXT extensions are tried in order and a name without an extension is never a hit.
 */
export function findProgram(
  name: string,
  env: StartEnvironment = process.env,
  platform: NodeJS.Platform = process.platform,
): string | null {
  const windows = platform === "win32";
  const rawPath = pathValue(env) ?? "";
  const rawPathExt = windows ? (readEnv(env, "PATHEXT") ?? DEFAULT_PATHEXT) : "";
  const key = `${platform}\0${name}\0${rawPath}\0${rawPathExt}`;
  const cached = PROGRAM_CACHE.get(key);
  if (cached !== undefined) {
    if (isExecutableFile(cached, windows)) return cached;
    PROGRAM_CACHE.delete(key);
  }
  const suffixes = windows ? suffixesFor(name, env) : [""];
  for (const directory of pathDirectories(env, windows)) {
    for (const suffix of suffixes) {
      const candidate = join(directory, name + suffix);
      if (isExecutableFile(candidate, windows)) {
        remember(key, candidate);
        return candidate;
      }
    }
  }
  return null;
}

function executableNotFound(command: string): NodeJS.ErrnoException {
  const error = new Error(`Executable not found in $PATH: ${JSON.stringify(command)}`) as NodeJS.ErrnoException;
  error.code = "ENOENT";
  return error;
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/** The entry a command file names, relative to the file's folder, or null. */
function shimEntryReference(body: string): string | null {
  if (!/\bnode(?:\.exe)?\b/i.test(body)) return null;
  const match = /"%(?:~dp0|dp0%)\\?((?:[^"\r\n%]*\\)?(?:[^"\r\n%\\]+\.(?:c?js|mjs)|[^"\r\n%\\.]+))"[ \t]+%\*/i.exec(
    body,
  );
  return match?.[1] ?? null;
}

/** The Node program a command file wraps, or null when it names none or the entry is outside it. */
function resolveShimEntry(commandPath: string): string | null {
  const shimDir = dirname(commandPath);
  const npmTool = /^(npm|npx)\.cmd$/i.exec(basename(commandPath))?.[1];
  if (npmTool !== undefined) {
    const cli = join(shimDir, "node_modules", "npm", "bin", `${npmTool.toLowerCase()}-cli.js`);
    if (isFile(cli)) return cli;
  }
  let reference: string | null;
  try {
    reference = shimEntryReference(readFileSync(commandPath, "utf8"));
  } catch {
    return null;
  }
  if (reference === null) return null;
  const entry = join(shimDir, ...reference.split("\\"));
  const below = relative(dirname(shimDir), entry);
  if (below === ".." || below.startsWith(`..${sep}`) || isAbsolute(below)) return null;
  return isFile(entry) ? entry : null;
}

function nodeForShim(commandPath: string, env: StartEnvironment): string | null {
  const beside = join(dirname(commandPath), "node.exe");
  if (isExecutableFile(beside, true)) return beside;
  return findProgram("node", env, "win32");
}

function resolveComspec(env: StartEnvironment): string {
  const comspec = readEnv(env, "ComSpec");
  if (comspec !== undefined && isAbsoluteFolder(comspec, true)) return comspec;
  const rawRoot = readEnv(env, "SystemRoot") ?? readEnv(env, "windir");
  const root = rawRoot !== undefined && isStrictWindowsAbsolute(rawRoot) ? rawRoot : "C:\\Windows";
  return win32.join(root, "System32", "cmd.exe");
}

function escapeCommandToken(token: string): string {
  return win32.normalize(token).replace(CMD_META, "^$1");
}

function escapeArgumentToken(value: string, doubleEscape: boolean): string {
  let arg = `${value}`;
  arg = arg.replace(/(?=(\\+?)?)\1"/g, '$1$1\\"');
  arg = arg.replace(/(?=(\\+?)?)\1$/, "$1$1");
  arg = `"${arg}"`;
  arg = arg.replace(CMD_META, "^$1");
  if (doubleEscape) arg = arg.replace(CMD_META, "^$1");
  return arg;
}

function escapeForCmdShim(file: string, args: readonly string[]): string {
  const doubleEscape = /\.(?:bat|cmd)$/i.test(file);
  const tokens = [escapeCommandToken(file), ...args.map((arg) => escapeArgumentToken(arg, doubleEscape))];
  return tokens.join(" ");
}

function absoluteCommandPath(command: string, cwd: string): string {
  if (isAbsolute(command)) return command;
  if (process.platform !== "win32" && isStrictWindowsAbsolute(command)) return command;
  return resolve(cwd, command);
}

/**
 * Plan one start for Bun.spawn or a synchronous spawn.
 *
 * A command without a slash or backslash is looked up with {@link findProgram} and a missing one
 * throws an Error with code `ENOENT` and Bun's own message. A command that is already a path is used
 * as it is, made absolute against the given cwd. The returned env is the given environment (or the
 * process's own) with `NoDefaultCurrentDirectoryInExePath=1` added.
 */
export function planStart(
  command: string,
  args: readonly string[],
  env?: StartEnvironment,
  options: StartOptions = {},
): StartPlan {
  const platform = options.platform ?? process.platform;
  const windows = platform === "win32";
  const baseEnv = env ?? process.env;
  const startEnv: StartEnvironment = { ...baseEnv, NoDefaultCurrentDirectoryInExePath: "1" };
  let commandPath: string;
  if (command.includes("/") || command.includes("\\")) {
    commandPath = absoluteCommandPath(command, options.cwd ?? process.cwd());
  } else {
    const found = findProgram(command, baseEnv, platform);
    if (found === null) throw executableNotFound(command);
    commandPath = found;
  }
  if (!windows || !/\.(?:cmd|bat)$/i.test(commandPath)) {
    return { argv: [commandPath, ...args], env: startEnv };
  }
  const entry = resolveShimEntry(commandPath);
  if (entry !== null) {
    const node = nodeForShim(commandPath, baseEnv);
    if (node === null) {
      const error = new Error(
        `cannot start ${commandPath}: its Node program was not found beside the command file or on PATH. Nothing was started.`,
      ) as NodeJS.ErrnoException;
      error.code = "ENOENT";
      throw error;
    }
    return { argv: [node, entry, ...args], env: startEnv };
  }
  if (!args.every((arg) => CMD_SAFE_ARGUMENT.test(arg))) {
    throw new Error(
      `cannot start ${commandPath} with these arguments: no Node program was found in the command file, so the arguments would not arrive whole. Nothing was started.`,
    );
  }
  const comspec = resolveComspec(baseEnv);
  return {
    argv: [comspec, "/d", "/s", "/c", `"${escapeForCmdShim(commandPath, args)}"`],
    env: startEnv,
    windowsVerbatimArguments: true,
  };
}
