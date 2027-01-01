#!/usr/bin/env bun
/**
 * cli.ts — lore's primary surface (lore-design §2): a thin Commander entrypoint.
 *
 * It resolves global flags + the output mode once, dispatches a subcommand to its
 * thin handler in `commands/`, and funnels every thrown {@link LoreError} through the
 * one `reportError` seam so the exit-code/`--json`-envelope contract is identical
 * across commands (cli-contract §4–§5). The handler does the work and returns its
 * success code; the router owns parsing, mode resolution, and error reporting.
 *
 * Commander owns tokenization, option validation, positional collection, and
 * declarative subcommand routing. Lore retains its own output/error seams: every
 * parser failure is translated to a {@link LoreError}, and Commander is configured
 * never to exit the process or write directly to a real/injected stream.
 */

import { Command } from "commander";
import type { BacklogAdapter } from "./adapters/backlog";
import { resolveDataDirectorySync } from "./adapters/data-directory";
import type { TrackerEnvironment } from "./adapters/tracker-environment";
import { runLockedCommand } from "./commands/advisory-run";
import { runAgent } from "./commands/agent";
import { runAgents } from "./commands/agents";
import { commanderOption, commanderUnknownCommand, commanderUsageError } from "./commands/args";
import { runBacklog } from "./commands/backlog";
import { runCache } from "./commands/cache";
import { runChanged } from "./commands/changed";
import { type FetchLike, type ResolveHost, runCheck } from "./commands/check";
import { runContext } from "./commands/context";
import { runExplorer } from "./commands/explorer";
import { runExport } from "./commands/export";
import { runGraph } from "./commands/graph";
import { renderTopLevelHelp, runHelp } from "./commands/help";
import { runImpact } from "./commands/impact";
import { type AgentAvailability, type InitPrompter, runInit } from "./commands/init";
import { runInstructions } from "./commands/instructions";
import { runLink, runUnlink } from "./commands/link";
import { runMigrate } from "./commands/migrate";
import { runNew } from "./commands/new";
import { runOrphans } from "./commands/orphans";
import { runPath } from "./commands/path";
import { runProvenance } from "./commands/provenance";
import { runQuery } from "./commands/query";
import { runRead } from "./commands/read";
import { runRename } from "./commands/rename";
import { runReplace } from "./commands/replace";
import { runScaffold } from "./commands/scaffold";
import { runSchema } from "./commands/schema";
import { runSnapshot } from "./commands/snapshot";
import { runSupersede } from "./commands/supersede";
import { applySyncWritePlan, runSync, type SyncWritePlan } from "./commands/sync";
import { runTasks } from "./commands/tasks";
import { runTypes } from "./commands/types";
import { runValidate } from "./commands/validate";
import { loadConfig } from "./config";
import type { AgentPluginPort } from "./core/agent-plugins";
import { inStartedName, setStartedName } from "./core/command-name";
import { readModuleEnv } from "./core/env";
import { JIRA_SUPPORT_END_SENTENCE } from "./core/jira-support";
import { leftoverReadKey, leftoverReadWarning, surveyLeftoverFolders } from "./core/leftover-folder";
import { consumeLegacyMarker, MODULE_PACKAGE_NAME } from "./core/legacy-alias";
import {
  bothPresentReadApplies,
  COMMAND_CLASSES,
  isWriteCommand,
  LEGACY_WRITE_GUARD_ACTIVE,
  readsNoRepository,
} from "./core/legacy-write-guard";
import { buildManifest } from "./core/manifest";
import { noteForRead } from "./core/minimum-version";
import { loadReferenceRetrievalGraph, loadRetrievalGraph, type RetrievalGraphLoader } from "./core/retrieval";
import { closeSettingsRun, openSettingsRun, restartSettingsRun } from "./core/settings-run";
import { EXIT_OK, EXIT_UNCAUGHT, LoreError, reportError, type Writer } from "./errors";
import { VERSION } from "./meta";
import { emit, errorRenderOpts, type OutputContext, type Renderable, resolveOutput } from "./output";

// The top-level help text (the `--help`/no-command catalog) is rendered from the
// capability manifest via `renderTopLevelHelp` (commands/help.ts) — one source
// for both `lore --help` and the `lore help` command, so no separately-maintained
// `USAGE` literal can drift from the real command surface (LORE-38).

/** The subcommand and normalized command-local tokens Commander resolved for one invocation. */
interface ParsedArgs {
  command: string;
  commandArgs: string[];
}

/** The ordinary global options Commander parses without invoking its built-in help/version exits. */
interface GlobalOptions {
  json: boolean;
  plain: boolean;
  version: boolean;
  help: boolean;
}

