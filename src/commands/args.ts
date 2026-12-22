/**
 * commands/args.ts — the shared Commander-backed command parser.
 *
 * Command names and options come from `core/manifest.ts`, the same declaration
 * source used by the top-level Commander graph and generated help. Thin command
 * handlers retain only command-specific arity/value/business validation.
 */

import { posix } from "node:path";
import { Command, CommanderError, Option } from "commander";
import { inStartedName } from "../core/command-name";
import type { CrossRefSelection } from "../core/cross-ref";
import { findManifestCommand, type ManifestFlag } from "../core/manifest";
import { RESERVED_STEMS } from "../core/scaffold";
import type { WorkspaceRetrievalSelection } from "../core/workspace-retrieval";
import { LoreError } from "../errors";

/** Commander parse failure enriched by the local subcommand that raised it. */
interface CommandScopedError extends CommanderError {
  loreCommand?: string;
}

/** The parsed form of a command's arguments. */
export interface ParsedArgs {
  /** Every non-flag token, in order (everything after a `--` marker included verbatim). */
  readonly positionals: string[];
  /** The set of recognized `--flag` names that were passed. */
  readonly flags: ReadonlySet<string>;
  /** Every value occurrence for each value-taking flag, in command-line order. */
  readonly values: ReadonlyMap<string, readonly string[]>;
  /** Number of times each option occurred, including boolean switches. */
  readonly counts: ReadonlyMap<string, number>;
}

/**
 * Parse one command's tokens with a fresh local Commander instance sourced from
 * its manifest declaration. A variadic positional captures all operands so each
 * thin handler can preserve its established arity wording and input metadata.
 */
export function parseCommandArgs(args: readonly string[], command: string): ParsedArgs {
  const definition = findManifestCommand(command);
  if (definition === undefined) {
    throw new Error(`missing CLI manifest definition for command "${command}"`);
  }
  const flags = new Set<string>();
  const values = new Map<string, string[]>();
  const counts = new Map<string, number>();
  const parser = new Command(command)
    .helpOption(false)
    .helpCommand(false)
    .showSuggestionAfterError(false)
    .exitOverride()
    .configureOutput({ writeOut: () => {}, writeErr: () => {} })
    .argument("[args...]")
    .action(() => {});
  for (const flag of definition.flags) {
    parser.addOption(commanderOption(flag));
    parser.on(`option:${flag.name}`, (value?: unknown) => {
      flags.add(flag.name);
      counts.set(flag.name, (counts.get(flag.name) ?? 0) + 1);
      // Measured against Commander 15 (LCLI-652): a boolean switch emits `undefined`, a
      // value-taking flag emits its `string`, and an OPTIONAL-value flag emits `null` when it was
      // given bare. Only a string is a value; a truthiness test would push `null` into the
      // string-valued map and make `--across-refs` (bare) indistinguishable from a valued one.
      if (typeof value === "string") {
        const collected = values.get(flag.name) ?? [];
        collected.push(value);
        values.set(flag.name, collected);
      }
    });
  }
  try {
    parser.parse([...args], { from: "user" });
  } catch (error) {
    throw commanderUsageError(error, command);
  }
  return { positionals: [...parser.args], flags, values, counts };
}

/** Commander flag declaration sourced from one manifest flag. */
export function optionSyntax(flag: ManifestFlag): string {
  const value = flag.takesValue ? (flag.optionalValue === true ? " [value]" : " <value>") : "";
  const long = `--${flag.name}${value}`;
  return flag.alias === undefined ? long : `-${flag.alias}, ${long}`;
}

/**
 * Build one Commander option with Lore's compatibility rule for separated
 * values: a required option must not consume a following long/global flag.
 * Commander normally accepts such tokens as values; Lore has always reported
 * the preceding option as value-less instead.
 */
export function commanderOption(flag: ManifestFlag): Option {
  const option = new Option(optionSyntax(flag), flag.summary);
  if (flag.takesValue) {
    option.argParser((value) => {
      if (value.startsWith("--") || value === "-h" || value === "-v") {
        throw usage(`--${flag.name} needs a value`, `pass a value, e.g. --${flag.name}=<value>`);
      }
      return value;
    });
  }
  return option;
}

/** Extract an unknown command from a Commander failure. */
export function commanderUnknownCommand(error: unknown): string | undefined {
  if (!(error instanceof CommanderError) || error.code !== "commander.unknownCommand") {
    return undefined;
  }
  return /unknown command '([^']+)'/.exec(error.message)?.[1];
}

