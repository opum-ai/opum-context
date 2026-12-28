/**
 * commands/check.ts — `lore check [paths…]`: the read-only coherence drift gate.
 *
 * The thin, side-effecting layer over the pure {@link checkBundle} engine (ADR-0007,
 * cli-surface §check): it parses the command's own arguments, **discovers** the bundle's
 * markdown files (a default whole-bundle walk of `docs/`, or the explicit `[paths…]` a CI
 * step passes), reads their bytes, asks core for the link/anchor + portability findings,
 * renders the report, and returns the exit code. All file discovery and I/O live here; all
 * judgement lives in `core/check.ts`.
 *
 * `check` is a **gate**, so a coherence failure is not a thrown {@link LoreError}: it emits
 * the full `check.report` on stdout and then *returns* exit `6` when any broken bundle-scoped
 * link or rotted anchor exists (or any warning under `--strict`), and likewise when a document is
 * missing a required section or field `lore validate` reports (LCLI-606, OPAG-425 R11: the same
 * per-file rules, under validate's rule names, for every type). Unknown-type and portability
 * findings alone are advisory and do not fail the gate by default (ADR-0007) — unless the active
 * profile opts an unknown type out of that tolerance with `[profile] strict_types = true`
 * (LCLI-538), in which case it is an unconditional error regardless of `--strict`; see
 * {@link import("../core/profile").Profile.strictTypes}. Only a *usage* error
 * (bad flag) or an *I/O* failure (an unreadable path) throws, funneling through the router's
 * one error seam like every command.
 *
 * Scope: bundle-scoped link/anchor validation, the informational skipped-out-of-bundle link count,
 * portability lint, and OKF `stale_after` evaluation (now including MDX-hazard and
 * filename-portability findings, LORE-48) are deterministic once the command layer supplies the
 * explicit `--as-of` date or date-time with an offset, or HEAD's recorded commit date.
 * Task-progress reconciliation and managed-block drift (LORE-27) reuse the exact pure
 * engines `lore sync` writes with ({@link reconcileStatus}, {@link regenerateTaskBlock}, via the
 * `commands/reconcile-shared.ts` gather shared with `sync`) but only diff against disk — this
 * command never writes. Status drift is **always an error**; drift confined to a lone
 * `<!-- lore:tasks -->` block is a **warning** by default and gates under `--strict` (DEC-282
 * item 3, LCLI-793): a tracker write can stale that region and the tracker cannot rewrite it, so
 * only drift confined to it softens — every other drift rule stays an error in both modes.
 * Finally, the **opt-in** `--external` URL liveness probe: the one non-deterministic, network-
 * touching path, kept out of the gate entirely (advisory only, never changes the exit code — not
 * even under `--strict`, ADR-0007) with its IO living here, never in pure `core/` (ADR-0014).
 */

import { lookup as dnsLookup } from "node:dns/promises";
import { type Dirent, existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, posix, relative, sep } from "node:path";
import type { BacklogAdapter } from "../adapters/backlog";
import { dataPath } from "../adapters/data-directory";
import { gitTrackedState, resolveHeadCommitDate } from "../adapters/git";
import type { IgnoredEntries } from "../adapters/git-names";
import { measureAgentProfileCapacity } from "../core/agent-context";
import {
  AGENT_PROFILES_DIR,
  type AgentProfile,
  loadAgentProfiles,
  validateAgentProfileReferences,
} from "../core/agent-profile";
import {
  type BundleGraph,
  effectiveProfileFor,
  loadBundle,
  loadBundleState,
  profileForSchemas,
  walkFiles,
} from "../core/bundle";
import {
  type AgentProfileCounts,
  agentProfileCapacityFindings,
  agentProfilePinCapacityFindings,
  bodyTextForState,
  type CheckFinding,
  type CheckInputFile,
  type CheckReport,
  checkBundle,
  classifyAddress,
  collectExternalLinks,
  type ExternalLink,
  hasConceptType,
  hasDateSensitiveCheckRules,
  indexDriftFindings,
  isAddressLiteral,
  isAdviceOnlyFinding,
  isDotPath,
  isIndeterminateFinding,
  linksInto,
  okfInstant,
  reconcileDriftFindings,
  schemaDriftFindings,
  tallySeverity,
  taskStatusEnumInheritedFindings,
} from "../core/check";
import { inStartedName } from "../core/command-name";
import {
  type Concept,
  hasNonMappingFrontmatter,
  hasStrayFrontmatterFence,
  parseConcept,
  tryReadDeclaredFrontmatter,
  tryReadFrontmatter,
} from "../core/concept";
import { generateIndexes } from "../core/indexes";
import { isReservedPath } from "../core/okf-paths";
import {
  type BundleState,
  type BundleVersionIssue,
  declaresOkfPaths,
  type OkfVersion,
  okfCapabilities,
  resolveBundleState,
  taskRollupFieldFor,
} from "../core/okf-version";
import { compareCodeUnits } from "../core/order";
import {
  activeProfilePath,
  loadProfile,
  PROFILE_REL_PATH,
  type Profile,
  profileForBundle,
  profileTypeDeclaresField,
} from "../core/profile";
import { DOCS_DIR, RESERVED_STEMS } from "../core/scaffold";
import {
  canonicalType,
  emitSchemaFiles,
  genericSpellingMessage,
  isGenericSpelling,
  profileDigest,
  SCHEMAS_DIR,
  unknownTypeHint,
} from "../core/schema";
import {
  type SingletonCandidate,
  type SourceRead,
  singletonFindings,
  TYPE_SHAPE_RULE,
  type TypeRule,
  typeRuleFor,
} from "../core/type-rules";
import {
  isYaml11BooleanFinding,
  isYamlIndicatorFinding,
  notConceptReason,
  strayFenceMessage,
  validateConceptText,
} from "../core/validate";
import {
  ANSI,
  EXIT_CODES,
  EXIT_OK,
  errnoCode,
  ioError,
  LoreError,
  paint,
  stripAnsiAndControls,
  WarningCollector,
  type Writer,
} from "../errors";
import { VERSION } from "../meta";
import { emit, type OutputContext, type Renderable } from "../output";
import { constitutionPathFor } from "./agent-governance";
import { parseCommandArgs, singleOptionValue } from "./args";
import { bundleOfTarget, declaredVersionOf, docsStateOf, isOkf03State, pageStateOf } from "./bundle-of";
import { canonicalIdentity, gitIgnoredEntries, readIndexBytes, readSource, toRepoRelative } from "./discover";
import { dedupeTaskIds, defaultAdapter } from "./link";
import {
  declaresTasks,
  gatherReconciliation,
  linkedConcepts,
  mapWithConcurrency,
  type ReconcileConfig,
  type RollupResolution,
  resolveReconcileConfig,
  resolveRollupDetails,
  taskBlockConcepts,
} from "./reconcile-shared";
import { readVersionAsCheck } from "./writer-version";

/**
 * A minimal fetch — the global `fetch` satisfies it, and tests inject a deterministic fake.
 * `redirect` (when passed `"manual"`) asks the implementation NOT to auto-follow a 3xx; the
 * response then carries `location` (the raw `Location` header, if any) so the caller — LORE-71's
 * SSRF guard — can re-validate the redirect's destination before deciding whether to follow it
 * itself. Both are optional so every pre-existing fake (which only ever returns `{ ok, status }`
 * and never redirects) still satisfies the type unchanged.
 */
export type FetchLike = (
  url: string,
  init?: { signal?: AbortSignal; redirect?: "manual" },
) => Promise<{ ok: boolean; status: number; location?: string | null }>;

/**
 * Resolves a hostname to its IP address(es) — the injectable DNS seam LORE-71's SSRF guard uses
 * to classify a URL's REAL destination before fetching it (a hostname alone reveals nothing; an
 * attacker-controlled DNS record is exactly what needs checking). Defaults to real `node:dns`;
 * tests inject a fake so a "this hostname resolves to a blocked address" case needs no live DNS.
 */
export type ResolveHost = (hostname: string) => Promise<readonly string[]>;

/** Options for {@link runCheck}; `root`, the streams, and `fetch` are injectable for tests. */
export interface CheckOptions {
  /** The repo root the bundle (and any relative target paths) resolve against. */
  root: string;
  /** The resolved output mode/color (from `output.ts`). */
  output: OutputContext;
  /** The command's normalized positional + flag tokens from Commander. */
  args: readonly string[];
  /** stdout sink; defaults to `process.stdout`. */
  stdout?: Writer;
  /** stderr sink for discovery advisories (a skipped symlink, an unreadable sub-directory); defaults to `process.stderr`. */
  stderr?: Writer;
  /** The fetch used by `--external` liveness; defaults to the global `fetch`. Injected in tests so they touch no network. */
  fetch?: FetchLike;
  /** DNS resolution for `--external` liveness's SSRF guard (LORE-71); defaults to real `node:dns`. Injected in tests so a blocked-hostname case needs no live DNS. */
  resolveHost?: ResolveHost;
  /** The Backlog adapter for status/managed-block reconciliation; defaults to the real `backlog` binary on PATH. Only constructed when at least one discovered concept links a task. */
  adapter?: BacklogAdapter;
  /** Resolver for HEAD's committer date; defaults to the read-only Git adapter and is injected in tests. */
  headCommitDate?: () => string | null;
}

/** The parsed form of `lore check`'s arguments. */
interface CheckArgs {
  /** Explicit bundle roots to check; empty means the default `docs/` bundle. */
  paths: string[];
  /** `--strict`: treat any deterministic warning as a failure for the exit code. */
  strict: boolean;
  /** `--external`: opt into non-deterministic external-URL liveness (advisory only; never gates). */
  external: boolean;
  /** Explicit date pin; absent means resolve HEAD's committer date. */
  asOf?: string;
}

/**
 * Run `lore check`: parse the arguments, discover and read the bundle's markdown, check it,
 * emit the `check.report`, and return the exit code — `0` when coherent (warnings alone are
 * advisory), `6` when any broken bundle-scoped link/anchor exists (or any warning under `--strict`),
 * `7` when a committed schema is unattributable (see {@link exitFor}). A bad flag throws a `usage`
 * {@link LoreError} (exit `2`); an unreadable bundle root a `not_found`/`denied`. A thrown
 * `validation`/`drift` failure from a run that found an unattributable schema is re-typed
 * `indeterminate` by {@link escalateToIndeterminate}.
 *
 * **Return type.** The local gate is synchronous: when nothing discovered links a Backlog
 * task and `--external` is absent, `runCheck` returns a `number` directly (the contract every
 * existing caller and test relies on). Otherwise it returns a `Promise<number>` — the same gate
 * exit code, resolved only after status/managed-block reconciliation (LORE-27) and/or the
 * **non-deterministic** liveness probe have finished. Liveness results **never** change the exit
 * code (not even under `--strict`); **status** drift is part of the gate (like broken
 * links/anchors, always an error), while drift confined to a lone `lore:tasks` block is a warning
 * that gates only under `--strict` (DEC-282 item 3, LCLI-793). The network IO for liveness lives
 * here, never in core
 * (ADR-0014). All gate throws (`usage`/`not_found`/`denied`/`validation`) happen either on the
 * synchronous path or propagate through the returned promise's rejection, so the router's one
 * error seam still catches them either way.
 *
 * Discovery advisories (a `.md` skipped behind a symlink, an unreadable sub-directory) are flushed
 * to stderr immediately after discovery — before the scan phase even runs — so they survive even
 * when `checkBundles` throws in the scan phase or reconciliation later rejects (LORE-191); never
 * silently swallowed, but, like every advisory, do not change the exit code. The flush itself runs
 * in a `finally` around `collectBundles` (LORE-197): `collectBundles` walks its bundle roots
 * SEQUENTIALLY, feeding `advisories` as it goes, and a LATER root's `not_found`/`denied`/`usage`
 * throw (or a late `readSource` throw) must not discard an EARLIER root's already-collected
 * advisories — the `finally` guarantees the one flush still runs before that throw propagates.
 */
export function runCheck(options: CheckOptions): number | Promise<number> {
  const parsed = parseCheckArgs(options.args);
  // Loaded once, up front — mirrors `context.ts`/`graph.ts`'s own LORE-84 precedent of failing
  // loud on a malformed profile before any other work runs. `collectBundles`'s file discovery
  // below is a single repo (`options.root`) with possibly several bundle DIRECTORIES within it
  // (`--external`/multi-path), never several separate repos with their own profiles, so one load
  // covers every root this command can ever scan (LORE-89).
  const profile = loadProfile({ root: options.root });
  // The schema pass runs FIRST (LCLI-565 review): it depends only on the profile and
  // `.lore/schemas/`, and everything after it can throw. If it found an unattributable schema, a
  // later 6-class throw must not reach the caller as exit 6 — the code unattended repair acts on —
  // so it is escalated to `indeterminate` (exit 7). The profile load above is the one step that
  // cannot be moved behind it: without a profile there is nothing to regenerate or compare.
  const schemaFindings = schemaDriftForRoot(options.root, profileForSchemas(options.root, profile));
  const unattributable = schemaFindings.filter(isIndeterminateFinding).map((finding) => finding.file);
  const escalate = (err: unknown): never => {
    throw escalateToIndeterminate(err, unattributable);
  };
  let result: number | Promise<number>;
  try {
    result = checkAfterSchemaPass(options, parsed, profile, schemaFindings);
  } catch (err) {
    return escalate(err);
  }
  return typeof result === "number" ? result : result.catch(escalate);
}