/** The injectable environment a {@link run} sees; every field defaults to the real process. */
export interface RunContext {
  stdout?: Writer;
  stderr?: Writer;
  env?: Record<string, string | undefined>;
  cwd?: string;
  isTTY?: boolean;
  /**
   * Whether **stderr** (not stdout) is a TTY. Gates ANSI color on the stderr diagnostic path
   * (`reportError`, cli-contract §6) independent of `isTTY` (stdout's own TTY state, which alone
   * drives `mode`/stdout's pretty color), AND (LORE-260 review round 2, BLOCKING-1) is the OTHER
   * half of `lore init`'s wizard gate alongside `stdinIsTTY`: every wizard question is written to
   * stderr, so a redirected stderr must veto the wizard even with a still-TTY stdin — gating on
   * `stdinIsTTY` alone left the wizard blocked on a prompt nobody could see (confirmed live under a
   * pty: `lore init >/dev/null 2>&1` hung forever). Defaults the same way `isTTY` does: an injected
   * `stderr` sink with no explicit hint here is treated as non-TTY; only the real-process path (no
   * injected sink) reads the actual `process.stderr.isTTY`, coerced to a strict boolean via
   * {@link coerceRealTTY} (LORE-250; a raw, uncoerced read is `undefined` — not
   * `false` — on a non-TTY stream and re-leaks color downstream, see that
   * function's doc).
   */
  stderrIsTTY?: boolean;
  /**
   * Whether **stdin** is a TTY — one half of `lore init`'s wizard gate (LORE-260, cli-contract's
   * non-interactive mandate; see {@link stderrIsTTY} for the other half). Independent of `isTTY`
   * (stdout's own TTY state) and `stderrIsTTY`: a real terminal session normally has all three true,
   * but a script piping input while capturing output can have any combination. Defaults the same way
   * `isTTY`/`stderrIsTTY` do: an injected `stdout` sink with no explicit hint here is treated as
   * non-TTY (so a test harness never accidentally enables a blocking prompt); only the real-process
   * path (no injected sink) reads the actual `process.stdin.isTTY`, coerced to a strict boolean via
   * {@link coerceRealTTY}.
   */
  stdinIsTTY?: boolean;
  /** The fetch `check --external` uses for liveness; defaults to the global `fetch`. Injected so a caller (or a test) controls or stubs the network. */
  fetch?: FetchLike;
  /** DNS resolution `check --external`'s SSRF guard uses (LORE-71); defaults to real `node:dns`. Injected so a caller (or a test) controls or stubs DNS. */
  resolveHost?: ResolveHost;
  /** HEAD committer-date resolver used by date-sensitive checks; injected so tests do not depend on ambient Git history. */
  headCommitDate?: () => string | null;
  /** The Backlog adapter `link`/`unlink` use; defaults to the real `backlog` binary on PATH. Injected so a caller (or a test) touches no subprocess. */
  adapter?: BacklogAdapter;
  /**
   * Internal graph/query/context backend seam. The real Commander dispatch uses
   * verified indexed retrieval with reference fallback; tests may inject either
   * conformance implementation without adding a public parser flag.
   */
  retrieval?: RetrievalGraphLoader;
  /** `lore init`'s interactive-wizard I/O seam (LORE-260); defaults to a real `readline` session over stdin/stderr. Injected so a caller (or a test) drives the wizard without a real terminal. */
  prompter?: InitPrompter;
  /** Injectable executable discovery for `lore init`; keeps router tests independent of the host PATH. */
  agentAvailability?: () => AgentAvailability;
  /**
   * Tracker CLI/repository detection for `lore init` (ADR-0024): which tracker binaries are on this
   * machine's PATH and which markers this repository carries. Injected so a router test never reads
   * the host — the LORE-260 wizard test used to be decided by whichever tracker binaries happened to
   * be installed wherever it ran, and the readiness stops now read this seam on every wizard run.
   *
   * There is deliberately NO installer seam alongside it: `lore init` installs nothing (DEC-57), so
   * forwarding one would hand tests a way to make the router mutate the machine it runs on.
   */
  trackerEnvironment?: () => TrackerEnvironment;
  /** How `lore init` and `lore agents --check` read the opum-lore marketplace plugin (LCLI-592); defaults to each runtime's own `plugin list --json`, or nothing under `OPUM_CONTEXT_AGENT_PLUGINS=off`. */
  agentPlugins?: AgentPluginPort;
}

/**
 * Coerce a real (uninjected) stream's `.isTTY` reading to a strict boolean.
 *
 * Node/Bun leave `process.stdout.isTTY` / `process.stderr.isTTY` **unset** —
 * `undefined`, not `false` — on a non-TTY stream (a pipe, or a `>`/`2>`
 * redirect); @types/node's `boolean | undefined` typing on the property does
 * not make this visible at the type level. `resolveOutput`'s `stderrIsTTY`
 * input (output.ts) and `errorRenderOpts`'s `stderrIsTTY` parameter both
 * default an *absent* value to `true` — a deliberate no-op for callers that
 * never pass the field at all, so every pre-LORE-250 call site keeps its exact
 * prior behavior. That default cannot distinguish "the caller didn't pass
 * this" from "the real stream's `.isTTY` happened to read as `undefined`
 * because it isn't a terminal" — so handing either of those functions an
 * uncoerced `.isTTY` read is indistinguishable from omitting the field
 * entirely, and silently falls back to "assume TTY", reopening the exact
 * color leak this coercion exists to close.
 *
 * Confirmed live at HEAD under a real pty before this fix (LORE-250, round
 * 3 review): `script -q /dev/null zsh -c 'bun src/cli.ts <cmd> 2>err.log'`
 * painted ANSI into `err.log` even though stderr was plainly redirected,
 * because the uncoerced real-process read reached `resolveOutput`/
 * `errorRenderOpts` as `undefined` and both `?? true` defaults swallowed it.
 *
 * `=== true` has no such ambiguity: every non-`true` reading (`undefined` or
 * `false`) coerces to `false`, so the value `run()` computes from a real
 * stream is always a genuine boolean, never `undefined` — the `?? true`
 * defaults downstream are only ever reached by a caller that omitted the
 * field outright.
 */
export function coerceRealTTY(isTTY: boolean | undefined): boolean {
  return isTTY === true;
}

