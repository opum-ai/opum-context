/**
 * reconcile.ts — roll a `Story`/`Spec`'s `tasks:`-linked Backlog statuses up into one derived
 * doc `status` (LORE-23, [ADR-0009] §3).
 *
 * A Story's `status` frontmatter is not authored once and left stale — it is **recomputed** from
 * the live statuses of the tasks it links, so a reader (or `lore check`'s drift gate) never sees a
 * doc claiming `done` while a linked task is still open. This module is the shared pure engine
 * behind that computation: the command layer (LORE-24+) resolves each linked task id to its raw
 * `status` string (the LORE-21 adapter's `viewTask`/`listTasks`) and reads the project's ordered
 * status flow from the ACTIVE tracker backend (`TrackerAdapter.statusFlow()`), then calls
 * {@link reconcileStatus}. `lore sync` writes the result; `lore check` diffs it against the
 * persisted `status` and never writes (ADR-0007).
 *
 * Per-repo `[reconcile.overrides]` (`.lore/config.toml`, LORE-26) lets a project map a specific
 * Backlog status straight to a {@link ReconciledStatus}, bypassing `statusFlow` position entirely —
 * the escape hatch for a status an ordered flow cannot classify unambiguously (see
 * {@link reconcileStatus}'s `overrides` parameter).
 *
 * Per the core contract (lore-design §2.1) this module is pure: two string arrays (plus an optional
 * overrides map and an optional explicit terminal-status set) in, a derived status (or `null`) or a
 * typed {@link LoreError} out — no filesystem,
 * no spawn, no clock. Reading the backend's status flow and resolving each task's live status are
 * command-layer concerns, kept out of this engine so it stays a single deterministic function over
 * already-resolved data.
 *
 * [ADR-0009]: ../../docs/adr/0009-story-task-coupling-reconciliation.md
 */

import { dataPath } from "../adapters/data-directory";
import { CONFIG_REL_PATH } from "../config";
import { LoreError } from "../errors";
import { tasksName } from "./command-name";

/** The three derived rollup values (ADR-0009 §3, backlog-cli-contract.md §3.2). */
export type ReconciledStatus = "todo" | "in-progress" | "done";

/**
 * The closed set {@link ReconciledStatus} draws from, for validating a `[reconcile.overrides]` target.
 * Exported so a consumer that must NAME the three rollup values — `check.ts`'s
 * `task-status-enum-inherited` warning (LCLI-730) — reads the one source rather than respelling them.
 */
export const RECONCILED_STATUSES: readonly ReconciledStatus[] = ["todo", "in-progress", "done"];

/** Where one task's status falls in the project's ordered {@link StatusFlow}. */
type StatusPosition = "not-started" | "active" | "terminal";

/**
 * The reader-facing hint each status-flow error carries, supplied by the ACTIVE tracker backend
 * rather than written as a literal at the throw site (LCLI-503).
 *
 * Every one of these hints used to name `backlog/config.yml` unconditionally, so on a Quest- or
 * Jira-backed workspace they sent the reader to a file that does not exist and would not be read —
 * the same defect shape `TrackerAdapter.sourceAdapterVersion` was introduced to fix on the
 * projection side (LCLI-494), where every record claimed `backlog-json/1` regardless of which
 * backend produced it. The repair is the same one: make it part of a contract a new backend cannot
 * satisfy without supplying its own answer, so the value cannot drift back to a literal.
 *
 * Each field is a COMPLETE hint, not a noun phrase interpolated into a shared sentence frame,
 * because the advice genuinely differs by backend rather than only the filename: a Backlog project
 * fixes a degenerate flow by editing `statuses:`, while a Quest workspace has no such key to edit
 * at all. The one exception is {@link statusNotInFlow}, whose `[reconcile.overrides]` escape hatch
 * lives in `.lore/config.toml` for every backend and is therefore appended here rather than
 * repeated three times, where it could drift.
 */
export interface StatusFlowHints {
  /** Flow carries fewer than two entries. A complete imperative. */
  readonly degenerateFlow: string;
  /** Flow carries a duplicate entry. A complete imperative. */
  readonly duplicateEntry: string;
  /**
   * A task's status is absent from the flow with no override. The backend-specific half only —
   * {@link classify} appends the backend-independent `[reconcile.overrides]` escape hatch.
   */
  readonly statusNotInFlow: string;
  /** Repo-relative config path for the `[reconcile.overrides]` hint, resolved through `dataPath()`. */
  readonly configPath?: string;
}

