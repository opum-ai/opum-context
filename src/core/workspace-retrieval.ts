/** Indexed/reference retrieval for one explicitly selected workspace. */

import type { BacklogAdapter } from "../adapters/backlog";
import { TempFolderError } from "../adapters/child-answer";
import { GitAnswerError } from "../adapters/git-answer";
import { LoreError, WarningCollector } from "../errors";
import { reconcileLadybugProjection } from "./ladybug-lifecycle";
import {
  isMissingOpenSslLoadError,
  type LadybugIndexedReader,
  type LadybugNativeLoader,
  loadLadybugNativeDriver,
  memoizeLadybugNativeLoader,
  supportsLadybugNative,
} from "./ladybug-native";
import { isIndexedVerificationFailure } from "./ladybug-source";
import { query } from "./query";
import {
  type ReferenceFallbackReason,
  type RetrievalGraph,
  type RetrievalPolicy,
  referenceFallbackMessage,
} from "./retrieval";
import { buildTraversalSnapshot, type TraversalSnapshot, type TraversalSourceRecords } from "./traversal";
import type { WorkspaceRecordProvenance, WorkspaceResultScope } from "./workspace-contract";
import type { WorkspaceProjectedLink, WorkspaceProjection } from "./workspace-projection";
import { assertWorkspaceProjectionSelection, selectWorkspaceProjection } from "./workspace-projection";
import { type LoadWorkspaceProjectionOptions, loadWorkspaceProjection } from "./workspace-source";

export interface WorkspaceRetrievalSelection {
  readonly manifestPath: string;
  readonly memberIds: readonly string[];
}

export interface WorkspaceRetrievalContext {
  readonly scope: WorkspaceResultScope;
  readonly provenanceById: ReadonlyMap<string, WorkspaceRecordProvenance>;
  readonly taskProvenanceById: ReadonlyMap<string, WorkspaceRecordProvenance>;
  readonly links: readonly WorkspaceProjectedLink[];
}

export interface LoadWorkspaceRetrievalOptions {
  readonly root: string;
  readonly selection: WorkspaceRetrievalSelection;
  readonly warnings?: WarningCollector;
  readonly adapter?: BacklogAdapter;
  readonly policy?: RetrievalPolicy;
  readonly platform?: NodeJS.Platform;
  readonly loadNativeDriver?: LadybugNativeLoader;
  readonly sourceOptions?: Omit<
    LoadWorkspaceProjectionOptions,
    "root" | "manifestPath" | "warnings" | "selectionMemberIds"
  >;
  readonly includeTraversal?: boolean;
}

export async function loadWorkspaceRetrievalGraph(options: LoadWorkspaceRetrievalOptions): Promise<RetrievalGraph> {
  const policy = options.policy ?? "auto";
  if (policy === "reference" || !supportsLadybugNative(options.platform)) {
    if (policy === "indexed" && !supportsLadybugNative(options.platform)) throw indexedUnavailable();
    const reference = await loadReference(options);
    if (policy !== "reference") warnReferenceFallback(options.warnings, "unsupported-platform");
    return reference;
  }
  const loadNative = memoizeLadybugNativeLoader(options.loadNativeDriver ?? loadLadybugNativeDriver);
  let latest: WorkspaceProjection | undefined;
  let latestWarnings = new WarningCollector();
  const loadCandidate = async () => {
    const attemptWarnings = new WarningCollector();
    const loaded = await loadWorkspaceProjection({
      root: options.root,
      manifestPath: options.selection.manifestPath,
      warnings: attemptWarnings,
      ...options.sourceOptions,
      selectionMemberIds: options.selection.memberIds,
    });
    // Retain the projection-level assertion as a defensive boundary even though
    // the source loader already checked the parsed manifest before member work.
    assertWorkspaceProjectionSelection(loaded.projection, options.selection.memberIds);
    latest = loaded.projection;
    latestWarnings = attemptWarnings;
    return loaded.projection.ladybugSource;
  };
  try {
    // Load once to resolve the stable workspace key that owns this contained cache.
    await loadCandidate();
    const workspaceSegment = select(latest, []).identity.workspaceKey.replace(/^sha256:/u, "");
    const lifecycle = await reconcileLadybugProjection({
      root: options.root,
      cacheRelRoot: `.lore/cache/workspaces/1/${workspaceSegment}`,
      retainOnlyCurrent: true,
      loadSource: loadCandidate,
      loadNativeDriver: loadNative,
    });
    if (lifecycle.generation === undefined) {
      if (policy === "indexed") throw indexedUnavailable();
      // Announced like any other fallback (LCLI-498): this route returned silently, so its silence
      // was indistinguishable from the indexed path succeeding.
      const reference = referenceFromProjection(select(latest, options.selection.memberIds), options.includeTraversal);
      copyWarnings(latestWarnings, options.warnings);
      warnReferenceFallback(options.warnings, "generation-unavailable");
      return reference;
    }
    const projection = select(latest, options.selection.memberIds);
    const native = await loadNative();
    const reader = native.openLadybugIndexedReader(lifecycle.generation.databasePath, lifecycle.source);
    const indexed = subsetReader(reader, projection, options.selection.memberIds.length > 0);
    const traversal = options.includeTraversal
      ? traversalFor(projection, lifecycle.source, (await reader.readTraversalRecords?.()) ?? lifecycle.source)
      : undefined;
    // The lifecycle may retry source capture. Publish only the last successful
    // attempt's advisories after the indexed reader has opened completely.
    copyWarnings(latestWarnings, options.warnings);
    return {
      graph: projection.graph,
      indexed,
      dispose: () => indexed.close(),
      backend: "indexed",
      provenance: {
        repositoryScopeKey: lifecycle.source.repositoryScopeKey,
        snapshotKey: lifecycle.source.snapshotKey,
        sourceFingerprint: lifecycle.source.sourceFingerprint,
        exportDigest: lifecycle.source.exportDigest,
        gitCommit: null,
      },
      workspace: contextFor(projection),
      ...(traversal !== undefined ? { traversal } : {}),
    };
  } catch (cause) {
    if (policy === "indexed") throw cause;
    // Invalid/missing/conflicting explicit candidates still fail loud here; the
    // reference load applies the same manifest/export validation and never leaks
    // a partial indexed candidate.
    try {
      const reference = await loadReference(options);
      warnReferenceFallback(options.warnings, workspaceFallbackReason(cause, options.platform), cause);
      return reference;
    } catch (referenceFailure) {
      if (referenceFailure instanceof TempFolderError) throw referenceFailure;
      throw cause;
    }
  }
}