/**
 * Parse `argv`, dispatch the subcommand, and return the process exit code. Pure with
 * respect to its injected {@link RunContext} (streams, env, cwd, TTY) so the whole
 * router is testable without touching the real process.
 *
 * The output mode is resolved first, then **every** path runs under one try/catch:
 * unknown global flags are rejected before any short-circuit (so a typo'd flag never
 * slips through `--version`/`--help`/no-command to a silent exit 0), and `--version`/
 * `--help` render through the same {@link emit} seam as a command — a
 * `{schemaVersion, kind, data}` envelope under `--json`, plain text otherwise — so a
 * machine consumer that always pipes `--json` can decode their output too. `--help`/`-h`
 * given *with* a command (e.g. `lore query --help`) renders that command's own detailed
 * help via {@link runHelp} rather than the top-level catalog — only a bare `--help`/no
 * command falls through to {@link renderTopLevelHelp} (LORE-107).
 */
export function run(argv: readonly string[], context: RunContext = {}): number | Promise<number> {
  const stdout = context.stdout ?? process.stdout;
  const stderr = context.stderr ?? process.stderr;
  // OCTX-835 / DEC-317 (a4) condition 1: the `@opum-ai/lore` alias launcher's marker is
  // consumed here, before ANYTHING else reads argv — Commander included, or the token
  // would reach it as an unknown global option. It is read from argv and nowhere else:
  // no environment variable, config or tracker value can switch the legacy verbs on.
  // See `core/legacy-alias.ts` for what it does and does not guarantee.
  const { legacy, argv: invocationArgv } = consumeLegacyMarker(argv.slice(2));
  // The started name is set on EVERY run, before any short-circuit, so a legacy run
  // followed by a modern one in the same process cannot leak `lore` into the second.
  setStartedName(legacy);
  let parsed: ParsedArgs | undefined;
  const program = createProgram((invocation) => {
    parsed = invocation;
  }, legacy);
  let parseError: unknown;
  try {
    program.parse(invocationArgv, { from: "user" });
  } catch (error) {
    parseError = error;
  }
  const globals = program.opts<GlobalOptions>();
  // Stderr's own TTY state, independent of stdout's — same injected-sink-defaults-
  // non-TTY / real-process-defaults-real-TTY shape as `isTTY` below, but read from
  // `stderr` so a redirected `2>` is never mistaken for a terminal just because
  // stdout is one (LORE-250, cli-contract §6). Computed *before* `resolveOutput`
  // so it can be folded into `output.color` at the source (see `resolveOutput`'s
  // `stderrIsTTY` input) — the single point every downstream consumer already
  // reads, including the `WarningCollector.flush({ color: options.output.color,
  // ... })` call sites in `commands/*.ts`, which never receive `stderrIsTTY`
  // directly and would otherwise leak stdout's color onto a redirected stderr.
  //
  // The real-process branch reads `process.stderr.isTTY` through
  // `coerceRealTTY`, NOT bare — Node/Bun leave that property `undefined` (not
  // `false`) on a non-TTY stream, and an uncoerced `undefined` here is
  // indistinguishable from "the field was never passed", which silently
  // re-triggers `resolveOutput`'s/`errorRenderOpts`'s `?? true` back-compat
  // defaults and reopens the leak this line exists to close (LORE-250, round
  // 3 — see {@link coerceRealTTY}'s doc for the confirmed real-pty repro).
  const stderrIsTTY = context.stderrIsTTY ?? (context.stderr ? false : coerceRealTTY(process.stderr.isTTY));
  // Same injected-sink-defaults-non-TTY / real-process-defaults-real-TTY shape as `stderrIsTTY`
  // above, keyed off `stdout` (not a `stdin` field — there is no injected stdin stream in
  // `RunContext`, only this resolved boolean) since a test harness that injects capturing streams
  // is never a real terminal session on any of the three streams.
  const stdinIsTTY = context.stdinIsTTY ?? (context.stdout ? false : coerceRealTTY(process.stdin.isTTY));
  const output = resolveOutput({
    json: globals.json,
    plain: globals.plain,
    // A caller that injects its own stdout sink but no TTY hint is not at a terminal,
    // so its mode resolves to plain (no stray ANSI in a captured buffer); only the
    // real-process path (no injected sink) reads the actual `process.stdout.isTTY`.
    isTTY: context.isTTY ?? (context.stdout ? false : process.stdout.isTTY),
    env: context.env ?? process.env,
    stderrIsTTY,
  });
  // The both-folders read warning, resolved once the command is known and written after its
  // output — or, in text mode, after its error (OCTX-992). Declared here so the outer catch can
  // see it even when its own computation was what threw.
  let notice: string | null = null;
  const commandRoot = context.cwd || process.cwd();
  const jiraNoticeForRun = (): string | null => (parsed === undefined ? null : jiraNoticeFor(commandRoot, parsed));
  try {
    if (parseError !== undefined) {
      const unknownCommand = commanderUnknownCommand(parseError);
      // Lore's global meta flags intentionally short-circuit an otherwise unknown
      // positional command, matching the pre-Commander contract. Known commands still
      // parse all their flags first, so `lore init --bogus --version` remains an error.
      if (unknownCommand !== undefined && (globals.version || globals.help)) {
        parsed = { command: unknownCommand, commandArgs: [] };
      } else {
        throw commanderUsageError(parseError, parsed?.command);
      }
    }
    if (globals.version || parsed === undefined) {
      if (globals.version) {
        // DEC-317 (a10), P7 design point 1: under the alias marker the line names the
        // module the alias runs, and the JSON envelope carries the same fact in
        // `data.module`. The module's own `opum-context --version` is unchanged: it
        // prints the bare version, because naming its own package there would be a
        // self-name, which is P10's decision, not this one's.
        const data: Record<string, string> = legacy
          ? { version: VERSION, module: MODULE_PACKAGE_NAME }
          : { version: VERSION };
        const text = legacy ? `${VERSION} (${MODULE_PACKAGE_NAME})` : VERSION;
        return emitMeta("version", data, text, output, stdout);
      }
      const helpText = renderTopLevelHelp(buildManifest(legacy), context.cwd || process.cwd());
      return emitMeta("help", { usage: helpText }, helpText, output, stdout);
    }
    if (globals.help) {
      // A command was given alongside `--help`/`-h` (in any position): render that
      // command's own detailed help — the same as `lore help <command>` — instead of
      // the generic top-level catalog, so `lore <cmd> --help` describes the command the
      // user actually typed (LORE-107). Still reject a stray unrecognized flag first (same
      // invariant as the `--version`/no-command paths above): a typo'd flag must never be
      // swallowed just because `--help` also appears on the line.
      return runHelp({ root: context.cwd || process.cwd(), output, args: [parsed.command], stdout, legacy });
    }
    // `stderrIsTTY` is threaded into `dispatch`'s context the same way `stdinIsTTY` already is
    // (LORE-260 review round 2, BLOCKING-1): it was resolved above but never actually reached
    // `runInit`'s `InitOptions`, so the wizard's stdin-only gate could fire with a redirected
    // stderr — a caller sees no prompt yet the process blocks waiting for an answer.
    // OCTX-832 / DEC-317 Q3 and (a9): a read with both directories present takes the new directory
    // and prints one stderr line, AFTER anything the command wrote there, never to stdout. OCTX-992
    // makes that line name what the answer is not showing: the files that exist only in `.lore/`.
    // The WRITE refusal no longer lives here (OCTX-833): it runs inside each write handler, after
    // that handler validates its own arguments, so a malformed invocation is a `usage` error
    // (exit 2) even on a repository the guard refuses — see assertWorkspaceWritable
    // (adapters/data-directory.ts).
    //
    // The classification is taken BEFORE dispatch — as it always was — so a command that creates a
    // data directory (`init`) cannot change the answer for its own run. It uses the synchronous
    // probe and a names-only walk, so a synchronous command still returns a number and a read on a
    // both-present repository stays fast even when `.lore/` holds thousands of files: wrapping every
    // dispatch in an async block made `run()` a Promise for every command, which is not this
    // router's contract. `help` and `instructions` are not classified at all: the probe throws on an
    // unreadable data folder, and they must never fail because of one (OCTX-958).
    const leftover =
      LEGACY_WRITE_GUARD_ACTIVE && !readsNoRepository(parsed.command)
        ? (() => {
            const kind = resolveDataDirectorySync(commandRoot);
            return kind === "both" ? surveyLeftoverFolders(commandRoot, false) : null;
          })()
        : null;
    const foldersShown = leftover !== null && bothPresentReadApplies(parsed.command, parsed.commandArgs);
    notice = foldersShown ? leftoverReadWarning(leftover) : null;
    // The `--json` read carries the same names as an envelope key, added once in emit (OCTX-992).
    const dispatchOutput = foldersShown ? { ...output, bothFolders: leftoverReadKey(leftover) } : output;
    // OCTX-994: one run reads `config.toml` once and owes at most one warning about it.
    openSettingsRun();
    noteReadingRun(commandRoot, parsed.command, parsed.commandArgs);
    const result = dispatch(parsed, { ...context, stdout, stderr, stdinIsTTY, stderrIsTTY }, dispatchOutput, legacy);
    const withNotice = (code: number): number => {
      const jiraNotice = jiraNoticeForRun();
      writeSettingsWarning(stderr, output.mode === "json", false);
      if (notice !== null) stderr.write(`${notice}\n`);
      if (jiraNotice !== null) stderr.write(`${jiraNotice}\n`);
      return code;
    };
    // OCTX-992: after a FAILED read, text mode prints the warning too, after the error; under
    // `--json` stderr stays one error object.
    const withFailureNotice = (err: unknown): number => {
      const jiraNotice = output.mode === "json" ? null : jiraNoticeForRun();
      const code = reportError(err, { ...errorRenderOpts(output, stderrIsTTY), stderr });
      writeSettingsWarning(stderr, output.mode === "json", true, err);
      // OCTX-991: `migrate`'s refusal compared the contents. After its "can be removed", the
      // names-only line ("remove nothing because of this") would contradict it.
      const removable = err instanceof LoreError && err.saidRemovable;
      if (notice !== null && !removable && output.mode !== "json") stderr.write(`${notice}\n`);
      if (jiraNotice !== null) stderr.write(`${jiraNotice}\n`);
      return code;
    };
    // Async command paths (external checks, Backlog mutations, and indexed
    // graph/query/context retrieval) return a Promise. A rejection from one
    // must funnel through the **same** error seam as a synchronous throw
    // (formatted diagnostic + the right exit code), not escape to the
    // entrypoint's bare backstop. The sync `catch` below cannot see an async
    // rejection, so attach the seam to the promise here.
    if (result instanceof Promise) {
      return result.then(withNotice, withFailureNotice);
    }
    return withNotice(result);
  } catch (err) {
    // The failure path cannot use `withFailureNotice` here: a throw from the notice computation
    // itself would find the closure not yet defined. Same behavior, spelled out.
    const jiraNotice = output.mode === "json" ? null : jiraNoticeForRun();
    const code = reportError(err, { ...errorRenderOpts(output, stderrIsTTY), stderr });
    writeSettingsWarning(stderr, output.mode === "json", true, err);
    if (notice !== null && output.mode !== "json") stderr.write(`${notice}\n`);
    if (jiraNotice !== null) stderr.write(`${jiraNotice}\n`);
    return code;
  }
}

