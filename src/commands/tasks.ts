/**
 * commands/tasks.ts — `lore rollup <id> [--status <S>]` (cli-surface §tasks).
 *
 * The thin, read-only view of a concept's **live** Backlog task rollup: it loads the
 * `docs/` bundle, resolves the target concept by id, reads that concept's `tasks:`
 * frontmatter list, and fetches each linked task's CURRENT state from the Backlog
 * JSON adapter — the same live data `lore sync` materializes into a concept's managed
 * `<!-- lore:tasks -->` block, but rendered directly here and written nowhere.
 *
 * Output follows the uniform CLI modes: the `{schemaVersion, kind: "tasks.rollup",
 * data}` envelope under `--json` — `data` an object `{ concept, status?, tasks }` whose
 * `tasks` are `{id, title, status}` rows in the concept's own `tasks:` order (wrapped in
 * an object, like every sibling list command, so the contract can grow additively) —
 * and otherwise an aligned text table. `--status <S>` filters the rows to one Backlog
 * status (case-insensitive match on the configured label) and is echoed back on `status`.
 *
 * Failure modes, in the order they can occur:
 * - a bad flag / missing-or-duplicate `<id>` is a `usage` error (exit 2);
 * - an `<id>` absent from the bundle is a `not_found` error (exit 3);
 * - Backlog being unavailable is fail-fast: the adapter's capability probe runs UP FRONT,
 *   so a missing binary (exit 3) or a stock, non-`--json` binary (exit 6) is reported
 *   before any per-task read. That ordering is what lets a `viewTask` null AFTER a passing
 *   probe mean, unambiguously, "this linked id is a dangling reference" — dropped from the
 *   rollup with a stderr advisory, exit 0 — rather than "Backlog is broken". `orphans`
 *   (LORE-32) is the dedicated dangling-link report; `tasks` only notes them so its rollup
 *   shows just the live tasks. A per-task read that *fails* (Backlog drift) still propagates;
 *   a per-task read that *succeeds* but answers with a DIFFERENT task's id than requested is
 *   also a hard `not_found` error (exit 3), never silently attributed to the requested row —
 *   via the same shared guard `commands/link.ts`'s `verifiedViewTask` exports (LORE-183; this
 *   module no longer hand-maintains its own copy, LORE-125) — the SAME guard `reconcile-shared.ts`'s
 *   `resolveTaskDetails` (originally LORE-122) now also delegates to (LORE-183), so the
 *   comparison/`LoreError` lives in exactly one place across `link.ts`/`tasks.ts`/`reconcile-shared.ts`.
 */

import { join } from "node:path";
import type { BacklogAdapter } from "../adapters/backlog";
import { conceptNotInBundle, loadBundle, toRefList } from "../core/bundle";
import { inStartedName } from "../core/command-name";
import { idFromPath } from "../core/concept";
import { loadProfile } from "../core/profile";
import { DOCS_DIR } from "../core/scaffold";
import { ANSI, EXIT_OK, paint, WarningCollector, type Writer } from "../errors";
import { emit, type OutputContext, type Renderable, renderTaskSummaryRows, type TaskSummaryRow } from "../output";
import { parseCommandArgs, singleOptionValue, usage } from "./args";
import { mapWithConcurrency, TASK_DETAILS_CONCURRENCY } from "./concurrency";
import { dedupeTaskIds, defaultAdapter, verifiedViewTask } from "./link";

/** Options for {@link runTasks}; `root`, the streams, and the adapter are injectable for tests. */
export interface TasksOptions {
  /** The repo root the `docs/` bundle and the Backlog adapter resolve against. */
  root: string;
  /** The resolved output mode/color (from `output.ts`). */
  output: OutputContext;
  /** The command's normalized positional + flag tokens from Commander. */
  args: readonly string[];
  /** stdout sink; defaults to `process.stdout`. */
  stdout?: Writer;
  /** stderr sink for advisory warnings; defaults to `process.stderr`. */
  stderr?: Writer;
  /** The Backlog adapter; defaults to the real `backlog` binary resolved against `root`. Injected for tests. */
  adapter?: BacklogAdapter;
}

/** The parsed form of `lore rollup`'s arguments. */
interface TasksArgs {
  /** The target concept id (positional, already {@link idFromPath}-normalized). */
  id: string;
  /** The `--status` filter, when given (case-insensitively matched against each task's live status). */
  status?: string;
}

/** One row of the rollup: a linked task's live identity + current Backlog status, in `tasks:` order. */
export type TaskRollupRow = TaskSummaryRow;

/** The `tasks.rollup` payload: the concept, the applied `--status` filter (when any), and the live rows. */
export interface TaskRollup {
  /** The resolved concept id whose `tasks:` were rolled up. */
  readonly concept: string;
  /** The applied `--status` filter, canonicalized to the matched rows' Backlog casing (raw input when nothing matched); omitted when no filter was given. */
  readonly status?: string;
  /** The linked tasks' live data, in the concept's own `tasks:` order (dangling ids dropped). */
  readonly tasks: readonly TaskRollupRow[];
}

