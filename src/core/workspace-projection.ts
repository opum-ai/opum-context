/** Compose validated repository-local M6 exports into one namespaced workspace snapshot. */

import type { TaskReadState } from "../adapters/tracker";
import { LoreError } from "../errors";
import { VERSION } from "../meta";
import { type BundleGraph, type Edge, type EdgeKind, toRefList } from "./bundle";
import type { Concept } from "./concept";
import { EXPECTED_LADYBUG_STORAGE_VERSION, EXPECTED_LADYBUG_VERSION } from "./ladybug-native";
import {
  canonicalJson,
  digest,
  type LadybugProjectionSource,
  type ProjectionConceptRecord,
  type ProjectionEdgeRecord,
  type ProjectionTaskRecord,
  prepareLadybugProjectionSource,
} from "./ladybug-source";
import { snapshotBundleState } from "./okf-version";
import {
  PROJECTION_NORMALIZATION_VERSION,
  PROJECTION_SCHEMA_VERSION,
  type ProjectionRecord,
  projectionStreamHash,
} from "./projection";
import { taskReadUnavailableReason } from "./task-read";
import {
  buildWorkspaceIdentity,
  namespaceWorkspaceRecord,
  qualifyWorkspaceId,
  type WorkspaceIdentity,
  type WorkspaceManifest,
  type WorkspaceRecordProvenance,
  type WorkspaceRepositoryIdentity,
  type WorkspaceResultScope,
} from "./workspace-contract";

export interface WorkspaceMemberSource {
  readonly memberId: string;
  readonly root: string;
  readonly source: LadybugProjectionSource;
}

export interface WorkspaceProjectedLink {
  readonly linkId: string;
  readonly kind: string;
  readonly recordKey: string;
  readonly from: WorkspaceRecordProvenance;
  readonly to: WorkspaceRecordProvenance;
}

export interface WorkspaceUnresolvedLink {
  readonly linkId: string;
  readonly reason: string;
}

export interface WorkspaceProjection {
  readonly identity: WorkspaceIdentity;
  readonly scope: WorkspaceResultScope;
  readonly graph: BundleGraph;
  readonly provenanceById: ReadonlyMap<string, WorkspaceRecordProvenance>;
  readonly taskProvenanceById: ReadonlyMap<string, WorkspaceRecordProvenance>;
  readonly links: readonly WorkspaceProjectedLink[];
  readonly unresolvedLinks: readonly WorkspaceUnresolvedLink[];
  /** Why task facts could not be captured for this workspace, when a member's tracker was unreadable. */
  readonly tasksUnavailableReason?: string;
  readonly ladybugSource: LadybugProjectionSource;
}