/**
 * The end-of-Jira notice for a run that uses the Jira backend: `backend = "jira"` in this
 * repository's configuration, or an explicit `init --tracker jira`. Resolved synchronously at the
 * notice seam, before the settings-run cache closes, so it reuses any configuration read the
 * command already made; an unreadable or invalid configuration is swallowed (the command reports
 * its own error) and never becomes a new failure. `help` and `instructions` never print it.
 */
function jiraNoticeFor(root: string, parsed: ParsedArgs): string | null {
  if (parsed.command === "help" || parsed.command === "instructions") return null;
  if (parsed.command === "init" && initSelectsJira(parsed.commandArgs)) return JIRA_SUPPORT_END_SENTENCE;
  try {
    return loadConfig({ root }).tracker.backend === "jira" ? JIRA_SUPPORT_END_SENTENCE : null;
  } catch {
    return null;
  }
}

/** Whether normalized `init` command-local tokens explicitly select `--tracker jira`. */
function initSelectsJira(args: readonly string[]): boolean {
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--") break;
    if (arg === "--tracker=jira") return true;
    if (arg === "--tracker" && args[index + 1] === "jira") return true;
  }
  return false;
}

/** OCTX-994: the settings warning of a run that only reads. It never fails the run. */
function noteReadingRun(root: string, command: string, args: readonly string[]): void {
  if (readsNoRepository(command) || isWriteCommand(command, args)) return;
  const dryRun = COMMAND_CLASSES[command]?.dryRunReads === true && args.includes("--dry-run") && command !== "migrate";
  try {
    noteForRead(root, resolveDataDirectorySync(root), command, dryRun);
  } catch {
    // An unreadable data folder is the command's own error to report.
  }
}