/** Translate a caught Commander parser failure into Lore's semantic usage error. */
export function commanderUsageError(error: unknown, command?: string): LoreError {
  if (!(error instanceof CommanderError)) {
    throw error;
  }
  const scopedCommand = command ?? (error as CommandScopedError).loreCommand;
  const unknownCommand = commanderUnknownCommand(error);
  if (unknownCommand !== undefined) {
    return new LoreError(
      "usage",
      `unknown command "${unknownCommand}"`,
      inStartedName("run `opum-context --help` to list commands"),
      {
        command: unknownCommand,
      },
    );
  }
  const unknownOption = /unknown option '([^']+)'/.exec(error.message)?.[1];
  if (unknownOption !== undefined) {
    const equals = unknownOption.indexOf("=");
    if (scopedCommand !== undefined && equals > 0) {
      const option = unknownOption.slice(0, equals);
      const name = option.startsWith("--") ? option.slice(2) : option;
      const declared = findManifestCommand(scopedCommand)?.flags.find((flag) => flag.name === name);
      if (declared !== undefined && !declared.takesValue) {
        return usage(`${option} takes no value`, `pass ${option} on its own`);
      }
    }
    const scope = inStartedName(
      scopedCommand === undefined ? "opum-context --help" : `opum-context ${scopedCommand} --help`,
    );
    return new LoreError("usage", `unknown option "${unknownOption}"`, `run \`${scope}\` to list options`, {
      options: [unknownOption],
    });
  }
  const missingValue = /option '([^']+)' argument missing/.exec(error.message)?.[1];
  if (missingValue !== undefined) {
    const flag = missingValue.split(/[ ,]/, 1)[0] as string;
    return usage(`${flag} needs a value`, `pass a value, e.g. ${flag}=<value>`);
  }
  return usage(
    error.message.replace(/^error:\s*/, ""),
    inStartedName(
      scopedCommand === undefined
        ? "run `opum-context --help` to list commands and options"
        : `run \`opum-context ${scopedCommand} --help\``,
    ),
  );
}

/** Return all values for a flag, or an empty array when it was absent. */
export function optionValues(parsed: ParsedArgs, name: string): readonly string[] {
  return parsed.values.get(name) ?? [];
}

/** Return a single flag value, rejecting a duplicate with the established Lore wording. */
export function singleOptionValue(parsed: ParsedArgs, name: string): string | undefined {
  const values = optionValues(parsed, name);
  if (values.length > 1) {
    throw usage(`--${name} given more than once`, `pass --${name} at most once`);
  }
  return values[0];
}

/** Reject duplicate boolean occurrences for commands whose prior contract did so. */
/**
 * The trimmed value of an ABSOLUTELY required value-taking flag, or a usage error naming it.
 *
 * The single definition of that refusal (LCLI-479). It used to live privately in
 * `commands/traversal.ts` while `commands/provenance.ts` hand-rolled its own, which is how
 * `lore provenance <id>` came to answer an OMITTED `--kind` with `--kind must be concept, task, or
 * edge` — a message about a value the caller never supplied. One definition means a flag cannot
 * become required in a shape the manifest and `test/help.test.ts`'s lockstep guard do not recognize.
 *
 * Mark every flag routed through here `required: true` in the manifest; that guard fails the suite
 * in both directions if you do not.
 */
export function requiredOptionValue(parsed: ParsedArgs, name: string, hint: string): string {
  const raw = singleOptionValue(parsed, name);
  if (raw === undefined || raw.trim() === "") {
    throw usage(`--${name} is required`, hint);
  }
  return raw.trim();
}

/**
 * {@link requiredOptionValue} constrained to a closed set — absent and invalid are reported
 * DISTINCTLY, because "you left this out" and "what you passed is not one of these" are different
 * mistakes with different fixes.
 */
export function requiredChoice<const T extends readonly string[]>(
  parsed: ParsedArgs,
  name: string,
  values: T,
): T[number] {
  const value = requiredOptionValue(parsed, name, `pass --${name} <${values.join("|")}>`);
  if (!values.includes(value)) {
    throw usage(`invalid --${name} "${value}"`, `choose one of ${values.join(", ")}`);
  }
  return value as T[number];
}

export function assertFlagAtMostOnce(parsed: ParsedArgs, name: string): void {
  if ((parsed.counts.get(name) ?? 0) > 1) {
    throw usage(`--${name} given more than once`, `pass --${name} at most once`);
  }
}

