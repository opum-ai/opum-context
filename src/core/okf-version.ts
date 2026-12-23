/**
 * okf-version.ts — the typed negotiation seam for bundle-level OKF semantics.
 *
 * A producer profile declares one version lore knows how to emit. A consumed bundle declares its
 * target independently on the bundle-root `index.md`; that declaration, not the local profile,
 * selects read/check/template semantics. Missing declarations are classified explicitly as legacy
 * 0.1, while a future version is consumed best-effort with current 0.3 semantics as OKF §12 asks.
 */

import { LoreError } from "../errors";

/** Every OKF semantic version this lore build knows about, supported or not. */
export const KNOWN_OKF_VERSIONS = ["0.1", "0.2", "0.3"] as const;

/** One known OKF semantic version. */
export type OkfVersion = (typeof KNOWN_OKF_VERSIONS)[number];

/** The OKF versions this lore build can emit and model exactly. */
export const SUPPORTED_OKF_VERSIONS: readonly OkfVersion[] = KNOWN_OKF_VERSIONS;

/** The version emitted by the built-in profile and assumed when a caller omits a version. */
export const DEFAULT_OKF_VERSION: OkfVersion = "0.2";

/** The version whose rules apply when a bundle declares a version this build does not support. */
export const FALLBACK_OKF_VERSION: OkfVersion = "0.3";

/** The compatibility version assigned to an unstamped pre-negotiation bundle. */
export const LEGACY_OKF_VERSION: OkfVersion = "0.1";

/** How the effective version was obtained. This prevents a missing declaration becoming invisible. */
export type BundleVersionSource = "declared" | "legacy-missing" | "future-best-effort";

/** Typed state threaded through bundle, schema, template, and check layers. */
export interface BundleState {
  /** The supported semantics lore applies to this bundle. */
  readonly okfVersion: OkfVersion;
  /** How those semantics were selected. */
  readonly source: BundleVersionSource;
  /** The authored value for a future version; absent for declared-supported and missing cases. */
  readonly declaredVersion?: string;
}

/** The frontmatter key that carries Lore's derived Backlog task-progress rollup. */
export type TaskRollupField = "status" | "lore_task_status";

/** The OKF rules that vary by bundle version, named so callers never compare version text. */
export interface OkfCapabilities {
  readonly taskRollupField: TaskRollupField;
  readonly sourceReferences: boolean;
  /** Whether the built-in profile declares Attested Computation and its `new` stub; contract validation follows provenanceFields. */
  readonly attestedComputation: boolean;
  readonly staleAfter: boolean;
  /** Whether frontmatter provenance and computation fields are validated and also present in the editor schema. */
  readonly provenanceFields: boolean;
  readonly lifecycleStatusOnEveryType: boolean;
  readonly generatedProvenance: boolean;
  /** Whether a malformed optional frontmatter field is an error or a warning. */
  readonly optionalFieldProblem: "error" | "warning";
  /** Which YAML 1.2 schema reads frontmatter: Lore's JSON schema or YAML core. */
  readonly yamlSchema: "json" | "core";
  /** Whether the frontmatter fences must be exactly "---", with nothing after them. */
  readonly exactFences: boolean;
  /** Whether a concept file without a type is an error or skipped. */
  readonly typelessFile: "error" | "skip";
  /** Whether reserved files such as index.md and log.md are concepts. */
  readonly reservedFilesAreConcepts: boolean;
  /** Whether dot-prefixed paths belong to the bundle. */
  readonly dotPathsAreBundle: boolean;
  /** Which path syntax link fields hold: Lore refs or OKF paths. */
  readonly pathFields: "lore-refs" | "okf-paths";
  /** Whether stale_after is compared by whole day or exact instant. */
  readonly staleAfterPrecision: "day" | "instant";
  /** Whether check applies OKF 0.3's extra format rules for log.md and index.md; other checks of these files run for every version. */
  readonly checksLogAndIndex: boolean;
  /** Whether YAML 1.1 boolean scalars are linted as an error or a warning. */
  readonly yaml11BooleanLint: "error" | "warning";
  /** Whether frontmatter writes replace the whole block or only edited keys. */
  readonly frontmatterWrites: "whole-block" | "edited-keys";
  /** Whether log.md groups its lines by folder or by date. */
  readonly logFormat: "folder" | "dated";
  /** What sync does with an index.md that has no lore markers: append a block, or leave the file alone. */
  readonly indexWithoutMarkers: "append" | "leave";
  /** Whether index entries carry descriptions. */
  readonly indexDescriptions: boolean;
  /** Which frontmatter key holds the summary: summary or description. */
  readonly summaryKey: "summary" | "description";
  /** Whether the root index.md carries a type field. */
  readonly rootIndexHasType: boolean;
}