/** OCTX-994: after a wait for the lock, the settings and their warning are taken again. */
function rereadSettings(root: string, command: string, args: readonly string[]): void {
  restartSettingsRun();
  noteReadingRun(root, command, args);
}

/**
 * OCTX-994: end the settings run and write its warning. After a failure `--json` stderr stays one
 * error object, and an error that already names the file needs no second line about it.
 */
function writeSettingsWarning(stderr: Writer, json: boolean, failed: boolean, error?: unknown): void {
  const owed = closeSettingsRun();
  if (owed === null) return;
  const named = error instanceof LoreError && (error.input as { path?: unknown } | undefined)?.path === owed.file;
  if (!failed || (!json && !named)) stderr.write(`${owed.line}\n`);
}

/** One command-local option occurrence, retained in input order for repeatable/duplicate parity. */
interface OptionOccurrence {
  readonly name: string;
  readonly value?: string;
}

/**
 * Build a fresh Commander graph for one invocation.
 *
 * The capability manifest is the declaration source for command names and flags,
 * and also drives Lore's generated help. Each command accepts a variadic positional
 * collection here so global `--help`/`--version` can short-circuit incomplete command
 * lines exactly as before; command-specific arity/value rules remain in the thin
 * handlers. Built-in help/version are disabled, output is swallowed, and
 * `exitOverride` turns every parser exit into a caught {@link CommanderError}.
 */
function createProgram(onInvocation: (parsed: ParsedArgs) => void, legacy = false): Command {
  const manifest = buildManifest(legacy);
  const program = new Command()
    .name("lore")
    .helpOption(false)
    .helpCommand(false)
    .showSuggestionAfterError(false)
    .exitOverride()
    .configureOutput({ writeOut: () => {}, writeErr: () => {} })
    // A variadic root positional lets Lore retain its exact unknown-command
    // classification (including a bare "-" and a token after a root "--").
    // Known declarative subcommands still win Commander's normal dispatch.
    .argument("[args...]")
    .action((args: string[]) => {
      const command = args[0];
      if (command !== undefined) {
        onInvocation({ command, commandArgs: args.slice(1) });
      }
    });

  for (const flag of manifest.globalFlags) {
    program.addOption(commanderOption(flag));
  }

  for (const definition of manifest.commands) {
    const occurrences: OptionOccurrence[] = [];
    const positionalSyntax = commanderPositionalSyntax(definition.args);
    const command = program
      .command(definition.name)
      .description(definition.summary)
      .helpOption(false)
      .exitOverride((error) => {
        (error as typeof error & { loreCommand?: string }).loreCommand = definition.name;
        throw error;
      })
      // Keep arity validation in the thin handlers so established Lore wording,
      // hints, and error metadata stay compatible. Commander still receives the
      // manifest-derived positional shape and performs token/end-of-options parsing.
      .allowExcessArguments(true)
      .arguments(positionalSyntax);
    for (const flag of definition.flags) {
      command.addOption(commanderOption(flag));
      command.on(`option:${flag.name}`, (value?: unknown) => {
        // Only a STRING is a value (LCLI-652). Commander passes `undefined` for a boolean switch
        // and `null` for an optional-value flag given bare — and `null` here used to be
        // re-serialized by normalizeCommandArgs as the literal `--across-refs=null`, turning a
        // bare `--across-refs` into an explicit ref named "null". A truthiness or `!== undefined`
        // test cannot tell those apart; the type can.
        occurrences.push(typeof value === "string" ? { name: flag.name, value } : { name: flag.name });
      });
    }
    command.action(function () {
      onInvocation({
        command: definition.name,
        commandArgs: normalizeCommandArgs(this.args, occurrences),
      });
    });
  }
  return program;
}

