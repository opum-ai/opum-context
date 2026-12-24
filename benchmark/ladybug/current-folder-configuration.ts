/** Checks that the program does not load configuration from the current folder. */

import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { packageBuildConfig } from "./package-build";

const REPOSITORY_ROOT = resolve(import.meta.dir, "..", "..");
const CONFIG_VARIABLE = "OPUM_CONTEXT_AGENT_PLUGINS";
const LEGACY_CONFIG_VARIABLE = "LORE_AGENT_PLUGINS";
const CONFIG_VALUE = "off";
const CONFIG_VARIABLE_TOKEN = `${CONFIG_VARIABLE}=${CONFIG_VALUE}`;
const MARKER_FILENAME = "marker.txt";
const COMMAND_TIMEOUT_MS = 120_000;

interface CommandResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

interface CommandCase {
  readonly name: string;
  readonly args: readonly string[];
}

interface Subject {
  readonly name: string;
  readonly executable: string;
  readonly prefixArgs: readonly string[];
  readonly control: boolean;
}

function defaultTarget(): string {
  const platform = process.platform === "win32" ? "windows" : process.platform;
  return `bun-${platform}-${process.arch}`;
}

function progress(message: string): void {
  process.stderr.write(`[ladybug-package] ${message}\n`);
}

function showsVariable(result: CommandResult): boolean {
  return `${result.stdout}\n${result.stderr}`.includes(CONFIG_VARIABLE_TOKEN);
}

function mentionsVariable(result: CommandResult): boolean {
  return `${result.stdout}\n${result.stderr}`.includes(CONFIG_VARIABLE);
}

async function capture(
  executable: string,
  args: readonly string[],
  options: { readonly cwd: string; readonly env: Record<string, string | undefined> },
): Promise<CommandResult> {
  if (process.platform === "win32") {
    const result = Bun.spawnSync([executable, ...args], {
      cwd: options.cwd,
      env: options.env,
      stdout: "pipe",
      stderr: "pipe",
      timeout: COMMAND_TIMEOUT_MS,
    });
    if (result.exitCode === null) {
      throw new Error(`${basename(executable)} ${args.join(" ")} timed out after ${COMMAND_TIMEOUT_MS}ms`);
    }
    return {
      exitCode: result.exitCode,
      stdout: result.stdout.toString("utf8"),
      stderr: result.stderr.toString("utf8"),
    };
  }
  const child = Bun.spawn([executable, ...args], {
    cwd: options.cwd,
    env: options.env,
    stdout: "pipe",
    stderr: "pipe",
  });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    child.kill();
  }, COMMAND_TIMEOUT_MS);
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  clearTimeout(timer);
  if (timedOut) {
    throw new Error(`${basename(executable)} ${args.join(" ")} timed out after ${COMMAND_TIMEOUT_MS}ms`);
  }
  return { exitCode, stdout, stderr };
}

