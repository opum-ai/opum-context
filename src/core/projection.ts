/**
 * Consumer-neutral, deterministic OKF projection records.
 *
 * This module is deliberately pure: callers supply the already-loaded bundle,
 * Backlog snapshot, Git commit, and generation time. It contains no Neo4j,
 * embedding, or downstream database vocabulary.
 */

import { createHash } from "node:crypto";
import type { BacklogTask } from "../adapters/backlog";
import { referenceKey } from "../adapters/quest";
import { LoreError } from "../errors";
import type { BundleGraph, Edge } from "./bundle";
import { effectiveProfileFor, frontmatterText, toRefList } from "./bundle";
import { serializeConcept } from "./concept";
import { okfCapabilities } from "./okf-version";
import { defaultProfile, type Profile } from "./profile";

export const PROJECTION_SCHEMA_VERSION = "1.1";

/**
 * Every export schema lore can READ, newest last. Writing is always {@link PROJECTION_SCHEMA_VERSION};
 * this list exists because the two are not the same question (LCLI-476).
 *
 * `1.1` added `dependencies` to task records and the `dependency` edge kind, and -- within the same
 * unreleased window -- LCLI-477's `requires`/`alternative`/`refutes` edge kinds with their optional
 * `statement`/`version` qualifiers. Both ride one version because neither has ever shipped: no
 * consumer has held a `1.1` without relations, so there is nothing for a second bump to
 * distinguish. Once `1.1` is tagged, the next shape change is `1.2`. Refusing `1.0` on read
 * would invalidate every RETAINED SNAPSHOT built before the bump -- `lore provenance` reads those to
 * answer questions about history, and history cannot be re-exported at a newer schema because the
 * source it described has moved on. So a tolerant reader is not a convenience here; it is the only
 * way retained provenance survives a schema change at all.
 *
 * Tolerant does not mean silent, which is the line that matters: the manifest still states its own
 * version, so a consumer can always tell WHICH schema it is holding and therefore whether
 * `dependencies` being absent means "none" or "not carried at this version".
 */
export const READABLE_PROJECTION_SCHEMA_VERSIONS: readonly string[] = ["1.0", PROJECTION_SCHEMA_VERSION];

/**
 * The authored-edge `kind` for a task->task prerequisite (LCLI-476). A distinct kind, not a reuse of
 * the `"task"` coupling kind, so `lore graph` can render ordering apart from Story ownership and
 * `--edge` can select one without the other -- AC#3's "rendered distinctly" is a property of the
 * data, not of the renderer.
 */
export const TASK_DEPENDENCY_EDGE_KIND = "dependency";
export const PROJECTION_NORMALIZATION_VERSION = "1";
const BOUNDED_MEMORY_GC_RECORD_INTERVAL = 1024;

export interface ProjectionInput {
  readonly graph: BundleGraph;
  readonly tasks: readonly BacklogTask[];
  readonly docsRoot: string;
  readonly okfVersion: string;
  readonly exporterVersion: string;
  readonly gitCommit: string | null;
  readonly generatedAt: string | null;
  /**
   * The producing adapter's {@link import("../adapters/tracker").TrackerAdapter.sourceAdapterVersion},
   * stamped onto every task record (LCLI-494).
   *
   * **Required, and threaded from the adapter rather than written here.** It was a literal at this
   * site — `"backlog-json/1"` on every record regardless of which backend produced it — so a
   * Quest-backed export, which is lore's default for new bundles, claimed it came from Backlog.md.
   * A field that omits an answer is recoverable; one that states a wrong answer is not, and this
   * one sits in the same record as `dependencies`, whose emptiness is itself backend-dependent. A
   * consumer trying to tell "no prerequisites" from "this backend does not report them" would reach
   * for exactly this field and be misled.
   *
   * Required rather than defaulted so a new backend cannot reach this record without supplying one.
   * `null` means no tracker backend is selected, in which case there are no task records to stamp;
   * a `null` reaching a record is refused rather than written, so the invariant is executable
   * instead of merely documented.
   */
  readonly sourceAdapterVersion: string | null;
  /** Active producer profile, used only for canonical concept serialization. */
  readonly profile?: Profile;
  /**
   * The bundle-root index's frontmatter, read by the caller when the bundle walk did not load it
   * as a concept (OKF 0.3): the root index gives the bundle's title, version and resource identity.
   */
  readonly rootIndex?: Record<string, unknown> | null;
  /** Internal large-snapshot optimization; public export callers keep the default `true`. */
  readonly materializeJsonl?: boolean;
}

export type ProjectionRecord = Record<string, unknown> & { readonly record: string };

export interface Projection {
  readonly records: readonly ProjectionRecord[];
  readonly jsonl: string;
}