/**
 * Convert the manifest's human-facing positional signature to a permissive
 * Commander declaration. Required operands are intentionally made optional:
 * command handlers retain their established arity diagnostics, while Commander
 * owns positional tokenization and the literal `--` boundary.
 */
function commanderPositionalSyntax(signature: string): string {
  const operands = [...signature.matchAll(/([A-Za-z][A-Za-z0-9-]*)(…)?/g)].map((match) => ({
    name: match[1] as string,
    variadic: match[2] !== undefined,
  }));
  if (operands.length === 0) {
    // Commands with no documented operands still accept a compatibility catch-all
    // so their handlers can preserve the exact "takes no arguments" diagnostic.
    return "[args...]";
  }
  return operands.map(({ name, variadic }) => `[${name}${variadic ? "..." : ""}]`).join(" ");
}

/**
 * Reconstitute a stable command-local vector for the existing thin handlers.
 * Options are emitted in their original occurrence order using inline values, then
 * positionals. A literal `--` is inserted when a positional starts with `-`, so no
 * downstream command can accidentally reclassify a Commander positional as a flag.
 */
function normalizeCommandArgs(positionals: readonly string[], occurrences: readonly OptionOccurrence[]): string[] {
  const options = occurrences.map((occurrence) =>
    occurrence.value === undefined ? `--${occurrence.name}` : `--${occurrence.name}=${occurrence.value}`,
  );
  if (positionals.some((arg) => arg.startsWith("-") && arg !== "-")) {
    return [...options, "--", ...positionals];
  }
  return [...positionals, ...options];
}

/**
 * Render a meta result (version / help) through the same {@link emit} seam a command
 * uses: a `{schemaVersion, kind, data}` envelope under `--json`, the plain `text`
 * otherwise. This is what keeps `lore --version --json` machine-parseable instead of a
 * bare line a `--json` consumer cannot decode.
 */
function emitMeta(
  kind: string,
  data: Record<string, string>,
  text: string,
  output: OutputContext,
  stdout: Writer,
): number {
  const renderable: Renderable<Record<string, string>> = { kind, data, pretty: () => text, plain: () => text };
  emit(renderable, output, stdout);
  return EXIT_OK;
}

/**
 * Route a parsed invocation to its command handler, throwing a `usage` error on bad input. Returns
 * a `number` for the synchronous commands and a `Promise<number>` for the async
 * ones — external checks, Backlog-backed mutations, and indexed
 * graph/query/context retrieval.
 */
type CommandHandler = (
  args: readonly string[],
  context: RunContext,
  output: OutputContext,
  legacy: boolean,
) => number | Promise<number>;

