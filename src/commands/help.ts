/**
 * commands/help.ts — `lore help [<command>]` (cli-surface §help).
 *
 * The thin, read-only layer over the capability manifest in `core/manifest.ts`:
 * it parses the one optional `<command>` positional and emits either the whole
 * manifest or one command's entry. Like `instructions`, there is no bundle to
 * load and no config to read, so it needs neither `root` nor a `WarningCollector`.
 *
 * - `lore help` — top-level help (the command catalog), rendered from the manifest.
 * - `lore help <command>` — one command's detailed help; an unknown `<command>`
 *   is a `not_found` error (exit 3) whose hint lists the valid names.
 * - `--json` — the `{schemaVersion, kind: "help.manifest", data}` envelope, where
 *   `data` is the full {@link Manifest} (or, for `lore help <command> --json`, the
 *   same {@link Manifest} shape scoped to the one requested command, so a consumer
 *   parses both forms identically).
 *
 * {@link renderTopLevelHelp} is exported so the router's `--help`/no-command
 * short-circuit renders from the same manifest — one source for all help text, no
 * separately-maintained `USAGE` literal to drift.
 */

import { rebaseDataPathsInText } from "../adapters/data-directory";
import { inStartedName } from "../core/command-name";
import { buildManifest, type Manifest, type ManifestCommand, type ManifestFlag } from "../core/manifest";
import { EXIT_OK, LoreError, type Writer } from "../errors";
import { VERSION } from "../meta";
import { emit, type OutputContext, type Renderable } from "../output";
import { parseCommandArgs, usage } from "./args";

/** Options for {@link runHelp}; the stream is injectable for tests. */
export interface HelpOptions {
  /** The resolved output mode/color (from `output.ts`). */
  output: OutputContext;
  /** The command's normalized positional tokens from Commander. */
  args: readonly string[];
  /** stdout sink; defaults to `process.stdout`. */
  stdout?: Writer;
  /**
   * Whether the alias launcher's legacy marker was the first argv token (OCTX-835).
   * Widens the catalog to the alias-only verbs so `lore context --help` describes the
   * command the caller typed; the module's own help never lists them (DEC-317 (a4)).
   */
  legacy?: boolean;
  /** Repository root whose data directory printed help names; defaults to `process.cwd()`. */
  root?: string;
}

/** Run `lore help`: parse the optional `<command>`, resolve it, emit its (or the whole) manifest, and return `0`. */
export function runHelp(options: HelpOptions): number {
  const name = parseHelpArgs(options.args);
  const legacy = options.legacy ?? false;
  const root = options.root ?? process.cwd();
  const manifest = withDataPaths(buildManifest(legacy), root);
  if (name !== undefined) {
    const command = manifest.commands.find((c) => c.name === name);
    if (command === undefined) {
      const validNames = manifest.commands.map((c) => c.name).join(", ");
      throw new LoreError(
        "not_found",
        `unknown command "${name}"`,
        inStartedName(`valid commands: ${validNames}; run \`opum-context help\` to list them`),
        { command: name },
      );
    }
    emit(commandHelpRenderable(manifest, command, root), options.output, options.stdout);
    return EXIT_OK;
  }
  emit(topLevelHelpRenderable(manifest, root), options.output, options.stdout);
  return EXIT_OK;
}

/** Rebase every data path in a manifest's human-readable texts onto `root`'s data directory (OCTX-958). */
function withDataPaths(manifest: Manifest, root: string): Manifest {
  const commands = manifest.commands.map((command) => {
    const summary = rebaseDataPathsInText(root, command.summary);
    const examples = command.examples.map((example) => rebaseDataPathsInText(root, example));
    const flags = command.flags.map((flag) => {
      const text = rebaseDataPathsInText(root, flag.summary);
      return text === flag.summary ? flag : { ...flag, summary: text };
    });
    const examplesChanged = examples.some((example, index) => example !== command.examples[index]);
    const flagsChanged = flags.some((flag, index) => flag !== command.flags[index]);
    if (summary === command.summary && !examplesChanged && !flagsChanged) return command;
    return {
      ...command,
      summary,
      flags: flagsChanged ? flags : command.flags,
      examples: examplesChanged ? examples : command.examples,
    };
  });
  return commands.some((command, index) => command !== manifest.commands[index])
    ? { ...manifest, commands }
    : manifest;
}

/** Parse `help`'s tokens via the shared parser (no known flags): at most one positional (the command name); a flag or second positional is a `usage` error. */
function parseHelpArgs(args: readonly string[]): string | undefined {
  const { positionals } = parseCommandArgs(args, "help");
  if (positionals.length > 1) {
    throw usage(`unexpected argument "${positionals[1]}"`, inStartedName("run `opum-context help [<command>]`"));
  }
  return positionals[0];
}