/**
 * A thrown 6-class failure (`validation`/`drift`) from a run that ALSO found an unattributable
 * schema, re-typed as `indeterminate` (exit `7`) so the run never exits with the code unattended
 * repair acts on (OPAG-373: any run with an unattributable finding exits 7). The message keeps the
 * original failure's and names the unattributable schema path(s); the original `hint` and `input`
 * are preserved EXACTLY, so a caller reading `input.<key>` sees the same shape it would have seen at
 * exit 6 (LCLI-565 re-review). Every other throw — usage,
 * not_found, denied, conflict, a non-{@link LoreError} crash — and any throw from a run with no
 * unattributable finding pass through unchanged.
 */
export function escalateToIndeterminate(err: unknown, unattributable: readonly string[]): unknown {
  if (unattributable.length === 0 || !(err instanceof LoreError) || EXIT_CODES[err.type] !== EXIT_CODES.validation) {
    return err;
  }
  return new LoreError(
    "indeterminate",
    `${err.message} — and ${inStartedName("opum-context")} cannot judge ${unattributable.join(", ")} (an unattributable committed schema, exit 7): do NOT run \`${inStartedName("opum-context")} schema export\` or \`${inStartedName("opum-context")} sync\` as a repair; read \`git log\` on it`,
    err.hint,
    err.input,
    err.printedHint,
  );
}

/** Everything `lore check` does after the schema pass; see {@link runCheck}. */
function checkAfterSchemaPass(
  options: CheckOptions,
  parsed: CheckArgs,
  profile: Profile,
  schemaFindings: readonly CheckFinding[],
): number | Promise<number> {
  // The profile pass (LCLI-642, DEC-11): reference validation first, then the capacity measurement
  // of every profile it validated. Both need the same loaded bundle, so it is built once. The
  // measurement is pure and reads no task: "a declared source does not fit" is a property of the
  // declaration, while which sources a REAL task's pack drops is task-ranked retention and is not
  // this check's subject (LCLI-642's first note measures that false positive on this bundle).
  const agentProfiles = loadAgentProfiles(options.root);
  const agentProfileFindings: CheckFinding[] = [];
  let agentProfileCounts: AgentProfileCounts | undefined;
  const agentBundle =
    agentProfiles.profiles.size > 0 ? agentProfileBundle(options.root, profile, agentProfiles) : undefined;
  if (agentBundle !== undefined && agentBundle.graph === null) {
    // Pages of a 0.3 bundle that cannot be parsed took part in this: they are reported below, one
    // finding each, and the profiles count as not measured rather than as fitting. A broken
    // profile reference is still reported, rather than hidden by those malformed pages (E1 note 1).
    agentProfileCounts = { read: 0, overCapacity: 0, unmeasurable: agentProfiles.profiles.size };
    if (agentBundle.error !== null) {
      const agentProfilesDir = agentProfiles.agentProfilesDir ?? dataPath(options.root, AGENT_PROFILES_DIR);
      agentProfileFindings.push(agentProfileReferenceFinding(agentBundle.error, agentProfilesDir));
    }
  } else if (agentBundle !== undefined) {
    const { graph, constitutionPath } = agentBundle;
    const capacities = [];
    let unmeasurable = 0;
    for (const name of [...agentProfiles.profiles.keys()].sort(compareCodeUnits)) {
      const capacity = measureAgentProfileCapacity(
        agentProfiles.profiles.get(name) as AgentProfile,
        graph,
        agentProfiles,
        constitutionPath,
      );
      if (capacity === undefined) {
        unmeasurable += 1;
      } else {
        capacities.push(capacity);
      }
    }
    agentProfileFindings.push(...agentProfileCapacityFindings(capacities));
    // Every source a profile NAMES — in `pinned` or `sources` — mapped to the profiles that name it,
    // and separately each profile's own named set. The multi-profile-pin gate (LCLI-702, DEC-172
    // (4at)) fails when a source several profiles name has any pinning profile over capacity, so a
    // change must move every pinning profile's budget. The per-profile set is carried because
    // `AgentProfileCapacity.sources` covers only the `sources` array, not `pinned`.
    const pinsByReference = new Map<string, string[]>();
    const declaredByProfile = new Map<string, string[]>();
    for (const profile of agentProfiles.profiles.values()) {
      const declared: string[] = [];
      for (const reference of [...profile.pinned, ...profile.sources]) {
        if (!declared.includes(reference.normalized)) {
          declared.push(reference.normalized);
        }
        const named = pinsByReference.get(reference.normalized);
        if (named === undefined) {
          pinsByReference.set(reference.normalized, [profile.name]);
        } else if (!named.includes(profile.name)) {
          named.push(profile.name);
        }
      }
      declaredByProfile.set(profile.name, declared);
    }
    agentProfileFindings.push(...agentProfilePinCapacityFindings(capacities, pinsByReference, declaredByProfile));
    agentProfileCounts = {
      read: capacities.length,
      overCapacity: capacities.filter((capacity) => capacity.overCapacity).length,
      unmeasurable,
    };
  }
  const advisories = new WarningCollector();
  // One ignored-files answer PER RUN, keyed by canonical root (OCTX-970 part 2): `check` asks the
  // question several times per bundle (the walk, the 0.3 directory pass, the bundle-of-target
  // probe), and a fresh map here means the memo never survives to a later run's write.
  const ignoredCache = new Map<string, IgnoredEntries | null>();
  let bundles: Bundle[];
  try {
    bundles = collectBundles(options.root, parsed.paths, advisories, ignoredCache);
  } finally {
    // Every discovery-time advisory that COULD be collected by now already is — `collectBundles`'s
    // own walk is the only source that ever feeds `advisories` (nothing past this point adds to
    // it) — so flush once, right here, in a `finally` so it runs on BOTH the return path (before
    // the scan phase below even starts: `checkBundles` is NOT guaranteed non-throwing — post-
    // LORE-138 a real input, e.g. a `---toml` frontmatter fence, makes `bodyText` re-throw a plain
    // `Error` out of the scan — and reconciliation further below can reject too) AND the throw path
    // (a LATER bundle root's `not_found`/`denied`/`usage` failure inside `collectBundles` itself
    // must not silently discard an EARLIER root's already-collected advisories — LORE-197, the one
    // gap LORE-191 left open one grain earlier than the scan phase). `advisories.flush` is
    // non-draining, so this must be the ONLY flush site for `advisories` — flushing it again later
    // would re-emit every already-flushed line. This means stderr (advisories) is written BEFORE
    // stdout (the report) — the opposite of this command's pre-LORE-27 order — deliberately: mirrors
    // `sync.ts`'s own precedent (it flushes right after `loadBundle`, well before its own final
    // `emit`), and "advisories survive a later throw" is a stronger guarantee to keep than "stdout
    // precedes stderr" (already an unreliable assumption for any CLI merging two independently-
    // buffered streams).
    advisories.flush({ color: options.output.color, stderr: options.stderr });
  }

  const needsAsOf = bundles.some((bundle) => hasDateSensitiveCheckRules(reportedFiles(bundle), bundle.state));
  const asOf =
    parsed.asOf ?? (needsAsOf ? (options.headCommitDate ?? (() => resolveHeadCommitDate(options.root)))() : undefined);
  if (asOf === null) {
    throw new LoreError(
      "not_found",
      "cannot evaluate date-sensitive checks because HEAD has no commit date",
      "commit the bundle or pass --as-of YYYY-MM-DD or a date-time with an offset",
      { ref: "HEAD" },
    );
  }

  const linkReport = checkBundles(bundles, asOf);
  // Only an OKF 0.3 summary counts broken links; older summaries keep their text.
  const countBrokenLinks = bundles.some((bundle) => isOkf03State(bundle.state));

  // Reuse the SAME already-read files (no second directory walk, no second read) to classify unknown
  // active-profile types and find `tasks:`-linked concepts per bundle root, so strict validation
  // parity and status/managed-block reconciliation share one scan. `tryConceptsForBundle` NEVER
  // throws — a bundle root's own
  // scan failure (a malformed-AND-`tasks:`-linked concept) is carried as `error` on its own result,
  // isolated from every OTHER root's scan, mirroring how the async drift computation below already
  // isolates root failures from each other (an earlier version of this scan used a bare `.map()` that
  // let one root's throw abort every other root's scan too, discarding drift that was never even
  // computed — LORE-27 round 9). This same scan classifies a `tasks:` field whose active-profile
  // type does not declare it as an explicit gate finding before any Backlog IO.
  const judge = validateJudgeFor(options.root, profile);
  const conceptBundleResults = bundles.map((bundle) => tryConceptsForBundle(bundle, profile, judge));
  const multi = bundles.length > 1;
  const typeBundle = typeBundleRules(options.root, conceptBundleResults);
  // The profile-scoped load-time warning (LCLI-730, DEC-192 (8); surface ratified by DEC-192 (10)).
  // REPO-scoped like the schema and agent-profile findings below: the profile lives at the repository
  // root, never in a bundle root, so the finding is computed ONCE here and emitted once per offending
  // TYPE, never per bundle. `activeProfilePath` names the file the load actually read; a repository
  // on the built-in default has none, and such a profile never carries the closed DECLARED enum this
  // warns about anyway.
  //
  // The bundle STATES are passed because the gate is the bundle's version, not the producer
  // profile's `okf_version` (LCLI-730 review): the schema that refuses a rollup `status` is built per
  // bundle by `profileForBundle`. Reading the producer version failed both ways — a 0.2 profile over a
  // legacy-0.1 bundle warned nothing where the collision is real, and a 0.1 profile over a 0.2 bundle
  // warned where it is not.
  const profileFile = activeProfilePath(options.root);
  const profileFindings =
    profileFile === undefined
      ? []
      : taskStatusEnumInheritedFindings(
          profile,
          bundles.map((bundle) => bundle.state),
          profileFile,
        );
  const scanFindings = [
    ...conceptBundleResults.flatMap((result) =>
      result.findings.map((finding) => prefixFinding(finding, result.bundle.label, multi)),
    ),
    ...typeBundle.findings.map(({ finding, label }) => prefixFinding(finding, label, multi)),
    ...bundles.flatMap((bundle) => tryIndexDriftForBundle(options.root, bundle, profile, multi)),
    // Repo-scoped, so it is computed once (first, in `runCheck`) rather than per bundle — see
    // `schemaDriftForRoot`. The agent-profile findings are repo-scoped for the same reason: the
    // profiles live at the repository root, not in any one bundle root (LCLI-642).
    ...schemaFindings,
    ...agentProfileFindings,
    ...profileFindings,
  ];
  const merged = mergeFindings(linkReport, scanFindings);
  const baseReport: CheckReport = {
    ...merged,
    ...(Object.keys(typeBundle.readCounts).length > 0 ? { readCounts: typeBundle.readCounts } : {}),
    ...(agentProfileCounts === undefined ? {} : { agentProfileCounts }),
  };
  const needsReconciliation = conceptBundleResults.some(
    (result) => result.error !== null || taskBlockConcepts(result.concepts, result.okfVersion).length > 0,
  );

  if (!needsReconciliation && !parsed.external) {
    emit(reportRenderable(baseReport, countBrokenLinks), options.output, options.stdout);
    return exitFor(baseReport, parsed.strict);
  }

  const adapter = needsReconciliation ? (options.adapter ?? defaultAdapter(options.root)) : undefined;
  // `driftPromise` never REJECTS — a per-root failure (a scan failure, a missing linked task, a
  // malformed managed block, a bad status-flow config) is carried as `DriftResult.error` instead, so
  // whatever DID resolve (this root's or another root's drift findings, and the already-computed
  // `baseReport`) is never silently discarded the way a rejected promise would discard it. `error` is
  // still re-thrown below, after emitting — it's a real gate failure, not best-effort like liveness.
  const driftPromise: Promise<DriftResult> = needsReconciliation
    ? computeDriftFindings(options.root, conceptBundleResults, multi, adapter as BacklogAdapter)
    : Promise.resolve({ findings: [], error: null });

  if (!parsed.external) {
    return driftPromise.then(({ findings, error }) => {
      // `complete: false` whenever this root's (or another root's) reconciliation errored mid-run
      // (LORE-112) — the ONLY signal in the emitted report that distinguishes a partial-failure run
      // from a genuinely clean one, since a short-circuited failure can still leave `errorCount === 0`
      // (the failure happened before any finding was ever produced for it).
      const report = { ...mergeFindings(baseReport, findings), complete: error === null };
      emit(reportRenderable(report, countBrokenLinks), options.output, options.stdout);
      if (error !== null) {
        throw error;
      }
      return exitFor(report, parsed.strict);
    });
  }

  // Opt-in liveness: probe every external http(s) URL off the (already-fixed) gate path, fold the
  // results into the report as advisory `external-link` findings, then emit once so the `--json`
  // envelope carries gate + liveness together. The exit code stays the gate's, untouched by liveness.
  // Kicked off CONCURRENTLY with `driftPromise` (a `Promise.all`, not a `.then` chain) — the two are
  // fully independent I/O (a Backlog subprocess round-trip vs. HTTP fetches over already-read bytes),
  // so serializing them would needlessly inflate `--external`'s wall-clock time on any bundle that
  // also reconciles.
  const worklist = bundles.flatMap((bundle) =>
    prefixLinks(collectExternalLinks(reportedFiles(bundle), bundle.state), bundle.label, multi),
  );
  const livenessPromise = probeLiveness(
    worklist,
    options.fetch ?? defaultFetch,
    options.resolveHost ?? defaultResolveHost,
  ).then(
    (findings): LivenessResult => ({ ok: true, findings }),
    (err: unknown): LivenessResult => ({ ok: false, err }),
  );
  return Promise.all([driftPromise, livenessPromise]).then(([{ findings, error }, liveness]) => {
    // Same `complete: false` rule as the non-`--external` path above (LORE-112) — liveness's own
    // best-effort outcome never affects this; only `driftPromise`'s error does.
    const report = { ...mergeFindings(baseReport, findings), complete: error === null };
    if (liveness.ok) {
      emit(
        reportRenderable({ ...report, externalFindings: liveness.findings }, countBrokenLinks),
        options.output,
        options.stdout,
      );
    } else {
      // Liveness is best-effort: a probe failure becomes a finding, never a thrown error, so this
      // only fires on an unexpected fault. Surface it through the same seam and keep the gate code.
      emit(reportRenderable(report, countBrokenLinks), options.output, options.stdout);
      // A fresh collector for this one late advisory: the main `advisories` was already flushed
      // above (non-draining — reusing it here would re-emit every earlier discovery advisory too).
      const late = new WarningCollector();
      late.add(
        `external-link liveness aborted: ${liveness.err instanceof Error ? liveness.err.message : String(liveness.err)}`,
      );
      late.flush({ color: options.output.color, stderr: options.stderr });
    }
    if (error !== null) {
      throw error;
    }
    return exitFor(report, parsed.strict);
  });
}