/** Build a complete deterministic workspace projection from all explicit members. */
export function buildWorkspaceProjection(
  manifest: WorkspaceManifest,
  members: readonly WorkspaceMemberSource[],
): WorkspaceProjection {
  const ordered = [...members].sort((a, b) => compare(a.memberId, b.memberId));
  const tasksUnavailableReason = workspaceTasksUnavailableReason(ordered, manifest);
  const identity = buildWorkspaceIdentity(
    manifest,
    ordered.map(({ memberId, source }) => ({
      memberId,
      repositoryScopeKey: source.repositoryScopeKey,
      bundleId: source.manifest.bundle.id,
      gitCommit: source.manifest.bundle.gitCommit,
      exportDigest: source.exportDigest,
    })),
    tasksUnavailableReason === undefined ? {} : { tasksUnavailableReason },
  );
  const repositoryByMember = new Map(identity.repositories.map((repository) => [repository.memberId, repository]));
  const conceptKeyByMemberSource = new Map<string, string>();
  const taskKeyByMemberSource = new Map<string, string>();
  const conceptProvenanceByMemberId = new Map<string, WorkspaceRecordProvenance>();
  const taskProvenanceByMemberId = new Map<string, WorkspaceRecordProvenance>();
  const provenanceById = new Map<string, WorkspaceRecordProvenance>();
  const taskProvenanceById = new Map<string, WorkspaceRecordProvenance>();
  const concepts: ProjectionConceptRecord[] = [];
  const tasks: ProjectionTaskRecord[] = [];
  const authoredEdges: ProjectionEdgeRecord[] = [];
  const graphEdges: Edge[] = [];
  const graphConcepts = new Map<string, Concept>();
  const tokenEstimates = new Map<string, number>();

  for (const member of ordered) {
    const repository = requiredRepository(repositoryByMember, member.memberId);
    for (const record of member.source.concepts) {
      const qualifiedId = qualifyWorkspaceId(member.memberId, record.id);
      const identityRecord = namespaceWorkspaceRecord(repository, "concept", record.key, record.path);
      const provenance = provenanceFor(repository, "concept", record.id, identityRecord);
      conceptKeyByMemberSource.set(memberRecordKey(member.memberId, record.key), identityRecord.workspaceRecordKey);
      conceptProvenanceByMemberId.set(memberRecordKey(member.memberId, record.id), provenance);
      provenanceById.set(qualifiedId, provenance);
      concepts.push({
        ...record,
        key: identityRecord.workspaceRecordKey,
        id: qualifiedId,
        path: `workspace/${member.memberId}/${record.path}`,
      });
      graphConcepts.set(qualifiedId, {
        id: qualifiedId,
        path: `workspace/${member.memberId}/${record.path}`,
        type: record.type,
        frontmatter: record.frontmatter,
        body: record.body,
      });
      tokenEstimates.set(qualifiedId, record.tokenEstimate);
    }
    for (const record of member.source.tasks) {
      const qualifiedId = qualifyWorkspaceId(member.memberId, record.id);
      const identityRecord = namespaceWorkspaceRecord(repository, "task", record.key, null);
      const provenance = provenanceFor(repository, "task", record.id, identityRecord);
      taskKeyByMemberSource.set(memberRecordKey(member.memberId, record.key), identityRecord.workspaceRecordKey);
      taskProvenanceByMemberId.set(memberRecordKey(member.memberId, record.id), provenance);
      taskProvenanceById.set(qualifiedId, provenance);
      tasks.push({ ...record, key: identityRecord.workspaceRecordKey, id: qualifiedId });
    }
  }

  for (const member of ordered) {
    const repository = requiredRepository(repositoryByMember, member.memberId);
    const source = member.source;
    const conceptIdByKey = new Map(
      source.concepts.map((record) => [record.key, qualifyWorkspaceId(member.memberId, record.id)]),
    );
    for (const record of source.authoredEdges) {
      const identityRecord = namespaceWorkspaceRecord(repository, "authored-edge", record.key, null);
      const from = conceptKeyByMemberSource.get(memberRecordKey(member.memberId, record.from));
      const to =
        record.to === null
          ? null
          : (record.kind === "task" ? taskKeyByMemberSource : conceptKeyByMemberSource).get(
              memberRecordKey(member.memberId, record.to),
            );
      if (from === undefined || (record.to !== null && to === undefined)) {
        invalidWorkspace(`member ${member.memberId} contains an edge with an unknown endpoint`);
      }
      authoredEdges.push({
        ...record,
        key: identityRecord.workspaceRecordKey,
        from,
        to: to ?? null,
        target: record.dangling ? record.target : qualifyWorkspaceId(member.memberId, record.target),
        workspaceSourceRecordKey: record.key,
      });
      if (record.kind !== "task") {
        const graphFrom = conceptIdByKey.get(record.from);
        const graphTo = record.to === null ? null : conceptIdByKey.get(record.to);
        if (graphFrom === undefined || (record.to !== null && graphTo === undefined)) {
          invalidWorkspace(`member ${member.memberId} contains a concept edge with an unknown endpoint`);
        }
        graphEdges.push({
          from: graphFrom,
          to: graphTo ?? null,
          kind: record.kind as EdgeKind,
          target: record.dangling ? record.target : qualifyWorkspaceId(member.memberId, record.target),
        });
      }
    }
  }

  const links: WorkspaceProjectedLink[] = [];
  const unresolvedLinks: WorkspaceUnresolvedLink[] = [];
  const sourceByMember = new Map(ordered.map((member) => [member.memberId, member.source]));
  for (const link of identity.links) {
    const fromMap = link.source.from.kind === "concept" ? conceptProvenanceByMemberId : taskProvenanceByMemberId;
    const toMap = link.source.to.kind === "concept" ? conceptProvenanceByMemberId : taskProvenanceByMemberId;
    const from = fromMap.get(memberRecordKey(link.source.from.memberId, link.source.from.id));
    const to = toMap.get(memberRecordKey(link.source.to.memberId, link.source.to.id));
    const unresolved: string[] = [];
    if (from === undefined) {
      const reason = unresolvedTaskEndpointReason(link.source.from, sourceByMember);
      if (reason === undefined) {
        invalidWorkspace(`explicit link ${link.linkId} names an endpoint absent from the selected exports`);
      }
      unresolved.push(
        `task ${qualifyWorkspaceId(link.source.from.memberId, link.source.from.id)} could not be resolved: ${reason}`,
      );
    }
    if (to === undefined) {
      const reason = unresolvedTaskEndpointReason(link.source.to, sourceByMember);
      if (reason === undefined) {
        invalidWorkspace(`explicit link ${link.linkId} names an endpoint absent from the selected exports`);
      }
      unresolved.push(
        `task ${qualifyWorkspaceId(link.source.to.memberId, link.source.to.id)} could not be resolved: ${reason}`,
      );
    }
    if (unresolved.length > 0) {
      unresolvedLinks.push({
        linkId: link.linkId,
        reason: `explicit workspace link ${link.linkId} was not resolved: ${unresolved.join("; ")}`,
      });
      continue;
    }
    const resolvedFrom = from as WorkspaceRecordProvenance;
    const resolvedTo = to as WorkspaceRecordProvenance;
    links.push({
      linkId: link.linkId,
      kind: link.source.kind,
      recordKey: link.workspaceLinkKey,
      from: resolvedFrom,
      to: resolvedTo,
    });
    authoredEdges.push({
      record: "edge",
      key: link.workspaceLinkKey,
      from: resolvedFrom.recordKey,
      to: resolvedTo.recordKey,
      kind: link.source.to.kind === "task" ? "task" : "link",
      target: qualifyWorkspaceId(link.source.to.memberId, link.source.to.id),
      ordinal: authoredEdges.length,
      dangling: false,
      workspaceFromKind: link.source.from.kind,
      workspaceToKind: link.source.to.kind,
      workspaceLinkKind: link.source.kind,
      workspaceSourceRecordKey: link.linkId,
    });
    // Context/graph topology is concept-only today. Preserve every exact
    // authored endpoint in the projection while adding a structural edge only
    // when both endpoints are concepts.
    if (link.source.from.kind === "concept" && link.source.to.kind === "concept") {
      graphEdges.push({
        from: qualifyWorkspaceId(link.source.from.memberId, link.source.from.id),
        to: qualifyWorkspaceId(link.source.to.memberId, link.source.to.id),
        kind: "link",
        target: qualifyWorkspaceId(link.source.to.memberId, link.source.to.id),
      });
    }
  }

  concepts.sort((a, b) => compare(a.id, b.id));
  tasks.sort((a, b) => compare(a.id.toLowerCase(), b.id.toLowerCase()) || compare(a.id, b.id));
  graphEdges.sort((a, b) => compare(a.from, b.from) || compare(a.to ?? "", b.to ?? "") || compare(a.kind, b.kind));
  const manifestRecord: ProjectionRecord = {
    record: "manifest",
    // The CONSTANTS, never literals (LCLI-476). These were hard-coded `"1.0"`/`"1"` while the task
    // records below them come from the same shared shape the real exporter emits -- so the moment
    // that shape gained a field, this manifest was announcing a version it no longer produced. A
    // synthesized manifest that names a version it does not emit is the exact defect this release
    // exists to remove, and it is invisible precisely because a tolerant reader accepts it.
    schemaVersion: PROJECTION_SCHEMA_VERSION,
    bundle: { id: identity.workspaceKey, okfVersion: "workspace/1", docsRoot: "workspace", gitCommit: null },
    exporter: { name: "lore", version: VERSION },
    generatedAt: null,
    normalizationVersion: PROJECTION_NORMALIZATION_VERSION,
  };
  const semanticRecords: ProjectionRecord[] = [manifestRecord, ...concepts, ...authoredEdges, ...tasks];
  const trailer: ProjectionRecord = {
    record: "trailer",
    recordCount: semanticRecords.length,
    streamHash: projectionStreamHash(semanticRecords),
  };
  const records = [...semanticRecords, trailer];
  const identityBytes = canonicalJson(identity);
  const taskRead = workspaceTaskRead(ordered);
  const ladybugSource = prepareLadybugProjectionSource({
    projection: { records, jsonl: `${records.map((record) => JSON.stringify(record)).join("\n")}\n` },
    inventory: [
      {
        path: "workspace.identity.json",
        byteLength: Buffer.byteLength(identityBytes),
        byteHash: digest(identityBytes),
      },
    ],
    profileInventory: [],
    ladybugVersion: EXPECTED_LADYBUG_VERSION,
    ladybugStorageVersion: EXPECTED_LADYBUG_STORAGE_VERSION,
    loreVersion: VERSION,
    warnings: ordered.flatMap((member) => member.source.warnings.map((warning) => `[${member.memberId}] ${warning}`)),
    ...(taskRead === undefined ? {} : { taskRead }),
  });
  const scope = scopeFor(manifest, identity);
  return {
    identity,
    scope,
    graph: workspaceGraph(graphConcepts, graphEdges, tokenEstimates),
    provenanceById,
    taskProvenanceById,
    links,
    unresolvedLinks,
    ...(tasksUnavailableReason === undefined ? {} : { tasksUnavailableReason }),
    ladybugSource,
  };
}

