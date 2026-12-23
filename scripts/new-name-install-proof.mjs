#!/usr/bin/env node
// OCTX-958: clean-install proof of the command names.
//
// Input: a folder (--packed-dir) or explicit paths of already packed tarballs — the launcher
// (@opum-ai/context), the matching platform package (@opum-ai/context-<platform>) and the alias
// (@opum-ai/lore). The script installs them into empty prefixes with their own HOME, runs the
// installed commands on a PATH holding only node, git, system tools and that prefix (no Bun),
// and reads every command out of the plugin skill, the bridges `init` generates and the printed
// guides. Every command must name `opum-context`; every subcommand must answer `--help` with
// exit 0; every `instructions <topic>` must exit 0; and the fallback line on the older names must
// stand once in each generated file. The alias run then checks that the same commands, renamed
// as that line says, answer through `lore`, and that the printed guides say `lore`.
//
// Usage:
//   node scripts/new-name-install-proof.mjs --packed-dir <dir> [--platform <platform>]
//   node scripts/new-name-install-proof.mjs --launcher <tgz> --platform-package <tgz> --alias <tgz>
//
// Options:
//   --packed-dir <dir>          folder holding opum-ai-context-<v>.tgz,
//                               opum-ai-context-<platform>-<v>.tgz and opum-ai-lore-<v>.tgz
//   --launcher <tgz>            explicit launcher tarball
//   --platform-package <tgz>    explicit platform package tarball
//   --alias <tgz>               explicit alias tarball
//   --platform <platform>       platform label (default: this host's process.platform-process.arch)
//   --repo-root <dir>           repository root (default: parent of this script)
//   --plugin-skill <path>       plugin skill file (default: the packed package's
//                               skills/context/SKILL.md when it contains one, else
//                               <repo-root>/skills/context/SKILL.md with a notice)
//   --work-dir <dir>            parent for the scratch tree (default: <repo-root>/dist/trial)
//
// Exit: 0 when every check passed; 1 on any failure or anything not read; 2 on a usage error.

import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { isMain } from "./is-main.mjs";

export const COMMAND_BINARIES = Object.freeze(["opum-context", "lore"]);

/** The command verbs a command spelling may name (mirrors core/command-name.ts PRINTED_COMMAND_VERBS). */
const KNOWN_VERBS = new Set([
  "backlog",
  "init",
  "migrate",
  "migration",
  "new",
  "validate",
  "check",
  "replace",
  "rename",
  "supersede",
  "link",
  "unlink",
  "sync",
  "rollup",
  "orphans",
  "schema",
  "types",
  "scaffold",
  "graph",
  "path",
  "impact",
  "cache",
  "snapshot",
  "changed",
  "provenance",
  "explorer",
  "export",
  "query",
  "pack",
  "read",
  "agent",
  "instructions",
  "agents",
  "help",
  "context",
  "tasks",
  "task",
  "search",
  "manifest",
]);

/** Fixed minimum command counts per kind of file read. */
export const MINIMUM_COMMANDS = Object.freeze({
  pluginSkill: 10,
  generatedSkill: 10,
  managedBlock: 2,
  contextFile: 1,
  guide: 1,
});

export const PLACEHOLDER = /^<[^>]+>$/u;

/** The ruled one-line note naming the older package's command; compared exactly, never by pattern. */
export const FALLBACK_LINE =
  "If `opum-context` is not found, use `lore`, the name of the older package, with the same arguments.";

/** The plugin skill path inside the packed package and the repository. */
export const PLUGIN_SKILL_REL_PATH = "skills/context/SKILL.md";

/** Collapse all whitespace in a candidate command to one space and trim it. */
export function normalizeCommandText(raw) {
  return raw.replace(/\s+/gu, " ").trim();
}

/**
 * Exact normalized command-like texts that are prose and may name no known verb, each mapped to the
 * reason prose needs it. Compared as exact keys, never by pattern. Empty unless a real prose line
 * needs an exception.
 * @type {Readonly<Record<string, string>>}
 */
export const UNKNOWN_VERB_EXCEPTIONS = Object.freeze({});

/** The candidate's command spelling: normalized text plus its first token after the binary, or null. */
function candidateShape(raw) {
  let text = normalizeCommandText(raw).replace(/^\$\s+/u, "");
  const opening = /^(opum-context|lore)(?:\s|$)/u.exec(text);
  if (opening === null) return null;
  const parts = text.split(" ");
  const rest = parts.slice(1).join(" ");
  if (rest === "") return null;
  text = text.replace(/\s+/gu, " ");
  const verb = parts[1] ?? "";
  return { text, verb, isFlag: verb.startsWith("-") };
}

/**
 * Every command-shaped candidate in a text, in reading order, tagged with where it was found:
 * `code` (inline code span, including one broken over two lines), `fence` (fenced code block),
 * `indented` (an indented example line), or `prose` (a bare line of prose).
 */