/**
 * The docs bundle the agent-profile pass measures against, its references validated. In an OKF 0.3
 * bundle a page that cannot be parsed is left out, so it cannot end the run before anything is
 * reported; when that is why a reference does not resolve, or the root index itself cannot be
 * parsed, the graph is `null`: not measurable now, and a broken reference is carried in `error` so
 * the caller can report it beside the malformed page. Every other failure throws, as it does for an
 * older bundle.
 */
type AgentProfileBundle =
  | { readonly graph: BundleGraph; readonly constitutionPath: string | undefined; readonly error: null }
  | { readonly graph: null; readonly constitutionPath: undefined; readonly error: unknown | null };

function agentProfileBundle(
  root: string,
  profile: Profile,
  agentProfiles: ReturnType<typeof loadAgentProfiles>,
): AgentProfileBundle {
  const docsRoot = join(root, DOCS_DIR);
  if (!declaresOkf03(docsRoot)) {
    const graph = loadBundle(docsRoot, { profile });
    validateAgentProfileReferences(agentProfiles, graph);
    return { graph, constitutionPath: constitutionPathFor(root), error: null };
  }
  const malformedByPath = new Map<string, unknown>();
  const rootError = rootIndexParseError(docsRoot);
  let graph: BundleGraph;
  try {
    const state = rootError === null ? loadBundleState(docsRoot) : ({ okfVersion: "0.3", source: "declared" } as const);
    graph = loadBundle(docsRoot, { profile, state, malformedByPath });
  } catch (err) {
    if (malformedByPath.size > 0 || rootError !== null) {
      return { graph: null, constitutionPath: undefined, error: null };
    }
    throw err;
  }
  try {
    validateAgentProfileReferences(agentProfiles, graph);
  } catch (err) {
    if (malformedByPath.size > 0 || rootError !== null) {
      return { graph: null, constitutionPath: undefined, error: err };
    }
    throw err;
  }
  return { graph, constitutionPath: constitutionPathFor(root), error: null };
}

/** A broken profile reference hidden by malformed pages, reported as a gate finding. */
function agentProfileReferenceFinding(err: unknown, agentProfilesDir: string): CheckFinding {
  const message = err instanceof Error ? err.message : String(err);
  const input =
    err instanceof LoreError && typeof err.input === "object" && err.input !== null && !Array.isArray(err.input)
      ? (err.input as Record<string, unknown>)
      : undefined;
  const file = typeof input?.path === "string" ? input.path : agentProfilesDir;
  return { severity: "error", rule: "agent-profile-reference", file, message };
}

/** The best-effort outcome of the opt-in `--external` liveness probe — never a rejection, so it composes with `Promise.all` without losing `driftPromise`'s own result. */
type LivenessResult =
  | { readonly ok: true; readonly findings: CheckFinding[] }
  | { readonly ok: false; readonly err: unknown };

/** One bundle root's concept-scan outcome: reconcilable concepts, validation/capability findings, and any scan failure. */
interface ConceptBundleResult {
  readonly bundle: Bundle;
  readonly concepts: Concept[];
  readonly findings: CheckFinding[];
  readonly error: unknown | null;
  /** Documents of a registered type that has bundle rules ({@link TypeRule.bundle}), for {@link typeBundleRules}. */
  readonly bundleRuleDocs: readonly BundleRuleDoc[];
  /** Whether lore's own type rules advise for this root, decided by the docs root's version. */
  readonly advisory: boolean;
  /** The version {@link concepts} were parsed with, which also decides how their `tasks` are read. */
  readonly okfVersion: OkfVersion;
}

/** One document whose registered type carries bundle rules, found by the per-file scan. */
interface BundleRuleDoc {
  readonly file: CheckInputFile;
  readonly frontmatter: Readonly<Record<string, unknown>>;
  readonly rule: TypeRule;
}

/**
 * Best-effort, per-bundle-root scan of already-read files for unknown active-profile types and parse
 * of profile-supported, `tasks:`-declaring {@link Concept}s for reconciliation. An unknown type
 * becomes an `unknown-type` finding, matching `lore validate`'s producer-extension diagnostic:
 * ordinarily a warning (gating only under `--strict`), or an unconditional error when the active
 * profile sets `[profile] strict_types = true` (LCLI-538) — see
 * {@link import("../core/profile").Profile.strictTypes}. A parsed concept whose type does not declare `tasks`
 * becomes an `unsupported-task-coupling` finding instead, so the gate reports it without attempting
 * Backlog resolution or managed-block regeneration. NEVER throws — a scan failure is carried as
 * `error`
 * instead, isolated from every OTHER bundle root's scan and from the already-computed `baseReport`,
 * which must survive regardless of whether any one root's scan fails ({@link computeDriftFindings}
 * folds this the same way it folds an async per-root failure). Isolated PER FILE too, the same way:
 * each file's own parse is its own try/catch, so a LATER file's failure never discards concepts
 * already collected from EARLIER files in the same root (an earlier version of this function shared
 * one try/catch across the whole loop, so any failure silently dropped every already-collected
 * concept for that root, not just the one that actually failed — LORE-27 round 10).
 *
 * Each file's frontmatter is first PEEKED via the cheap, non-validating {@link tryReadFrontmatter}
 * (no Zod schema check). Its `type` is compared with the effective profile used by validation; the
 * structural root index keeps the built-in profile that wrote it. Every file with frontmatter then
 * gets `lore validate`'s own per-file judgement ({@link validateRuleCheckFindings}, LCLI-606): a
 * missing `type`, a missing or mistyped required field, a missing required section, or an
 * error-tier quote-safety hazard (LCLI-612) is an ordinary error finding under validate's rule name,
 * for every type. A file with no `tasks:` link (the vast majority of any bundle: ADRs, specs,
 * index/log) is not parsed for reconciliation.
 *
 * Only a file that DOES declare `tasks:` (including an empty list) is parsed for reconciliation
 * ({@link parseConcept}, which throws loud on a malformed mapping). A malformed linked file must
 * never pass silently — `lore sync` refuses to touch it, so treating it as un-linked would be a
 * false negative against `check`'s own drift gate. When the throw is the same defect a
 * `frontmatter` finding above already reports ({@link reportsSameDefect}), that finding is the
 * gate failure and the file is left out of reconciliation; any other throw is carried as `error`
 * as it always was. Before LCLI-606 every such throw was carried, so a `tasks:` file with a
 * missing required field aborted the run (`complete: false`, the first error only) instead of
 * drawing a finding. An
 * unparseable-YAML file (`tryReadFrontmatter` itself throws — there is no mapping to peek a `tasks:`
 * field from, so it cannot be assumed innocent) is treated the same as "declares `tasks:`".
 *
 * `parseConcept` is given the project's own `profile` (LORE-89) so this scan validates against the
 * SAME schema `lore query`/`validate`/`sync` already do (`loadBundle`, LORE-84) — before this fix it
 * always fell back to the built-in default profile, so a project-defined required field could pass
 * `check` silently while `validate`/`query`/`sync` correctly rejected the identical file, the exact
 * three-way disagreement ADR-0007 designed `check` to never have with the rest of the toolchain.
 *
 * **OKF 0.3** decides first whether a file is a concept at all, because only a concept is judged by
 * the rules above. A reserved file never is, whatever keys it has (section 3.1): `checkBundle`
 * judges its text through {@link import("../core/validate").reservedFileFindings}, and this pass
 * skips it. A file without a `type` is not either (section 3.2): it draws one `not-a-concept`
 * warning and nothing of it is parsed. And a page that cannot be read or parsed is a finding about
 * that page, never `error`, so one page cannot end the run.
 */
export function tryConceptsForBundle(bundle: Bundle, profile: Profile, judge: ValidateJudge): ConceptBundleResult {
  // A folder whose own index.md declares OKF 0.3 is judged by 0.3, whatever the docs root declares.
  // Only a root's own declaration can make its state 0.3.
  const judgeState = pageStateOf(bundle.state, judge.state);
  // A scoped root has no version of its own, so lore's advisory rules follow the docs root's.
  const advisory = okfCapabilities(judgeState.okfVersion).optionalFieldProblem === "warning";
  const parseState = advisory ? judgeState : bundle.state;
  const bundleProfile = profileForBundle(profile, parseState);
  const judgeProfile = profileForBundle(judge.profile, judgeState);
  const dotPathsAreBundle = okfCapabilities(bundle.state.okfVersion).dotPathsAreBundle;
  const concepts: Concept[] = [];
  const findings: CheckFinding[] = [];
  const singletons: SingletonCandidate[] = [];
  const bundleRuleDocs: BundleRuleDoc[] = [];
  let error: unknown | null = null;
  const parseRules = okfCapabilities(parseState.okfVersion);
  const pageError = (file: CheckInputFile, message: string): void => {
    findings.push({ severity: "error", rule: "frontmatter", file: file.path, message });
  };
  for (const file of bundle.files) {
    if (!dotPathsAreBundle && isDotPath(file.path)) continue;
    const unreadable = bundle.unreadable?.get(file.path);
    if (unreadable !== undefined) {
      pageError(file, errorText(unreadable));
      continue;
    }
    const reserved = !parseRules.reservedFilesAreConcepts && isReservedPath(file.path);
    if (reserved) continue;
    try {
      const raw = tryReadFrontmatter(file.path, file.raw, parseState.okfVersion);
      if (parseRules.typelessFile === "skip") {
        // OKF 0.3 section 11.1: every frontmatter block is a mapping.
        if (raw === null && hasNonMappingFrontmatter(file.path, file.raw, parseState.okfVersion)) {
          pageError(
            file,
            `frontmatter in ${toRepoRelative(judge.root, join(judge.root, bundle.label, file.path))} must be a YAML mapping`,
          );
          continue;
        }
        if (!hasConceptType(raw)) {
          findings.push({
            severity: "warning",
            rule: "not-a-concept",
            file: file.path,
            message: notConceptReason(file.raw),
          });
          continue;
        }
      }
      if (raw === null) {
        continue;
      }
      const judgingProfile = effectiveProfileFor(file.path, "index.md", bundleProfile);
      const authoredType = typeof raw.type === "string" ? raw.type.trim() : "";
      if (authoredType !== "" && !judgingProfile.types.has(canonicalType(authoredType, judgingProfile))) {
        // Escalates to an unconditional error when the active profile sets `strict_types`
        // (LCLI-538) -- independent of `--strict`, see `Profile.strictTypes`'s own docstring for
        // why the two compose rather than one subsuming the other. The message now names the
        // valid set + a did-you-mean suggestion via the same `unknownTypeHint` schema.ts's own
        // unknown-type warning uses (LCLI-537 left this site's wording unreconciled; LCLI-538
        // reconciles it while touching this exact branch for the strict_types escalation).
        findings.push({
          severity: judgingProfile.strictTypes ? "error" : "warning",
          rule: "unknown-type",
          file: file.path,
          message: `unknown type ${JSON.stringify(authoredType)} in ${file.path}; validated on \`type\` only (${unknownTypeHint(authoredType, judgingProfile)})`,
        });
      }
      // On 0.3 another spelling of a profile type is a type the profile does not declare either, so
      // `strict_types` refuses it the same way.
      const spellingProfile = profileForBundle(judgingProfile, judgeState);
      const generic = authoredType !== "" && isGenericSpelling(authoredType, spellingProfile);
      if (generic) {
        findings.push({
          severity: judgingProfile.strictTypes ? "error" : "warning",
          rule: "unknown-type",
          file: file.path,
          message: genericSpellingMessage(authoredType, ` in ${file.path}`, spellingProfile),
        });
      }
      // `lore validate`'s per-file rules, run by `check` for EVERY document with frontmatter
      // (LCLI-606, OPAG-425 R11), beside the peek above rather than inside the `tasks:` parse below,
      // because most documents carry no `tasks:` and would otherwise never be fully parsed by
      // `check` at all. This is the call site LCLI-595 added for registered types only (R3),
      // widened to every type rather than joined by a second mechanism.
      // Judged exactly as `lore validate` judges it: by its REPO-relative path, against the docs-root
      // bundle state and profile — never this (possibly scoped) root's own, which can disagree.
      const repoPath = toRepoRelative(judge.root, join(judge.root, bundle.label, file.path));
      const perFile = validateRuleCheckFindings(file, repoPath, judgeProfile, judgeState);
      findings.push(...perFile);
      // Keyed by type through the registry, so this site names no type.
      const rule =
        authoredType === "" || generic
          ? undefined
          : typeRuleFor(canonicalType(authoredType, judgingProfile), judgingProfile);
      if (rule !== undefined) {
        if (rule.singleton) {
          singletons.push({ file: file.path, type: rule.type });
        }
        if (rule.bundle !== undefined) {
          bundleRuleDocs.push({ file, frontmatter: raw, rule });
        }
      }
      if (!declaresTasks(raw, parseState.okfVersion)) {
        continue;
      }
      let concept: Concept;
      try {
        concept = parseConcept(file.path, file.raw, { profile: bundleProfile, bundleState: parseState });
      } catch (err) {
        // The same frontmatter defect `perFile` already reported as an ordinary `frontmatter` finding
        // (LCLI-606): `parseConcept` and `validateConceptText` share one validator, so the throw
        // carries exactly the message of a finding already in the report. Rethrowing would report it
        // a second time, as a run-aborting error, so the file is simply left out of reconciliation —
        // which `lore sync` refuses to touch too. Anything the findings do not already name still
        // throws, exactly as before.
        if (err instanceof LoreError && reportsSameDefect(perFile, err, file.path, repoPath)) {
          continue;
        }
        if (advisory) {
          // Its YAML parses and it has a type, so the page agrees with OKF 0.3: Lore only warns.
          findings.push({ severity: "warning", rule: "frontmatter", file: file.path, message: errorText(err) });
          continue;
        }
        throw err;
      }
      if (RESERVED_STEMS.has(posix.basename(concept.id))) {
        continue;
      }
      if (profileTypeDeclaresField(concept.type, "tasks", bundleProfile)) {
        concepts.push(concept);
      } else {
        findings.push({
          severity: advisory ? "warning" : "error",
          rule: "unsupported-task-coupling",
          file: file.path,
          message: `type ${JSON.stringify(concept.type)} does not declare the \`tasks\` field carried by this concept`,
        });
      }
    } catch (err) {
      if (advisory) {
        pageError(file, errorText(err));
      } else if (error === null) {
        error = err; // first, in file order; keep scanning so later files' concepts still count too
      }
    }
  }
  const singleton = singletonFindings(singletons);
  findings.push(...(advisory ? singleton.map((finding) => ({ ...finding, severity: "warning" as const })) : singleton));
  return {
    bundle,
    // The whole bundle is scanned, because a rule may need it; only the folders asked for are reported.
    concepts: concepts.filter((concept) => reportsOn(bundle, concept.path)),
    findings: findings.filter((finding) => reportsOn(bundle, finding.file)),
    error,
    bundleRuleDocs,
    advisory,
    okfVersion: parseState.okfVersion,
  };
}