/**
 * Run `lore rollup`: parse the arguments, load the bundle, resolve the concept, fetch its
 * linked tasks' live status from Backlog, emit the `tasks.rollup`, and return `0`. Async
 * because it drives the Backlog subprocess. See the module docstring for the failure modes.
 */
export async function runTasks(options: TasksOptions): Promise<number> {
  const parsed = parseTasksArgs(options.args);
  const docsRoot = join(options.root, DOCS_DIR);
  const advisories = new WarningCollector();
  const profile = loadProfile({ root: options.root });
  const graph = loadBundle(docsRoot, { warnings: advisories, frontmatterLint: false, profile });
  // Flush load warnings before the not_found throw below, so an advisory explaining *why* a
  // file is not a concept survives on exactly the path that most needs it (mirrors `lore pack`).
  advisories.flush({ color: options.output.color, stderr: options.stderr });

  const concept = graph.concepts.get(parsed.id);
  if (concept === undefined) {
    throw conceptNotInBundle(parsed.id);
  }

  const linked = dedupeTaskIds(toRefList(concept.frontmatter.tasks, graph.state.okfVersion));
  const tasks = await resolveRollup(linked, parsed.status, options);
  const status = echoedStatus(parsed.status, tasks);
  const data: TaskRollup = status === undefined ? { concept: parsed.id, tasks } : { concept: parsed.id, status, tasks };

  emit(tasksRenderable(data), options.output, options.stdout);
  return EXIT_OK;
}

/**
 * The `--status` filter to echo on the envelope. `--status` matches case-insensitively, so echoing the
 * user's raw input verbatim could disagree in case with every row it selected (`--status done` →
 * `status: "done"` beside rows whose status is `"Done"`). Canonicalize it to the matched rows' actual
 * Backlog casing so `data.status` always agrees with the tasks it produced; fall back to the raw filter
 * only when nothing matched (no row to canonicalize against). `undefined` when no filter was given.
 */
function echoedStatus(filter: string | undefined, tasks: readonly TaskRollupRow[]): string | undefined {
  if (filter === undefined) {
    return undefined;
  }
  return tasks[0]?.status ?? filter;
}

/**
 * Resolve every linked task id to its live {@link TaskRollupRow}, filtered to `status` when given.
 * Returns `[]` without touching Backlog when the concept links nothing (mirrors
 * `gatherReconciliation` constructing no adapter for an uncoupled concept).
 *
 * The Backlog capability probe runs UP FRONT so a missing/incapable binary fails fast (exit 3/6)
 * before any per-task read — the disambiguation the module docstring relies on. Reads then run
 * concurrently, bounded to {@link TASK_DETAILS_CONCURRENCY} in flight at once via the shared
 * {@link mapWithConcurrency} worker-pool (mirroring `resolveTaskDetails`'s own LORE-111 fix, so a
 * concept whose `tasks:` list links many ids never fans out one Backlog CLI subprocess per id fully
 * concurrently). Each read's outcome is captured into a settled-result array, in `tasks:` order, so a
 * second failing read never escapes as an unhandled rejection: the FIRST read that *fails* — in
 * `tasks:` order — is rethrown as a hard error (Backlog drift), exactly as `lore check`/`sync` treat
 * it, while a clean `null` — a task Backlog does not know — is soft: dropped from the rollup with a
 * stderr advisory (`orphans` owns the dangling-link report).
 *
 * Each read goes through `commands/link.ts`'s exported {@link verifiedViewTask} (LORE-183), not a
 * raw `adapter.viewTask` call: it checks the returned detail's own `id` against the id actually
 * requested at that position (case-insensitively) and throws before this function ever sees a
 * mismatched detail — `viewTask` is keyed by id, but nothing enforces that the detail it returns
 * actually carries that id back, and trusting it blindly would let a mismatch silently attribute
 * another task's title/status to this row. That thrown `LoreError` surfaces here as an ordinary
 * rejected settle, handled identically to any other failed read (a hard `not_found` failure,
 * exactly as before LORE-125 folded this module's own copy of the check into the shared helper).
 * The `--status` filter is applied last, to the live rows only.
 */
