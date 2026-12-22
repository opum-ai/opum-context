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
 * The Tasks command name for static printed text (OCTX-958): `quest` when this process was
 * started through the legacy alias, else `opum-tasks`. Where an adapter has already resolved the
 * found binary through `resolveTrackerBinary()`, that found command is used instead.
 */
export function tasksName(): "opum-tasks" | "quest" {
  return name === "lore" ? "quest" : "opum-tasks";
}

/**
 * The canonical command token in static text: not part of an identifier or path
 * (`/opum-context:context`, `mcp__opum-context__…`, `opum-context@opum`,
 * `opum-context.cjs`), and not `@opum-ai/context` or `.opum/context` (which do not
 * contain this token).
 */
const COMMAND_TOKEN = /(^|[^\w@./:_-])opum-context(?![\w@-])(?!\/)(?!\.\w)/g;

/**
 * Render command text in the started name: when the process was started as the
 * legacy alias, the command token `opum-context` becomes `lore`. It takes command
 * text, not whole documents: any bare `opum-context` token in the text, including
 * in prose such as `Run opum-context check`, is rendered. Pass only static command
 * text we wrote ourselves — never document content or generated files, which are
 * fixed text and do not depend on who generated them.
 *
 * Identifiers that merely contain the token are skipped: `@opum-ai/context`,
 * `/opum-context:context`, `mcp__opum-context__…`, `opum-context@opum` and
 * `.opum/context`, as well as paths such as `opum-context.cjs`.
 */
export function inStartedName(text: string): string {
  if (name === CANONICAL_COMMAND) return text;
  return text.replace(
    COMMAND_TOKEN,
    (whole: string, lead: string) => `${lead}${name}${whole.slice(lead.length + CANONICAL_COMMAND.length)}`,
  );
}