/** What an exception says, for a finding about the page that raised it. */
function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Run every registered type's BUNDLE rules (LCLI-596, OPAG-425 R6/R7) over the documents the
 * per-file scan found, and sum what they read per type. The rules are pure
 * ({@link TypeRule.bundle}); this is where their two inputs come from: the links into each document
 * ({@link linksInto}, resolved exactly as the link gate resolves them) and {@link sourceReader}, the
 * only filesystem access. Each finding keeps its bundle label so the caller can prefix it the way
 * every other scan finding is prefixed. Names no type.
 */
function typeBundleRules(
  root: string,
  results: readonly ConceptBundleResult[],
): {
  readonly findings: readonly { readonly finding: CheckFinding; readonly label: string }[];
  readonly readCounts: Record<string, Record<string, number>>;
} {
  const findings: { finding: CheckFinding; label: string }[] = [];
  const readCounts: Record<string, Record<string, number>> = {};
  const readSource = sourceReader(root);
  for (const result of results) {
    if (result.bundleRuleDocs.length === 0) {
      continue;
    }
    const inbound = linksInto(
      result.bundle.files,
      result.bundleRuleDocs.map((doc) => doc.file.path),
      result.bundle.state,
    );
    for (const doc of result.bundleRuleDocs) {
      const run = doc.rule.bundle?.({
        file: doc.file.path,
        frontmatter: doc.frontmatter,
        body: bodyTextForState(doc.file.raw, result.bundle.state),
        inboundLinks: inbound.get(doc.file.path) ?? [],
        readSource,
      });
      if (run === undefined) {
        continue;
      }
      for (const finding of run.findings) {
        if (!reportsOn(result.bundle, finding.file)) continue;
        findings.push({
          finding: result.advisory && finding.severity === "error" ? { ...finding, severity: "warning" } : finding,
          label: result.bundle.label,
        });
      }
      if (!reportsOn(result.bundle, doc.file.path)) {
        continue; // read only for what it says about files in the folder asked for
      }
      const counts = readCounts[doc.rule.type] ?? {};
      for (const [key, count] of Object.entries(run.counts)) {
        counts[key] = (counts[key] ?? 0) + count;
      }
      readCounts[doc.rule.type] = counts;
    }
  }
  return { findings, readCounts };
}

/**
 * The injected `readSource` a type's bundle rules read repository files through: `path` is
 * repository-relative (the rules vet that it is, with no `..` segment), resolved against the
 * repository `root`. Refused, in this order: a path that does not exist, one a symlink carries
 * outside `root`, one that is not a regular file, and one git does not TRACK — an untracked or
 * ignored file (a local `.secrets.json`) is never opened, so a local run and a fresh-clone CI run
 * see the same sources (ADR-0007). Never throws for an I/O failure: it is `{ ok: false, reason }`,
 * which the rules report as an unreadable source. A {@link LoreError} from the tracked check — a
 * git child killed by a signal (OCTX-964) — propagates instead, so the run fails loud rather than
 * reporting a false source failure or publishing a result. Memoized per run.
 */
function sourceReader(root: string): (path: string) => SourceRead {
  const cache = new Map<string, SourceRead>();
  let realRoot: string | undefined;
  return (path) => {
    const cached = cache.get(path);
    if (cached !== undefined) {
      return cached;
    }
    let result: SourceRead;
    try {
      realRoot ??= realpathSync(root);
      const target = realpathSync(join(root, path));
      const inside = relative(realRoot, target);
      if (inside === "" || inside === ".." || inside.startsWith(`..${sep}`) || isAbsolute(inside)) {
        result = { ok: false, reason: "resolves outside the repository" };
      } else if (!statSync(target).isFile()) {
        result = { ok: false, reason: "not a regular file" };
      } else {
        const tracked = gitTrackedState(root, posix.normalize(path));
        if (tracked === "no-repository") {
          result = { ok: false, reason: "no git repository here to confirm it is tracked" };
        } else if (tracked === "untracked") {
          result = {
            ok: false,
            reason: "not tracked by git; an untracked or ignored file is never read, so every checkout agrees",
          };
        } else {
          result = { ok: true, text: readFileSync(target, "utf8") };
        }
      }
    } catch (err) {
      if (err instanceof LoreError) throw err;
      const code = errnoCode(err);
      result = { ok: false, reason: code === "ENOENT" ? "no such file" : (code ?? String(err)) };
    }
    cache.set(path, result);
    return result;
  };
}

/**
 * The context `lore validate` judges every file in, whatever path it is given: the docs-root
 * bundle state (`docs/index.md`'s `okf_version`) and the configured profile resolved for it
 * (`runValidate`). `check` judges its per-file rules in this same context rather than in each
 * checked root's own, because a scoped `lore check docs/adr` reads no `okf_version` from
 * `docs/adr/` and would judge an OKF 0.2 bundle by 0.1's rules (LCLI-606). `state` is `undefined`
 * only when `docs/index.md` itself cannot yield a usable state — where `lore validate` refuses to
 * judge at all — and then each root keeps its own state, as before LCLI-606.
 */
interface ValidateJudge {
  /** The repository root, which every judged path is made relative to. */
  readonly root: string;
  /** The configured profile, before it is resolved for a bundle state. */
  readonly profile: Profile;
  /** The docs-root bundle state, or `undefined` when it is unusable. */
  readonly state: BundleState | undefined;
}

/** Resolve {@link ValidateJudge} once per run. Never throws: an unusable docs-root state is `undefined`. */
function validateJudgeFor(root: string, profile: Profile): ValidateJudge {
  return { root, profile, state: docsStateOf(root).state };
}

/** Whether a folder's own index.md declares OKF 0.3. */
function declaresOkf03(dir: string): boolean {
  return declaresOkfPaths(declaredVersionOf(dir));
}

/** Why a folder's own index.md cannot be parsed, or `null` when it can be, or is not there. */
function rootIndexParseError(dir: string): unknown | null {
  try {
    const raw = readFileSync(join(dir, "index.md"), "utf8");
    try {
      tryReadDeclaredFrontmatter("index.md", raw);
      return null;
    } catch (err) {
      return err;
    }
  } catch {
    return null;
  }
}

/**
 * `lore validate`'s per-file judgement of one document, as `check` findings. Reusing
 * {@link validateConceptText} — given the document's REPO-relative `repoPath` and the
 * {@link ValidateJudge} context, exactly the inputs `lore validate` gives it — is what keeps the two
 * gates from disagreeing about the same file (ADR-0007). A bundle-relative path would not do: it
 * decides which file is the bundle-root index (judged by the built-in profile) and it is spelled
 * into the messages. Kept, each under validate's OWN rule name so a consumer can tell them apart:
 * every error-tier `frontmatter` finding (a missing `type`, a missing or mistyped field, an invalid
 * enum value) and `required-section`, for EVERY type (LCLI-606, OPAG-425 R11); every error-tier
 * `quote-safety` finding (an unquoted YAML-1.1 boolean, a leading YAML indicator, a `: ` inside a
 * value — LCLI-612), so a file validate fails on quoting cannot pass check; and every `type-shape`
 * finding from a registered type's own content rules (LCLI-595, R3); and — since LCLI-691 — every
 * **warning-tier `frontmatter`** finding, the Tier-3 extensions OKF §9 tolerates (an unknown key, a
 * missing or over-long `summary`), so `check` reports them bundle-wide, counted once each in its
 * summary line. That is where that lint belongs: the retrieval commands no longer emit it (see
 * {@link import("../core/bundle").LoadBundleOptions.frontmatterLint}). Not kept: warning-tier
 * quote-safety (a bare `YYYY-MM-DD` date), resource drift, and the unknown-type advisory — the
 * per-file peek reports that itself, under rule `unknown-type`, so keeping validate's own
 * `unknown-type` finding here would double-report it; and validate's copy of a second frontmatter
 * fence, which `check` already reports under its own `double-frontmatter` rule (LCLI-372) — one
 * defect, one finding. No other `check` rule reads frontmatter scalar quoting, so a kept
 * quote-safety finding is never a second report of one defect.
 *
 * A file whose frontmatter is not valid YAML never reaches here: `check` cannot parse it, so the run
 * carries that YAML error (`complete: false`, exit `6`, as validate's exit) and no per-file rule runs
 * for the file — validate's quote-safety finding beside its YAML-syntax `frontmatter` error is not in
 * the `check` report either. Unchanged by LCLI-612.
 *
 * A file `validate` skips — no frontmatter, an empty fence — yields nothing here either, so the two
 * gates judge the same file set. `file` on each finding stays bundle-relative, like every other
 * `check` finding.
 */
function validateRuleCheckFindings(
  file: CheckInputFile,
  repoPath: string,
  profile: Profile,
  state: BundleState,
): CheckFinding[] {
  const findings: CheckFinding[] = [];
  const strayFence = hasStrayFrontmatterFence(bodyTextForState(file.raw, state), state.okfVersion)
    ? strayFenceMessage(repoPath)
    : undefined;
  for (const finding of validateConceptText(repoPath, file.raw, profile, state).findings) {
    const rule = finding.rule;
    const enforcedError =
      finding.severity === "error" &&
      (rule === "frontmatter" || rule === "required-section" || rule === "quote-safety");
    // LCLI-691: keep the Tier-3 extension warnings too (unknown key, missing/over-long `summary`),
    // so `check` is where this per-document lint is reported bundle-wide. The unknown-type advisory
    // is NOT kept here (its rule is `unknown-type`, not `frontmatter`) — the peek above owns it.
    const warningFrontmatter = rule === "frontmatter" && finding.severity === "warning";
    const warningRequiredSection = rule === "required-section" && finding.severity === "warning";
    if (rule === "frontmatter" && finding.message === strayFence) {
      continue; // reported once, as `double-frontmatter`, by the link pass
    }
    // A 0.3 YAML-1.1 boolean and a YAML indicator are warnings, so they are kept too; a bare date stays unreported.
    const warningBoolean = rule === "quote-safety" && finding.severity === "warning" && isYaml11BooleanFinding(finding);
    const warningIndicator =
      rule === "quote-safety" && finding.severity === "warning" && isYamlIndicatorFinding(finding);
    if (
      rule === TYPE_SHAPE_RULE ||
      enforcedError ||
      warningFrontmatter ||
      warningRequiredSection ||
      warningBoolean ||
      warningIndicator
    ) {
      findings.push({ severity: finding.severity, rule, file: file.path, message: finding.message });
    }
  }
  return findings;
}

/**
 * Whether `err`, thrown by `parseConcept` on a `tasks:` document, is the defect one of that
 * document's {@link validateRuleCheckFindings} already reports: an error-tier `frontmatter` finding
 * carrying the identical message once the path the throw names (`bundlePath`, what `parseConcept`
 * was given) is re-spelled as the `repoPath` the finding names. Every frontmatter throw spells its
 * path as ` in <path>`, once. Exact-message equality rather than "the file has some frontmatter
 * error" keeps the suppression to the one defect both paths saw — a throw the findings do not name
 * (the file judged in two contexts that disagree, a different failure) still aborts the run.
 */
function reportsSameDefect(
  findings: readonly CheckFinding[],
  err: LoreError,
  bundlePath: string,
  repoPath: string,
): boolean {
  const message = err.message.replace(` in ${bundlePath}`, ` in ${repoPath}`);
  return findings.some(
    (finding) => finding.severity === "error" && finding.rule === "frontmatter" && finding.message === message,
  );
}

