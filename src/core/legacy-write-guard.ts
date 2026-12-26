import { type DataDirectoryKind, legacyOnlyWriteMessage } from "./data-directory";
import { BOTH_FOLDERS_HEAD } from "./leftover-folder";

/**
 * OCTX-832 / DEC-317 Q3 and (a9): a repository that has only the legacy `.lore/` directory, or
 * both directories, refuses a WRITE; reads are not refused ((a6) Q4).
 *
 * Lore's manifest has no `mutates` flag (adding one would change `lore help --json`, an external
 * contract), so "write" is decided here, from one explicit table: every manifest command is
 * `read`, `write` or `exempt`, with a reason for each exemption. test/octx832-data-directory
 * fails when a manifest command is missing from the table or the table names a command the
 * manifest does not, so a new command cannot escape classification.
 */
export type CommandClass = "read" | "write" | "exempt";

export interface CommandClassification {
  readonly class: CommandClass;
  /** Why an exempt or an output-only entry is not a write; required for `exempt`. */
  readonly reason?: string;
  /** A `--dry-run` invocation changes nothing, so it reads. */
  readonly dryRunReads?: boolean;
}

export const COMMAND_CLASSES: Readonly<Record<string, CommandClassification>> = {
  // Bundle and data-directory writers.
  new: { class: "write" },
  replace: { class: "write", dryRunReads: true },
  rename: { class: "write", dryRunReads: true },
  supersede: { class: "write", dryRunReads: true },
  link: { class: "write" },
  unlink: { class: "write" },
  sync: { class: "write", dryRunReads: true },
  schema: { class: "write" },
  scaffold: { class: "write" },
  // `snapshot list` reads; retain and delete change the retained store (see isWriteCommand).
  snapshot: { class: "write" },
  // Exempt, each for a stated reason.
  init: { class: "exempt", reason: "creates the directory, and must stay reachable on a repository that has none" },
  agents: { class: "exempt", reason: "writes agent instruction files, not the data directory; `--check` is read-only" },
  backlog: {
    class: "exempt",
    reason: "the tracker migration lifecycle, which owns its own guards and has its own exit codes",
  },
  cache: { class: "exempt", reason: "removes derived, regenerable state; refusing it would strand a stale cache" },
  migrate: {
    class: "exempt",
    reason:
      "must run on a legacy-only repository, which is exactly the layout the guard refuses; it never calls the write guard",
  },
  // Readers. `explorer` and `agent --out` write a named output artifact, never the bundle or the
  // data directory, so they read.
  validate: { class: "read" },
  check: { class: "read" },
  rollup: { class: "read" },
  orphans: { class: "read" },
  types: { class: "read" },
  graph: { class: "read" },
  path: { class: "read" },
  impact: { class: "read" },
  changed: { class: "read" },
  provenance: { class: "read" },
  explorer: { class: "read", reason: "writes only the named --out artifact" },
  export: { class: "read" },
  query: { class: "read" },
  pack: { class: "read" },
  read: { class: "read" },
  agent: { class: "read", reason: "writes only the named --out artifact" },
  instructions: { class: "read" },
  help: { class: "read" },
};

/** Commands that need no repository, so they never read a data directory. */
const NO_REPOSITORY = new Set(["help", "instructions"]);

/** True when `command` reads no repository, so nothing about its data folder may make it fail. */
export function readsNoRepository(command: string): boolean {
  return NO_REPOSITORY.has(command);
}

/**
 * OCTX-833 switches the guard ON, in the PR that converted the writers (OCTX-832 shipped it
 * dormant). A write in a legacy-only or both-present repository now refuses with exit 6 `drift`
 * naming `<startedName> migrate`; the 1.0.0 candidate must not be cut with this `false`
 * (DEC-317 (a9)).
 *
 * A source constant and nothing else (DEC-317 (a9) condition 1): no environment variable,
 * configuration or tracker field sets it, and since OCTX-833 no caller can override it either.
 */
export const LEGACY_WRITE_GUARD_ACTIVE = true;

/** True when this invocation changes the repository's data (see {@link COMMAND_CLASSES}). */
export function isWriteCommand(command: string, args: readonly string[]): boolean {
  const entry = COMMAND_CLASSES[command];
  if (entry === undefined || entry.class !== "write") return false;
  if (entry.dryRunReads === true && args.includes("--dry-run")) return false;
  if (command === "snapshot") {
    const verb = args.find((argument) => !argument.startsWith("-"));
    return verb === "retain" || verb === "delete";
  }
  return true;
}

/**
 * The refusal when this invocation must not run, else null: a write on a legacy-only directory
 * (Q3) or with both present ((a9)). Both are exit 6 `drift`. This is the policy and the first
 * line only: the full both-present refusal is built from what is on disk (leftover-folder.ts).
 */
export function legacyOnlyWriteRefusal(
  command: string,
  args: readonly string[],
  kind: DataDirectoryKind,
): string | null {
  if (!isWriteCommand(command, args)) return null;
  if (kind === "legacy") return legacyOnlyWriteMessage();
  if (kind === "both") return BOTH_FOLDERS_HEAD;
  return null;
}

/**
 * DEC-317 (a9), OCTX-992: whether this invocation prints the both-present read warning — a READ
 * that reads a repository, so the warning names the files its answer is not showing. The warning
 * text itself is built from the folder survey in leftover-folder.ts; this pure gate decides WHO
 * gets it, the same way it always has: a write refuses instead, and `help`/`instructions` read no
 * repository, so neither may fail over a data folder.
 */
export function bothPresentReadApplies(command: string, args: readonly string[]): boolean {
  return !isWriteCommand(command, args) && !NO_REPOSITORY.has(command);
}