/** The whole-manifest {@link Renderable}: `data` is the full manifest; pretty/plain are the top-level command catalog. */
function topLevelHelpRenderable(manifest: Manifest, root: string): Renderable<Manifest> {
  const text = renderTopLevelHelp(manifest, root);
  return { kind: "help.manifest", data: manifest, pretty: () => text, plain: () => text };
}

/** One command's {@link Renderable}: `data` is the manifest scoped to that command (same shape as the full one); pretty/plain are its detailed help. */
function commandHelpRenderable(manifest: Manifest, command: ManifestCommand, root: string): Renderable<Manifest> {
  const text = renderCommandHelp(command, root);
  const data: Manifest = { ...manifest, commands: [command] };
  return { kind: "help.manifest", data, pretty: () => text, plain: () => text };
}

/**
 * Render the top-level help — the header, the command catalog, and the global
 * options — from the manifest. Uncolored, so the `lore help` command and the
 * `lore --help` flag (which the router feeds this same text) are byte-identical.
 * Exported for the router's `--help`/no-command short-circuit.
 */
export function renderTopLevelHelp(manifest: Manifest = buildManifest(), root: string = process.cwd()): string {
  const nameWidth = Math.max(...manifest.commands.map((c) => c.name.length));
  const commands = manifest.commands
    .map((c) => `  ${c.name.padEnd(nameWidth)}  ${c.summary}${c.args ? ` (opum-context ${c.name} ${c.args})` : ""}`)
    .join("\n");
  const optWidth = Math.max(...manifest.globalFlags.map((f) => globalFlagLabel(f).length));
  const options = manifest.globalFlags.map((f) => `  ${globalFlagLabel(f).padEnd(optWidth)}  ${f.summary}`).join("\n");
  return rebaseDataPathsInText(
    root,
    inStartedName(`opum-context ${VERSION} — OKF-native documentation CLI

Usage:
  opum-context <command> [options]

Commands:
${commands}

Run \`opum-context help <command>\` for a command's arguments, flags, output, and exit codes.

Options:
${options}

Docs: docs/index.md`),
  );
}

/** Render one command's detailed help: usage line, flags, output kind, exit codes, and examples. */
function renderCommandHelp(command: ManifestCommand, root: string = process.cwd()): string {
  const lines: string[] = [
    `opum-context ${command.name} — ${command.summary}`,
    "",
    "Usage:",
    `  opum-context ${command.name}${command.args ? ` ${command.args}` : ""}${requiredFlagUsage(command)}`,
  ];
  if (command.flags.length > 0) {
    const width = Math.max(...command.flags.map((f) => commandFlagLabel(f).length));
    lines.push("", "Flags:");
    for (const flag of command.flags) {
      // Required before repeatable: a reader scanning for what they MUST pass should not have to
      // read past an orthogonal note to find it.
      const note = `${flag.required ? " (required)" : ""}${flag.repeatable ? " (repeatable)" : ""}`;
      lines.push(`  ${commandFlagLabel(flag).padEnd(width)}  ${flag.summary}${note}`);
    }
  }
  lines.push(
    "",
    `Output:  ${(command.resultKinds ?? [command.kind]).join(" | ")} (--json envelope)`,
    `Exit codes:  ${command.exitCodes.join(", ")}`,
  );
  if (command.examples.length > 0) {
    lines.push("", "Examples:");
    for (const example of command.examples) {
      lines.push(`  ${example}`);
    }
  }
  return rebaseDataPathsInText(root, inStartedName(lines.join("\n")));
}

/**
 * The required flags appended to a command's usage line, in manifest order (` --kind <value>
 * --direction <value>`), or `""` when it has none.
 *
 * The usage line is what a reader copies, so a requirement that appears ONLY in the flag list below
 * it is a requirement they meet by trial and error. `lore impact <id>` was a complete-looking
 * command that always exits 2 (LCLI-479). Rendered without brackets, because the convention those
 * would signal — `[...]` optional — is the opposite of what these are.
 */
function requiredFlagUsage(command: ManifestCommand): string {
  return command.flags
    .filter((flag) => flag.required === true)
    .map((flag) => ` ${commandFlagLabel(flag)}`)
    .join("");
}

/** `-v, --version` when a flag has a short alias, else `--json`. */
function globalFlagLabel(flag: ManifestFlag): string {
  return flag.alias !== undefined ? `-${flag.alias}, --${flag.name}` : `--${flag.name}`;
}

/**
 * `--type <value>` for a value-taking flag, `--across-refs [value]` when the value is OPTIONAL
 * (LCLI-652), else `--strict`.
 *
 * The optional form matters to an agent reading `--help` as its contract: rendered `<value>`, a
 * bare `--across-refs` looks invalid and the open-pull-request population is never used.
 */
function commandFlagLabel(flag: ManifestFlag): string {
  if (!flag.takesValue) return `--${flag.name}`;
  return flag.optionalValue === true ? `--${flag.name} [value]` : `--${flag.name} <value>`;
}