export function selectWorkspaceProjection(
  projection: WorkspaceProjection,
  memberIds: readonly string[],
): WorkspaceProjection {
  assertWorkspaceProjectionSelection(projection, memberIds);
  if (memberIds.length === 0) return projection;
  const requested = new Set(memberIds);
  const selected = projection.identity.repositories.filter((repository) => requested.has(repository.memberId));
  const allowed = new Set(selected.map((repository) => repository.memberId));
  const concepts = new Map([...projection.graph.concepts].filter(([id]) => allowed.has(memberOfQualifiedId(id))));
  const provenanceById = new Map([...projection.provenanceById].filter(([, value]) => allowed.has(value.memberId)));
  const taskProvenanceById = new Map(
    [...projection.taskProvenanceById].filter(([, value]) => allowed.has(value.memberId)),
  );
  const edges = projection.graph.edges.filter(
    (edge) => concepts.has(edge.from) && (edge.to === null || concepts.has(edge.to)),
  );
  const tokens = new Map([...concepts].map(([id]) => [id, projection.graph.tokenEstimate(id)]));
  return {
    ...projection,
    scope: {
      ...projection.scope,
      repositories: projection.scope.repositories.filter((repo) => allowed.has(repo.memberId)),
    },
    graph: workspaceGraph(concepts, edges, tokens),
    provenanceById,
    taskProvenanceById,
    links: projection.links.filter((link) => allowed.has(link.from.memberId) && allowed.has(link.to.memberId)),
  };
}