/**
 * Parse `query`'s cross-ref selection (LCLI-652): `--across-refs` bare selects the open-pull-request
 * population; `--across-refs <ref>` (repeatable) selects exactly those refs, read locally.
 *
 * **A whitespace value is refused here rather than left to resolution**, and that is ergonomic
 * rather than pedantic: `--across-refs` takes an optional value, so `lore query --across-refs
 * "soft delete"` hands the search text to the FLAG (measured against Commander 15). Git ref names
 * cannot contain spaces, so the value can never have been meant as one — the caller gets a usage
 * error naming what happened instead of an unreadable ref named `soft delete` and an exit 6 whose
 * reason reads like a repository problem.
 *
 * The `--allow-partial` pairing is checked here too: a downgrade flag with nothing to downgrade is
 * a usage error, not a silently ignored option.
 */
export function acrossRefsSelection(parsed: ParsedArgs): CrossRefSelection | undefined {
  const occurrences = parsed.counts.get("across-refs") ?? 0;
  const allowPartial = (parsed.counts.get("allow-partial") ?? 0) > 0;
  if (occurrences === 0) {
    if (allowPartial) {
      throw usage("--allow-partial requires --across-refs", "pass --across-refs to select the view it applies to");
    }
    return undefined;
  }
  const values = optionValues(parsed, "across-refs").map((value) => value.trim());
  const bare = occurrences - values.length;
  if (bare > 0 && values.length > 0) {
    throw usage(
      "--across-refs cannot be bare and valued in one run",
      "pass it bare for every open pull request, or once per named ref",
    );
  }
  if (bare > 1) {
    throw usage("--across-refs given more than once", "pass it at most once when it names no ref");
  }
  if (values.some((value) => value === "")) {
    throw usage("--across-refs needs a ref name", "pass a ref, e.g. `--across-refs=origin/dev`");
  }
  for (const value of values) {
    if (/\s/u.test(value)) {
      throw usage(
        `invalid --across-refs value "${value}"`,
        "a ref name cannot contain spaces — put the search text before the flag, or name a ref",
      );
    }
  }
  if (new Set(values).size !== values.length) {
    throw usage("--across-refs values must be unique", "pass each ref at most once");
  }
  return values.length > 0 ? { mode: "explicit", refs: values } : { mode: "open-prs", refs: [] };
}

/** Parse the shared explicit workspace/repository selection flags. */
export function workspaceSelection(parsed: ParsedArgs): WorkspaceRetrievalSelection | undefined {
  const rawManifest = singleOptionValue(parsed, "workspace");
  const memberIds = optionValues(parsed, "repository").map((value) => value.trim());
  if (rawManifest === "" || rawManifest?.trim() === "") {
    throw usage("--workspace needs a value", "pass an explicit lore-workspace-manifest/1 JSON file");
  }
  if (memberIds.some((memberId) => memberId === "")) {
    throw usage("--repository needs a value", "pass a member id declared by the explicit workspace manifest");
  }
  if (rawManifest === undefined) {
    if (memberIds.length > 0)
      throw usage("--repository requires --workspace", "select an explicit workspace manifest first");
    return undefined;
  }
  if (new Set(memberIds).size !== memberIds.length) {
    throw usage("--repository values must be unique", "pass each selected workspace member at most once");
  }
  return { manifestPath: rawManifest.trim(), memberIds };
}

/** A `usage` {@link LoreError} (exit `2`) with an actionable hint. */
export function usage(message: string, hint: string, input?: unknown): LoreError {
  return new LoreError("usage", message, hint, input);
}

/**
 * Reject a reserved hub stem (`index`/`log`) as a `<action>` target/principal — a `usage` error.
 * Shared by `rename.ts`, `supersede.ts`, and `link.ts` so the policy (which stems are reserved, and
 * its wording) can't drift across the three independently. `action` is the verb phrase for the
 * message, e.g. `"rename to"`, `"supersede"`, `"link"`/`"unlink"`.
 */
export function assertNotReservedStem(id: string, action: string): void {
  if (RESERVED_STEMS.has(posix.basename(id))) {
    throw usage(
      `cannot ${action} "${id}": "${posix.basename(id)}" is a reserved, machine-generated file name`,
      "index.md/log.md are generated by lore, not authored concepts",
      { id },
    );
  }
}