/** Build the complete projection in deterministic record order. */
export function buildProjection(input: ProjectionInput): Projection {
  const profile = input.profile ?? defaultProfile();
  const version = input.graph.state.okfVersion;
  const root = input.graph.concepts.get("index");
  const rootFrontmatter = root?.frontmatter ?? input.rootIndex ?? null;
  // 0.1 and 0.2 keep their exact seed. On 0.3 the root index is not a concept, so the seed comes
  // from its metadata (title, version) and the repository identity already read for other cases
  // (the root resource); without this every 0.3 bundle with the same docs folder name collided.
  const identitySeed = okfCapabilities(version).rootIndexHasType
    ? JSON.stringify({
        docsRoot: input.docsRoot,
        title: scalar(root?.frontmatter.title) ?? null,
        resource: scalar(root?.frontmatter.resource) ?? null,
      })
    : JSON.stringify({
        docsRoot: input.docsRoot,
        title: frontmatterText(rootFrontmatter?.title, version) ?? null,
        version: frontmatterText(rootFrontmatter?.okf_version, version) ?? input.okfVersion,
        resource: frontmatterText(rootFrontmatter?.resource, version) ?? null,
      });
  const bundleId = hash(identitySeed);
  const conceptKeys = new Map<string, string>();
  for (const concept of input.graph.concepts.values()) {
    conceptKeys.set(concept.id, keyFor(bundleId, "concept", concept.id));
  }

  const taskKeys = new Map<string, string>();
  const tasks = [...input.tasks].sort((a, b) => compare(referenceKey(a.id), referenceKey(b.id)) || compare(a.id, b.id));
  for (const task of tasks) {
    taskKeys.set(referenceKey(task.id), keyFor(bundleId, "task", referenceKey(task.id)));
  }

  const manifest: ProjectionRecord = {
    record: "manifest",
    schemaVersion: PROJECTION_SCHEMA_VERSION,
    bundle: {
      id: bundleId,
      okfVersion: input.okfVersion,
      docsRoot: input.docsRoot,
      gitCommit: input.gitCommit,
    },
    exporter: { name: "lore", version: input.exporterVersion },
    generatedAt: input.generatedAt,
    normalizationVersion: PROJECTION_NORMALIZATION_VERSION,
  };
  const records: ProjectionRecord[] = [manifest];

  for (const concept of input.graph.concepts.values()) {
    const canonical = serializeConcept(concept, {
      profile: effectiveProfileFor(concept.path, "index.md", profile),
      bundleState: input.graph.state,
    });
    records.push({
      record: "concept",
      key: conceptKeys.get(concept.id),
      id: concept.id,
      path: `${input.docsRoot}/${concept.path}`,
      type: concept.type,
      frontmatter: concept.frontmatter,
      body: concept.body,
      contentHash: hash(`${PROJECTION_NORMALIZATION_VERSION}\0${canonical}`),
      tokenEstimate: input.graph.tokenEstimate(concept.id),
    });
    if (input.materializeJsonl === false && records.length % BOUNDED_MEMORY_GC_RECORD_INTERVAL === 0) Bun.gc(true);
  }

  const ordinals = new Map<string, number>();
  for (const edge of input.graph.edges) {
    const ordinalKey = `${edge.from}\0concept`;
    const ordinal = ordinals.get(ordinalKey) ?? 0;
    ordinals.set(ordinalKey, ordinal + 1);
    records.push(conceptEdge(bundleId, conceptKeys, edge, ordinal));
  }

  for (const task of tasks) {
    records.push({
      record: "task",
      key: taskKeys.get(referenceKey(task.id)),
      id: task.id,
      title: task.title,
      status: task.status,
      labels: [...task.labels],
      priority: task.priority,
      ordinal: task.ordinal,
      assignees: [...task.assignees],
      milestone: task.milestone,
      parentTaskId: task.parentTaskId,
      dependencies: [...task.dependencies],
      sourceAdapterVersion: requireSourceAdapterVersion(input.sourceAdapterVersion),
    });
  }

  // Task -> task dependency edges (LCLI-476). Emitted as ordinary authored edges so bounded depth,
  // cycle handling and `--edge` filtering apply to them exactly as they already do to concept and
  // coupling edges -- nothing in traversal is taught about this kind specifically.
  //
  // `from` is the DEPENDENT and `to` is the PREREQUISITE, so an outbound walk from a task reaches
  // what it is waiting on. That direction is the one the tracker's own readiness filter implies:
  // PGF-3 depends on PGF-2, so PGF-3 is blocked until PGF-2 completes.
  //
  // A dependency naming a task outside this projection is DANGLING rather than dropped -- an
  // unresolvable prerequisite is a fact about the graph, and silently omitting it would make a
  // blocked task look ready.
  for (const task of tasks) {
    const from = taskKeys.get(referenceKey(task.id));
    if (from === undefined) continue;
    const seen = new Map<string, number>();
    for (const dependencyId of task.dependencies) {
      const normalized = referenceKey(dependencyId);
      const ordinal = seen.get(normalized) ?? 0;
      seen.set(normalized, ordinal + 1);
      const to = taskKeys.get(normalized) ?? null;
      records.push({
        record: "edge",
        key: keyFor(bundleId, "task-dependency-edge", referenceKey(task.id), normalized, String(ordinal)),
        from,
        to,
        kind: TASK_DEPENDENCY_EDGE_KIND,
        target: dependencyId,
        ordinal,
        dangling: to === null,
        // Both endpoints are tasks. Without these the validator resolves `from` against CONCEPT keys
        // (ladybug-source.ts defaults an absent `workspaceFromKind` to "concept"), so a
        // task-to-task edge would be rejected as having no concept source.
        workspaceFromKind: "task",
        workspaceToKind: "task",
      });
    }
  }

  for (const concept of input.graph.concepts.values()) {
    const seen = new Map<string, number>();
    for (const taskId of toRefList(concept.frontmatter.tasks, input.graph.state.okfVersion)) {
      const normalized = referenceKey(taskId);
      const ordinal = seen.get(normalized) ?? 0;
      seen.set(normalized, ordinal + 1);
      const to = taskKeys.get(normalized) ?? null;
      records.push({
        record: "edge",
        key: keyFor(bundleId, "task-edge", concept.id, normalized, String(ordinal)),
        from: conceptKeys.get(concept.id),
        to,
        kind: "task",
        target: taskId,
        ordinal,
        dangling: to === null,
      });
    }
  }

  records.push({
    record: "trailer",
    recordCount: records.length,
    streamHash: projectionStreamHash(records, input.materializeJsonl === false),
  });
  return {
    records,
    jsonl: input.materializeJsonl === false ? "" : `${records.map((record) => JSON.stringify(record)).join("\n")}\n`,
  };
}