async function loadReference(options: LoadWorkspaceRetrievalOptions): Promise<RetrievalGraph> {
  const loaded = await loadWorkspaceProjection({
    root: options.root,
    manifestPath: options.selection.manifestPath,
    warnings: options.warnings,
    ...options.sourceOptions,
    selectionMemberIds: options.selection.memberIds,
  });
  return referenceFromProjection(
    selectWorkspaceProjection(loaded.projection, options.selection.memberIds),
    options.includeTraversal,
  );
}

function referenceFromProjection(projection: WorkspaceProjection, includeTraversal = false): RetrievalGraph {
  return {
    graph: projection.graph,
    backend: "reference",
    workspace: contextFor(projection),
    ...(includeTraversal ? { traversal: traversalFor(projection, projection.ladybugSource) } : {}),
  };
}

function select(projection: WorkspaceProjection | undefined, memberIds: readonly string[]): WorkspaceProjection {
  if (projection === undefined) throw new LoreError("drift", "workspace source was not retained after reconciliation");
  return selectWorkspaceProjection(projection, memberIds);
}

function subsetReader(
  reader: LadybugIndexedReader,
  projection: WorkspaceProjection,
  selectedSubset: boolean,
): LadybugIndexedReader {
  if (!selectedSubset) return reader;
  const readTraversalRecords = reader.readTraversalRecords?.bind(reader);
  return {
    readBundleGraph: async () => projection.graph,
    readConceptBody: async (id) => projection.graph.concepts.get(id)?.body,
    query: async (options) => query(projection.graph, options),
    ...(readTraversalRecords !== undefined ? { readTraversalRecords } : {}),
    close: () => reader.close(),
  };
}

function traversalFor(
  projection: WorkspaceProjection,
  source: WorkspaceProjection["ladybugSource"],
  records: TraversalSourceRecords = source,
): TraversalSnapshot {
  const allowedIds = new Set([...projection.provenanceById.keys(), ...projection.taskProvenanceById.keys()]);
  return buildTraversalSnapshot(source, records, {
    workspace: projection.scope,
    conceptProvenanceById: projection.provenanceById,
    taskProvenanceById: projection.taskProvenanceById,
    allowedIds,
  });
}

function contextFor(projection: WorkspaceProjection): WorkspaceRetrievalContext {
  return {
    scope: projection.scope,
    provenanceById: projection.provenanceById,
    taskProvenanceById: projection.taskProvenanceById,
    links: projection.links,
  };
}

function copyWarnings(from: WarningCollector, to?: WarningCollector): void {
  if (to === undefined) return;
  to.merge(from);
}

/**
 * The workspace advisory for one fallback reason (LCLI-498).
 *
 * The reasons are the SAME closed set repository-local retrieval uses, because they describe the
 * same events; only the word "workspace" differs, so a reader learns one vocabulary rather than two
 * that drift. Adding a reason there adds it here with no change needed, which is the point of
 * deriving the sentence rather than restating it.
 */
function warnReferenceFallback(
  warnings: WarningCollector | undefined,
  reason: ReferenceFallbackReason,
  cause?: unknown,
): void {
  const folder = cause instanceof TempFolderError ? ` (${cause.message})` : "";
  const message = referenceFallbackMessage(reason).replace("indexed retrieval", "indexed workspace retrieval");
  const git = cause instanceof GitAnswerError ? ` (${cause.message})` : "";
  warnings?.add(`${message}${folder}${git}`);
}

/**
 * Classify a workspace fallback cause. Narrower than the repository-local classifier because this
 * path has no preflight/native-reached distinction to draw: everything here happens after the
 * boundary, so the only question is whether the snapshot disagreed with its records.
 */
function workspaceFallbackReason(cause: unknown, platform?: NodeJS.Platform): ReferenceFallbackReason {
  if (cause instanceof LoreError) {
    return cause.type === "validation" && isIndexedVerificationFailure(cause) ? "verification-failed" : "unexpected";
  }
  if (isMissingOpenSslLoadError(cause, platform)) return "openssl-missing";
  return cause instanceof Error ? "driver-unavailable" : "unexpected";
}

function indexedUnavailable(): LoreError {
  return new LoreError(
    "validation",
    "verified indexed workspace retrieval is unavailable",
    "retry after the explicit workspace projection can be rebuilt, or use Lore's automatic in-memory fallback",
  );
}