/**
 * Best-effort index-drift scan for one bundle root: whether its committed `index.md` files match
 * what `lore sync` would regenerate for them ({@link indexDriftFindings}, LCLI-377). Scoped to the
 * `docs/` bundle only ({@link isDocsRoot}) — {@link readIndexBytes}'s own advisory labeling is
 * docs/-root-specific (it always attributes under the `DOCS_DIR` constant regardless of the root
 * path handed in), so extending this past the default root needs that fixed first, not assumed to
 * already work.
 *
 * Building the {@link BundleGraph} {@link generateIndexes} needs means parsing every concept in the
 * bundle, not just the `tasks:`-linked ones {@link tryConceptsForBundle} already parses — so this
 * makes its OWN `loadBundle` call, mirroring the raw call already made once above (this file's own
 * agent-profile-validation seam, LORE-84's precedent). A malformed concept `loadBundle` throws on is
 * exactly as invisible to `lore check` today as it was before this function existed (only `lore
 * validate` fully parses every concept) — this adds a gate, it does not add a new gap. So a throw
 * here (from either the parse or the disk read) is caught and treated as "cannot verify index drift
 * this run": one best-effort check being unable to run must never abort the whole gate when the
 * rest of the report is unaffected by it.
 */
function tryIndexDriftForBundle(root: string, bundle: Bundle, profile: Profile, multi: boolean): CheckFinding[] {
  if (!isDocsRoot(bundle.label)) {
    return [];
  }
  const docsRoot = join(root, DOCS_DIR);
  try {
    const caps = okfCapabilities(bundle.state.okfVersion);
    const graph = caps.reservedFilesAreConcepts
      ? loadBundle(docsRoot, { profile })
      : loadBundle(docsRoot, { profile, state: bundle.state, malformedByPath: new Map<string, unknown>() });
    const existing = readIndexBytes(docsRoot, caps.dotPathsAreBundle, bundle.state.okfVersion);
    const regenerated = generateIndexes(graph, { existing });
    return indexDriftFindings({ existing, regenerated, fixable: true })
      .filter((finding) => reportsOn(bundle, finding.file))
      .map((finding) => prefixFinding(finding, bundle.label, multi));
  } catch {
    return [];
  }
}

/**
 * The **schema-drift** seam (LCLI-539): read the committed `.lore/schemas/*.schema.json`, regenerate
 * the same set in memory from the active profile, and hand both to the pure
 * {@link schemaDriftFindings}.
 *
 * REPO-SCOPED, not bundle-scoped, which is why this takes no `Bundle` and is called once rather than
 * per bundle like {@link tryIndexDriftForBundle}. `.lore/schemas/` belongs to the repository's
 * profile, not to any one docs root, so prefixing its findings with a bundle label would attribute a
 * repo-level file to an arbitrary bundle in a multi-bundle run.
 *
 * Regenerates IN MEMORY via {@link emitSchemaFiles} — the same emitter `lore schema export` and
 * `lore init` write from — rather than exporting to a scratch directory and diffing. Same property,
 * and it holds where the export cannot: `lore check` then needs no writable path, cannot leave a
 * scratch directory behind when it throws, and gates a read-only checkout unchanged.
 *
 * Unlike {@link tryIndexDriftForBundle}, a failure here is NOT swallowed. That function is
 * best-effort because it re-parses the whole bundle and a malformed concept is a gap it inherited
 * rather than introduced. This reads a handful of JSON files from a directory whose contents lore
 * itself owns; an unreadable `.lore/schemas/` is a real fault, and a drift gate that silently
 * reports "no drift" when it could not look is the fail-green shape the check exists to remove.
 * A MISSING directory is different from an unreadable one and is handled as "no schemas committed"
 * — see {@link schemaDriftFindings}.
 */
function schemaDriftForRoot(root: string, profile: Profile): CheckFinding[] {
  const schemasDir = dataPath(root, SCHEMAS_DIR);
  const regenerated = new Map(emitSchemaFiles(profile, { dir: schemasDir }).map((file) => [file.path, file.contents]));
  return schemaDriftFindings({
    committed: readCommittedSchemas(root),
    regenerated,
    profileDigest: profileDigest(profile),
    loreVersion: VERSION,
    schemasDir,
    // The populated profile file when there is one (either form), else where the folder's would be.
    profilePath: activeProfilePath(root) ?? dataPath(root, PROFILE_REL_PATH),
  });
}

/**
 * Every committed `<slug>.schema.json` under `.lore/schemas/`, keyed by repo-relative POSIX path, or
 * `null` when the directory does not exist — the "never exported" case, which is not drift.
 *
 * Only `*.schema.json` is collected, mirroring exactly what `lore schema export`'s prune pass walks,
 * so an unrelated file a team parks in that directory is neither compared nor reported. `ENOENT` is
 * the one error mapped to `null`; every other failure propagates, per {@link schemaDriftForRoot}.
 */
function readCommittedSchemas(root: string): Map<string, string> | null {
  const schemasDir = dataPath(root, SCHEMAS_DIR);
  const dir = join(root, schemasDir);
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "ENOENT") {
      return null;
    }
    throw cause;
  }
  const committed = new Map<string, string>();
  for (const entry of entries.sort()) {
    if (entry.endsWith(".schema.json")) {
      committed.set(posix.join(schemasDir, entry), readFileSync(join(dir, entry), "utf8"));
    }
  }
  return committed;
}

/**
 * Which exit code wins when ONE `lore check` run has both a failure (exit `6`) and an indeterminate
 * finding (exit `7`). RULED 7-over-6 by opum-agent, OPAG-373 (final, not provisional): a run holding
 * something it cannot judge must not exit with the code an unattended repair (e.g. opum-fleet's
 * sync hook) acts on, because that repair could be the destructive one. Only the exit code — and so
 * any automatic repair — is affected: the report still lists every `6`-class finding with its own
 * class. Kept as this ONE named function so the precedence can be changed in one edit.
 */
function mixedGateExitCode(): number {
  return EXIT_CODES.indeterminate;
}

/**
 * The gate's exit code from a {@link CheckReport}: `0` when clean; `6` on any failing error, or any
 * warning under `--strict` except pure advice ({@link isAdviceOnlyFinding}); `7` when a finding is indeterminate ({@link isIndeterminateFinding}),
 * and {@link mixedGateExitCode} when both.
 */
function exitFor(report: CheckReport, strict: boolean): number {
  const indeterminate = report.findings.filter(isIndeterminateFinding).length;
  const advice = report.findings.filter(isAdviceOnlyFinding).length;
  const failed = report.errorCount - indeterminate > 0 || (strict && report.warningCount - advice > 0);
  if (indeterminate > 0 && failed) {
    return mixedGateExitCode();
  }
  if (indeterminate > 0) {
    return EXIT_CODES.indeterminate;
  }
  return failed ? EXIT_CODES.validation : EXIT_OK;
}

/** Append findings (bundle-label-prefixed by the caller already) into a {@link CheckReport}'s counts. */
function mergeFindings(report: CheckReport, extra: readonly CheckFinding[]): CheckReport {
  if (extra.length === 0) {
    return report;
  }
  const added = tallySeverity(extra);
  return {
    ...report,
    findings: [...report.findings, ...extra],
    errorCount: report.errorCount + added.errorCount,
    warningCount: report.warningCount + added.warningCount,
  };
}

// ── Status + managed-block reconciliation drift (LORE-27) ────────────────────────

/**
 * The outcome of {@link computeDriftFindings}: every drift finding that WAS successfully computed
 * (across every bundle root, regardless of whether another root failed), plus the first failure (if
 * any), in bundle-argument order — never wall-clock/settlement order, so which root's error is
 * reported is deterministic and reproducible across runs, not a race. Deliberately never a rejected
 * promise: `findings` must survive a `error !== null` outcome so the caller can still emit the full
 * report before propagating the failure (a `Promise.all` rejection would discard every OTHER root's
 * already-resolved findings, and the caller's already-computed `baseReport`, silently).
 */
interface DriftResult {
  readonly findings: CheckFinding[];
  readonly error: unknown | null;
}

/**
 * The pooled reconciliation inputs {@link computeDriftFindings} resolves once for the whole run
 * (LORE-50). `config`/`details`/`configError` are all `undefined`/`null` when no bundle root has any
 * eligible concept — nothing to pool, and `computeDriftFindings`'s per-root calls fall through to
 * `gatherReconciliation`'s own empty-eligible short-circuit, same as if pooling had never run.
 *
 * `configError` is deliberately NOT treated as an overall failure here — a config-validation throw
 * is caught (config resolution is synchronous) and carried as data, never left to reject this
 * `resolveSharedReconciliation` call, so `computeDriftFindings` can still run every bundle root's OWN
 * per-root pass (a root with no eligible concept never even sees `configError`; a root WITH eligible
 * concepts still fails at the exact same fail-fast point a fresh per-root config read would have hit,
 * via `gatherReconciliation`'s `configErrorOverride`). Short-circuiting `computeDriftFindings` itself
 * on a bare `configError !== null` (an earlier version of this pooling did exactly that) would
 * discard every root's own already-known concept-scan error in favor of the shared config failure,
 * breaking the "first error, in bundle-argument order" contract {@link DriftResult} documents — a
 * root whose OWN scan failed must still report ITS OWN error first, same as before pooling existed.
 * Never `undefined` when non-null: normalized the same way {@link resolveTaskDetails} normalizes a
 * rejection reason, so it can never collide with the "no error" sentinel downstream.
 */
interface PooledReconciliation {
  readonly config: ReconcileConfig | undefined;
  readonly details: ReadonlyMap<string, RollupResolution> | undefined;
  readonly configError: Error | null;
}

/**
 * Pool every bundle root's eligible concepts to resolve the status-flow config and the union of
 * linked task ids each exactly once, regardless of how many roots are checked. Concepts already
 * carrying their own scan `error` are still included via `bundle.concepts` (whatever the scan DID
 * successfully collect before failing) — the same partial-collection contract `tryConceptsForBundle`
 * already documents, so pooling never under-resolves an id a root's surviving concepts still need.
 *
 * Task-id resolution is skipped entirely when config resolution fails: every root with an eligible
 * concept would fail at the config step before ever reaching a task id anyway (`gatherReconciliation`'s
 * own fail-fast order), so attempting it here would only pay for Backlog IO whose result can never
 * be used.
 *
 * {@link resolveTaskDetails} is documented to never throw, but is called through a caller-supplied
 * `adapter` this module does not control — a wrapper/decorator adapter that throws SYNCHRONOUSLY
 * (rather than rejecting) would otherwise reject this whole pooling step, and from there
 * `computeDriftFindings` itself, silently discarding the already-computed link/anchor report on
 * whatever emits it (`runCheck`'s `driftPromise.then` has no `.catch`). Guarded the same way the
 * config resolution above is: on failure, `details` stays `undefined` and every bundle root simply
 * falls back to resolving its own ids independently (paying the per-root cost this pooling exists to
 * avoid, but ONLY in this unexpected-failure case) — `computeDriftFindings`'s own per-root
 * `Promise.allSettled` loop already isolates whatever happens next, same as before pooling existed.
 */
async function resolveSharedReconciliation(
  root: string,
  conceptBundleResults: readonly ConceptBundleResult[],
  adapter: BacklogAdapter,
): Promise<PooledReconciliation> {
  const allEligible = conceptBundleResults.flatMap(({ concepts, okfVersion }) => linkedConcepts(concepts, okfVersion));
  if (allEligible.length === 0) {
    return { config: undefined, details: undefined, configError: null };
  }

  let config: ReconcileConfig;
  try {
    config = await resolveReconcileConfig(root, adapter);
  } catch (err) {
    return { config: undefined, details: undefined, configError: err instanceof Error ? err : new Error(String(err)) };
  }

  const allTaskIds = dedupeTaskIds(allEligible.flatMap((e) => e.linked));
  let details: ReadonlyMap<string, RollupResolution> | undefined;
  try {
    details = await resolveRollupDetails(adapter, allTaskIds);
  } catch {
    details = undefined;
  }
  return { config, details, configError: null };
}

/**
 * The status/managed-block drift findings for every `tasks:`-declaring concept across every bundle
 * root, reusing the same `commands/reconcile-shared.ts` gather `lore sync` writes with. Every root
 * is resolved concurrently (`Promise.allSettled`, mirroring how the raw-file passes already treat
 * roots as independent), sharing one `adapter` instance so its capability probe runs at most once
 * regardless of how many roots are checked.
 *
 * The status-flow config and every distinct linked task id are each resolved AT MOST ONCE across
 * the WHOLE run (LORE-50), not once per bundle root: before the per-root loop, every root's eligible
 * concepts are pooled ({@link resolveSharedReconciliation}) to compute the config once and the union
 * of linked ids once, and both are handed to every root's own {@link driftFindingsForBundle} call as
 * overrides. This does not weaken per-root isolation: a shared config failure fails every root
 * identically to before (every root reads the SAME file, so today it already fails the same way N
 * times); a shared task-id failure only fails the root(s) whose OWN linked concepts reference that id
 * ({@link gatherReconciliation}'s `detailsOverride` still throws per-call, scoped to that call's own
 * ids) — a root that never links the failing id is untouched, exactly as if it had resolved that id
 * itself. The pooling step itself is synchronous-safe: a config-validation throw (or an unexpected
 * pooled task-resolution failure) is caught inside `resolveSharedReconciliation`, never left to reject
 * this function outright, so `computeDriftFindings` keeps its own "never rejects" contract below.
 *
 * A root whose synchronous concept-scan already failed ({@link ConceptBundleResult.error}) still has
 * `driftFindingsForBundle` run over whatever concepts it DID successfully collect before the failure
 * (never skipped outright — an earlier version treated any scan error as "reject this whole root,
 * process nothing," discarding real drift on concepts the scan had already parsed fine before hitting
 * the one that failed). The root's own scan error is then combined with whatever
 * `driftFindingsForBundle` found, preferring the scan error when both exist (it is the logically
 * earlier problem — some of this root's concepts were never even examined because of it).
 */