/**
 * Backlog.md's hints — also this engine's DEFAULT, so a caller that predates the
 * {@link StatusFlowHints} parameter keeps the wording it has always emitted, verbatim. Kept byte
 * for byte as the strings these three throw sites carried before LCLI-503 split them out.
 */
export const BACKLOG_STATUS_FLOW_HINTS: StatusFlowHints = {
  degenerateFlow:
    'set `statuses:` in `backlog/config.yml` to an ordered list of at least two statuses (e.g. ["To Do", "In Progress", "Done"])',
  duplicateEntry:
    "each entry in `backlog/config.yml`'s `statuses:` must be unique so its position in the flow is unambiguous",
  statusNotInFlow: "the task's status must match one of `backlog/config.yml`'s `statuses:` exactly",
};

/**
 * Quest's hints. Quest's flow is not a file a reader edits — it comes from the workspace's own
 * lifecycle policy and is read back with `<tasks> task status-flow` — so the advice points at that
 * command and at the `[reconcile.overrides]` escape hatch, never at a path.
 */
export function questStatusFlowHints(tasksCommand: string = tasksName(), configPath?: string): StatusFlowHints {
  return {
    degenerateFlow: `run \`${tasksCommand} task status-flow\` to see the workspace's configured statuses; quest needs at least two for lore to tell "not started" from "terminal"`,
    duplicateEntry: `each status quest reports from \`${tasksCommand} task status-flow\` must be unique so its position in the flow is unambiguous`,
    statusNotInFlow: `the task's status must match one of the statuses \`${tasksCommand} task status-flow\` reports, exactly`,
    ...(configPath === undefined ? {} : { configPath }),
  };
}

/** Jira's hints. Its flow is lore's own `[tracker.jira] status_flow`, not anything Jira serves. */
export function jiraStatusFlowHints(configPath: string): StatusFlowHints {
  return {
    degenerateFlow: `set \`status_flow\` under \`[tracker.jira]\` in ${configPath} to an ordered list of at least two statuses (e.g. ["To Do", "In Progress", "Done"])`,
    duplicateEntry: `each entry in \`[tracker.jira]\`'s \`status_flow\` in ${configPath} must be unique so its position in the flow is unambiguous`,
    statusNotInFlow: `the task's status must match one of \`[tracker.jira]\`'s \`status_flow\` entries in ${configPath}, exactly`,
    configPath,
  };
}

/**
 * Per-repo `[reconcile.overrides]` (`.lore/config.toml`, `config.ts`'s {@link ReconcileConfig.overrides}):
 * a raw Backlog status string → the {@link ReconciledStatus} it should contribute to the rollup,
 * **bypassing** {@link StatusFlow} position entirely for that status (ADR-0009 §3). `config.ts` parses
 * this as an unvalidated `Record<string, string>` — "reconcile.ts owns the rollup-status vocabulary and
 * its semantics" (config.ts) — so {@link reconcileStatus} is where an out-of-vocabulary target value is
 * caught.
 */
export type StatusOverrides = Readonly<Record<string, string>>;

/**
 * A project's status set, **ordered** exactly as the ACTIVE backend configures it — Backlog's
 * `backlog/config.yml` `statuses:`, Quest's `quest task status-flow`, or Jira's
 * `[tracker.jira] status_flow` — never the hardcoded `["To Do", "In Progress", "Done"]` default
 * (backlog-cli-contract.md §3.1). Index `0` is the not-started state; the last index is the
 * terminal ("done") state; everything between is an active/started state (`In Progress`,
 * `Review`, `Testing`, …). Reading this from config is a command-layer concern — this engine only
 * consumes the resolved list. Must carry **at least two** entries: a single-entry flow cannot
 * distinguish "not started" from "terminal" ({@link reconcileStatus} rejects it).
 *
 * Deliberately does NOT include a backend's non-terminal "paused"/side status (Quest 0.4.0's
 * `Blocked`, LCLI-455): that status is excluded from the ladder by the backend itself (Quest's own
 * `LifecyclePolicy` rejects a `pausedStatus` that collides with `statuses`), so a status flow
 * example naming it here would misdescribe the real adapter contract. See
 * {@link reconcileStatus}'s `pausedStatus` parameter for how it is classified instead.
 */