/**
 * One complete row per known OKF version; versions with equal behavior still spell out every field.
 * Callers choose behaviour from these named rows rather than comparing version text.
 * Some capability rows are read only once their slice lands.
 */
export const OKF_CAPABILITIES: Readonly<Record<OkfVersion, OkfCapabilities>> = {
  "0.1": {
    taskRollupField: "status",
    sourceReferences: false,
    attestedComputation: false,
    staleAfter: false,
    provenanceFields: false,
    lifecycleStatusOnEveryType: false,
    generatedProvenance: false,
    optionalFieldProblem: "error",
    yamlSchema: "json",
    exactFences: false,
    typelessFile: "error",
    reservedFilesAreConcepts: true,
    dotPathsAreBundle: true,
    pathFields: "lore-refs",
    staleAfterPrecision: "day",
    checksLogAndIndex: false,
    yaml11BooleanLint: "error",
    frontmatterWrites: "whole-block",
    logFormat: "folder",
    indexWithoutMarkers: "append",
    indexDescriptions: false,
    summaryKey: "summary",
    rootIndexHasType: true,
  },
  "0.2": {
    taskRollupField: "lore_task_status",
    sourceReferences: true,
    attestedComputation: true,
    staleAfter: true,
    provenanceFields: true,
    lifecycleStatusOnEveryType: true,
    generatedProvenance: true,
    optionalFieldProblem: "error",
    yamlSchema: "json",
    exactFences: false,
    typelessFile: "error",
    reservedFilesAreConcepts: true,
    dotPathsAreBundle: true,
    pathFields: "lore-refs",
    staleAfterPrecision: "day",
    checksLogAndIndex: false,
    yaml11BooleanLint: "error",
    frontmatterWrites: "whole-block",
    logFormat: "folder",
    indexWithoutMarkers: "append",
    indexDescriptions: false,
    summaryKey: "summary",
    rootIndexHasType: true,
  },
  "0.3": {
    taskRollupField: "lore_task_status",
    sourceReferences: true,
    attestedComputation: true,
    staleAfter: true,
    provenanceFields: true,
    lifecycleStatusOnEveryType: true,
    generatedProvenance: true,
    optionalFieldProblem: "warning",
    yamlSchema: "core",
    exactFences: true,
    typelessFile: "skip",
    reservedFilesAreConcepts: false,
    dotPathsAreBundle: false,
    pathFields: "okf-paths",
    staleAfterPrecision: "instant",
    checksLogAndIndex: true,
    yaml11BooleanLint: "warning",
    frontmatterWrites: "edited-keys",
    logFormat: "dated",
    indexWithoutMarkers: "leave",
    indexDescriptions: true,
    summaryKey: "description",
    rootIndexHasType: false,
  },
};

/** The named rules for one OKF version. */
export function okfCapabilities(version: OkfVersion): OkfCapabilities {
  return OKF_CAPABILITIES[version];
}

/**
 * Select the task-progress field without ever translating its value into OKF lifecycle state.
 * OKF 0.1 predates the collision and keeps Lore's historical `status` contract; OKF 0.2 reserves
 * `status` for `draft | stable | deprecated`, so the derived rollup moves to a Lore-owned key.
 */
export function taskRollupFieldFor(version: OkfVersion): TaskRollupField {
  return okfCapabilities(version).taskRollupField;
}

/** A deterministic diagnostic produced while negotiating a consumed bundle. */
export interface BundleVersionIssue {
  readonly severity: "error" | "warning";
  readonly message: string;
}

/** A resolved state plus diagnostics; error issues mean a command must fail validation. */
export interface BundleStateResolution {
  readonly state: BundleState;
  readonly issues: readonly BundleVersionIssue[];
}

/** Narrow an arbitrary value to an exactly-supported version. */
export function isSupportedOkfVersion(value: unknown): value is OkfVersion {
  return typeof value === "string" && (SUPPORTED_OKF_VERSIONS as readonly string[]).includes(value);
}