/** Handler registry; Commander/manifest own routing declarations, this table only injects Lore seams. */
const COMMAND_HANDLERS: Readonly<Record<string, CommandHandler>> = {
  backlog: (args, context, output) =>
    runBacklog({ root: context.cwd || process.cwd(), output, args, stdout: context.stdout, stderr: context.stderr }),
  init: (args, context, output) => {
    const root = context.cwd || process.cwd();
    return runInit({
      root,
      output,
      args,
      stdout: context.stdout,
      stderr: context.stderr,
      stdinIsTTY: context.stdinIsTTY,
      stderrIsTTY: context.stderrIsTTY,
      jsonRequested: output.mode === "json",
      adapter: context.adapter,
      prompter: context.prompter,
      agentAvailability: context.agentAvailability,
      agentPlugins: context.agentPlugins,
      trackerEnvironment: context.trackerEnvironment,
    });
  },
  migrate: (args, context, output) =>
    runMigrate({
      root: context.cwd || process.cwd(),
      output,
      args,
      stdout: context.stdout,
    }),
  new: (args, context, output) =>
    runNew({
      root: context.cwd || process.cwd(),
      output,
      args,
      stdout: context.stdout,
      stderr: context.stderr,
    }),
  validate: (args, context, output) =>
    runValidate({
      root: context.cwd || process.cwd(),
      output,
      args,
      stdout: context.stdout,
      stderr: context.stderr,
    }),
  check: (args, context, output) =>
    runLockedCommand({
      root: context.cwd || process.cwd(),
      command: "check",
      args,
      output,
      stdout: context.stdout,
      stderr: context.stderr,
      afterWait: () => rereadSettings(context.cwd || process.cwd(), "check", args),
      // Every injected seam makes the output a function of the harness rather than of the on-disk
      // tree, which is the premise result reuse rests on; `--external` is non-deterministic by
      // definition. Either way the run still takes the lock (it just never reuses a result).
      reusable:
        !args.includes("--external") &&
        context.adapter === undefined &&
        context.fetch === undefined &&
        context.resolveHost === undefined &&
        context.headCommitDate === undefined,
      run: (stdout, stderr) =>
        runCheck({
          root: context.cwd || process.cwd(),
          output,
          args,
          stdout,
          stderr,
          fetch: context.fetch,
          resolveHost: context.resolveHost,
          adapter: context.adapter,
          headCommitDate: context.headCommitDate,
        }),
    }),
  replace: (args, context, output) =>
    runReplace({
      root: context.cwd || process.cwd(),
      output,
      args,
      stdout: context.stdout,
      stderr: context.stderr,
    }),
  rename: (args, context, output) =>
    runRename({
      root: context.cwd || process.cwd(),
      output,
      args,
      stdout: context.stdout,
      stderr: context.stderr,
      adapter: context.adapter,
    }),
  supersede: (args, context, output) =>
    runSupersede({
      root: context.cwd || process.cwd(),
      output,
      args,
      stdout: context.stdout,
      stderr: context.stderr,
    }),
  link: (args, context, output) =>
    runLink({
      root: context.cwd || process.cwd(),
      output,
      args,
      stdout: context.stdout,
      stderr: context.stderr,
      adapter: context.adapter,
    }),
  unlink: (args, context, output) =>
    runUnlink({
      root: context.cwd || process.cwd(),
      output,
      args,
      stdout: context.stdout,
      stderr: context.stderr,
      adapter: context.adapter,
    }),
  sync: (args, context, output) => {
    const root = context.cwd || process.cwd();
    return runLockedCommand<SyncWritePlan>({
      root,
      command: "sync",
      args,
      output,
      stdout: context.stdout,
      stderr: context.stderr,
      afterWait: () => rereadSettings(root, "sync", args),
      // As for `check`: an injected adapter makes the result a harness artifact, not a function of
      // the tree. `sync` keeps its lock either way; writes still run on every non-reused call.
      reusable: context.adapter === undefined,
      // A waiter reuses the holder's COMPUTATION (the batched task read and rendered blocks) but
      // applies it to its OWN checkout — never replaying "updated N files" over a tree nothing
      // wrote (LCLI-792 round 2, DEC-282 (a7) item 2).
      applyPlan: (plan) => applySyncWritePlan(root, plan),
      run: (stdout, stderr, recordPlan) =>
        runSync({
          root,
          output,
          args,
          stdout,
          stderr,
          adapter: context.adapter,
          planSink: recordPlan,
        }),
    });
  },
  rollup: (args, context, output) =>
    runTasks({
      root: context.cwd || process.cwd(),
      output,
      args,
      stdout: context.stdout,
      stderr: context.stderr,
      adapter: context.adapter,
    }),
  orphans: (args, context, output) =>
    runOrphans({
      root: context.cwd || process.cwd(),
      output,
      args,
      stdout: context.stdout,
      stderr: context.stderr,
      adapter: context.adapter,
    }),
  schema: (args, context, output) =>
    runSchema({
      root: context.cwd || process.cwd(),
      output,
      args,
      stdout: context.stdout,
      stderr: context.stderr,
    }),
  types: (args, context, output) =>
    runTypes({ root: context.cwd || process.cwd(), output, args, stdout: context.stdout }),
  scaffold: (args, context, output) =>
    runScaffold({
      root: context.cwd || process.cwd(),
      output,
      args,
      stdout: context.stdout,
    }),
  graph: (args, context, output) =>
    runGraph({
      root: context.cwd || process.cwd(),
      output,
      args,
      stdout: context.stdout,
      stderr: context.stderr,
      adapter: context.adapter,
      retrieval: context.retrieval ?? loadRetrievalGraph,
    }),
  path: (args, context, output) =>
    runPath({
      root: context.cwd || process.cwd(),
      output,
      args,
      stdout: context.stdout,
      stderr: context.stderr,
      adapter: context.adapter,
      retrieval: context.retrieval ?? loadRetrievalGraph,
    }),
  impact: (args, context, output) =>
    runImpact({
      root: context.cwd || process.cwd(),
      output,
      args,
      stdout: context.stdout,
      stderr: context.stderr,
      adapter: context.adapter,
      retrieval: context.retrieval ?? loadRetrievalGraph,
    }),
  cache: (args, context, output) =>
    runCache({ root: context.cwd || process.cwd(), output, args, stdout: context.stdout }),
  snapshot: (args, context, output) =>
    runSnapshot({
      root: context.cwd || process.cwd(),
      output,
      args,
      stdout: context.stdout,
      stderr: context.stderr,
      adapter: context.adapter,
    }),
  changed: (args, context, output) =>
    runChanged({
      root: context.cwd || process.cwd(),
      output,
      args,
      stdout: context.stdout,
      stderr: context.stderr,
      adapter: context.adapter,
    }),
  provenance: (args, context, output) =>
    runProvenance({
      root: context.cwd || process.cwd(),
      output,
      args,
      stdout: context.stdout,
      stderr: context.stderr,
      adapter: context.adapter,
    }),
  explorer: (args, context, output) =>
    runExplorer({
      root: context.cwd || process.cwd(),
      output,
      args,
      stdout: context.stdout,
      stderr: context.stderr,
      adapter: context.adapter,
    }),
  export: (args, context, output) =>
    runExport({
      root: context.cwd || process.cwd(),
      output,
      args,
      stdout: context.stdout,
      stderr: context.stderr,
      adapter: context.adapter,
    }),
  query: (args, context, output) =>
    runQuery({
      root: context.cwd || process.cwd(),
      output,
      args,
      stdout: context.stdout,
      stderr: context.stderr,
      adapter: context.adapter,
      retrieval: context.retrieval ?? loadRetrievalGraph,
    }),
  pack: (args, context, output) =>
    runContext({
      root: context.cwd || process.cwd(),
      output,
      args,
      stdout: context.stdout,
      stderr: context.stderr,
      adapter: context.adapter,
      retrieval: context.retrieval ?? loadRetrievalGraph,
    }),
  read: (args, context, output) =>
    runRead({
      root: context.cwd || process.cwd(),
      output,
      args,
      stdout: context.stdout,
      stderr: context.stderr,
    }),
  agent: (args, context, output) =>
    runAgent({
      root: context.cwd || process.cwd(),
      output,
      args,
      stdout: context.stdout,
      stderr: context.stderr,
      adapter: context.adapter,
      // Agent profiles need several complete concept bodies. The indexed graph
      // intentionally materializes metadata and edges without every body, so
      // using it here produced empty evidence packs for an indexed repository.
      retrieval: context.retrieval ?? loadReferenceRetrievalGraph,
    }),
  instructions: (args, context, output) =>
    runInstructions({ root: context.cwd || process.cwd(), output, args, stdout: context.stdout }),
  agents: (args, context, output) =>
    runAgents({
      root: context.cwd || process.cwd(),
      output,
      args,
      stdout: context.stdout,
      stderr: context.stderr,
      agentPlugins: context.agentPlugins,
    }),
  help: (args, context, output, legacy) =>
    runHelp({ root: context.cwd || process.cwd(), output, args, stdout: context.stdout, legacy }),
};