/**
 * Compute export schema 1.0's semantic stream hash for every record before the
 * trailer. The generated timestamp is deliberately normalized away so the same
 * source snapshot has one digest regardless of wall-clock time.
 */
export function projectionStreamHash(records: readonly ProjectionRecord[], boundedMemory = false): string {
  const digest = createHash("sha256");
  records.forEach((record, index) => {
    if (index > 0) digest.update("\n");
    digest.update(JSON.stringify(record.record === "manifest" ? { ...record, generatedAt: null } : record));
    if (boundedMemory && index > 0 && index % BOUNDED_MEMORY_GC_RECORD_INTERVAL === 0) Bun.gc(true);
  });
  return `sha256:${digest.digest("hex")}`;
}

/**
 * One concept->concept authored edge as a projection record.
 *
 * ADR-0021's `statement`/`version` qualifiers are emitted ONLY when the authoring `relations[]`
 * entry carried them, never as explicit nulls. That is what keeps this change additive: a bundle
 * using no relations produces a byte-identical record stream, and therefore an identical export
 * digest, to the one it produced before the qualifiers existed.
 *
 * The record KEY deliberately does not include them. A key identifies which reference this is
 * (source, kind, target, ordinal); re-pinning a relation to a newer `version` is an edit to that
 * reference, not a different reference, and folding the version into the key would make every
 * re-pin look like a delete plus an insert to any consumer diffing two snapshots.
 */
function conceptEdge(
  bundleId: string,
  conceptKeys: ReadonlyMap<string, string>,
  edge: Edge,
  ordinal: number,
): ProjectionRecord {
  const { from, to, kind, target } = edge;
  return {
    record: "edge",
    key: keyFor(bundleId, "concept-edge", from, kind, target, String(ordinal)),
    from: conceptKeys.get(from),
    to: to === null ? null : conceptKeys.get(to),
    kind,
    target,
    ordinal,
    dangling: to === null,
    ...(edge.statement !== undefined ? { statement: edge.statement } : {}),
    ...(edge.version !== undefined ? { version: edge.version } : {}),
    // Two ordinals, deliberately: `ordinal` is this edge's position among ITS SOURCE CONCEPT's
    // edges (every edge has one), while `relationOrdinal` is its position within the authored
    // `relations` list and exists only on an edge a relation produced. The second is what tells a
    // reader that a `supersedes` edge came from a relation rather than the flat reserved field --
    // the two look identical otherwise and are not equivalent for version reporting.
    ...(edge.relationOrdinal !== undefined ? { relationOrdinal: edge.relationOrdinal } : {}),
  };
}

/**
 * The producing adapter's identity, or a refusal.
 *
 * `null` is only reachable when no tracker backend is selected, and that case yields no tasks — so
 * this never fires in practice. It exists because "cannot happen" and "is prevented" are different
 * facts: writing a `null` provenance into a record would be a quieter version of the defect this
 * threading fixed, and an emitted `null` would be accepted by a tolerant reader as readily as a
 * wrong string.
 */
function requireSourceAdapterVersion(value: string | null): string {
  if (value === null) {
    throw new LoreError(
      "validation",
      "a projection with task records needs the producing adapter's sourceAdapterVersion",
      "build the projection from `listTasksWithSource`, which returns the tasks and their origin together",
    );
  }
  return value;
}

function keyFor(...parts: readonly string[]): string {
  return hash(parts.join("\0"));
}

function hash(value: string): string {
  return `sha256:${createHash("sha256").update(value).digest("hex")}`;
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function scalar(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}
