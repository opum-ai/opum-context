/** Task-read advisories shared by the reading commands (OCTX-960). */

import { QUEST_LEGACY_DATA_DIRECTORY, QUEST_NEW_DATA_DIRECTORY } from "../adapters/quest-data-directory";
import type { TaskReadState } from "../adapters/tracker";
import type { WarningCollector } from "../errors";
import { type BundleGraph, toRefList } from "./bundle";
import { tasksName } from "./command-name";

/** Machine-readable `WarningCollector` kind for a degraded task read. */
export const TASK_READ_WARNING_KIND = "task-read";

/** The reason there are no tasks to read when Opum Tasks has no workspace folder here. */
export const NO_TASKS_WORKSPACE_REASON = `no Opum Tasks workspace is present (neither ${QUEST_NEW_DATA_DIRECTORY}/ nor ${QUEST_LEGACY_DATA_DIRECTORY}/ exists)`;

/**
 * Why a retained snapshot or an unresolved link cannot account for this member's tasks, or
 * `undefined` when the task read was complete or there were no task links to resolve.
 */
export function taskReadUnavailableReason(
  taskRead: TaskReadState | undefined,
  linksPresent: boolean,
): string | undefined {
  if (taskRead?.status === "unavailable") return taskRead.reason;
  if (taskRead?.status === "not-configured" && linksPresent) return NO_TASKS_WORKSPACE_REASON;
  return undefined;
}

/** Whether any concept in the graph declares a non-empty `tasks:` list. */
export function hasTaskLinks(graph: BundleGraph): boolean {
  for (const concept of graph.concepts.values()) {
    if (toRefList(concept.frontmatter.tasks).length > 0) return true;
  }
  return false;
}

/**
 * The one advisory a reading command emits for `taskRead`, or `undefined` when there is none.
 *
 * `not-configured` is silent for a Context-alone bundle with no task links; when a page links a task
 * it warns that the links could not be resolved. `unavailable` always warns with the tracker's own
 * reason, adding the unresolved-links clause when links exist.
 */
export function taskReadWarning(taskRead: TaskReadState, linksPresent: boolean): string | undefined {
  if (taskRead.status === "complete") return undefined;
  if (taskRead.status === "not-configured") {
    if (!linksPresent) return undefined;
    return `task links could not be resolved: ${NO_TASKS_WORKSPACE_REASON}; run \`${tasksName()} init\` to connect Opum Tasks`;
  }
  const base = `Opum Tasks could not be read: ${taskRead.reason}`;
  return linksPresent ? `${base}; task links could not be resolved` : base;
}

/** Add the task-read advisory (tagged {@link TASK_READ_WARNING_KIND}) to `warnings`, if any. */
export function addTaskReadWarning(
  warnings: WarningCollector | undefined,
  graph: BundleGraph,
  taskRead: TaskReadState,
): void {
  const message = taskReadWarning(taskRead, hasTaskLinks(graph));
  if (message !== undefined) warnings?.add(message, TASK_READ_WARNING_KIND);
}

/** Copy only the task-read advisories from `from` to `to`, preserving their kind. */
export function copyTaskReadWarnings(from: WarningCollector | undefined, to: WarningCollector | undefined): void {
  if (from === undefined || to === undefined) return;
  for (const entry of from.entries()) {
    if (entry.kind === TASK_READ_WARNING_KIND) to.add(entry.message, entry.kind);
  }
}