/**
 * Parse the producer target from `.lore/profile.*`. Producers may emit only versions this build
 * understands exactly; unlike consumption, best-effort future-version output would manufacture a
 * contract lore cannot honor and therefore fails as a validation error (exit 6).
 */
export function requireSupportedOkfVersion(value: unknown, key: string, source: string): OkfVersion {
  if (isSupportedOkfVersion(value)) {
    return value;
  }
  throw new LoreError(
    "validation",
    `${source}: ${key} must be one of ${SUPPORTED_OKF_VERSIONS.map((version) => JSON.stringify(version)).join(", ")}`,
    `set ${key} to a supported OKF version`,
    { key, value },
  );
}

/**
 * Whether an unsupported `okf_version` string names a version at or newer than 0.3: an optional
 * `v` then major.minor, so "0.3.0", "0.4" and "1.0" are future-or-0.3 while "0.2.0", "v0.2",
 * "0.1.5" and "draft" are not.
 */
function isOkf03OrNewer(value: string): boolean {
  const match = /^v?(\d+)\.(\d+)/.exec(value);
  if (match === null) return false;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  return major > 0 || minor >= 3;
}

/**
 * Resolve bundle semantics from the root index frontmatter mapping.
 *
 * - Missing root/frontmatter/key is explicitly typed as legacy 0.1.
 * - A supported string is authoritative and clean.
 * - An unknown string whose number is 0.3 or newer uses current 0.3 semantics with an explicit
 *   best-effort warning (OKF §12); any other unknown string keeps the 0.2 rules, as before 0.3,
 *   and the warning names the rules actually applied.
 * - A present non-string/empty value is malformed and produces an error issue; it keeps the
 *   default rules rather than the future-version fallback.
 */
export function resolveBundleState(rootFrontmatter: Record<string, unknown> | null): BundleStateResolution {
  if (rootFrontmatter === null || !Object.hasOwn(rootFrontmatter, "okf_version")) {
    return {
      state: { okfVersion: LEGACY_OKF_VERSION, source: "legacy-missing" },
      issues: [],
    };
  }

  const value = rootFrontmatter.okf_version;
  if (isSupportedOkfVersion(value)) {
    return { state: { okfVersion: value, source: "declared" }, issues: [] };
  }
  if (typeof value === "string" && value.trim() !== "") {
    const applied = isOkf03OrNewer(value) ? FALLBACK_OKF_VERSION : DEFAULT_OKF_VERSION;
    return {
      state: { okfVersion: applied, source: "future-best-effort", declaredVersion: value },
      issues: [
        {
          severity: "warning",
          message: `bundle declares unsupported okf_version ${JSON.stringify(value)}; applying best-effort ${applied} semantics`,
        },
      ],
    };
  }
  return {
    state: { okfVersion: DEFAULT_OKF_VERSION, source: "future-best-effort" },
    issues: [
      {
        severity: "error",
        message: `bundle-root index.md okf_version must be a non-empty string, got ${describeValue(value)}`,
      },
    ],
  };
}

/** Stable, bounded diagnostic rendering for malformed scalar values. */
function describeValue(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "a list";
  if (typeof value === "object") return "a mapping";
  return `${typeof value} ${JSON.stringify(value)}`;
}

/**
 * The semantics for a projection stored in a snapshot. A workspace manifest carries
 * `"workspace/1"`, which is not an OKF version, so a workspace snapshot keeps the default rules;
 * any other stored version resolves as a bundle declaration would.
 */
export function snapshotBundleState(version: string): BundleState {
  return version === "workspace/1"
    ? { okfVersion: DEFAULT_OKF_VERSION, source: "future-best-effort", declaredVersion: version }
    : resolveBundleState({ okf_version: version }).state;
}

/**
 * Whether an authored `okf_version` value, read as a declaration, selects OKF path fields: true
 * for a declared OKF 0.3 bundle and for an unknown newer version consumed with 0.3 rules; false
 * for 0.1, 0.2, an unknown older version consumed with 0.2 rules, a missing value and a malformed one.
 */
export function declaresOkfPaths(value: unknown): boolean {
  if (value === undefined) return false;
  return okfCapabilities(resolveBundleState({ okf_version: value }).state.okfVersion).pathFields === "okf-paths";
}