/** Validate an explicit repository subset without constructing or activating a backend. */
export function assertWorkspaceProjectionSelection(
  projection: WorkspaceProjection,
  memberIds: readonly string[],
): void {
  assertWorkspaceSelection(
    new Set(projection.identity.repositories.map((repository) => repository.memberId)),
    memberIds,
  );
}

/** Validate an explicit repository subset from the manifest before loading any member source. */
export function assertWorkspaceManifestSelection(manifest: WorkspaceManifest, memberIds: readonly string[]): void {
  assertWorkspaceSelection(new Set(manifest.members.map((member) => member.memberId)), memberIds);
}

function assertWorkspaceSelection(known: ReadonlySet<string>, memberIds: readonly string[]): void {
  if (memberIds.length === 0) return;
  const requested = new Set(memberIds);
  if (requested.size !== memberIds.length) invalidWorkspace("repository selectors must be unique");
  for (const memberId of requested) if (!known.has(memberId)) invalidWorkspace(`unknown workspace member ${memberId}`);
}

function scopeFor(manifest: WorkspaceManifest, identity: WorkspaceIdentity): WorkspaceResultScope {
  return {
    schemaVersion: "lore-workspace-result-scope/1",
    workspaceId: manifest.workspaceId,
    workspaceKey: identity.workspaceKey,
    snapshotKey: identity.snapshotKey,
    repositories: identity.repositories.map((repository) => repositoryResult(repository)),
  };
}

function provenanceFor(
  repository: WorkspaceRepositoryIdentity,
  recordKind: WorkspaceRecordProvenance["recordKind"],
  sourceId: string,
  record: ReturnType<typeof namespaceWorkspaceRecord>,
): WorkspaceRecordProvenance {
  return {
    ...repositoryResult(repository),
    recordKind,
    recordKey: record.workspaceRecordKey,
    sourceRecordKey: record.sourceRecordKey,
    sourceKey: record.workspaceSourceKey,
    sourcePath: record.sourcePath,
    sourceId,
  };
}