async function computeDriftFindings(
  root: string,
  conceptBundleResults: readonly ConceptBundleResult[],
  multi: boolean,
  adapter: BacklogAdapter,
): Promise<DriftResult> {
  const pooled = await resolveSharedReconciliation(root, conceptBundleResults, adapter);

  const settled = await Promise.allSettled(
    conceptBundleResults.map(async ({ bundle, concepts, error, okfVersion }) => {
      const drift = await driftFindingsForBundle(root, bundle, concepts, multi, adapter, pooled, okfVersion);
      return { findings: drift.findings, error: error ?? drift.error };
    }),
  );
  const findings: CheckFinding[] = [];
  let error: unknown | null = null;
  for (const result of settled) {
    if (result.status === "fulfilled") {
      findings.push(...result.value.findings);
      if (error === null) {
        error = result.value.error; // this root's own scan error, or a per-concept reconciliation
        // failure within it (still findings alongside it either way)
      }
    } else if (error === null) {
      error = annotateUncheckedTaskLinks(result.reason); // this root's own scan failed, or the task
      // links could not be read (OCTX-960: say so, keeping the same error type and exit code) -- that
      // root's findings are unrecoverable at this granularity, same as before; every OTHER root's
      // findings (and this one's own reconcileDriftFindings partial results, when IT throws instead)
      // are still preserved above.
    }
  }
  return { findings, error };
}

/**
 * Name the unchecked links when reconciliation failed before any task could be read (OCTX-960),
 * preserving the original error type, hint and input so the exit code does not move. A genuinely
 * missing linked task (`input.taskId`) WAS checked and is left as it was.
 */
function annotateUncheckedTaskLinks(error: unknown): unknown {
  if (!(error instanceof LoreError)) return error;
  if (isMissingLinkedTaskFailure(error) || isReconcileConfigFailure(error)) {
    return error;
  }
  const message = `task links were not checked: ${error.message}`;
  return new LoreError(error.type, message, error.hint, error.input, error.printedHint);
}

function isMissingLinkedTaskFailure(error: LoreError): boolean {
  return (
    error.type === "not_found" &&
    typeof error.input === "object" &&
    error.input !== null &&
    typeof (error.input as { taskId?: unknown }).taskId === "string"
  );
}

/**
 * A reconcile config/classification failure IS the checked answer, not an unchecked task read:
 * a bad `[reconcile.overrides]` entry or a status absent from the status flow must not be prefixed
 * "task links were not checked" (OCTX-960).
 */
function isReconcileConfigFailure(error: LoreError): boolean {
  if (error.message.startsWith("cannot reconcile status:")) return true;
  if (typeof error.input !== "object" || error.input === null) return false;
  const input = error.input as Record<string, unknown>;
  if (typeof input.key === "string" && (input.key === "reconcile" || input.key.startsWith("reconcile."))) return true;
  if (typeof input.path === "string" && input.path.endsWith("config.toml")) return true;
  return "statusFlow" in input || ("status" in input && "target" in input);
}

/**
 * The drift findings for one bundle root, looking up each target's original bytes from the
 * already-read `bundle.files` (no re-read). Each concept's own {@link reconcileDriftFindings} call is
 * isolated: a later concept's malformed managed-block markers (or any other per-concept judgment
 * failure) does not discard findings already computed for EARLIER concepts in this same root — only
 * the first such error (in `targets` order) is carried, the rest are dropped as unreachable once a
 * fail-fast is already pending, mirroring {@link computeDriftFindings}'s own cross-root policy at
 * this finer, within-root grain.
 *
 * `pooled` is {@link computeDriftFindings}'s pooled, resolved-once-per-run input (LORE-50); its three
 * fields are passed straight through to {@link gatherReconciliation} as its overrides, so this root
 * never re-reads the config file or re-fetches a task id another root already resolved. When
 * `pooled.configError` is set (and this root has any eligible concept at all), `gatherReconciliation`
 * throws it immediately — the same fail-fast point a fresh config read would have hit for this root,
 * without a second read; a root with no eligible concept never reaches that check regardless.
 */
export async function driftFindingsForBundle(
  root: string,
  bundle: Bundle,
  concepts: readonly Concept[],
  multi: boolean,
  adapter: BacklogAdapter,
  pooled: PooledReconciliation,
  okfVersion: OkfVersion = bundle.state.okfVersion,
): Promise<{ findings: CheckFinding[]; error: unknown | null }> {
  const targets = await gatherReconciliation(
    root,
    concepts,
    adapter,
    pooled.config,
    pooled.details,
    pooled.configError ?? undefined,
    okfVersion,
  );
  const rawByPath = new Map(bundle.files.map((f) => [f.path, f.raw]));
  const fixable = isDocsRoot(bundle.label);
  // Built from the SAME normalized form `isDocsRoot` compared against `DOCS_DIR` (LORE-113) — not
  // the raw `bundle.label` — so a non-canonical-but-equivalent label (a trailing slash, a
  // backslash, or a different case) can never yield a `docPath` at odds with the `fixable` verdict
  // just computed from that identical label, two treatments of one string diverging within this
  // same function.
  const normalizedLabel = normalizeBundleLabel(bundle.label);
  const findings: CheckFinding[] = [];
  let error: unknown | null = null;
  const taskStatusField = taskRollupFieldFor(bundle.state.okfVersion);
  for (const { concept, newTaskStatus, rows } of targets) {
    const docPath = `${normalizedLabel}/${concept.path}`;
    const original = rawByPath.get(concept.path) as string;
    try {
      const drift = reconcileDriftFindings({
        path: concept.path,
        taskStatusField,
        currentTaskStatus: concept.frontmatter[taskStatusField],
        newTaskStatus,
        original,
        rows,
        docPath,
        fixable,
        keepingCrlf: okfCapabilities(bundle.state.okfVersion).frontmatterWrites === "edited-keys",
      });
      for (const finding of drift) {
        findings.push(prefixFinding(finding, bundle.label, multi));
      }
    } catch (err) {
      if (isOkf03State(bundle.state)) {
        // In 0.3 a page whose block cannot be judged is a finding about that page; the run goes on.
        const finding: CheckFinding = {
          severity: "error",
          rule: "managed-block-drift",
          file: concept.path,
          message: errorText(err),
        };
        findings.push(prefixFinding(finding, bundle.label, multi));
      } else if (error === null) {
        error = err; // first, in `targets` order; keep processing the rest so THEIR findings survive too
      }
    }
  }
  return { findings, error };
}

/** Prefix a finding's `file` with its bundle-root label in multi-root mode; unchanged for a single root. */
function prefixFinding<T extends { readonly file: string }>(finding: T, label: string, multi: boolean): T {
  return multi ? { ...finding, file: `${label}/${finding.file}` } : finding;
}

/**
 * Canonicalize a bundle root label so an equivalent-but-non-canonical spelling (`./docs`, a
 * trailing slash OR backslash, a different case) collapses to the same string as any other
 * spelling of the identical root: backslashes to forward slashes FIRST (`posix.normalize` only
 * recognizes `/` as a separator, so a Windows-idiom trailing `docs\` would otherwise survive
 * untouched), redundant segments collapsed, any trailing slash(es) stripped, then lowercased — on
 * the case-insensitive filesystems most local dev happens on (macOS, Windows), a differently-cased
 * spelling (`Docs`) resolves to the identical directory as `docs`, so treating it as a *different*
 * root would be the misleading answer, not the careful one.
 *
 * Shared by {@link isDocsRoot}'s comparison against `DOCS_DIR` and `driftFindingsForBundle`'s
 * `docPath` construction (LORE-113) — both read `bundle.label`, and must agree on what it
 * canonicalizes to, or `docPath` could embed a spelling `isDocsRoot`/`fixable` disagrees with.
 */
function normalizeBundleLabel(label: string): string {
  return posix.normalize(label.replace(/\\/g, "/")).replace(/\/+$/, "").toLowerCase();
}

/**
 * Whether a bundle root (as the user named it — or the default) IS the `docs/` bundle `lore sync`
 * operates on, canonicalized ({@link normalizeBundleLabel}) so an equivalent-but-non-canonical
 * spelling is still recognized — a literal string-prefix match against a compound `docPath` would
 * miss these and silently omit `reconcileDriftFindings`' "run `lore sync`" hint for a root it
 * actually can fix.
 */
export function isDocsRoot(label: string): boolean {
  return normalizeBundleLabel(label) === DOCS_DIR.toLowerCase();
}

// ── Argument parsing ───────────────────────────────────────────────────────────

/**
 * Parse `check`'s tokens into target bundle roots and its flags. Commander has already
 * stripped lore's global flags, so anything `--`-prefixed here is a command flag: an
 * unrecognized one is a `usage` error. A `--` ends option parsing so a path may begin with
 * `-`.
 */
function parseCheckArgs(args: readonly string[]): CheckArgs {
  const parsed = parseCommandArgs(args, "check");
  const asOf = singleOptionValue(parsed, "as-of");
  if (asOf !== undefined && okfInstant(asOf) === null) {
    throw usage(
      `--as-of must be a real calendar date in YYYY-MM-DD form, or a date-time with an offset; received ${JSON.stringify(asOf)}`,
      "pass a date such as --as-of 2026-08-13 or an instant such as --as-of 2026-08-13T12:00:00Z",
    );
  }
  return {
    paths: parsed.positionals,
    strict: parsed.flags.has("strict"),
    external: parsed.flags.has("external"),
    asOf,
  };
}

// ── File discovery ─────────────────────────────────────────────────────────────

/** One discovered bundle root: the path the user named (for display), its files, and filename findings. */
interface Bundle {
  /** The bundle root as given (e.g. `docs`), used to disambiguate findings across roots. */
  readonly label: string;
  /** The root's `.md` files, each keyed by its **bundle-root-relative** path. */
  readonly files: CheckInputFile[];
  /** Every regular file in the root, used for existence checks without reading executable assets. */
  readonly availablePaths: ReadonlySet<string>;
  /** Warn-only filename-portability findings for this root (leading `_`, `.mdx`), independent of content. */
  readonly filenameFindings: readonly CheckFinding[];
  /** Typed OKF semantics negotiated from this root's index.md. */
  readonly state: BundleState;
  /** Version diagnostics folded into the deterministic check report. */
  readonly versionIssues: readonly BundleVersionIssue[];
  /** Pages of a 0.3 bundle that could not be read, with the reason; each one is a finding. */
  readonly unreadable?: ReadonlyMap<string, unknown>;
  /**
   * The bundle-relative folders the user asked about, when they named folders inside a 0.3 bundle
   * rather than the bundle. The whole bundle is still loaded and judged; only findings about files
   * in these folders are reported. Absent: everything is.
   */
  readonly folders?: readonly string[];
}

/** Whether the report is about this bundle-relative file; see {@link Bundle.folders}. */
function reportsOn(bundle: Bundle, file: string): boolean {
  return bundle.folders === undefined || bundle.folders.some((folder) => file.startsWith(`${folder}/`));
}

/** The bundle's files the report is about. */
function reportedFiles(bundle: Bundle): CheckInputFile[] {
  return bundle.files.filter((file) => reportsOn(bundle, file.path));
}

/**
 * Discover and read each bundle root's markdown as an **independent** {@link Bundle} — files
 * keyed by their path **within that root**, so a link resolves against its own bundle the same
 * way `loadBundle` derives ids. With no explicit paths the single bundle is `docs/`; otherwise
 * each path names a bundle root (duplicate roots are de-duplicated). The walk reuses the same
 * robust traversal the bundle loader uses (sorted, symlink-safe; its skipped-symlink/
 * unreadable-subdir advisories flow to `warnings`), widened to `.md` **and** `.mdx` so the
 * filename-portability lint can see a stray `.mdx` — only the `.md` files are content-checked.
 *
 * Each root is a separate bundle with its **own id namespace** — so two roots that share a
 * relative path (e.g. a per-bundle `index.md`) never collide or shadow one another, and each is
 * checked in full. Cross-root links are out of scope, the same as any bundle-escaping link.
 *
 * Roots are de-duplicated by {@link canonicalIdentity} (the same realpath-fold `replace.ts`,
 * `validate.ts`, and `rename.ts` already dedup file paths with) — not by the raw joined string —
 * so a symlink alias or a case-variant spelling on a case-insensitive filesystem (`check docs
 * Docs`) that reaches the same physical directory is walked once, not twice. `canonicalIdentity`
 * swallows its own `realpath` failure and falls back to the path verbatim, so a **nonexistent**
 * root's identity is just its own joined path (never collides with anything else already seen)
 * and dedup never short-circuits {@link expandRoot}'s `not_found`/`denied` classification below.
 *
 * In OKF 0.3 the unit is the bundle, not the folder that was typed: a folder without a declaration
 * of its own inside a 0.3 bundle ({@link bundleOfTarget}) stands for that bundle, loaded whole
 * once and narrowed to the folder by {@link Bundle.folders}, so its report is the whole report's
 * part about that folder.
 */