export type StatusFlow = readonly string[];

/**
 * Roll `taskStatuses` — the raw `status` string of every task a Story links via its `tasks:`
 * frontmatter — up into one {@link ReconciledStatus}, per `statusFlow`'s config-driven ordering
 * (ADR-0009 §3):
 *
 * - `taskStatuses` empty (no linked tasks) → `null`: a narrative-only doc's authored `status` is
 *   never overwritten (AC#2) — the caller leaves the doc's existing `status` untouched.
 * - every linked task's status is `statusFlow`'s **last** (terminal) entry → `"done"`.
 * - any linked task's status is **neither** first nor last (an active/started state) →
 *   `"in-progress"`.
 * - otherwise (tasks exist, none active, not all terminal) → `"todo"`.
 *
 * The three rules are applied by elimination, in that order, exactly as backlog-cli-contract.md
 * §3.2 states it. One corner case follows directly from the literal rule and is intentional, not
 * a bug: a Story linking only a `Done` task and a `To Do` task (no task in an explicit mid-flow
 * status) rolls up to `"todo"`, not `"in-progress"` — "in-progress" is defined purely by the
 * presence of an active-state task, not by partial completion among terminal/not-started tasks.
 *
 * @param taskStatuses the raw configured `status` string of every linked task (AC#1: any custom
 *   flow, not just the three defaults), in any order — order does not affect the rollup.
 * @param statusFlow the project's ordered status set, resolved from the active backend's config.
 * @param overrides per-repo `[reconcile.overrides]` (default `{}`): a status matching a key here
 *   contributes its mapped {@link ReconciledStatus} directly, bypassing `statusFlow` position
 *   entirely — the escape hatch for a status a strict ordered flow cannot classify unambiguously
 *   (a bespoke `Cancelled`/`Won't Fix` state, or one a team added without reordering `statuses:`).
 *   Takes precedence over position even when the status is *also* present in `statusFlow`.
 * @param pausedStatus a backend's non-terminal "paused"/side status, deliberately excluded from
 *   `statusFlow`'s ladder (Quest 0.4.0's `Blocked`, LCLI-455 — `TrackerAdapter.pausedStatus()`).
 *   `undefined` by default. A task status exactly matching `pausedStatus` classifies as active
 *   (contributes `"in-progress"`) instead of falling through to the "not in the flow" throw below
 *   — checked only as a fallback when the status is not itself found in `statusFlow`, so an
 *   `overrides` entry for the same status still wins.
 * @param terminalStatuses the active backend's explicit terminal statuses, when it declares them
 *   (`TrackerAdapter.terminalStatuses()`, LCLI-633 — Quest's `terminalStatuses` plus its optional
 *   `closedStatus`, the second terminal status quest-cli QCLI-331 adds). `undefined` by default:
 *   backends without the method (Backlog, Jira) keep the positional last-entry contract unchanged.
 *   When supplied, membership in this set is the ONLY way a status classifies terminal — positional
 *   terminality is suspended, so a flow's last entry NOT in the set classifies by position like any
 *   other in-flow status. A terminal status need not appear in `statusFlow` at all: that is exactly
 *   `closedStatus`, a terminal status the backend deliberately keeps out of the ladder.
 * @returns the rolled-up status, or `null` when there are no linked tasks.
 * @throws LoreError `validation` when `statusFlow` has fewer than two entries, is empty, or
 *   carries a duplicate entry (an ambiguous flow lore cannot classify against — ADR-0009 "must
 *   report rather than guess"), when a supplied `terminalStatuses` set is empty (a rollup could
 *   never reach `"done"`, which is a silent wrong answer, not a loud one), when an override's
 *   target is not one of `todo`/`in-progress`/`done`, or when a task's status is not present in
 *   `statusFlow`, does not match `pausedStatus`, and has no override (a config/task drift lore
 *   refuses to guess past).
 */