export async function verifyCurrentFolderConfiguration(
  installedProgram: string,
  installedLauncher: string,
  scratch: string,
  target: string = defaultTarget(),
): Promise<void> {
  const root = join(scratch, "current-folder-configuration");
  const controlRoot = join(root, "control");
  const configuredRoot = join(root, "configured");
  const emptyRoot = join(root, "empty");
  mkdirSync(controlRoot, { recursive: true });
  mkdirSync(configuredRoot, { recursive: true });
  mkdirSync(emptyRoot, { recursive: true });

  const controlProgram = join(controlRoot, basename(installedProgram));
  const buildConfig = packageBuildConfig(join(REPOSITORY_ROOT, "src", "compiled.ts"), target, controlProgram);
  const baseCompile = buildConfig.compile;
  if (typeof baseCompile !== "object" || baseCompile === null) {
    throw new Error("package build configuration has no compile options");
  }
  const controlBuild = await Bun.build({
    ...buildConfig,
    compile: {
      ...baseCompile,
      autoloadBunfig: true,
      autoloadDotenv: true,
    },
  });
  if (!controlBuild.success) {
    for (const log of controlBuild.logs) process.stderr.write(`${log}\n`);
    throw new Error(`failed to compile the control program for ${target}`);
  }
  if (!existsSync(controlProgram) || statSync(controlProgram).size === 0) {
    throw new Error("the compiled control program is missing or empty");
  }

  const version = (JSON.parse(readFileSync(join(REPOSITORY_ROOT, "package.json"), "utf8")) as { version: string })
    .version;
  const marker = join(configuredRoot, MARKER_FILENAME);
  writeFileSync(join(configuredRoot, "bunfig.toml"), 'preload = ["./loaded.js"]\n');
  writeFileSync(
    join(configuredRoot, "loaded.js"),
    `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(marker)}, "loaded\\n");\n`,
  );
  writeFileSync(join(configuredRoot, ".env"), `${CONFIG_VARIABLE}=${CONFIG_VALUE}\n`);

  const environment: Record<string, string | undefined> = { ...process.env };
  delete environment[CONFIG_VARIABLE];
  delete environment[LEGACY_CONFIG_VARIABLE];

  const node = Bun.which("node");
  if (node === null) throw new Error("current-folder configuration check requires node on PATH");

  const commands: readonly CommandCase[] = [
    { name: "--version", args: ["--version"] },
    { name: "instructions overview", args: ["instructions", "overview"] },
    { name: "environment variable", args: ["agents", "--check", "--target", "claude"] },
  ];
  const subjects: readonly Subject[] = [
    { name: "control", executable: controlProgram, prefixArgs: [], control: true },
    { name: "installed program", executable: installedProgram, prefixArgs: [], control: false },
    { name: "installed launcher", executable: node, prefixArgs: [installedLauncher], control: false },
  ];
  progress(
    `the program does not load configuration from the current folder (${commands.length * subjects.length} cases)`,
  );

  for (const subject of subjects) {
    rmSync(marker, { force: true });
    const configuredResults = new Map<string, CommandResult>();
    for (const command of commands) {
      const result = await capture(subject.executable, [...subject.prefixArgs, ...command.args], {
        cwd: configuredRoot,
        env: environment,
      });
      configuredResults.set(command.name, result);
      if (command.name !== "environment variable" && result.exitCode !== 0) {
        throw new Error(`${subject.name} ${command.name} failed with exit ${result.exitCode}`);
      }
      if (subject.control) {
        if (command.name === "environment variable" && !showsVariable(result)) {
          throw new Error("the control did not load the configuration, so this check proves nothing");
        }
      } else if (command.name === "environment variable" && result.exitCode !== 6) {
        throw new Error(
          `${subject.name} ${command.name} did not give the program's own answer (exit ${result.exitCode})`,
        );
      } else if (command.name === "--version" && result.stdout.trim() !== version) {
        throw new Error(`${subject.name} answered ${JSON.stringify(result.stdout)}, not version ${version}`);
      } else if (`${result.stdout}${result.stderr}`.trim() === "") {
        throw new Error(`${subject.name} ${command.name} printed nothing`);
      } else if (mentionsVariable(result)) {
        throw new Error(`${subject.name} shows ${CONFIG_VARIABLE} in the configured folder`);
      }
    }
    if (subject.control) {
      if (!existsSync(marker)) {
        throw new Error("the control did not load the configuration, so this check proves nothing");
      }
      continue;
    }
    if (existsSync(marker)) {
      throw new Error(`${subject.name} wrote the marker file in the configured folder`);
    }
    for (const command of commands) {
      const configured = configuredResults.get(command.name) as CommandResult;
      const empty = await capture(subject.executable, [...subject.prefixArgs, ...command.args], {
        cwd: emptyRoot,
        env: environment,
      });
      if (
        empty.exitCode !== configured.exitCode ||
        empty.stdout !== configured.stdout ||
        empty.stderr !== configured.stderr
      ) {
        throw new Error(`${subject.name} ${command.name} output differs from an empty folder`);
      }
    }
  }
}