function collectBundles(
  root: string,
  paths: readonly string[],
  warnings: WarningCollector,
  ignoredCache: Map<string, IgnoredEntries | null>,
): Bundle[] {
  const roots = paths.length > 0 ? paths : [DOCS_DIR];
  const bundles: Bundle[] = [];
  const seenRoots = new Set<string>();
  // Where each loaded bundle is in `bundles`, by its real root, so a folder joins the one it is part of.
  const loaded = new Map<string, number>();
  for (const bundleRoot of roots) {
    const absRoot = join(root, bundleRoot);
    const identity = canonicalIdentity(absRoot);
    if (seenRoots.has(identity)) {
      continue; // the same physical root named twice (directly, via symlink, or case) is one bundle
    }
    seenRoots.add(identity);
    const allFiles = expandRoot(absRoot, bundleRoot, warnings, ignoredCache);
    const { dir: enclosing, folder } = bundleOfTarget(identity, root);
    if (folder === "") {
      const index = loaded.get(identity);
      if (index === undefined) {
        loaded.set(identity, bundles.length);
        bundles.push(readBundle(absRoot, bundleRoot, allFiles, ignoredCache));
      } else {
        // Folders of this bundle were named before the bundle itself, which covers them.
        bundles[index] = { ...(bundles[index] as Bundle), folders: undefined };
      }
      continue;
    }
    if (ignoredByGit(enclosing, folder, ignoredCache)) {
      warnings.add(`${bundleRoot} is git-ignored, so ${inStartedName("opum-context")} checked 0 files in it`);
    }
    const index = loaded.get(enclosing);
    if (index !== undefined) {
      const bundle = bundles[index] as Bundle;
      if (bundle.folders !== undefined) {
        bundles[index] = { ...bundle, folders: [...bundle.folders, folder] };
      }
      continue;
    }
    const label = bundleLabelFor(root, enclosing);
    // The folder's own walk above gave the advisories the user should see, so this walk's are dropped.
    const bundleFiles = expandRoot(enclosing, label, new WarningCollector(), ignoredCache);
    loaded.set(enclosing, bundles.length);
    bundles.push({ ...readBundle(enclosing, label, bundleFiles, ignoredCache), folders: [folder] });
  }
  return bundles;
}

/** How a bundle root found by {@link bundleOfTarget} is named: as if the user had typed it. */
function bundleLabelFor(root: string, bundleRoot: string): string {
  if (canonicalIdentity(join(root, DOCS_DIR)) === bundleRoot) {
    return DOCS_DIR; // also when `docs` is itself a link, whose real path is spelled differently
  }
  const label = relative(canonicalIdentity(root), bundleRoot).split(sep).join("/");
  return label === "" ? "." : label;
}

/** Whether git ignores `folder`, a bundle-relative folder inside `bundleRoot`. */
function ignoredByGit(bundleRoot: string, folder: string, ignoredCache: Map<string, IgnoredEntries | null>): boolean {
  const ignored = gitIgnoredEntries(bundleRoot, ignoredCache);
  if (ignored === null) {
    return false;
  }
  const parts = folder.split("/");
  let prefix = "";
  for (const part of parts) {
    prefix = prefix === "" ? part : `${prefix}/${part}`;
    if (ignored.ignoresFile(prefix) || ignored.ignoresFolder(prefix)) {
      return true;
    }
  }
  return false;
}

/** Read one bundle root, whose files {@link expandRoot} has listed, into a {@link Bundle}. */
function readBundle(
  absRoot: string,
  label: string,
  allFiles: readonly string[],
  ignoredCache: Map<string, IgnoredEntries | null>,
): Bundle {
  const docFiles = allFiles.filter(isDocName);
  const unreadable = new Map<string, unknown>();
  const files = docFiles.filter(isMarkdownPath).map((rel): CheckInputFile => {
    try {
      return { path: rel, raw: readSource(join(absRoot, rel), `${label}/${rel}`) };
    } catch (err) {
      unreadable.set(rel, err);
      return { path: rel, raw: "" };
    }
  });
  const version = unreadable.has("index.md") ? resolveBundleState(null) : bundleVersionOf(absRoot, files, unreadable);
  const okfPaths = isOkf03State(version.state);
  if (!okfPaths) {
    throwFirst(unreadable); // before 0.3, one unreadable page ends the run
  }
  const caps = okfCapabilities(version.state.okfVersion);
  const visibleDocFiles = caps.dotPathsAreBundle ? docFiles : docFiles.filter((rel) => !isDotPath(rel));
  const visibleFiles = caps.dotPathsAreBundle ? files : files.filter((file) => !isDotPath(file.path));
  return {
    label,
    files: visibleFiles,
    // Folders and links count as targets for the 0.3 path rules only; older checks know files alone.
    availablePaths: new Set([...allFiles, ...(okfPaths ? collectBundleDirectories(absRoot, ignoredCache) : [])]),
    filenameFindings: visibleDocFiles.flatMap(filenameHazards),
    state: version.state,
    versionIssues: version.issues,
    ...(unreadable.size > 0 ? { unreadable } : {}),
  };
}

/** Throw the first error of pages that could not be read, in file order, if there is one. */
function throwFirst(unreadable: ReadonlyMap<string, unknown>): void {
  for (const err of unreadable.values()) {
    throw err;
  }
}

/** The version a bundle root's index.md declares, read from its already-read files. */
function bundleVersionOf(
  absRoot: string,
  files: readonly CheckInputFile[],
  unreadable: ReadonlyMap<string, unknown>,
): { state: BundleState; issues: readonly BundleVersionIssue[] } {
  const rootIndex = files.find((file) => file.path === "index.md");
  try {
    return readVersionAsCheck(absRoot, rootIndex?.raw);
  } catch (err) {
    if (rootIndex !== undefined) throwFirst(unreadable);
    throw err;
  }
}

/**
 * Check every discovered {@link Bundle} independently and merge into one {@link CheckReport}. Each
 * bundle's deterministic findings and its warn-only filename findings are concatenated, and the
 * latter are folded into `warningCount`. When more than one root is checked, every finding's `file`
 * is prefixed with its bundle label so two roots' same-named files stay distinguishable; a single
 * bundle's findings keep the plain bundle-relative path.
 */
function checkBundles(bundles: readonly Bundle[], asOf: string | undefined): CheckReport {
  const multi = bundles.length > 1;
  const findings: CheckFinding[] = [];
  let fileCount = 0;
  let skippedOutOfBundleLinkCount = 0;
  for (const bundle of bundles) {
    const report = checkBundle(bundle.files, bundle.state, {
      asOf,
      availablePaths: bundle.availablePaths,
      rootName: bundle.label,
      reportsOn: (path) => reportsOn(bundle, path),
    });
    fileCount += report.fileCount;
    skippedOutOfBundleLinkCount += report.skippedOutOfBundleLinkCount;
    const versionFindings: CheckFinding[] = bundle.versionIssues.map((issue) => ({
      severity: issue.severity,
      rule: "okf-version",
      file: "index.md",
      message: issue.message,
    }));
    for (const finding of versionFindings) {
      if (!reportsOn(bundle, finding.file)) continue;
      findings.push(prefixFinding(finding, bundle.label, multi));
    }
    for (const finding of report.findings) {
      findings.push(prefixFinding(finding, bundle.label, multi));
    }
    for (const finding of bundle.filenameFindings) {
      if (!reportsOn(bundle, finding.file)) continue;
      findings.push(prefixFinding(finding, bundle.label, multi));
    }
  }
  const { errorCount, warningCount } = tallySeverity(findings);
  // No reconciliation has run yet at this point (this is `baseReport`, the link/anchor + portability
  // pass only) — definitionally complete; `runCheck` is the only place that ever downgrades this to
  // `false`, once `driftPromise` resolves with a non-null error (LORE-112).
  return { findings, errorCount, warningCount, fileCount, skippedOutOfBundleLinkCount, complete: true };
}

/** Whether a discovered doc path is a content-checkable `.md` (lowercase, matching the bundle loader) rather than a `.mdx`. */
function isMarkdownPath(rel: string): boolean {
  return /\.md$/.test(rel);
}

/**
 * The warn-only filename-portability findings for one discovered doc path (portable-markdown.md
 * §MDX): a leading-underscore **segment** (file or folder) that Docusaurus treats as an ignored
 * partial, and a `.mdx` extension (lore keeps docs as `.md` so they render on
 * GitHub/Obsidian/MkDocs). Both are advisory; the file is named relative to its bundle root.
 */
function filenameHazards(rel: string): CheckFinding[] {
  const findings: CheckFinding[] = [];
  const underscored = rel.split("/").find((segment) => segment.startsWith("_"));
  if (underscored !== undefined) {
    findings.push({
      severity: "warning",
      rule: "portability",
      file: rel,
      message: `non-portable name "${underscored}"; Docusaurus ignores a leading-underscore file or folder as a partial — drop the leading "_"`,
    });
  }
  if (/\.mdx$/i.test(rel)) {
    findings.push({
      severity: "warning",
      rule: "portability",
      file: rel,
      message: `non-portable ".mdx" file; keep docs as .md so they render on GitHub/Obsidian/MkDocs (lore never writes .mdx)`,
    });
  }
  return findings;
}

/**
 * What a 0.3 path can name in a bundle beside its regular files: every sub-directory, as `<dir>/`, and
 * every symbolic link whose target exists inside the bundle. A link is only noted, never followed
 * into. The file walk's git-ignore pruning applies.
 */