function candidateEntries(text) {
  const normalized = text.replace(/\r\n?/gu, "\n");
  const lines = normalized.split("\n");
  /** @type {Array<{ index: number, text: string, context: "code" | "fence" | "indented" | "prose" }>} */
  const candidates = [];
  let offset = 0;
  /** @type {{ char: string, length: number } | null} */
  let fence = null;
  /** @type {{ start: number, lines: string[] } | null} */
  let segment = null;

  const pushCandidate = (index, raw, context) => {
    candidates.push({ index, text: raw, context });
  };
  const flushSegment = () => {
    if (segment === null) return;
    const joined = segment.lines.join("\n");
    for (const match of joined.matchAll(/(`+)([\s\S]*?)\1/gu)) {
      pushCandidate(segment.start + (match.index ?? 0), match[2] ?? "", "code");
    }
    let lineOffset = segment.start;
    for (const line of segment.lines) {
      const trimmed = line.trim();
      if (trimmed !== "") {
        pushCandidate(lineOffset + line.indexOf(trimmed), trimmed, /^[ \t]+/u.test(line) ? "indented" : "prose");
      }
      lineOffset += line.length + 1;
    }
    segment = null;
  };

  for (const line of lines) {
    const fenceMatch = /^\s*(`{3,}|~{3,})/u.exec(line);
    if (fence === null) {
      if (fenceMatch !== null) {
        flushSegment();
        fence = { char: fenceMatch[1]?.[0] ?? "`", length: fenceMatch[1]?.length ?? 3 };
      } else {
        if (segment === null) segment = { start: offset, lines: [] };
        segment.lines.push(line);
      }
    } else if (
      fenceMatch !== null &&
      fenceMatch[1]?.[0] === fence.char &&
      (fenceMatch[1]?.length ?? 0) >= fence.length
    ) {
      fence = null;
    } else {
      const trimmed = line.trim();
      if (trimmed !== "") pushCandidate(offset, trimmed, "fence");
    }
    offset += line.length + 1;
  }
  flushSegment();
  candidates.sort((left, right) => left.index - right.index);
  return candidates;
}

/**
 * Extract every command a text names, in order of first appearance, without duplicates.
 * Commands are read from inline code spans (including a span broken over two lines), fenced code
 * blocks, and bare/indented lines that begin with a command. A product word (`lore` alone or
 * followed by prose) is not a command.
 */
export function extractCommands(text) {
  /** @type {string[]} */
  const commands = [];
  const seen = new Set();
  for (const candidate of candidateEntries(text)) {
    const shape = candidateShape(candidate.text);
    if (shape === null) continue;
    if (!shape.isFlag && !KNOWN_VERBS.has(shape.verb)) continue;
    if (seen.has(shape.text)) continue;
    seen.add(shape.text);
    commands.push(shape.text);
  }
  return commands;
}

/**
 * Command-shaped texts in a code span, code block or indented example whose verb is not one the CLI
 * knows. These are failures rather than silent drops; prose lines are exempt because `lore` is also
 * a product word, unless the exact text carries an entry with a reason in {@link UNKNOWN_VERB_EXCEPTIONS}.
 */
export function findUnknownCommandForms(text) {
  /** @type {Array<{ text: string, verb: string, context: "code" | "fence" | "indented" }>} */
  const found = [];
  const seen = new Set();
  for (const candidate of candidateEntries(text)) {
    if (candidate.context === "prose") continue;
    const shape = candidateShape(candidate.text);
    if (shape === null || shape.isFlag || KNOWN_VERBS.has(shape.verb)) continue;
    if (Object.hasOwn(UNKNOWN_VERB_EXCEPTIONS, shape.text)) {
      const reason = UNKNOWN_VERB_EXCEPTIONS[shape.text];
      if (typeof reason === "string" && reason.trim() !== "") continue;
    }
    if (seen.has(shape.text)) continue;
    seen.add(shape.text);
    found.push({ text: shape.text, verb: shape.verb, context: candidate.context });
  }
  return found;
}

/** The positional usage template tokens from a manifest-style `args` string, stopping at the first flag. */
export function parseArgsTemplate(args) {
  const text = normalizeCommandText(args);
  if (text === "") return [];
  /** @type {string[]} */
  const tokens = [];
  for (const token of text.split(" ")) {
    if (token.startsWith("--")) break;
    tokens.push(token);
  }
  return tokens;
}

/**
 * The positional usage template tokens of `<expectedName> <verb>` from a `--help` text, or null when
 * the help carries no indented usage line for that command. Tokens stop at the first flag.
 */
export function parseUsageTemplate(helpText, expectedName, verb) {
  const escapeRegExp = (value) => value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  const usage = new RegExp(`^\\s+${escapeRegExp(expectedName)}\\s+${escapeRegExp(verb)}(?:\\s|$)`, "u");
  const line = helpText
    .replace(/\r\n?/gu, "\n")
    .split("\n")
    .find((entry) => usage.test(entry));
  if (line === undefined) return null;
  const rest = line.replace(usage, "").trim();
  return parseArgsTemplate(rest);
}

/** Positional tokens of a command text after the binary and verb. */
function positionalTokens(command, expectedName) {
  const parts = normalizeCommandText(command).split(" ");
  if (parts[0] !== expectedName) return [];
  /** @type {string[]} */
  const tokens = [];
  for (const token of parts.slice(2)) {
    if (token === "--") continue;
    if (token.startsWith("-")) continue;
    tokens.push(token);
  }
  return tokens;
}

/**
 * One constraint a usage template token places on its positional: a literal, an alternation, or none.
 * @param {string} token
 * @returns {{ kind: "literal", token: string } | { kind: "oneOf", tokens: string[] } | null}
 */
function templateConstraint(token) {
  if (/^[a-z][a-z0-9-]*$/u.test(token)) return { kind: "literal", token };
  const alternation = /^<([a-z][a-z0-9-]*(?:\|[a-z][a-z0-9-]*)+)>$/u.exec(token);
  if (alternation !== null) return { kind: "oneOf", tokens: (alternation[1] ?? "").split("|") };
  return null;
}

/**
 * Judge the subcommand positionals of a command against its usage template. A literal or
 * alternation placeholder in the template constrains the positional in the same slot; a generic
 * placeholder (`<path>`, `[args…]`) or an absent positional places no constraint here.
 */
export function subcommandFailures({ source, command, expectedName = "opum-context", templateTokens }) {
  const normalized = normalizeCommandText(command);
  const parts = normalized.split(" ");
  const verb = parts[1] ?? "";
  const positionals = positionalTokens(normalized, expectedName);
  /** @type {string[]} */
  const failures = [];
  for (let index = 0; index < templateTokens.length; index += 1) {
    const constraint = templateConstraint(templateTokens[index] ?? "");
    if (constraint === null) continue;
    const actual = positionals[index];
    if (actual === undefined) continue;
    if (actual.startsWith("<") || actual.startsWith("$") || actual.startsWith("[")) continue;
    const cleaned = actual.replace(/^[`'"([{]+/u, "").replace(/[`'"),.;:\]}]+$/u, "");
    if (cleaned === "") continue;
    if (constraint.kind === "literal" && cleaned !== constraint.token) {
      failures.push(
        `${source}: unknown subcommand "${cleaned}" in ${JSON.stringify(normalized)}; ${expectedName} ${verb} takes ${constraint.token}`,
      );
    } else if (constraint.kind === "oneOf" && !constraint.tokens.includes(cleaned)) {
      failures.push(
        `${source}: unknown subcommand "${cleaned}" in ${JSON.stringify(normalized)}; ${expectedName} ${verb} takes ${constraint.tokens.join(" | ")}`,
      );
    }
  }
  return failures;
}

/** Whether a single line is the ruled fallback line, byte for byte after trimming the line ends. */
export function isFallbackLine(line) {
  return line.trim() === FALLBACK_LINE;
}

/** Every line in a text that is exactly the ruled fallback line. */
export function findFallbackLines(text) {
  return text
    .replace(/\r\n?/gu, "\n")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => isFallbackLine(line));
}

/** Replace the leading command name of a command with another name. */
export function replaceCommandName(command, name = "lore") {
  return command.replace(/^opum-context(?=\s|$)/u, name);
}

/**
 * The plugin skill inside a packed/installed package root, or null when the package carries none.
 * A package that ships the plugin skill puts it at {@link PLUGIN_SKILL_REL_PATH}.
 * @param {string | null | undefined} packageRoot
 * @returns {string | null}
 */
export function findPluginSkillInPackage(packageRoot) {
  if (typeof packageRoot !== "string" || packageRoot === "") return null;
  const candidate = join(packageRoot, ...PLUGIN_SKILL_REL_PATH.split("/"));
  try {
    return statSync(candidate).isFile() ? candidate : null;
  } catch {
    return null;
  }
}

/**
 * Pick the plugin skill to judge: an explicit `--plugin-skill` wins; otherwise the packed package's
 * own copy when it contains one; otherwise the repository copy, and the returned `message` says
 * plainly that the packed package carried no plugin skill.
 * @param {{ explicit?: string | null, packedPackageRoot?: string | null, repoRoot: string }} input
 * @returns {{ path: string, source: "explicit" | "packed-package" | "repository", message: string }}
 */
export function selectPluginSkill({ explicit = null, packedPackageRoot = null, repoRoot }) {
  if (explicit !== null) {
    const path = resolve(explicit);
    return { path, source: "explicit", message: `plugin skill from --plugin-skill: ${path}` };
  }
  const packed = findPluginSkillInPackage(packedPackageRoot);
  if (packed !== null) {
    return { path: packed, source: "packed-package", message: `plugin skill read from packed package ${packed}` };
  }
  const path = resolve(repoRoot, PLUGIN_SKILL_REL_PATH);
  return {
    path,
    source: "repository",
    message: `packed package contains no plugin skill (${PLUGIN_SKILL_REL_PATH}); reading ${path}`,
  };
}

/** The installed root of the launcher package named `@opum-ai/context` under an npm prefix, or null. */
function findInstalledLauncherRoot(prefix) {
  for (const candidate of [
    join(prefix, "lib", "node_modules", "@opum-ai", "context"),
    join(prefix, "node_modules", "@opum-ai", "context"),
  ]) {
    if (existsSync(join(candidate, "package.json"))) return candidate;
  }
  return null;
}

/**
 * Judge one text against the proof rules. Returns the commands read and one failure string per
 * problem: too few commands, a command not beginning with `expectedName`, and (when
 * `requireFallback` is set) a fallback line that does not stand exactly once.
 */
export function judgeText({ source, text, minimum, expectedName = "opum-context", requireFallback = false }) {
  const commands = extractCommands(text);
  /** @type {string[]} */
  const failures = [];
  if (commands.length < minimum) {
    failures.push(`${source}: read ${commands.length} command(s), expected at least ${minimum}`);
  }
  for (const command of commands) {
    if (!command.startsWith(`${expectedName} `)) {
      failures.push(`${source}: command does not begin with ${expectedName}: ${JSON.stringify(command)}`);
    }
  }
  for (const form of findUnknownCommandForms(text)) {
    failures.push(`${source}: unknown command verb "${form.verb}" in ${JSON.stringify(form.text)}`);
  }
  if (requireFallback) {
    const lines = findFallbackLines(text);
    if (lines.length !== 1) {
      failures.push(`${source}: fallback line stands ${lines.length} time(s), expected once`);
    }
  }
  return { commands, failures };
}

/** The detail topic keys listed in an `instructions` overview output ("Topics:" section). */
export function parseTopicKeys(text) {
  const lines = text.replace(/\r\n?/gu, "\n").split("\n");
  const start = lines.findIndex((line) => line.trim() === "Topics:");
  if (start < 0) return [];
  /** @type {string[]} */
  const keys = [];
  for (let index = start + 1; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    if (line.trim() === "") break;
    const match = /^\s+([a-z][a-z0-9-]*)\s{2,}\S/u.exec(line);
    if (match !== null && match[1] !== undefined) keys.push(match[1]);
  }
  return keys;
}

function singleLine(text) {
  return text.replace(/\s+/gu, " ").trim();
}

function findExecutable(name, pathValue) {
  for (const directory of pathValue.split(delimiter)) {
    if (directory === "") continue;
    const candidate = join(directory, name);
    try {
      const stats = statSync(candidate);
      if (stats.isFile() && (stats.mode & 0o111) !== 0) return candidate;
    } catch {
      // Not in this directory.
    }
  }
  return null;
}

function parseArgs(argv) {
  /** @type {{ packedDir: string | null, launcher: string | null, platformPackage: string | null, alias: string | null, platform: string | null, repoRoot: string | null, pluginSkill: string | null, workDir: string | null, help: boolean }} */
  const options = {
    packedDir: null,
    launcher: null,
    platformPackage: null,
    alias: null,
    platform: null,
    repoRoot: null,
    pluginSkill: null,
    workDir: null,
    help: false,
  };
  const positionals = [];
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] ?? "";
    const value = () => {
      const next = argv[index + 1];
      if (next === undefined) throw new Error(`${arg} needs a value`);
      index += 1;
      return next;
    };
    switch (arg) {
      case "--packed-dir":
        options.packedDir = value();
        break;
      case "--launcher":
        options.launcher = value();
        break;
      case "--platform-package":
      case "--platform-tarball":
        options.platformPackage = value();
        break;
      case "--alias":
      case "--alias-tarball":
        options.alias = value();
        break;
      case "--platform":
        options.platform = value();
        break;
      case "--repo-root":
        options.repoRoot = value();
        break;
      case "--plugin-skill":
        options.pluginSkill = value();
        break;
      case "--work-dir":
        options.workDir = value();
        break;
      case "--help":
      case "-h":
        options.help = true;
        break;
      case "--":
        for (let rest = index + 1; rest < argv.length; rest += 1) positionals.push(argv[rest]);
        index = argv.length;
        break;
      default:
        if (arg.startsWith("-")) throw new Error(`unknown argument: ${arg}`);
        positionals.push(arg);
    }
  }
  return { options, positionals };
}

function resolveTarballs(options, repoRoot, platform) {
  const failures = [];
  /** @type {{ launcher: string | null, platformPackage: string | null, alias: string | null }} */
  const tarballs = { launcher: null, platformPackage: null, alias: null };
  if (options.launcher !== null) tarballs.launcher = resolve(options.launcher);
  if (options.platformPackage !== null) tarballs.platformPackage = resolve(options.platformPackage);
  if (options.alias !== null) tarballs.alias = resolve(options.alias);
  if (options.packedDir !== null) {
    const packedDir = resolve(options.packedDir);
    let version = "";
    try {
      const manifest = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8"));
      version = typeof manifest.version === "string" ? manifest.version : "";
    } catch (error) {
      failures.push(`packed dir: could not read ${join(repoRoot, "package.json")}: ${singleLine(String(error))}`);
    }
    if (version !== "") {
      tarballs.launcher = tarballs.launcher ?? join(packedDir, `opum-ai-context-${version}.tgz`);
      tarballs.platformPackage =
        tarballs.platformPackage ?? join(packedDir, `opum-ai-context-${platform}-${version}.tgz`);
      tarballs.alias = tarballs.alias ?? join(packedDir, `opum-ai-lore-${version}.tgz`);
    }
  }
  /** @type {Array<[string, string | null]>} */
  const entries = [
    ["launcher", tarballs.launcher],
    ["platform package", tarballs.platformPackage],
    ["alias", tarballs.alias],
  ];
  for (const [label, path] of entries) {
    if (path === null) {
      failures.push(`${label} tarball was not given (pass --packed-dir or --${label.replace(" ", "-")} <tgz>)`);
      continue;
    }
    if (!existsSync(path) || !statSync(path).isFile() || statSync(path).size === 0) {
      failures.push(`${label} tarball is missing or empty: ${path}`);
    }
  }
  return { tarballs, failures };
}

function walkSkillFiles(root, relDir, found) {
  const directory = join(root, relDir);
  if (!existsSync(directory)) return;
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const rel = `${relDir}/${entry.name}`;
    if (entry.isDirectory()) walkSkillFiles(root, rel, found);
    else if (entry.isFile() && entry.name === "SKILL.md") found.push(rel);
  }
}