export function reconcileStatus(
  taskStatuses: readonly string[],
  statusFlow: StatusFlow,
  overrides: StatusOverrides = {},
  pausedStatus?: string,
  hints: StatusFlowHints = BACKLOG_STATUS_FLOW_HINTS,
  terminalStatuses?: readonly string[],
): ReconciledStatus | null {
  if (taskStatuses.length === 0) {
    return null;
  }
  validateStatusFlow(statusFlow, hints);
  if (terminalStatuses !== undefined && terminalStatuses.length === 0) {
    throw new LoreError(
      "validation",
      "cannot reconcile status: the backend reported an empty terminal status set",
      'the active tracker must declare at least one terminal status for lore to distinguish "done" from "not done"',
      { statusFlow, terminalStatuses },
    );
  }
  const validatedOverrides = validateOverrides(overrides, hints);
  const terminalSet = terminalStatuses === undefined ? undefined : new Set(terminalStatuses);
  const positions = taskStatuses.map((status) =>
    classify(status, statusFlow, validatedOverrides, pausedStatus, hints, terminalSet),
  );
  if (positions.every((position) => position === "terminal")) {
    return "done";
  }
  if (positions.some((position) => position === "active")) {
    return "in-progress";
  }
  return "todo";
}

/**
 * Validate `statusFlow`/`overrides` up front, without needing any task data — the fail-fast half of
 * {@link reconcileStatus} exposed on its own so a caller resolving many tasks per invocation (e.g.
 * `lore sync`, one Backlog subprocess round-trip per linked task) can catch a semantically-broken
 * config (a degenerate flow, an out-of-vocabulary override target) **before** spending any of that
 * work — `reconcileStatus` itself only reaches this validation once real task data is in hand,
 * which is too late for that fail-fast property alone. Re-validates the same inputs
 * `reconcileStatus` will validate again per call; see that function's own note on why the
 * redundancy is accepted rather than threading a pre-validated value through its signature.
 *
 * @throws LoreError `validation` — see {@link reconcileStatus}'s throws for the exact conditions.
 */
export function validateReconcileInputs(
  statusFlow: StatusFlow,
  overrides: StatusOverrides = {},
  hints: StatusFlowHints = BACKLOG_STATUS_FLOW_HINTS,
): void {
  validateStatusFlow(statusFlow, hints);
  validateOverrides(overrides, hints);
}

/**
 * Reject a `statusFlow` lore cannot classify against unambiguously: fewer than two entries (with
 * only one entry, index `0` is simultaneously the not-started **and** the terminal position — the
 * two roles {@link classify} treats as distinct would silently collapse to the same index) or
 * carrying a duplicate entry (an entry's position — and so its not-started/active/terminal
 * classification — would depend on which occurrence is meant).
 */
function validateStatusFlow(statusFlow: StatusFlow, hints: StatusFlowHints): void {
  if (statusFlow.length < 2) {
    throw new LoreError(
      "validation",
      `cannot reconcile status: the project's configured status flow has ${statusFlow.length} ${statusFlow.length === 1 ? "entry" : "entries"} (need at least 2 to distinguish "not started" from "terminal")`,
      hints.degenerateFlow,
      { statusFlow },
    );
  }
  const seen = new Set<string>();
  for (const status of statusFlow) {
    if (seen.has(status)) {
      throw new LoreError(
        "validation",
        `cannot reconcile status: the project's configured status flow has a duplicate entry ${JSON.stringify(status)}`,
        hints.duplicateEntry,
        { statusFlow },
      );
    }
    seen.add(status);
  }
}

/**
 * Validate a `[reconcile.overrides]` map and return it keyed for safe, exhaustive lookup: a `Map`
 * (not the input `Record`) so a status string that happens to name an `Object.prototype` member
 * (`constructor`, `toString`, …) can never resolve to an inherited value instead of a real miss —
 * the same class of hazard `config.ts`'s `asStringMap` guards on the write side.
 *
 * @throws LoreError `validation` naming the offending status and target when a target is not one
 *   of {@link RECONCILED_STATUSES} — `config.ts` deliberately leaves this vocabulary check to
 *   reconcile.ts (its own header comment), so a bad `.lore/config.toml` value is caught here.
 */
