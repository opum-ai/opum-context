/**
 * core/command-name.ts — the name under which this process was started (OCTX-958,
 * DEC-317 (a70)).
 *
 * Two packages ship the same CLI: `@opum-ai/context`, whose command is
 * `opum-context`, and the compatibility alias `@opum-ai/lore`, whose `lore` launcher
 * prepends the legacy marker. `run()` records which one this invocation was started
 * through right after it consumes that marker, so printed static text can be
 * rendered in the started name (rule b) while generated files stay fixed text (rule
 * d). The name lives in module state only for the duration of an invocation and
 * `run()` sets it on every call, so one invocation in a long-lived process cannot
 * leak its name into the next.
 *
 * The shipped CLI makes one `run()` call per process. The name is process-wide
 * module state, so two overlapping async `run()` calls in one process could mix
 * their names; callers must not rely on it for concurrent invocations.
 */

import { findProgram, programRefusal } from "../adapters/start-program";
import { VERSION } from "../meta";

/** The names this CLI can be started under. */
export type StartedName = "opum-context" | "lore";

const CANONICAL_COMMAND: StartedName = "opum-context";

let name: StartedName = CANONICAL_COMMAND;

/** Record the name this invocation was started under: `lore` behind the alias marker, else the new name. */
export function setStartedName(legacy: boolean): void {
  name = legacy ? "lore" : CANONICAL_COMMAND;
}

/** The name this process was started under; the new name when it is unknown. */
export function startedName(): StartedName {
  return name;
}

/**
 * The tracker binary names, tried in order, by PRESENCE on PATH (DEC-305 (a3)(iii); pair-lock ADR
 * clause 3). `opum-tasks` is the module Opum Tasks ships; `quest` is the alias that keeps this
 * working through the alias window (until at least 2027-04-01).
 *
 * Presence decides, once. A present-but-broken `opum-tasks` is never retried as `quest`: falling
 * back on an ERROR would let a broken newer binary silently select an older one, and the pair lock
 * would then compare the wrong member and bless it.
 */
export const TRACKER_BINARY_NAMES = ["opum-tasks", "quest"] as const;

/**
 * The first of {@link TRACKER_BINARY_NAMES} present on PATH, or `undefined` when none is. A broken
 * PATH reads as "not installed" rather than throwing, the same way `detectTrackerEnvironment` does.
 * The default probe is {@link findProgram}, which reads PATH without starting any process.
 */
export function resolveTrackerBinary(
  which: (name: string) => string | null = (name) => findProgram(name),
  names: readonly string[] = TRACKER_BINARY_NAMES,
): string | undefined {
  for (const name of names) {
    try {
      if (which(name) !== null) return name;
      // A name that is there but may not start ends the search: the next name is no substitute.
      if (programRefusal(name) !== null) return undefined;
    } catch {
      // A PATH lookup that throws cannot tell us the binary exists; treat it as absent.
    }
  }
  return undefined;
}

/**
 * The Tasks command name for static printed text (OCTX-958): the binary that was FOUND (or just ran)
 * when the caller has it; otherwise the existing PATH lookup ({@link resolveTrackerBinary}); and only
 * when none is found the name paired with the started name — `opum-context` gives `opum-tasks`,
 * `lore` gives `quest`. Pass `null` when the caller has already looked and found none, so the lookup
 * is not repeated. Discovery is a PATH lookup, never a process start.
 */
export function tasksName(foundBinary?: string | null): string {
  if (foundBinary === null) {
    return name === "lore" ? "quest" : "opum-tasks";
  }
  const found = foundBinary ?? resolveTrackerBinary();
  if (found !== undefined) return found;
  return name === "lore" ? "quest" : "opum-tasks";
}

/** The npm package that ships the Tasks command `command`. */
export function tasksPackage(command: string): string {
  return command === "quest" ? "@opum-ai/quest" : "@opum-ai/tasks";
}

/**
 * PRINTED advice to run `<tasks> <args>` (OCTX-960). With no tracker program on PATH it names the
 * install command first; with one, it is only the `run` clause. `foundBinary` is as in
 * {@link tasksName}: `null` when the caller has already looked and found none.
 */
export function tasksRunAdvice(args: string, foundBinary?: string | null): string {
  const found = foundBinary === undefined ? resolveTrackerBinary() : (foundBinary ?? undefined);
  const command = tasksName(found ?? null);
  const run = `run \`${command} ${args}\``;
  if (found !== undefined) return run;
  return `Opum Tasks is not installed: \`npm install -g ${tasksPackage(command)}@${VERSION}\`, then ${run}`;
}

/** Machine-readable `WarningCollector` kind for a degraded task read. */
export const TASK_READ_WARNING_KIND = "task-read";

/** The fixed advice ending Lore's own "task links could not be resolved" warning, as it is stored. */
export const TASKS_CONNECT_ADVICE = "run `opum-tasks init` to connect Opum Tasks";

/**
 * Name the Tasks command in use in a warning that is about to be PRINTED. Stored text and JSON keep
 * {@link TASKS_CONNECT_ADVICE}. Only that sentence at the end of the warning changes, so a tracker's
 * own reason, page text and task ids are left as they are.
 */
export function inTasksName(message: string): string {
  if (!message.endsWith(TASKS_CONNECT_ADVICE)) return message;
  return `${message.slice(0, -TASKS_CONNECT_ADVICE.length)}${tasksRunAdvice("init")} to connect Opum Tasks`;
}

/**
 * The command verbs a printed command spelling may name (OCTX-958). Shared with the
 * source scan in `test/octx958-hints.test.ts`, so the scanner and the print-time
 * rename recognize the same commands. Used to tell `lore <verb>` as a command from
 * `lore` as a product name in prose (e.g. "this lore", "the lore release").
 */
export const PRINTED_COMMAND_VERBS = [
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
] as const;

/**
 * The command token in static text: not part of an identifier or path
 * (`/opum-context:context`, `mcp__opum-context__…`, `opum-context@opum`,
 * `opum-context.cjs`), and not `@opum-ai/context` or `.opum/context` (which do not
 * contain this token). The fixed legacy spelling `lore <verb>` is the same command
 * with the older name, recognized only before a verb in
 * {@link PRINTED_COMMAND_VERBS} so `lore` as a product name is left alone.
 */
const COMMAND_TOKEN = new RegExp(
  `(^|[^\\w@./:_-])(?:opum-context(?![\\w@-])(?!\\/)(?!\\.\\w)|lore(?=\\s+(?:${PRINTED_COMMAND_VERBS.join("|")})\\b))`,
  "g",
);

/**
 * Render command text in the started name: the command token `opum-context`, or the
 * fixed stored spelling `lore <verb>`, becomes the name the process was started
 * under (`opum-context` or `lore`). It takes command text, not whole documents: any
 * bare `opum-context` token in the text, including in prose such as `Run
 * opum-context check`, is rendered, and a stored `lore <verb>` is rendered in the
 * started name too. Pass only static command text (or stored finding text) we wrote
 * ourselves — never document content or generated files, which are fixed text and
 * do not depend on who generated them.
 *
 * Identifiers that merely contain the token are skipped: `@opum-ai/context`,
 * `/opum-context:context`, `mcp__opum-context__…`, `opum-context@opum` and
 * `.opum/context`, as well as paths such as `opum-context.cjs`.
 */
export function inStartedName(text: string): string {
  return text.replace(COMMAND_TOKEN, (_whole: string, lead: string) => `${lead}${name}`);
}