/** Command-handler registry names in declarative dispatch order (test/bridge lockstep seam). */
export function commandHandlerNames(): readonly string[] {
  return Object.keys(COMMAND_HANDLERS);
}

/**
 * Alias-only handlers (OCTX-835, DEC-317 (a6) Q1): `lore context` and `lore tasks`
 * as they were spelled before OCTX-827 renamed them to `pack` and `rollup`. They run
 * the module's own handlers unchanged — this table adds a spelling, not a second
 * implementation — and are reachable ONLY when the alias launcher's marker was the
 * first argv token. Nothing outside `run` may consult it: it is deliberately separate
 * from {@link COMMAND_HANDLERS} so the module's lockstep assertions stay about the
 * module's own surface.
 */
const LEGACY_ONLY_HANDLERS: Readonly<Record<string, CommandHandler>> = {
  context: (args, context, output) =>
    runContext({
      root: context.cwd || process.cwd(),
      output,
      args,
      stdout: context.stdout,
      stderr: context.stderr,
      adapter: context.adapter,
      retrieval: context.retrieval ?? loadRetrievalGraph,
    }),
  tasks: (args, context, output) =>
    runTasks({
      root: context.cwd || process.cwd(),
      output,
      args,
      stdout: context.stdout,
      stderr: context.stderr,
      adapter: context.adapter,
    }),
};

/** Alias-only handler names in dispatch order (the legacy half of the lockstep seam). */
export function legacyCommandHandlerNames(): readonly string[] {
  return Object.keys(LEGACY_ONLY_HANDLERS);
}

function dispatch(
  parsed: ParsedArgs,
  context: RunContext,
  output: OutputContext,
  legacy: boolean,
): number | Promise<number> {
  const root = context.cwd || process.cwd();
  // A legacy handler is looked up only under the marker. Without it a `context` or
  // `tasks` token is an unknown command, exactly as it is in the module's manifest.
  const handler = COMMAND_HANDLERS[parsed.command] ?? (legacy ? LEGACY_ONLY_HANDLERS[parsed.command] : undefined);
  if (handler === undefined) {
    throw new LoreError(
      "usage",
      `unknown command "${parsed.command}"`,
      inStartedName("run `opum-context --help` to list commands"),
      {
        command: parsed.command,
      },
    );
  }
  return handler(parsed.commandArgs, { ...context, cwd: root }, output, legacy);
}

// Only drive the real process when executed directly (not when imported by tests).
// `src/compiled.ts` calls the same main function unconditionally because Bun's
// Windows compiled runtime does not reliably preserve `import.meta.main` for an
// absolute build entrypoint. `run` returns a number for synchronous commands and a
// Promise for async ones; its own rejections normally flow through `reportError`,
// while this boundary retains `EXIT_UNCAUGHT` (1) as the last-ditch backstop.
//
// Setting `process.exitCode` rather than calling `process.exit()` is deliberate (LORE-70):
// `emit`/`reportError`'s writes to `process.stdout`/`process.stderr` are async for a piped
// destination, and `process.exit()` tears the process down without waiting for them to
// drain — a large `--json` payload silently truncates at the pipe's internal buffer size
// with a misleading exit code 0. Bun's compiled Windows runtime can also exit naturally
// before queued redirected output becomes visible to the parent, so the real-process path
// adds an explicit zero-byte write barrier before recording the final exit code.
function drainProcessOutput(): Promise<void> {
  const drain = (stream: NodeJS.WriteStream) =>
    new Promise<void>((resolve) => {
      stream.write("", () => resolve());
    });
  return Promise.all([drain(process.stdout), drain(process.stderr)]).then(() => undefined);
}

export async function main(): Promise<void> {
  const packageQualificationRetrieval: RetrievalGraphLoader | undefined =
    readModuleEnv("OPUM_CONTEXT_INTERNAL_PACKAGE_QUALIFICATION") === "require-indexed"
      ? (options) => loadRetrievalGraph({ ...options, policy: "indexed" })
      : undefined;
  let code = EXIT_UNCAUGHT;
  try {
    code = await Promise.resolve(run(process.argv, { retrieval: packageQualificationRetrieval }));
  } catch {
    code = EXIT_UNCAUGHT;
  } finally {
    await drainProcessOutput();
    process.exitCode = code;
  }
}

if (import.meta.main) await main();