function validateOverrides(overrides: StatusOverrides, hints: StatusFlowHints): ReadonlyMap<string, ReconciledStatus> {
  const validated = new Map<string, ReconciledStatus>();
  const configPath = overridesConfigPath(hints);
  for (const [status, target] of Object.entries(overrides)) {
    if (!isReconciledStatus(target)) {
      throw new LoreError(
        "validation",
        `cannot reconcile status: [reconcile.overrides] maps ${JSON.stringify(status)} to ${JSON.stringify(target)}, which is not a valid rollup status`,
        `set [reconcile.overrides] "${status}" in ${configPath} to one of: ${RECONCILED_STATUSES.join(", ")}`,
        { status, target, valid: RECONCILED_STATUSES },
      );
    }
    validated.set(status, target);
  }
  return validated;
}

/** The repo-relative config path for the overrides hint: the caller's resolved path, else the active one. */
function overridesConfigPath(hints: StatusFlowHints): string {
  return hints.configPath ?? dataPath(process.cwd(), CONFIG_REL_PATH);
}

/** Narrow an override's raw string target to {@link ReconciledStatus}, for {@link validateOverrides}. */
function isReconciledStatus(value: string): value is ReconciledStatus {
  return (RECONCILED_STATUSES as readonly string[]).includes(value);
}

/**
 * Classify one task's raw `status` string: `overrides` first, then the backend's explicit terminal
 * set (when supplied — LCLI-633), then its index in `statusFlow`: the first entry is not-started,
 * the last is terminal (positional terminality only when no explicit terminal set was supplied),
 * everything between is active. Matching is exact-string (Backlog status labels are canonical
 * configured strings, verbatim in the `--json` payload — not user-typed free text lore case-folds
 * elsewhere).
 *
 * A status absent from `statusFlow` is not automatically an error: when it exactly matches
 * `pausedStatus` (a backend's non-terminal side status excluded from the ladder by design, e.g.
 * Quest 0.4.0's `Blocked`, LCLI-455), it classifies as `"active"` instead of falling through to the
 * throw below. Checked only once the `statusFlow` lookup itself misses, so an `overrides` entry for
 * the same status still takes precedence, exactly as it does for any other status.
 *
 * @throws LoreError `validation` when `status` has no override, is absent from `statusFlow`, does
 *   not match the explicit terminal set, and does not match `pausedStatus` either.
 */
function classify(
  status: string,
  statusFlow: StatusFlow,
  overrides: ReadonlyMap<string, ReconciledStatus>,
  pausedStatus: string | undefined,
  hints: StatusFlowHints,
  terminalStatuses: ReadonlySet<string> | undefined,
): StatusPosition {
  const override = overrides.get(status);
  if (override !== undefined) {
    return positionForOverride(override);
  }
  // The explicit terminal set is checked before the flow index and does not require membership in
  // `statusFlow` at all: `closedStatus` (LCLI-633) is terminal precisely while living outside the
  // ladder. When supplied it is authoritative — a flow's last entry NOT in the set is not terminal.
  if (terminalStatuses?.has(status)) {
    return "terminal";
  }
  const index = statusFlow.indexOf(status);
  if (index === -1) {
    if (pausedStatus !== undefined && status === pausedStatus) {
      return "active";
    }
    throw new LoreError(
      "validation",
      `cannot reconcile status: task status ${JSON.stringify(status)} is not in the project's configured status flow (${statusFlow.map((s) => JSON.stringify(s)).join(", ")}) and has no [reconcile.overrides] entry`,
      `${hints.statusNotInFlow}, or add a \`[reconcile.overrides]\` entry for it in ${overridesConfigPath(hints)}`,
      { status, statusFlow },
    );
  }
  if (terminalStatuses === undefined && index === statusFlow.length - 1) {
    return "terminal";
  }
  if (index === 0) {
    return "not-started";
  }
  return "active";
}

/** Map an override's validated target directly to the {@link StatusPosition} the aggregation rule expects. */
function positionForOverride(target: ReconciledStatus): StatusPosition {
  switch (target) {
    case "done":
      return "terminal";
    case "in-progress":
      return "active";
    case "todo":
      return "not-started";
  }
}