function repositoryResult(repository: WorkspaceRepositoryIdentity) {
  return {
    memberId: repository.memberId,
    repositoryKey: repository.repositoryKey,
    repositoryScopeKey: repository.source.repositoryScopeKey,
    bundleKey: repository.bundleKey,
    bundleId: repository.source.bundleId,
    commitKey: repository.commitKey,
    gitCommit: repository.source.gitCommit,
    exportKey: repository.exportKey,
    exportDigest: repository.source.exportDigest,
  };
}

function workspaceGraph(
  concepts: ReadonlyMap<string, Concept>,
  edges: readonly Edge[],
  tokens: ReadonlyMap<string, number>,
): BundleGraph {
  let total: number | undefined;
  return {
    state: snapshotBundleState("workspace/1"),
    concepts,
    edges,
    tokenEstimate(id?: string): number {
      if (id === undefined) {
        total ??= [...tokens.values()].reduce((sum, value) => sum + value, 0);
        return total;
      }
      const value = tokens.get(id);
      if (value === undefined) throw new LoreError("not_found", `concept "${id}" is not in the workspace`);
      return value;
    },
  };
}

function requiredRepository(
  repositories: ReadonlyMap<string, WorkspaceRepositoryIdentity>,
  memberId: string,
): WorkspaceRepositoryIdentity {
  const repository = repositories.get(memberId);
  if (repository === undefined) invalidWorkspace(`identity is missing member ${memberId}`);
  return repository;
}

function memberRecordKey(memberId: string, value: string): string {
  return `${memberId}\0${value}`;
}

function memberOfQualifiedId(id: string): string {
  return id.slice(0, id.indexOf("::"));
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Aggregate member task-read state so a workspace rebuilds when a tracker recovers (OCTX-960). */
function workspaceTaskRead(members: readonly WorkspaceMemberSource[]): TaskReadState | undefined {
  for (const member of members) {
    if (member.source.taskRead?.status === "unavailable") return member.source.taskRead;
  }
  for (const member of members) {
    if (member.source.taskRead?.status === "not-configured") return { status: "not-configured" };
  }
  return undefined;
}

/**
 * Why a workspace snapshot cannot claim to hold every task fact: a member whose tracker failed, or
 * a member with no Tasks workspace yet that some task link (page or manifest) would need (OCTX-960).
 */
function workspaceTasksUnavailableReason(
  members: readonly WorkspaceMemberSource[],
  manifest: WorkspaceManifest,
): string | undefined {
  const reasons: string[] = [];
  for (const member of members) {
    const linksPresent =
      member.source.concepts.some(
        (record) =>
          toRefList(record.frontmatter.tasks, snapshotBundleState(member.source.manifest.bundle.okfVersion).okfVersion)
            .length > 0,
      ) ||
      manifest.links.some(
        (link) =>
          (link.from.memberId === member.memberId && link.from.kind === "task") ||
          (link.to.memberId === member.memberId && link.to.kind === "task"),
      );
    const reason = taskReadUnavailableReason(member.source.taskRead, linksPresent);
    if (reason !== undefined) reasons.push(`${member.memberId}: ${reason}`);
  }
  return reasons.length === 0 ? undefined : reasons.join("; ");
}

/**
 * Why a manifest link's task endpoint is absent: only a task whose member's tasks could not be read
 * is excused, with that member's own tracker reason (OCTX-960). A readable tracker's missing task is
 * still an invalid manifest endpoint.
 */
function unresolvedTaskEndpointReason(
  endpoint: { readonly memberId: string; readonly kind: "concept" | "task"; readonly id: string },
  sourceByMember: ReadonlyMap<string, LadybugProjectionSource>,
): string | undefined {
  if (endpoint.kind !== "task") return undefined;
  const taskRead = sourceByMember.get(endpoint.memberId)?.taskRead;
  return taskReadUnavailableReason(taskRead, true);
}

function invalidWorkspace(message: string): never {
  throw new LoreError(
    "validation",
    `workspace projection is invalid: ${message}`,
    "fix the explicit workspace manifest or selected repository exports",
  );
}