function discoverGeneratedFiles(repoRoot) {
  /** @type {Array<{ path: string, kind: string }>} */
  const files = [];
  for (const name of ["CLAUDE.md", "AGENTS.md"]) {
    if (existsSync(join(repoRoot, name))) files.push({ path: name, kind: "managedBlock" });
  }
  for (const name of [".hermes.md", "GEMINI.md"]) {
    if (existsSync(join(repoRoot, name))) files.push({ path: name, kind: "contextFile" });
  }
  /** @type {string[]} */
  const skills = [];
  for (const skillsRoot of [".claude/skills", ".agents/skills"]) walkSkillFiles(repoRoot, skillsRoot, skills);
  for (const path of skills.sort()) files.push({ path, kind: "generatedSkill" });
  return files;
}

function kindForPath(relPath) {
  const base = basename(relPath);
  if (base === "SKILL.md") return "generatedSkill";
  if (base === "CLAUDE.md" || base === "AGENTS.md") return "managedBlock";
  if (base === ".hermes.md" || base === "GEMINI.md") return "contextFile";
  return null;
}

function runProcess(command, args, options) {
  const result = spawnSync(command, args, {
    cwd: options.cwd,
    env: options.env,
    encoding: "utf8",
    timeout: options.timeout ?? 60_000,
    killSignal: "SIGKILL",
    maxBuffer: 16 * 1024 * 1024,
  });
  if (result.error !== undefined) {
    return { status: null, stdout: result.stdout ?? "", stderr: `${result.stderr ?? ""}${result.error.message}` };
  }
  return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

function makeBaseEnv({ pathValue, home, tmp }) {
  return {
    PATH: pathValue,
    HOME: home,
    TMPDIR: tmp,
    LANG: "C.UTF-8",
    LC_ALL: "C.UTF-8",
    TERM: "dumb",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "proof",
    GIT_AUTHOR_EMAIL: "proof@example.invalid",
    GIT_COMMITTER_NAME: "proof",
    GIT_COMMITTER_EMAIL: "proof@example.invalid",
  };
}

function runNpmInstall(npmPath, prefix, tarballs, work, baseEnv, npmCache) {
  const userconfig = join(work, "npm-user.npmrc");
  const globalconfig = join(work, "npm-global.npmrc");
  if (!existsSync(userconfig)) writeFileSync(userconfig, "");
  if (!existsSync(globalconfig)) writeFileSync(globalconfig, "");
  const npmEnv = {
    ...baseEnv,
    npm_config_cache: npmCache,
    npm_config_userconfig: userconfig,
    npm_config_globalconfig: globalconfig,
    npm_config_audit: "false",
    npm_config_fund: "false",
    npm_config_update_notifier: "false",
  };
  const baseArgs = ["install", "--global", "--ignore-scripts", "--no-audit", "--no-fund", "--prefix", prefix];
  const attempts = [
    [...baseArgs, "--offline", ...tarballs],
    [...baseArgs, "--omit=optional", "--offline", ...tarballs],
    [...baseArgs, "--omit=optional", ...tarballs],
  ];
  let last = null;
  for (const args of attempts) {
    const result = runProcess(npmPath, args, { cwd: work, env: npmEnv, timeout: 120_000 });
    last = { args, result };
    if (result.status === 0) {
      return { ok: true, args, result, offline: args.includes("--offline") };
    }
  }
  return {
    ok: false,
    args: last?.args ?? baseArgs,
    result: last?.result ?? { status: null, stdout: "", stderr: "no attempt ran" },
    offline: false,
  };
}

function readGuides(binaryPath, expectedName, cwd, env, label, sources, failures) {
  const overview = runProcess(binaryPath, ["instructions"], { cwd, env, timeout: 60_000 });
  if (overview.status !== 0) {
    failures.push(`${label} instructions exited ${overview.status}: ${singleLine(overview.stderr || overview.stdout)}`);
    failures.push(`not read: printed guide ${label} instructions`);
    return { topics: [], commands: [] };
  }
  const topics = parseTopicKeys(overview.stdout);
  if (topics.length === 0) {
    failures.push(`not read: ${label} instructions overview named no topics`);
  }
  const guideTexts = [{ name: "instructions", text: overview.stdout }];
  for (const topic of topics) {
    const result = runProcess(binaryPath, ["instructions", topic], { cwd, env, timeout: 60_000 });
    if (result.status !== 0) {
      failures.push(
        `${label} instructions ${topic} exited ${result.status}: ${singleLine(result.stderr || result.stdout)}`,
      );
      failures.push(`not read: printed guide ${label} instructions ${topic}`);
      continue;
    }
    guideTexts.push({ name: `instructions ${topic}`, text: result.stdout });
  }
  /** @type {string[]} */
  const commands = [];
  for (const guide of guideTexts) {
    const sourceName = `${label} printed guide ${guide.name}`;
    const judged = judgeText({
      source: sourceName,
      text: guide.text,
      minimum: MINIMUM_COMMANDS.guide,
      expectedName,
      requireFallback: false,
    });
    sources.push({ label: sourceName, commands: judged.commands });
    failures.push(...judged.failures);
    if (expectedName === "lore") {
      if (!/\blore\b/u.test(guide.text)) {
        failures.push(`${sourceName}: printed guide says no \`lore\``);
      }
      if (/opum-context\s+[a-z]/u.test(guide.text)) {
        failures.push(`${sourceName}: printed guide still names an \`opum-context\` command`);
      }
    }
    commands.push(...judged.commands);
  }
  return { topics, commands };
}

function checkVerbs(binaryPath, expectedName, commands, cwd, env, label, failures, requireNameInOutput) {
  const verbs = new Set();
  /** @type {Map<string, string[]>} */
  const commandsByVerb = new Map();
  for (const command of commands) {
    if (!command.startsWith(`${expectedName} `)) continue;
    const token = command.slice(expectedName.length + 1).split(" ")[0] ?? "";
    if (token === "" || token.startsWith("-")) continue;
    verbs.add(token);
    const list = commandsByVerb.get(token) ?? [];
    list.push(command);
    commandsByVerb.set(token, list);
  }
  for (const verb of [...verbs].sort()) {
    const result = runProcess(binaryPath, [verb, "--help"], { cwd, env, timeout: 30_000 });
    if (result.status !== 0) {
      failures.push(`${label} ${verb} --help exited ${result.status}: ${singleLine(result.stderr || result.stdout)}`);
      continue;
    }
    if (requireNameInOutput && !/\blore\b/u.test(`${result.stdout}\n${result.stderr}`)) {
      failures.push(`${label} ${verb} --help output says no \`lore\``);
    }
    const templateTokens = parseUsageTemplate(result.stdout, expectedName, verb);
    if (templateTokens === null) {
      failures.push(`${label} ${verb} --help names no usage line for ${expectedName} ${verb}`);
      continue;
    }
    for (const command of commandsByVerb.get(verb) ?? []) {
      failures.push(...subcommandFailures({ source: label, command, expectedName, templateTokens }));
    }
  }
  return verbs;
}

function checkInstructionTopics(binaryPath, expectedName, commands, allTopics, cwd, env, label, failures) {
  const targets = new Set();
  let placeholder = false;
  for (const command of commands) {
    if (!command.startsWith(`${expectedName} instructions`)) continue;
    const rest = command.slice(`${expectedName} instructions`.length).trim();
    if (rest === "") continue;
    const token = rest.split(" ")[0] ?? "";
    if (PLACEHOLDER.test(token)) placeholder = true;
    else if (!token.startsWith("-")) targets.add(token);
  }
  if (placeholder) for (const topic of allTopics) targets.add(topic);
  for (const target of [...targets].sort()) {
    const result = runProcess(binaryPath, ["instructions", target], { cwd, env, timeout: 30_000 });
    if (result.status !== 0) {
      failures.push(
        `${label} instructions ${target} exited ${result.status}: ${singleLine(result.stderr || result.stdout)}`,
      );
    }
  }
  return targets;
}

function printSource(line, label, commands) {
  console.log(`${line}: read ${label} — ${commands.length} command(s)`);
  if (commands.length > 0) console.log(`${line}: commands ${label}: ${commands.join(" | ")}`);
}

function main(argv) {
  let parsed;
  try {
    parsed = parseArgs(argv);
  } catch (error) {
    console.error(`new-name-install-proof: ${singleLine(error instanceof Error ? error.message : String(error))}`);
    return 2;
  }
  const { options, positionals } = parsed;
  if (options.help === true) {
    console.log("usage: scripts/new-name-install-proof.sh --packed-dir <dir> [--platform <platform>]");
    return 0;
  }
  if (positionals.length > 0 && options.packedDir === null) {
    if (positionals.length === 1) options.packedDir = positionals[0] ?? null;
    else {
      console.error("new-name-install-proof: pass one folder with --packed-dir, or explicit tarball paths");
      return 2;
    }
  }

  const repoRoot = resolve(options.repoRoot ?? join(dirname(fileURLToPath(import.meta.url)), ".."));
  const platform = options.platform ?? `${process.platform}-${process.arch}`;
  /** @type {string[]} */
  const failures = [];
  /** @type {Array<{ label: string, commands: string[] }>} */
  const readSources = [];

  const { tarballs, failures: tarballFailures } = resolveTarballs(options, repoRoot, platform);
  failures.push(...tarballFailures);
  if (failures.length > 0) {
    for (const failure of failures) console.log(`FAIL ${singleLine(failure)}`);
    return 1;
  }

  const npmPath = findExecutable("npm", process.env.PATH ?? "") ?? findExecutable("npm", dirname(process.execPath));
  if (npmPath === null) {
    console.log("FAIL npm was not found");
    return 1;
  }
  const gitPath = findExecutable("git", process.env.PATH ?? "");
  if (gitPath === null) {
    console.log("FAIL git was not found");
    return 1;
  }

  const workParent = options.workDir === null ? join(repoRoot, "dist", "trial") : resolve(options.workDir);
  mkdirSync(workParent, { recursive: true });
  const work = mkdtempSync(join(workParent, "new-name-install-proof-"));
  console.log(
    `new-name-install-proof: tarballs launcher=${tarballs.launcher} platform=${tarballs.platformPackage} alias=${tarballs.alias}`,
  );
  console.log(`new-name-install-proof: platform=${platform} work=${work}`);

  let exitCode = 1;
  try {
    const home = join(work, "home");
    const tmp = join(work, "tmp");
    const tools = join(work, "tools");
    const npmCache = join(work, "npm-cache");
    for (const directory of [home, tmp, tools, npmCache]) mkdirSync(directory, { recursive: true });
    symlinkSync(process.execPath, join(tools, "node"));
    symlinkSync(gitPath, join(tools, "git"));
    const systemPath = "/usr/bin:/bin:/usr/sbin:/sbin";

    // --- new package alone -------------------------------------------------
    const newPrefix = join(work, "prefix-new");
    mkdirSync(newPrefix, { recursive: true });
    const newBin = join(newPrefix, "bin");
    const newPath = `${tools}:${newBin}:${systemPath}`;
    const newEnv = makeBaseEnv({ pathValue: newPath, home, tmp });
    if (findExecutable("bun", newPath) !== null) failures.push("new package PATH includes Bun");
    const installNew = runNpmInstall(
      npmPath,
      newPrefix,
      [tarballs.platformPackage, tarballs.launcher].filter((entry) => entry !== null),
      work,
      newEnv,
      npmCache,
    );
    console.log(
      `new-name-install-proof: npm install new package: ${installNew.ok ? "ok" : "failed"} (${installNew.args.join(" ")})`,
    );
    if (!installNew.ok) {
      failures.push(
        `installing the new package with npm exited ${installNew.result.status}: ${singleLine(installNew.result.stderr || installNew.result.stdout)}`,
      );
    }
    const newBinary = findExecutable("opum-context", newPath);
    console.log(`new-name-install-proof: new package opum-context=${newBinary ?? "not found"}`);
    if (newBinary === null) failures.push("new package: opum-context is not on PATH");
    for (const absent of ["lore", "quest"]) {
      const found = findExecutable(absent, newPath);
      if (found !== null) failures.push(`new package: ${absent} is on PATH at ${found}`);
    }
    if (existsSync(newBin)) {
      for (const entry of readdirSync(newBin)) {
        if (entry === "lore" || entry === "quest") failures.push(`new package: prefix/bin holds ${entry}`);
      }
    }

    const newRepo = join(work, "repo-new");
    mkdirSync(newRepo);
    const gitInit = runProcess(gitPath, ["init", "-q"], { cwd: newRepo, env: newEnv, timeout: 30_000 });
    if (gitInit.status !== 0) {
      failures.push(`git init exited ${gitInit.status}: ${singleLine(gitInit.stderr || gitInit.stdout)}`);
    }
    let initData = null;
    if (newBinary !== null) {
      const init = runProcess(
        newBinary,
        ["init", "--json", "--yes", "--no-tracker", "--claude", "--codex", "--hermes", "--antigravity"],
        { cwd: newRepo, env: newEnv, timeout: 60_000 },
      );
      if (init.status !== 0) {
        failures.push(`init exited ${init.status}: ${singleLine(init.stderr || init.stdout)}`);
      } else {
        try {
          const envelope = JSON.parse(init.stdout);
          initData = envelope?.data ?? null;
        } catch (error) {
          failures.push(`init --json output could not be read: ${singleLine(String(error))}`);
        }
      }
    }

    // --- plugin skill + generated files -----------------------------------
    const pluginSkill = selectPluginSkill({
      explicit: options.pluginSkill,
      packedPackageRoot: findInstalledLauncherRoot(newPrefix),
      repoRoot,
    });
    console.log(`new-name-install-proof: ${pluginSkill.message}`);
    const pluginSkillPath = pluginSkill.path;
    if (!existsSync(pluginSkillPath)) {
      failures.push(`not read: plugin skill ${pluginSkillPath}`);
    } else {
      const text = readFileSync(pluginSkillPath, "utf8");
      const judged = judgeText({
        source: "plugin skill",
        text,
        minimum: MINIMUM_COMMANDS.pluginSkill,
        expectedName: "opum-context",
        requireFallback: true,
      });
      printSource("new-name-install-proof", pluginSkillPath, judged.commands);
      readSources.push({ label: pluginSkillPath, commands: judged.commands });
      failures.push(...judged.failures);
    }

    const generated = new Map();
    const discovered = existsSync(newRepo) ? discoverGeneratedFiles(newRepo) : [];
    for (const file of discovered) generated.set(file.path, file.kind);
    if (initData !== null) {
      for (const section of ["agents", "codex", "hermes", "antigravity"]) {
        const files = initData?.[section]?.files;
        if (!Array.isArray(files) || files.length === 0) {
          failures.push(`init: the ${section} bridge generated no files`);
          continue;
        }
        for (const file of files) {
          const rel = typeof file?.path === "string" ? file.path : null;
          if (rel === null) continue;
          const kind = kindForPath(rel);
          if (kind !== null) generated.set(rel, kind);
        }
      }
    }
    /** @type {Array<[string, (path: string) => boolean]>} */
    const requiredFiles = [
      ["Claude skill", (path) => path.startsWith(".claude/skills/") && path.endsWith("/SKILL.md")],
      ["Codex skill", (path) => path.startsWith(".agents/skills/") && path.endsWith("/SKILL.md")],
      ["CLAUDE.md block", (path) => path === "CLAUDE.md"],
      ["AGENTS.md block", (path) => path === "AGENTS.md"],
      ["Hermes context", (path) => path === ".hermes.md"],
      ["Antigravity context", (path) => path === "GEMINI.md"],
    ];
    for (const [label, predicate] of requiredFiles) {
      if (![...generated.keys()].some(predicate)) failures.push(`not read: ${label}`);
    }
    const fallbackTexts = [];
    for (const [rel, kind] of [...generated.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      const absolute = join(newRepo, rel);
      if (!existsSync(absolute)) {
        failures.push(`not read: ${rel}`);
        continue;
      }
      const text = readFileSync(absolute, "utf8");
      fallbackTexts.push(text);
      const judged = judgeText({
        source: rel,
        text,
        minimum: MINIMUM_COMMANDS[kind] ?? 1,
        expectedName: "opum-context",
        requireFallback: true,
      });
      printSource("new-name-install-proof", rel, judged.commands);
      readSources.push({ label: rel, commands: judged.commands });
      failures.push(...judged.failures);
    }

    // --- printed guides (new package) -------------------------------------
    let newTopics = [];
    if (newBinary !== null) {
      const guides = readGuides(newBinary, "opum-context", newRepo, newEnv, "opum-context", readSources, failures);
      newTopics = guides.topics;
    }

    const primaryCommands = [...new Set(readSources.flatMap((source) => source.commands))];
    if (newBinary !== null) {
      checkVerbs(newBinary, "opum-context", primaryCommands, newRepo, newEnv, "opum-context", failures, false);
      checkInstructionTopics(
        newBinary,
        "opum-context",
        primaryCommands,
        newTopics,
        newRepo,
        newEnv,
        "opum-context",
        failures,
      );
    }

    // --- alias alone ------------------------------------------------------
    const oldName = "lore";
    const fallbackLines = fallbackTexts.flatMap((text) => findFallbackLines(text));
    if (fallbackLines.length === 0) {
      failures.push("not read: no fallback line named the older name");
    }
    const aliasPrefix = join(work, "prefix-alias");
    mkdirSync(aliasPrefix, { recursive: true });
    const aliasBin = join(work, "alias-bin");
    mkdirSync(aliasBin, { recursive: true });
    const aliasPath = `${tools}:${aliasBin}:${systemPath}`;
    const aliasEnv = makeBaseEnv({ pathValue: aliasPath, home, tmp });
    if (findExecutable("bun", aliasPath) !== null) failures.push("alias PATH includes Bun");
    const installAlias = runNpmInstall(
      npmPath,
      aliasPrefix,
      [tarballs.alias, tarballs.platformPackage, tarballs.launcher].filter((entry) => entry !== null),
      work,
      aliasEnv,
      npmCache,
    );
    console.log(
      `new-name-install-proof: npm install alias: ${installAlias.ok ? "ok" : "failed"} (${installAlias.args.join(" ")})`,
    );
    if (!installAlias.ok) {
      failures.push(
        `installing the alias package with npm exited ${installAlias.result.status}: ${singleLine(installAlias.result.stderr || installAlias.result.stdout)}`,
      );
    }
    const aliasShim = join(aliasPrefix, "bin", oldName);
    if (existsSync(aliasShim)) {
      symlinkSync(aliasShim, join(aliasBin, oldName));
    } else {
      failures.push(`alias package did not install a ${oldName} shim at ${aliasShim}`);
    }
    const aliasBinary = findExecutable(oldName, aliasPath);
    console.log(`new-name-install-proof: alias ${oldName}=${aliasBinary ?? "not found"} (opum-context absent check)`);
    if (aliasBinary === null) failures.push(`alias: ${oldName} is not on PATH`);
    const opumOnAliasPath = findExecutable("opum-context", aliasPath);
    if (opumOnAliasPath !== null) failures.push(`alias: opum-context is on PATH at ${opumOnAliasPath}`);

    let aliasTopics = [];
    if (aliasBinary !== null) {
      const aliasGuides = readGuides(aliasBinary, oldName, newRepo, aliasEnv, oldName, readSources, failures);
      aliasTopics = aliasGuides.topics;
      const aliasCommands = [...new Set(primaryCommands.map((command) => replaceCommandName(command, oldName)))];
      checkVerbs(aliasBinary, oldName, aliasCommands, newRepo, aliasEnv, oldName, failures, true);
      checkInstructionTopics(aliasBinary, oldName, aliasCommands, aliasTopics, newRepo, aliasEnv, oldName, failures);
    }

    console.log(`new-name-install-proof: read ${readSources.length} source(s)`);
    for (const failure of failures) console.log(`FAIL ${singleLine(failure)}`);
    const totalCommands = new Set(readSources.flatMap((source) => source.commands)).size;
    console.log(
      `new-name-install-proof: ${failures.length === 0 ? "PASS" : "FAIL"} — ${readSources.length} source(s), ${totalCommands} command(s), ${failures.length} failure(s)`,
    );
    exitCode = failures.length === 0 ? 0 : 1;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
  return exitCode;
}

if (isMain(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