async function resolveRollup(
  linked: readonly string[],
  status: string | undefined,
  options: TasksOptions,
): Promise<TaskRollupRow[]> {
  if (linked.length === 0) {
    return [];
  }
  const adapter = options.adapter ?? defaultAdapter(options.root);
  await adapter.probe();

  const settled: PromiseSettledResult<Awaited<ReturnType<typeof verifiedViewTask>>>[] = new Array(linked.length);
  await mapWithConcurrency(
    linked.map((id, index) => ({ id, index })),
    TASK_DETAILS_CONCURRENCY,
    async ({ id, index }) => {
      try {
        const value = await verifiedViewTask(adapter, id);
        settled[index] = { status: "fulfilled", value };
      } catch (reason) {
        settled[index] = { status: "rejected", reason };
      }
    },
  );
  const dangling: string[] = [];
  const rows: TaskRollupRow[] = [];
  for (let i = 0; i < linked.length; i++) {
    const result = settled[i] as PromiseSettledResult<Awaited<ReturnType<typeof verifiedViewTask>>>;
    if (result.status === "rejected") {
      // A read that FAILED — Backlog drift, or `verifiedViewTask`'s own id-mismatch guard refusing
      // an adapter detail that doesn't belong to the requested task — is hard-failed on the first,
      // in tasks: order, before any partial rollup or advisory is emitted.
      throw result.reason;
    }
    if (result.value === null) {
      dangling.push(linked[i] as string);
      continue;
    }
    rows.push({ id: result.value.id, title: result.value.title, status: result.value.status });
  }
  if (dangling.length > 0) {
    warnDangling(dangling, options);
  }

  return status === undefined ? rows : rows.filter((row) => row.status.toLowerCase() === status.toLowerCase());
}

/**
 * Advise (on stderr) that one or more `tasks:` ids no longer resolve to a live Backlog task and were
 * dropped from the rollup — a coupling gap worth surfacing without failing the read (`lore orphans`
 * is the CI-grade report). Routed through the shared {@link WarningCollector} so it renders with the
 * exact `warning:`-prefix format and coloring as this command's load advisories and every other lore
 * warning, rather than a hand-painted line.
 */
function warnDangling(ids: readonly string[], options: TasksOptions): void {
  const noun = ids.length === 1 ? "task" : "tasks";
  const advisories = new WarningCollector();
  advisories.add(`${ids.length} linked ${noun} not in Backlog, dropped from the rollup: ${ids.join(", ")}`);
  advisories.flush({ color: options.output.color, stderr: options.stderr });
}

// ── Argument parsing ───────────────────────────────────────────────────────────

/**
 * Parse `tasks`'s tokens into the required `<id>` positional and the value flag `--status <S>` (also
 * accepting the `--status=value` form). Commander has already resolved Lore's global flags, so a
 * `--`-prefixed token here is a command flag: an unrecognized one, a repeated/value-less `--status`, a
 * missing `<id>`, or a second positional is a `usage` error (exit 2). A `--` ends option parsing. The
 * `<id>` is {@link idFromPath}-normalized so path/`.md`/`./` forms resolve (mirrors `lore pack`).
 */
function parseTasksArgs(args: readonly string[]): TasksArgs {
  const parsed = parseCommandArgs(args, "rollup");
  const positionals = parsed.positionals;
  const status = singleOptionValue(parsed, "status");
  if (status === "") {
    throw usage("--status needs a value", 'pass a value, e.g. `--status "In Progress"`');
  }
  if (positionals.length === 0) {
    throw usage(
      inStartedName("`opum-context rollup` needs a concept id"),
      inStartedName("give the concept whose task rollup to show, e.g. `opum-context rollup stories/x`"),
    );
  }
  if (positionals.length > 1) {
    throw usage(
      `unexpected argument "${positionals[1]}"`,
      inStartedName("run `opum-context rollup <id> [--status <S>]`"),
    );
  }
  return { id: idFromPath(positionals[0] as string), status };
}

// ── Output ─────────────────────────────────────────────────────────────────────

/**
 * The rendering bundle for `tasks` (output.ts dispatches on the mode). `--json` carries the structured
 * {@link TaskRollup}; the pretty/plain text is an aligned table. The two text modes differ only in the
 * painted header, so they share one renderer.
 */
function tasksRenderable(data: TaskRollup): Renderable<TaskRollup> {
  return {
    kind: "tasks.rollup",
    data,
    pretty: (d, opts) => renderTable(d, opts.color),
    plain: (d) => renderTable(d, false),
  };
}

/**
 * A human/pipe-stable rollup: a header naming the concept, its live task count, and the `--status`
 * filter (when any), then one `  <id>  <status>  <title>` row per live task (columns padded to align).
 * An empty rollup renders a single explanatory line. ANSI only on the header, and only when `color`.
 */
function renderTable(data: TaskRollup, color: boolean): string {
  const filter = data.status !== undefined ? `, status "${data.status}"` : "";
  const noun = data.tasks.length === 1 ? "task" : "tasks";
  const header = paint(`tasks: ${data.concept} — ${data.tasks.length} ${noun}${filter}`, ANSI.green, color);
  if (data.tasks.length === 0) {
    return `${header}\n${data.status !== undefined ? "(no linked tasks match that status)" : "(no linked tasks)"}`;
  }
  return [header, ...renderTaskSummaryRows(data.tasks)].join("\n");
}