function collectBundleDirectories(absRoot: string, ignoredCache: Map<string, IgnoredEntries | null>): string[] {
  const ignored = gitIgnoredEntries(absRoot, ignoredCache);
  const realRoot = canonicalIdentity(absRoot);
  const directories: string[] = [];
  const visit = (relDir: string): void => {
    const absDir = relDir === "" ? absRoot : join(absRoot, relDir);
    let entries: Dirent<string>[];
    try {
      entries = readdirSync(absDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const rel = relDir === "" ? entry.name : `${relDir}/${entry.name}`;
      if (entry.isSymbolicLink()) {
        const abs = join(absRoot, rel);
        const target = canonicalIdentity(abs);
        if (!ignored?.ignoresFile(rel) && existsSync(abs) && target.startsWith(`${realRoot}${sep}`))
          directories.push(rel);
        continue;
      }
      if (!entry.isDirectory() || ignored?.ignoresFolder(rel)) continue;
      directories.push(`${rel}/`);
      visit(rel);
    }
  };
  visit("");
  return directories;
}

/**
 * Expand one bundle root to all bundle-relative regular-file paths it holds — a sorted,
 * symlink-safe walk (its advisories routed to `warnings`). Markdown is filtered for content checks
 * by the caller; the full inventory lets path-valued contracts be checked without opening or
 * executing their target assets. A root that does not exist is a `not_found`
 * {@link LoreError} (exit `3`) naming the path the user gave, so a typo'd bundle root fails
 * loud rather than silently checking nothing; a permission failure is `denied` (exit `4`).
 *
 * A bundle root must be a **directory**: unlike per-file `lore validate`, `check` is a
 * whole-bundle gate — cross-link and anchor resolution only mean something across a bundle's
 * files — so a single-file path is a `usage` error pointing at the bundle directory instead.
 */
function expandRoot(
  absRoot: string,
  given: string,
  warnings: WarningCollector,
  ignoredCache: Map<string, IgnoredEntries | null>,
): string[] {
  let stat: ReturnType<typeof statSync>;
  try {
    stat = statSync(absRoot);
  } catch (cause) {
    ioError(cause, {
      denied: { message: `cannot access "${given}"`, hint: "check filesystem permissions on that path" },
      notFound: { message: `path "${given}" does not exist`, hint: "check the path and try again" },
      input: { path: given },
      rethrowUnknown: true,
    });
  }
  if (!stat.isDirectory()) {
    throw usage(
      `"${given}" is not a directory`,
      "pass a bundle directory (e.g. docs/); `check` validates the whole bundle",
    );
  }
  const ignored = gitIgnoredEntries(absRoot, ignoredCache);
  if (ignored === null) {
    return walkFiles(absRoot, warnings, () => true);
  }
  const files = walkFiles(
    absRoot,
    warnings,
    () => true,
    (relDir) => ignored.ignoresFolder(relDir),
  );
  return files.filter((rel) => !ignored.ignoresFile(rel));
}

/** Whether a file name is a discoverable doc: a lowercase `.md` (content) or any-case `.mdx` (filename lint only). */
function isDocName(name: string): boolean {
  return /\.md$/.test(name) || /\.mdx$/i.test(name);
}

// ── External-URL liveness (opt-in, non-deterministic, never gates) ────────────────

/** Per-request liveness timeout — a slow or hung host is reported, not waited on indefinitely. */
const LIVENESS_TIMEOUT_MS = 5000;
/** How many liveness probes run at once — bounded so a large bundle does not open a socket per URL. */
const LIVENESS_CONCURRENCY = 8;
/** Redirects a single URL may FOLLOW before the probe gives up (so up to `MAX_REDIRECTS + 1` fetches total: the original request plus this many hops) — bounds a malicious/misconfigured redirect chain, mirroring browsers' own conservative caps. */
const MAX_REDIRECTS = 10;
/**
 * The most DISTINCT URLs a single `--external` pass will actually probe. `LIVENESS_CONCURRENCY`
 * and `LIVENESS_TIMEOUT_MS` only bound how FAST the worklist drains, not how BIG it may be — a
 * bundle with tens of thousands of external links would still enqueue and probe every one of
 * them, so the whole pass's wall-clock time (and open-socket count) would scale unboundedly with
 * the bundle's size. URLs beyond this cap are never probed; each is instead reported as its own
 * advisory `external-link` finding ({@link probeLiveness}) so an oversized worklist degrades
 * visibly rather than just running for an unbounded amount of time.
 */
const LIVENESS_MAX_URLS = 500;

/**
 * The real network probe: the global `fetch`, always requesting manual redirect handling (never
 * `"follow"`) so LORE-71's SSRF guard in {@link probeOne} sees — and re-validates — every hop
 * itself, rather than letting `fetch()` silently chase a redirect to a blocked destination.
 */
const defaultFetch: FetchLike = async (url, init) => {
  // The probe never reads a body, so it asks for no compressed answers.
  const response = await fetch(url, { signal: init?.signal, redirect: "manual", decompress: false });
  const result = { ok: response.ok, status: response.status, location: response.headers.get("location") };
  // Release the underlying socket WITHOUT reading it, once headers/status/location are captured.
  // This function is called once per hop (`probeOne` re-invokes it for a followed 3xx redirect and
  // again for the terminal response), so this single, unconditional cancel covers BOTH paths —
  // there's no separate "redirect" vs. "terminal" branch here to duplicate it into. Left undrained,
  // each of up to `LIVENESS_MAX_URLS` responses per `--external` pass would retain its connection
  // until GC. Cancelling (not reading) preserves LORE-71's SSRF invariant (`probeOne`'s own docs,
  // above): the probe still never reads or reports a byte of body content.
  await response.body?.cancel().catch(() => {});
  return result;
};

/** The real DNS resolver: `node:dns`'s `lookup`, narrowed to the {@link ResolveHost} the SSRF guard needs (every address a hostname resolves to, not just the first). */
const defaultResolveHost: ResolveHost = async (hostname) => {
  const records = await dnsLookup(hostname, { all: true });
  return records.map((record) => record.address);
};

/** Prefix each external link's `file` with its bundle label in multi-bundle mode, matching the gate findings. */
function prefixLinks(links: ExternalLink[], label: string, multi: boolean): ExternalLink[] {
  return links.map((link) => prefixFinding(link, label, multi));
}

/**
 * Probe every external URL in the worklist for liveness and return one advisory `external-link`
 * warning per dead/unreachable/blocked/skipped occurrence (a live, allowed URL yields none). Each
 * **distinct** URL is probed at most once (deduplicated), under a bounded concurrency and a
 * per-request timeout, then the result is fanned back out to every `(file, url)` that referenced
 * it — so a URL linked from five files is probed once but reported five times. Pure-ish: all
 * network goes through the injected `fetchFn`/`resolveHost`, and a probe rejection becomes a
 * finding, never a throw.
 *
 * The worklist's distinct URLs are capped at {@link LIVENESS_MAX_URLS}: anything beyond the first
 * `LIVENESS_MAX_URLS` (in first-seen order) is never probed at all — it is reported directly as a
 * "was not probed: exceeded the liveness cap" finding, the same way a blocked or dead URL is
 * reported, so an oversized worklist is visible in the report rather than just making the whole
 * pass run for an unbounded amount of time.
 */
async function probeLiveness(
  links: readonly ExternalLink[],
  fetchFn: FetchLike,
  resolveHost: ResolveHost,
): Promise<CheckFinding[]> {
  const uniqueUrls = [...new Set(links.map((link) => link.url))];
  const probedUrls = uniqueUrls.slice(0, LIVENESS_MAX_URLS);
  const skippedUrls = new Set(uniqueUrls.slice(LIVENESS_MAX_URLS));
  const failureByUrl = new Map<string, string | null>(); // null = alive; string = the failure reason
  await mapWithConcurrency(probedUrls, LIVENESS_CONCURRENCY, async (url) => {
    failureByUrl.set(url, await probeOne(url, fetchFn, resolveHost));
  });
  const findings: CheckFinding[] = [];
  for (const link of links) {
    const failure = skippedUrls.has(link.url)
      ? `was not probed: exceeded the liveness cap of ${LIVENESS_MAX_URLS} distinct URLs`
      : failureByUrl.get(link.url);
    if (failure != null) {
      findings.push({
        severity: "warning",
        rule: "external-link",
        file: link.file,
        message: `external link "${link.url}" ${failure}`,
      });
    }
  }
  return findings;
}

/**
 * Whether `url`'s destination (its hostname, resolved to every IP address it answers to) is
 * loopback/link-local/private/reserved (LORE-71's SSRF guard) — `null` when it's allowed. An
 * unparseable URL or a non-`http(s)` scheme is treated as blocked too (belt-and-braces: the
 * worklist only ever contains `http(s)` links per {@link collectExternalLinks}'s own filter, so
 * this should never actually fire, but the guard must never assume its only caller is honest). A
 * DNS-resolution failure is NOT blocked here — that's an ordinary liveness failure ({@link
 * probeOne}'s own catch already reports "is unreachable"), not a security refusal, so it
 * deliberately propagates rather than being swallowed into a false "blocked" verdict.
 *
 * **Known, accepted limitation** (confirmed by independent adversarial review, not a gap this
 * function can close on its own): this validates the address(es) `resolveHost` returns RIGHT NOW,
 * but the actual `fetch()` a hop later does its OWN independent DNS resolution when it connects —
 * a classic TOCTOU/DNS-rebinding window (a short-TTL record answering safely here and differently
 * at connect time). Accepted because `--external` is advisory-only CI liveness (never gates, and
 * `probeOne` never reads/reports a response body — only `status`/`location`), so the worst a
 * successful rebind achieves is a bare GET landing on an internal host, not data exfiltration
 * through the report. Fully closing this would need pinning the actual socket connection to the
 * validated address (e.g. a custom low-level dispatcher), which is a materially bigger change than
 * this task's own AC calls for.
 */
async function blockedDestination(url: string, resolveHost: ResolveHost): Promise<string | null> {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return "has an unparseable URL";
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return `uses a disallowed scheme "${parsed.protocol}"`;
  }
  // `URL#hostname` keeps an IPv6 literal's brackets (e.g. "[::1]") — the package-backed literal
  // parser/classifier need the bare address. A literal IP is classified DIRECTLY, never through
  // `resolveHost`: it is not a name to resolve, and deferring to `resolveHost` here would let an
  // injected DNS fake that ignores its `hostname` argument (a reasonable "allow everything" test
  // default) accidentally paper over a literal blocked-IP URL — the guard's correctness must not
  // depend on `resolveHost` actually inspecting its input.
  const hostname = parsed.hostname.replace(/^\[|\]$/g, "");
  const addresses = isAddressLiteral(hostname) ? [hostname] : await resolveHost(hostname);
  // The real `node:dns` resolver throws (never resolves empty) when a hostname has no records, so
  // this shouldn't fire against `defaultResolveHost` — but a custom `ResolveHost` returning `[]`
  // for "nothing found" (a plausible alternative contract) must fail CLOSED, not vacuously pass
  // the `for` loop below and let the fetch through unvalidated.
  if (addresses.length === 0) {
    return "resolved to no addresses";
  }
  for (const address of addresses) {
    const verdict = classifyAddress(address);
    if (verdict.blocked) {
      return `resolves to a blocked address (${address}, ${verdict.reason})`;
    }
  }
  return null;
}

/**
 * Probe one URL: `null` when it (or the live end of a redirect chain starting from it) answers
 * `2xx`, else a short reason (blocked, a non-OK status, a timeout, or an unreachable host).
 *
 * SSRF guard (LORE-71): EVERY hop — the original URL and each redirect target — is destination-
 * checked via {@link blockedDestination} BEFORE `fetchFn` is ever called for it. `fetchFn` is
 * always asked for manual redirect handling ({@link FetchLike}'s `redirect: "manual"`), so a 3xx
 * response's `Location` is inspected and re-validated by THIS function rather than silently
 * auto-followed by the underlying HTTP client (AC2) — a blocked redirect target stops the chain
 * immediately, with no request ever issued for it (AC1/AC3). Bounded to {@link MAX_REDIRECTS}
 * hops so a redirect loop can't hang the probe forever.
 */
async function probeOne(url: string, fetchFn: FetchLike, resolveHost: ResolveHost): Promise<string | null> {
  let current = url;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    try {
      // The destination check and the fetch share ONE try/catch: a DNS-resolution fault (a
      // genuinely non-existent host, a resolver timeout) is an ordinary liveness failure, not a
      // security refusal — it must land in the same "is unreachable" bucket a fetch fault would,
      // never escape uncaught (which would silently drop this URL's finding — see LORE-71 notes).
      const blocked = await blockedDestination(current, resolveHost);
      if (blocked !== null) {
        return `was not probed: ${blocked}`;
      }
      const response = await fetchFn(current, { signal: AbortSignal.timeout(LIVENESS_TIMEOUT_MS), redirect: "manual" });
      if (response.status >= 300 && response.status < 400 && response.location) {
        // Resolve a relative Location against the CURRENT url (redirects are commonly relative).
        current = new URL(response.location, current).toString();
        continue;
      }
      return response.ok ? null : `is dead (HTTP ${response.status})`;
    } catch (cause) {
      if (cause instanceof Error && cause.name === "TimeoutError") {
        return `did not respond within ${LIVENESS_TIMEOUT_MS}ms`;
      }
      return `is unreachable (${cause instanceof Error ? cause.message : String(cause)})`;
    }
  }
  return `exceeded ${MAX_REDIRECTS} redirects`;
}

// ── Output ─────────────────────────────────────────────────────────────────────

/** The per-result-type rendering bundle for `check` (output.ts dispatches on the mode). */
function reportRenderable(data: CheckReport, countBrokenLinks: boolean): Renderable<CheckReport> {
  return {
    kind: "check.report",
    data,
    // Pretty and plain share a layout; only color differs (plain is always ANSI-free), so a
    // single renderer keyed on the color flag keeps the two views from ever drifting.
    pretty: (report, opts) => renderReport(report, opts.color, countBrokenLinks),
    plain: (report) => renderReport(report, false, countBrokenLinks),
  };
}

/**
 * One line per gate finding, then the opt-in external-liveness findings, then one line per type
 * whose bundle rules read something ({@link readCountsLine}), then a summary line.
 */
function renderReport(data: CheckReport, color: boolean, countBrokenLinks: boolean): string {
  const lines: string[] = data.findings.map((finding) => findingLine(finding, color));
  for (const finding of data.externalFindings ?? []) {
    lines.push(findingLine(finding, color));
  }
  for (const [type, counts] of Object.entries(data.readCounts ?? {})) {
    lines.push(readCountsLine(type, counts));
  }
  if (data.agentProfileCounts !== undefined) {
    lines.push(agentProfileCountsLine(data.agentProfileCounts));
  }
  lines.push(summaryLine(data, color, countBrokenLinks));
  return lines.join("\n");
}

/**
 * What a type's bundle rules read (LCLI-596, OPAG-425 R7), e.g. `Constants read: entries 3,
 * comparable sources 1, not comparable sources 0, references 2` — each count key's camelCase
 * spelled as words, so the line names exactly the `readCounts` fields `--json` carries.
 */
function readCountsLine(type: string, counts: Readonly<Record<string, number>>): string {
  const parts = Object.entries(counts).map(
    ([key, count]) => `${key.replace(/([A-Z])/g, " $1").toLowerCase()} ${count}`,
  );
  return `${type} read: ${parts.join(", ")}`;
}

/**
 * What the agent-profile pass read (LCLI-642), e.g. `Agent profiles read: 4, 0 over capacity`. Printed
 * beside the findings so a clean capacity result is never mistaken for a pass that measured nothing —
 * and `unmeasurable` appears only when some profile could not be measured here at all, which is the
 * one state in which `read` alone would overstate the coverage.
 */
function agentProfileCountsLine(counts: AgentProfileCounts): string {
  const parts = [`${counts.read} read`, `${counts.overCapacity} over capacity`];
  if (counts.unmeasurable > 0) {
    parts.push(`${counts.unmeasurable} not measurable in this bundle`);
  }
  return `Agent profiles: ${parts.join(", ")}`;
}

/**
 * One finding line: `<severity> <file> [<rule>]: <message>`.
 *
 * `finding.file` and `finding.message` are untrusted: `message` embeds a raw link target or
 * fragment lifted verbatim from authored markdown (`core/check.ts`'s broken-link/broken-anchor
 * findings), so either field can carry an ANSI escape sequence or an embedded newline. Left
 * unstripped, an escape sequence could repaint or move the cursor, and a newline would forge an
 * extra finding row once `renderReport` joins lines with `\n`. Both fields are run through the
 * shared {@link stripAnsiAndControls} (LORE-181's single home for this strip) before
 * interpolation, matching every sibling surface (`output.ts`, `commands/query.ts`,
 * `core/validate.ts`, `core/links.ts`). The stored message keeps its fixed command
 * spelling for `--json`; the printed line renders it in the started name (OCTX-958).
 */
function findingLine(finding: CheckFinding, color: boolean): string {
  const tone = finding.severity === "error" ? ANSI.red : ANSI.yellow;
  const file = stripAnsiAndControls(finding.file);
  const message = inStartedName(stripAnsiAndControls(finding.message));
  return `${paint(finding.severity, tone, color)} ${file} [${finding.rule}]: ${message}`;
}

/**
 * The trailing summary: file/error/warning counts (the error count painted when nonzero), plus a
 * separate `N external issue(s)` segment when `--external` ran — kept distinct from the gate's
 * `warning` count because external-liveness results never affect the exit code.
 */
function summaryLine(data: CheckReport, color: boolean, countBrokenLinks: boolean): string {
  const errors = `${data.errorCount} ${plural(data.errorCount, "error")}`;
  const painted = data.errorCount > 0 ? paint(errors, ANSI.red, color) : errors;
  const brokenLinks = data.findings.filter((finding) => finding.rule === "broken-link").length;
  const parts = [
    `${data.fileCount} ${plural(data.fileCount, "file")}`,
    painted,
    `${data.warningCount} ${plural(data.warningCount, "warning")}`,
    ...(countBrokenLinks ? [`${brokenLinks} broken ${plural(brokenLinks, "link")}`] : []),
    `${data.skippedOutOfBundleLinkCount} out-of-bundle ${plural(data.skippedOutOfBundleLinkCount, "link")} skipped`,
  ];
  if (data.externalFindings !== undefined) {
    parts.push(`${data.externalFindings.length} external ${plural(data.externalFindings.length, "issue")}`);
  }
  return parts.join(", ");
}

/** Pluralize a noun by count (`1 error`, `2 errors`). */
function plural(count: number, noun: string): string {
  return count === 1 ? noun : `${noun}s`;
}

/** A `usage` {@link LoreError} (exit `2`) with an actionable hint. */
function usage(message: string, hint: string): LoreError {
  return new LoreError("usage", message, hint);
}
