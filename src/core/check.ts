/**
 * check.ts — the **pure** engine behind `lore check`'s link/anchor + portability passes.
 *
 * `lore check` is lore's read-only CI **drift gate** (ADR-0007). Of its four specified
 * passes, this module owns the deterministic, dependency-free judgments:
 *
 * - **Internal cross-link + heading-anchor validation** (the gate, exit `6`): every
 *   relative `.md` link target in the bundle must resolve to a real file, and every
 *   `#fragment` must resolve to a real heading slug in the target file. A broken link or
 *   a rotted anchor is an **error** {@link CheckFinding}.
 * - **Portability lint** (advisory, warn-only): non-portable link *form* (via the shared
 *   {@link validateLink} classifier) plus a body-text scan for Obsidian-isms (wikilinks,
 *   embeds, callouts, highlights, `%%`-comments). Every such finding is a **warning** that
 *   never fails the gate on its own (ADR-0007, portable-markdown.md).
 * - **Task-progress reconciliation + managed-block drift** (LORE-27; status drift gates, `lore:tasks`
 *   block drift is advisory by default): a concept whose version-selected task rollup (`status` in
 *   OKF 0.1, `lore_task_status` in OKF 0.2) no longer matches its live Backlog rollup, or whose
 *   `<!-- lore:tasks -->` region no longer matches what {@link regenerateTaskBlock} would
 *   produce from current task data, is drift — the same condition `lore sync` would fix by
 *   writing. {@link reconcileDriftFindings} is the pure judgment; resolving each linked task's
 *   live status (the Backlog JSON adapter) and reading each concept's on-disk bytes are
 *   command-layer IO (`commands/check.ts`, via the shared `commands/reconcile-shared.ts`
 *   gather it also feeds to `lore sync`) — ADR-0014 keeps that IO out of core. The two findings
 *   carry DIFFERENT severities (DEC-282 item 3, LCLI-793): **status drift is an error** that always
 *   gates, while **`lore:tasks` block drift is a warning** by default (it gates under `--strict`).
 *   Any tracker write can stale the block, and the tracker cannot rewrite it — only `lore sync`
 *   writes the region — so a hard failure on block drift alone made every tracker write cost a
 *   `sync` + `check` round trip. Only drift CONFINED to `lore:tasks` softens: every other drift rule
 *   (`index-drift`, `schema-drift`, `status-drift`, broken links/anchors) stays an error in both
 *   modes, so a mixed report still exits `6`.
 * - **OKF staleness** (advisory): an OKF 0.2 concept whose `stale_after` date is today or earlier
 *   produces a warning. The command layer supplies the UTC date, preserving this module's purity.
 *
 * External-URL liveness is opt-in and deferred (no networking in core).
 *
 * Per the core contract (lore-design §2.1) everything here is pure: `{ path, raw }` files
 * in, typed findings out — no filesystem, no printing, no flags, no `process.exit`. The
 * command layer (`commands/check.ts`) discovers and reads the bundle's files and hands
 * their bytes here; this module owns the judgement.
 *
 * ### Resolution is against the whole bundle, not just concepts
 *
 * Link existence is checked against **every `.md` file** in the bundle — concepts *and*
 * the frontmatter-free `index.md`/`log.md` hubs — not just the concept graph. This is
 * exactly what `indexes.ts` documents as required: a generated hub links to sub-indexes
 * that are *not* concepts, so resolving only against the concept map would flag every
 * correct hub link as broken. Resolving against file membership makes those reserved
 * targets resolve with no special case.
 *
 * A link whose target resolves **above the bundle root** (a `../`-escaping path, e.g. a
 * managed `lore:tasks` block's link to a `backlog/tasks/*.md` file) is **out of scope**
 * here — the bundle membership cannot see outside `docs/` — and is counted as skipped rather
 * than reported broken, unlike an external URL (which is omitted from this deterministic count).
 * (Those cross-bundle links arrive with
 * `lore sync`/LORE-26; validating them is that pass's concern.)
 */

import { posix } from "node:path";
import GithubSlugger, { slug as githubSlug } from "github-slugger";
import * as ipaddr from "ipaddr.js";
import * as yaml from "js-yaml";
import type { Nodes } from "mdast";
import { fromMarkdown } from "mdast-util-from-markdown";
import type { AgentProfileCapacity } from "./agent-context";
import { extractLinkTargets, footnoteDefinitionLinks, nodeText, resolveRef, walkMdast } from "./bundle";
import { hasStrayFrontmatterFence, idFromPath, normalizeInput, splitRawConcept, tryReadFrontmatter } from "./concept";
import { type Finding, isAdviceOnlyFinding as isAdviceOnly, type Severity } from "./finding";
import { INDEX_BLOCK_BEGIN } from "./indexes";
import { decodeTarget, encodePathSegments, isExternalTarget, type LinkFinding, pathPart, validateLink } from "./links";
import { type ManagedTaskRow, regenerateTaskBlock, regenerateTaskBlockKeepingCrlf } from "./managed-block";
import { isReservedPath, isRootIndexOf, okfPathFields, okfPathTarget } from "./okf-paths";
import {
  type BundleState,
  DEFAULT_OKF_VERSION,
  type OkfVersion,
  okfCapabilities,
  type TaskRollupField,
} from "./okf-version";
import { compareCodeUnits } from "./order";
import {
  ATTESTED_COMPUTATION_TYPE,
  PROFILE_REL_PATH,
  type Profile,
  profileForBundle,
  profileTypeDeclaresField,
} from "./profile";
import { RECONCILED_STATUSES, type ReconciledStatus } from "./reconcile";
import { claimVersion, RELATION_KINDS, readRelations, relationVersionState } from "./relations";
import { foldSchemaName, readGeneratorStamp, SCHEMAS_DIR, typeDirectory } from "./schema";
import { isIsoCalendarDate, reservedFileFindings, strayFenceMessage } from "./validate";

export { isIsoCalendarDate };

/** `error` fails the gate (exit `6`); `warning` is advisory (fails only under `--strict`). The shared {@link Severity}. */
export type CheckSeverity = Severity;

/**
 * Which check produced a {@link CheckFinding}. `broken-link`/`broken-anchor` and
 * `status-drift`/`unsupported-task-coupling`/`index-drift`/`schema-drift`
 * are all error-tier gate findings; `managed-block-drift` (a stale lone `<!-- lore:tasks -->`
 * region) is **warn**-tier — advisory by default, gated under `--strict` (DEC-282 item 3,
 * LCLI-793) — as are `unknown-type`/`portability`; `external-link`
 * is the opt-in, non-deterministic liveness advisory (`--external`) that never fails the gate
 * (ADR-0007). `double-frontmatter` (LCLI-372) is error-tier defense-in-depth: a file whose body
 * itself opens with a second, parseable `---` frontmatter fence -- the shape `lore new` already
 * rejects at scaffold time, caught here for a file that reaches disk another way.
 *
 * The three `relation-*` rules (ADR-0021) are all **warn**-tier, each for its own reason.
 * `broken-relation` matches `broken-source`: a frontmatter reference that resolves to nothing is a
 * quality signal, and the graph already tolerates it as a dangling edge. `unknown-relation-kind` is
 * where the vocabulary is enforced at all -- membership is deliberately not a parse failure, so if
 * this rule did not exist an unrecognised kind would be silently absent from the graph.
 * `relation-version-drift` is the one that must stay a warning on principle: lore can see that a
 * cited `claim_version` moved, and cannot see whether the citing argument still holds. Reporting
 * that as an error would be a correctness verdict lore is not entitled to.
 *
 * `type-shape`, `singleton-type`, `frontmatter` and `required-section` (LCLI-595) come from the
 * per-type rule registry (`core/type-rules.ts`), run beside `check`'s per-file type peek, and only
 * for a registered built-in type. `type-shape` is that type's own content rules failing (error), or
 * its one advisory (warning, e.g. an over-long Constitution Principles section). `frontmatter` and
 * `required-section` are `lore validate`'s own profile-shape errors for the same document, under
 * validate's rule names — for every type since LCLI-606. `quote-safety` (LCLI-612) is likewise
 * validate's own error-tier finding for an unquoted frontmatter scalar YAML-1.1 consumers read
 * differently, same rule name and message; validate's warning-tier quote-safety (a bare date) is not
 * reported. `singleton-type` is a second document of a type a bundle may hold only one of (error),
 * counted per selected bundle root.
 *
 * `duplicate-adr-ordinal` (LCLI-712, DEC-180 (1)) is a **bundle-wide** error, the one rule here that
 * is neither per-file nor a drift comparison: two ADRs under the ADR directory whose filenames share
 * a leading ordinal — `/^(\d+)-/`, compared NUMERICALLY so `0010-…` and `10-…` collide. It reports a
 * collision `lore new adr` structurally CANNOT prevent: {@link nextAdrNumber} numbers from the working
 * tree alone, so two branches each scaffolding "the next" ADR produce different slugs
 * (`0010-alpha.md`, `0010-beta.md`) that merge with no git conflict. The finding is attributed to the
 * first conflicting path in {@link compareCodeUnits} order and its message names every conflicting
 * path and the duplicated integer; the remedy is stated in prose because `lore adr renumber` does not
 * exist yet (DEC-180 (2)) — the message names no `lore` subcommand it could not run.
 *
 * `source-of-truth`, `zero-entries-read` and `deprecated-reference` (LCLI-596) come from a
 * registered type's BUNDLE rules (`TypeRule.bundle`), today only the built-in Constants type:
 * an entry whose JSON/TOML/YAML `source_of_truth` disagrees with its `value` or cannot be read
 * (error), a Constants document from which no entry was read -- the positive control (error), and a
 * link citing a deprecated or retired entry (warning, on the citing file; the message says which).
 *
 * Two rules name their severity by a constant rather than a literal at the call site.
 * `agent-profile-capacity` (LCLI-642, DEC-11) is one: a `.lore/agents/*.toml` profile whose
 * declared sources cannot fit its `max_tokens` budget. It ships as a **warning for one release**,
 * so external users are not turned red without notice, and DEC-11 then makes it an error -- the
 * flip is that one constant's value ({@link AGENT_PROFILE_CAPACITY_SEVERITY}; LCLI-646 holds the
 * schedule). `agent-profile-pin-capacity` (LCLI-702, DEC-172 (4at)) is the other, fixed at
 * {@link AGENT_PROFILE_PIN_CAPACITY_SEVERITY}: a source several profiles name that leaves any of
 * them over capacity.
 *
 * `task-status-enum-inherited` (LCLI-730, DEC-192 (8); its surface ratified by DEC-192 (10),
 * opum-ai/opum-doc#1023 / #1053) is a **warn**-tier load-time finding, emitted ONCE per profile
 * rather than per document and attributed to the profile file that carries the defect. An OKF
 * **0.1** task-coupled type -- one declaring the `tasks` field, which is how `lore check` decides
 * task coupling everywhere ({@link profileTypeDeclaresField}) -- whose merged `status` enum is
 * CLOSED and omits all three rollup values (`todo`/`in-progress`/`done`) has closed its own rollup
 * key: `status` IS that key on 0.1
 * ({@link import("./okf-version").taskRollupFieldFor}), so a written `status: done` is refused by the
 * generated TYPE SCHEMA before any lifecycle check. The warning names the type, the enum and the
 * remedy (declare `status` on the type -- open, or including the rollup values). It is **not** an
 * error and does not change what loads: the schema's own refusal of such a document stays exactly as
 * it is, and a reader who wants the rollup key applies the remedy. It is deliberately NOT keyed on
 * the compiler's fallback triple -- an OPEN `status`, and the built-in profile (whose `status` is an
 * open optional string), reads the built-in `[draft, stable, deprecated]` fallback and stays SILENT;
 * only a DECLARED closed enum warns.
 */
export type CheckRule =
  | "type-shape"
  | "singleton-type"
  | "source-of-truth"
  | "zero-entries-read"
  | "deprecated-reference"
  | "frontmatter"
  | "required-section"
  | "quote-safety"
  | "broken-link"
  | "broken-anchor"
  | "broken-source"
  | "broken-computation"
  | "broken-path"
  | "log-format"
  | "index-format"
  | "opening-fence"
  | "supersession"
  | "stale-after"
  | "status-drift"
  | "managed-block-drift"
  | "unsupported-task-coupling"
  | "index-drift"
  | "duplicate-adr-ordinal"
  | "schema-drift"
  | "schema-unattributable"
  | "okf-version"
  | "unknown-type"
  | "portability"
  | "external-link"
  | "double-frontmatter"
  | "not-a-concept"
  | "broken-relation"
  | "unknown-relation-kind"
  | "relation-version-drift"
  | "agent-profile-capacity"
  | "agent-profile-pin-capacity"
  | "agent-profile-reference"
  | "task-status-enum-inherited";

/**
 * One problem found in the bundle, attributed to the file that carries it: the shared
 * {@link Finding} (narrowed to `check`'s rules) plus that per-file attribution.
 */
export type CheckFinding = Finding<CheckRule> & {
  /** The bundle-root-relative POSIX path of the file the finding is in. */
  readonly file: string;
  /**
   * Present on every `schema-drift` / `schema-unattributable` finding and nowhere else: which of the
   * four committed-schema conditions it is (LCLI-565). Carried per finding so a run that exits `7`
   * still shows every `6`-class schema finding with its own class (OPAG-373).
   */
  readonly schemaClass?: SchemaDriftClass;
};

/**
 * The committed-schema conditions (docs/specs/committed-schema-generator-stamp.md, decision table).
 * `missing`/`stale`/`orphaned` are drift (exit `6`) with a remedy whose `lore schema export` step
 * must then be COMMITTED for the drift to clear (LCLI-545); `unattributable` is indeterminate
 * (exit `7`) and has no automatic remedy by design.
 */
export type SchemaDriftClass = "missing" | "stale" | "orphaned" | "unattributable";

/**
 * Whether a finding is an INDETERMINATE one — the gate looked and cannot judge from here, so it
 * must neither pass nor be reported as a repairable failure (exit `7`, LCLI-565). The one predicate
 * the command layer's exit code keys on.
 */
export function isIndeterminateFinding(finding: CheckFinding): boolean {
  return finding.rule === "schema-unattributable";
}

/** One bundle file handed to {@link checkBundle}: its **bundle-root-relative** path and raw bytes. */
export interface CheckInputFile {
  /** Bundle-root-relative POSIX path (e.g. `adr/0007-x.md`) — the id space links resolve within. */
  readonly path: string;
  /** The file's raw UTF-8 content (frontmatter fence included; stripped here). */
  readonly raw: string;
}

/** Explicit inputs supplied by the command layer; omitting `asOf` disables time-sensitive checks. */
export interface CheckBundleOptions {
  /** Pinned evaluation date in YYYY-MM-DD form, or an OKF date-time for instant-precision checks. */
  readonly asOf?: string;
  /** Every regular file path in the bundle, used only for path existence checks; file bytes are never read here. */
  readonly availablePaths?: ReadonlySet<string>;
  /** The bundle root's repo-relative path, used by OKF 0.3 path resolution; defaults to `docs`. */
  readonly rootName?: string;
  /**
   * Which files the report is about; absent means all of them. Every file still counts as part of
   * the bundle that links resolve in, so a report on one folder says exactly what the report on the
   * whole bundle says about that folder.
   */
  readonly reportsOn?: (path: string) => boolean;
}

/**
 * Whether a finding is advice that never fails the run, not even under `--strict`. OKF 0.3 section
 * 3.2 asks validators to warn about a `.md` file without a `type`, and says in the same rule that
 * such a file does not affect conformance, so a conformant bundle must be able to pass `--strict`.
 */
export function isAdviceOnlyFinding(finding: CheckFinding): boolean {
  return isAdviceOnly(finding);
}

/** Whether frontmatter makes its page a concept: a `type` that is text and not empty (OKF 0.3 section 3.2). */
export function hasConceptType(frontmatter: Readonly<Record<string, unknown>> | null): boolean {
  return typeof frontmatter?.type === "string" && frontmatter.type.trim() !== "";
}

/** Whether this bundle contains a currently implemented rule that needs an evaluation date. */
export function hasDateSensitiveCheckRules(files: readonly CheckInputFile[], state: BundleState): boolean {
  const capabilities = okfCapabilities(state.okfVersion);
  if (!capabilities.staleAfter) {
    return false;
  }
  return files.some((file) => {
    if (!capabilities.dotPathsAreBundle && isDotPath(file.path)) {
      return false;
    }
    if (!capabilities.reservedFilesAreConcepts && isReservedPath(file.path)) {
      return false;
    }
    try {
      const frontmatter = tryReadFrontmatter(file.path, file.raw, state.okfVersion);
      if (capabilities.typelessFile === "skip" && !hasConceptType(frontmatter)) {
        return false;
      }
      const staleAfter = frontmatter?.stale_after;
      if (capabilities.staleAfterPrecision === "instant") {
        return okfInstant(staleAfter) !== null;
      }
      return typeof staleAfter === "string" && isIsoCalendarDate(staleAfter);
    } catch {
      return false;
    }
  });
}

/** The aggregate result of a `lore check` run over a bundle. */
export interface CheckReport {
  /** Every deterministic finding, in file-then-document order (the gate + portability lint). */
  readonly findings: readonly CheckFinding[];
  /**
   * Total error-severity findings — the gate count. This module's own passes (`checkBundle`)
   * contribute `broken-link`/`broken-anchor`; `commands/check.ts` folds in `status-drift`/
   * `managed-block-drift` (LORE-27) on top via the same {@link tallySeverity}, so a consumer of the
   * final `check.report` should not assume this counts only link/anchor problems.
   */
  readonly errorCount: number;
  /** Total deterministic warning-severity findings (unknown type and portability) — advisory. */
  readonly warningCount: number;
  /** Number of files examined. */
  readonly fileCount: number;
  /**
   * Number of relative `.md` links that normalize above the selected bundle root and
   * were therefore not resolved. Informational only: skipped links are not findings and never
   * affect the error/warning counts or exit code.
   */
  readonly skippedOutOfBundleLinkCount: number;
  /**
   * How much each registered type's bundle rules READ (LCLI-596, OPAG-425 R7), keyed by canonical
   * type and summed across the selected bundle roots — for Constants: `entries`,
   * `comparableSources` (compared against a JSON/TOML/YAML file), `notComparableSources`, and
   * `references` (links into the document). Printed beside the findings so a clean result can be
   * told apart from a pass that read nothing. Present only when a document of such a type was
   * found; informational, never affects the exit code (its failures are findings).
   */
  readonly readCounts?: Readonly<Record<string, Readonly<Record<string, number>>>>;
  /**
   * Whether every pass that was supposed to run for this report actually finished. Always `true`
   * from this module (`checkBundle`/`summarize` are fully synchronous and never partial) — it only
   * ever goes `false` in `commands/check.ts`'s emitted report, when the async status/managed-block
   * reconciliation pass (LORE-27) errors mid-run for some bundle root (a missing linked task, a bad
   * status-flow config, a malformed managed block). That failure is a real gate error and is always
   * re-thrown after emitting, but the findings collected up to that point can still have
   * `errorCount === 0` (the failure short-circuited before any finding was produced) — indistinguishable
   * from a genuinely clean, complete run without this field (LORE-112). A JSON consumer reading only
   * stdout should treat `complete: false` the same as a non-zero exit code / a caught rejection.
   */
  readonly complete: boolean;
  /**
   * What the `lore check` run's agent-profile pass READ (LCLI-642, the LCLI-596 precedent applied to
   * a second pass): present exactly when the repository declares at least one profile, so a clean
   * capacity answer can be told apart from a pass that measured nothing. `read` counts the profiles
   * the capacity measurement could resolve and compare; `unmeasurable` counts the ones it could not:
   * a declared reference that does not resolve in this bundle (a `member::id` reference meaningful
   * only under `--workspace`), or an anchor the pack renderer cannot resolve although the validator
   * accepted it (LCLI-642 review F1). Counted rather than silently treated as fitting.
   * Informational: it never affects the exit code, because its failures ARE findings.
   */
  readonly agentProfileCounts?: AgentProfileCounts;
  /**
   * Opt-in external-URL **liveness** results (`--external`), each an `external-link` warning. These
   * are **non-deterministic** (they depend on the network), so they are kept out of the gate
   * entirely: never folded into {@link errorCount}/{@link warningCount}, never affecting the exit
   * code — not even under `--strict` (ADR-0007). Absent (undefined) unless `--external` ran. Core
   * leaves this empty; the command layer fills it (the probing is network IO, ADR-0014).
   */
  readonly externalFindings?: readonly CheckFinding[];
}

/** How many `.lore/agents/*.toml` profiles the capacity pass measured, and how many it could not (see {@link CheckReport.agentProfileCounts}). */
export interface AgentProfileCounts {
  /** Profiles whose declared set was measured against their budget. */
  readonly read: number;
  /** Of those, how many are over capacity — the profiles a finding was emitted for. */
  readonly overCapacity: number;
  /** Profiles a declared reference did not resolve for, so nothing was measured: not evidence of fitting. */
  readonly unmeasurable: number;
}

/** One external URL discovered in the bundle, attributed to its file — the `--external` probe's worklist item. */
export interface ExternalLink {
  /** The bundle-root-relative POSIX path of the file the link is in. */
  readonly file: string;
  /** The external `http(s)` URL as authored. */
  readonly url: string;
}

/**
 * Collect the distinct `http(s)` link targets per file — the worklist the opt-in `--external`
 * liveness probe (command layer) fetches. Pure: it parses the same bundle bodies and returns URLs,
 * touching no network (ADR-0014). Only `http`/`https` are returned; other external schemes
 * (`mailto:`, `tel:`, protocol-relative `//host`) are not liveness-checkable and are skipped, as
 * are duplicates **within a file** (one finding per file per URL). Parsing here, rather than
 * reusing {@link checkBundle}'s internal parse, keeps that gate function's signature unpolluted by
 * the optional, non-deterministic feature.
 */
export function collectExternalLinks(files: readonly CheckInputFile[], state?: BundleState): ExternalLink[] {
  const links: ExternalLink[] = [];
  const capabilities = state === undefined ? undefined : okfCapabilities(state.okfVersion);
  for (const file of files) {
    if (capabilities?.dotPathsAreBundle === false && isDotPath(file.path)) continue;
    const body = bodyText(file.raw, state?.okfVersion);
    const tree = fromMarkdown(body);
    const seen = new Set<string>();
    const okfPaths = capabilities?.pathFields === "okf-paths";
    const targets = extractLinkTargets(tree, okfPaths);
    if (okfPaths) targets.push(...usedFootnoteAddresses(tree));
    for (const target of targets) {
      const url = target.trim();
      if (HTTP_URL.test(url) && !seen.has(url)) {
        seen.add(url);
        links.push({ file: file.path, url });
      }
    }
  }
  return links;
}

/**
 * OKF 0.3 reads `[^label]: …` as a footnote, so {@link extractLinkTargets} only takes markdown
 * links out of its text. A used footnote whose text is itself an `http(s)` address is still an
 * external link target, as it was on 0.2; an unused definition stays orphaned, and a footnote that
 * is only a local path stays prose.
 */
function usedFootnoteAddresses(tree: Nodes): string[] {
  const used = new Set<string>();
  walkMdast(tree, (node) => {
    if (node.type === "linkReference" && node.identifier.startsWith("^")) {
      used.add(node.identifier);
    }
  });
  const targets: string[] = [];
  walkMdast(tree, (node) => {
    if (node.type !== "definition" || !used.has(node.identifier)) return;
    const footnote = footnoteDefinitionLinks(node);
    if (footnote === null) return;
    const url = footnote.text.trim();
    if (HTTP_URL.test(url)) targets.push(url);
  });
  return targets;
}

/** An `http`/`https` URL — the only externally-probeable link scheme. */
const HTTP_URL = /^https?:\/\//i;

/**
 * Whether `ip` (a resolved IPv4 or IPv6 address, never a hostname) falls inside a loopback,
 * link-local, or private/reserved range — the destination-classification half of the
 * `--external` liveness probe's SSRF guard (LORE-71: the probe otherwise fetches any URL a
 * bundle author writes, including one pointed at a loopback/private/cloud-metadata address).
 * Pure and deterministic (no DNS, no network): the command layer resolves a URL's hostname to
 * its actual IP address(es) first (`commands/check.ts`'s injectable DNS seam — resolution
 * itself is IO, ADR-0014) and classifies each one here, BEFORE ever issuing a request for it.
 *
 * IPv4-mapped IPv6 is normalized to IPv4 through ipaddr.js before the explicit IPv4 policy ranges
 * are matched, so an attacker cannot dodge an IPv4-only blocklist by requesting the exact same
 * address in its mapped form — a well-known SSRF-filter bypass technique.
 *
 * Not an exhaustive IANA special-purpose-registry sweep (documentation ranges like
 * `192.0.2.0/24` are omitted as low real-world SSRF risk) — scoped to the ranges an attacker
 * can actually reach something interesting through: loopback, link-local (where the canonical
 * cloud-metadata address `169.254.169.254` lives), RFC1918 private space, and carrier-grade NAT.
 */
export function classifyAddress(ip: string): { readonly blocked: boolean; readonly reason?: string } {
  const parsed = parseAddressLiteral(ip);
  if (parsed === null) {
    return { blocked: true, reason: `"${ip}" is not a valid IP address literal` };
  }
  if (isDottedIpv4CompatibleSpelling(ip, parsed)) {
    return { blocked: true, reason: IPV4_COMPATIBLE_LABEL };
  }
  const address = parsed instanceof ipaddr.IPv6 && parsed.isIPv4MappedAddress() ? parsed.toIPv4Address() : parsed;
  for (const range of BLOCKED_ADDRESS_RANGES) {
    if (address.kind() === range.network.kind() && address.match(range.network, range.prefixBits)) {
      return { blocked: true, reason: range.label };
    }
  }
  return { blocked: false };
}

/**
 * Whether a value is a strict address literal under the same package-backed parser used by
 * {@link classifyAddress}. IPv4 is deliberately limited to four-part decimal: ipaddr.js also
 * supports legacy inet_aton hex, octal, short-part, and integer spellings, but accepting those
 * would widen Lore's resolver boundary and create ambiguous SSRF inputs. IPv6 retains the
 * package's supported compressed, embedded-IPv4, case, and zone-id forms.
 */
export function isAddressLiteral(ip: string): boolean {
  return parseAddressLiteral(ip) !== null;
}

/** Parse and normalize the accepted address-literal grammar without performing any IO. */
function parseAddressLiteral(ip: string): ipaddr.IPv4 | ipaddr.IPv6 | null {
  if (ipaddr.IPv4.isValidFourPartDecimal(ip)) {
    return ipaddr.IPv4.parse(ip);
  }
  if (ipaddr.IPv6.isValid(ip)) {
    return ipaddr.IPv6.parse(ip);
  }
  return null;
}

const IPV4_COMPATIBLE_LABEL = "deprecated IPv4-compatible form (::/96)";

/**
 * ipaddr.js normalizes the historical dotted spelling `::127.0.0.1` to the mapped address
 * `::ffff:127.0.0.1`. Lore has always treated that authored spelling as the deprecated `::/96`
 * policy range instead. Preserve that policy distinction before mapped-address normalization;
 * parsing and validation still belong to ipaddr.js.
 */
function isDottedIpv4CompatibleSpelling(ip: string, parsed: ipaddr.IPv4 | ipaddr.IPv6): boolean {
  if (!(parsed instanceof ipaddr.IPv6) || !parsed.isIPv4MappedAddress()) {
    return false;
  }
  const withoutZone = ip.split("%", 1)[0] ?? ip;
  if (!withoutZone.includes(".")) {
    return false;
  }
  const prefix = withoutZone.slice(0, withoutZone.lastIndexOf(":")).toLowerCase();
  return !prefix.endsWith(":ffff");
}

/** One explicit Lore-owned policy CIDR, parsed and matched by ipaddr.js. */
interface AddressRange {
  readonly network: ipaddr.IPv4 | ipaddr.IPv6;
  readonly prefixBits: number;
  readonly label: string;
}

/** Parse one hard-coded policy CIDR once at module initialization. */
function blockedRange(cidr: string, label: string): AddressRange {
  const [network, prefixBits] = ipaddr.parseCIDR(cidr);
  return { network, prefixBits, label };
}

/**
 * Loopback, link-local, and private/reserved ranges refused by default (LORE-71 AC1): IPv4's
 * "this network" (`0.0.0.0/8`), RFC1918 private space, carrier-grade NAT (`100.64.0.0/10`, used
 * by some cloud metadata reachability paths), loopback, and link-local — plus their IPv6
 * counterparts (loopback, unspecified, link-local, unique-local).
 *
 * The last two entries block two LEGACY IPv6 forms wholesale, not by re-deriving whether their
 * embedded IPv4 address happens to be blocked: the deprecated "IPv4-compatible" form (`::/96`,
 * e.g. `::169.254.169.254` — textually similar to but numerically DISTINCT from the IPv4-MAPPED
 * form `::ffff:a.b.c.d` this file already unifies into the IPv4 table) and the NAT64 well-known
 * prefix (`64:ff9b::/96`, RFC 6052 — a NAT64 gateway on some IPv6-only networks translates any
 * address in this range to its embedded IPv4 destination). An independent adversarial review
 * confirmed neither form is honored as "reach the embedded IPv4 address" by a plain `fetch()` on
 * an ordinary (non-NAT64) network — so this is defense-in-depth for an IPv6-only/NAT64-configured
 * runner, not a fix for a demonstrated bypass on typical CI. Blocking the WHOLE `::/96` block
 * (rather than trying to re-classify its embedded 32 bits) is deliberate: both mechanisms are
 * deprecated/translation-only address spaces with no legitimate use for checking a documentation
 * link, and `::/96` numerically also contains `::`/`::1` themselves (same values, different
 * spellings) — re-deriving "is the embedded IPv4 blocked" for those two would incorrectly treat
 * the IPv6 loopback/unspecified addresses as if they meant IPv4 `0.0.0.1`/`0.0.0.0`, which is not
 * how either address is actually used in practice.
 */
const BLOCKED_ADDRESS_RANGES: readonly AddressRange[] = [
  blockedRange("0.0.0.0/8", "this-network (0.0.0.0/8)"),
  blockedRange("10.0.0.0/8", "private (10.0.0.0/8)"),
  blockedRange("100.64.0.0/10", "carrier-grade NAT (100.64.0.0/10)"),
  blockedRange("127.0.0.0/8", "loopback (127.0.0.0/8)"),
  blockedRange("169.254.0.0/16", "link-local (169.254.0.0/16)"),
  blockedRange("172.16.0.0/12", "private (172.16.0.0/12)"),
  blockedRange("192.168.0.0/16", "private (192.168.0.0/16)"),
  blockedRange("::1/128", "loopback (::1)"),
  blockedRange("::/128", "unspecified (::)"),
  blockedRange("fe80::/10", "link-local (fe80::/10)"),
  blockedRange("fc00::/7", "unique-local (fc00::/7)"),
  blockedRange("::/96", IPV4_COMPATIBLE_LABEL),
  blockedRange("64:ff9b::/96", "NAT64 well-known prefix (64:ff9b::/96)"),
];

/**
 * Run the link/anchor + portability passes over a whole bundle and aggregate the findings.
 * Pure over its inputs (the command layer does the reading), so the resolution and slug
 * logic are testable without the filesystem.
 *
 * Two passes over the files: the first parses every file **once** and indexes its
 * heading-slug set under its bundle-relative id; the second resolves each file's
 * links/anchors against that index (the id set is the bundle membership the link gate
 * resolves against) and runs the portability lint over the same parsed tree. The split is
 * what lets a link resolve to a file walked *after* the linking file (a forward reference)
 * — every member is known before any link is checked — and the single parse per file is
 * shared across the heading, link, and portability consumers.
 */
export function checkBundle(
  files: readonly CheckInputFile[],
  state: BundleState = { okfVersion: DEFAULT_OKF_VERSION, source: "declared" },
  options: CheckBundleOptions = {},
): CheckReport {
  const availablePaths = options.availablePaths ?? new Set(files.map((file) => file.path));
  const directories = bundleDirectories(availablePaths);
  const capabilities = okfCapabilities(state.okfVersion);
  const okfPaths = capabilities.pathFields === "okf-paths";
  // Pass 1 — index: parse each file's body once into an mdast tree, keyed by bundle-relative
  // id, and record its heading-slug set. The id key set is the membership; every file is
  // indexed before any link is checked, so a forward reference resolves.
  const prepared: {
    file: CheckInputFile;
    tree: Nodes;
    source: string;
    id: string;
    frontmatter: Record<string, unknown> | null;
    lineOffset: number;
  }[] = [];
  const slugsById = new Map<string, ReadonlySet<string>>();
  // Frontmatter is indexed by id in the same pass because the relation rules are the only ones that
  // are CROSS-FILE in both directions: a relation's drift state is a comparison between the citing
  // file's recorded `version` and the CITED file's declared `claim_version`, so neither file alone
  // can answer it. An unreadable mapping is recorded as an empty one rather than skipped, so a
  // target that exists but cannot be parsed still resolves (its version is simply untracked) —
  // treating it as absent would report a broken reference that is not broken.
  const frontmatterById = new Map<string, Record<string, unknown>>();
  for (const file of files) {
    const source = bodyForVersion(file.raw, capabilities.exactFences);
    const tree = fromMarkdown(source);
    const id = idFromPath(file.path);
    const frontmatter = readFrontmatterOrNull(file.path, file.raw, state.okfVersion);
    const lineOffset = capabilities.exactFences ? frontmatterLineCount(file.raw) : 0;
    prepared.push({ file, tree, source, id, frontmatter, lineOffset });
    slugsById.set(id, extractHeadingSlugs(tree));
    frontmatterById.set(id, frontmatter ?? {});
  }

  // Pass 2 — judge: per file, the link/anchor gate then the portability lint, over the one
  // shared parse. Membership is `slugsById` itself — every file id is a key.
  const findings: CheckFinding[] = [];
  const rootIndexReservedFindings: CheckFinding[] = [];
  let skippedOutOfBundleLinkCount = 0;
  const reportsOn = options.reportsOn ?? (() => true);
  for (const { file, tree, source, id, frontmatter, lineOffset } of prepared) {
    const reservedFindings =
      capabilities.checksLogAndIndex && !capabilities.reservedFilesAreConcepts && isReservedPath(file.path)
        ? reservedFileFindings(file.path, file.raw, state.okfVersion, isRootIndexOf("", file.path)).map((finding) => ({
            ...finding,
            file: file.path,
          }))
        : [];
    if (isRootIndexOf("", file.path)) rootIndexReservedFindings.push(...reservedFindings);
    if (!reportsOn(file.path)) {
      continue;
    }
    if (okfPaths && isDotPath(file.path)) continue;
    const dir = posix.dirname(file.path);
    const fm = frontmatter ?? {};
    // OKF 0.3 page rules apply only to typed, non-reserved, non-dot bundle pages.
    const skipPageRules =
      okfPaths &&
      ((!capabilities.reservedFilesAreConcepts && isReservedPath(file.path)) ||
        (!capabilities.dotPathsAreBundle && isDotPath(file.path)) ||
        !hasConceptType(fm));
    const targets = extractLinkTargetsFor(tree, okfPaths);
    for (const { target, line } of targets) {
      const lineNumber = line === undefined ? undefined : line + lineOffset;
      if (isOutOfBundleLinkTarget(target, dir, okfPaths, options.rootName)) {
        skippedOutOfBundleLinkCount++;
      }
      findings.push(
        ...linkFindings(target, file.path, dir, id, slugsById, {
          okfPaths,
          availablePaths,
          directories,
          rootName: options.rootName,
          line: lineNumber,
        }),
      );
    }
    for (const { target } of targets) {
      for (const finding of validateLink(target)) {
        if (okfPaths && isGoodOkfLinkForm(finding, dir, availablePaths, directories, options.rootName)) continue;
        findings.push({ severity: "warning", rule: "portability", file: file.path, message: finding.message });
      }
    }
    if (okfPaths) {
      if (!skipPageRules) {
        for (const field of okfPathFields(fm)) {
          const isSource =
            field.name === "sources" || field.name.startsWith("sources[") || field.name.startsWith("sources.");
          if (isSource && /\s/.test(field.value.trim())) {
            if (sourceWhitespaceNamesFile(field.value, dir, availablePaths)) {
              findings.push({
                severity: "warning",
                rule: "broken-source",
                file: file.path,
                message: `${field.name} ${JSON.stringify(field.value)} names a file in the bundle; encode the space as %20`,
              });
            }
            continue;
          }
          const target = okfPathTarget(field.value, dir, options.rootName);
          if (target === null || bundlePathExists(target, availablePaths, directories)) continue;
          const root = okfPathTarget(`/${field.value.trim()}`, "", options.rootName);
          const hint =
            root !== null && bundlePathExists(root, availablePaths, directories)
              ? `; write /${encodePathSegments(root)} if you mean the bundle root`
              : "";
          const rule = isSource ? "broken-source" : field.name === "computation" ? "broken-computation" : "broken-path";
          const subject =
            field.name === "computation"
              ? `computation path ${JSON.stringify(field.value)}`
              : `${field.name} ${JSON.stringify(field.value)}`;
          findings.push({
            severity: "warning",
            rule,
            file: file.path,
            message: `${subject} points at ${JSON.stringify(target)}, which is not in the bundle${hint}`,
          });
        }
        findings.push(...supersessionFindings(file.path, fm));
        findings.push(...missingComputationFindings(file.path, tree, source, fm));
      }
    } else {
      if (capabilities.sourceReferences) {
        for (const target of sourceResourceTargets(file.path, file.raw, state.okfVersion)) {
          for (const finding of linkFindings(target, file.path, dir, id, slugsById)) {
            findings.push({
              severity: "warning",
              rule: "broken-source",
              file: file.path,
              message: `sources[].resource ${finding.message}`,
            });
          }
        }
      }
      if (capabilities.attestedComputation) {
        findings.push(...computationResourceFindings(file.path, file.raw, availablePaths, state.okfVersion));
      }
    }
    if (capabilities.staleAfter && options.asOf !== undefined && !skipPageRules) {
      findings.push(...staleAfterFindings(file.path, file.raw, options.asOf, state.okfVersion));
    }
    if (!skipPageRules) {
      findings.push(...relationFindings(file.path, dir, id, frontmatterById, state.okfVersion));
    }
    if (!isRootIndexOf("", file.path)) findings.push(...reservedFindings);
    findings.push(...portabilityScan(tree, file.path, source));
    const stray = capabilities.exactFences
      ? hasStrayExactFrontmatter(source, state.okfVersion)
      : hasStrayFrontmatterFence(source, state.okfVersion);
    // Only a real block that the blank lines pushed off line one: a blank first line alone is fine.
    const blankBeforeFence = okfPaths && frontmatter === null && startsWithBlankLine(source) && stray;
    // A root index whose first line is wrong has said so already, as `validate` does.
    if ((stray || blankBeforeFence) && !reservedFindings.some((finding) => finding.rule === "opening-fence")) {
      findings.push({
        severity: okfPaths ? "warning" : "error",
        rule: "double-frontmatter",
        file: file.path,
        message: blankBeforeFence ? "the frontmatter must start on the first line" : strayFenceMessage(file.path),
      });
    }
  }

  // Post-loop, cross-file pass (DEC-180 (1)): a duplicate ADR ordinal is a property of the whole
  // membership, not of any one file, so it is judged after every path is known — the same reason the
  // link pass runs in a second pass over a fully-indexed bundle. Appended last so it reads after the
  // per-file findings, and before summarize so its errors are counted into the gate's exit code.
  // In 0.3 a file without a `type` is no concept, so it takes no ADR number.
  const adrFiles = okfPaths
    ? prepared.filter((page) => !isDotPath(page.file.path) && hasConceptType(page.frontmatter)).map((page) => page.file)
    : files;
  findings.push(
    ...duplicateAdrOrdinalFindings(adrFiles, okfPaths ? "warning" : "error").filter((finding) =>
      reportsOn(finding.file),
    ),
  );
  findings.push(...rootIndexReservedFindings);

  return summarize(findings, files.filter((file) => reportsOn(file.path)).length, skippedOutOfBundleLinkCount);
}

/**
 * An ADR filename's leading ordinal — `"0007"` from `0007-cli-contract.md`, `/^(\d+)-/`. The SAME
 * shape `lore new`'s {@link nextAdrNumber} counts from (`commands/new.ts`), so a collision detected
 * here is exactly one scaffolder assignment could not see coming (it numbers from the working tree
 * alone). Kept a local literal rather than imported: `new.ts`'s copy answers "which number to
 * assign" and this one "which numbers already exist", and exporting one to serve both would couple
 * two concerns that are otherwise free to differ.
 */
const ADR_ORDINAL_PREFIX = /^(\d+)-/;

/**
 * Bundle-wide (DEC-180 (1), LCLI-712): report ONE error finding for each integer ordinal that two or
 * more ADRs directly under the ADR directory share.
 *
 * The ordinal is the leading `\d+` of the basename parsed as an INTEGER, never the raw prefix string.
 * That is the whole point: `lore new adr` zero-pads to 4 digits (`nextAdrNumber`), so a branch that
 * scaffolds `0010-alpha.md` and another reusing the un-padded `10-b.md` name the SAME ordinal — a
 * string-keyed grouping would report no collision for that pair. The numeric key matches how ADR
 * order actually reads.
 *
 * Paths are attributed and named in {@link compareCodeUnits} order so the finding's `file` and its
 * message are deterministic regardless of the order the command layer walked the bundle in. The
 * ADR directory is taken from the schema's own type→directory mapping ({@link typeDirectory}) rather
 * than a repeated `"adr"` literal, so this rule and `lore new` cannot drift to two folder names.
 */
function duplicateAdrOrdinalFindings(
  files: readonly CheckInputFile[],
  severity: CheckSeverity = "error",
): CheckFinding[] {
  const adrDirectory = typeDirectory("ADR");
  const pathsByOrdinal = new Map<number, string[]>();
  for (const file of files) {
    if (posix.dirname(file.path) !== adrDirectory) {
      continue;
    }
    const match = ADR_ORDINAL_PREFIX.exec(posix.basename(file.path));
    if (match === null) {
      continue;
    }
    const ordinal = Number.parseInt(match[1] as string, 10);
    const paths = pathsByOrdinal.get(ordinal);
    if (paths === undefined) {
      pathsByOrdinal.set(ordinal, [file.path]);
    } else {
      paths.push(file.path);
    }
  }

  const findings: CheckFinding[] = [];
  // Ascending integer order so a multi-collision bundle reports deterministically and reads in
  // ordinal order.
  for (const ordinal of [...pathsByOrdinal.keys()].sort((a, b) => a - b)) {
    const conflicting = [...(pathsByOrdinal.get(ordinal) as string[])].sort(compareCodeUnits);
    if (conflicting.length < 2) {
      continue;
    }
    // >= 2, so `slice(0, -1)` names the leading paths and the tail is the last: "a and b" for two,
    // "a, b and c" for more.
    const named = `${conflicting.slice(0, -1).join(", ")} and ${conflicting[conflicting.length - 1] as string}`;
    findings.push({
      severity,
      rule: "duplicate-adr-ordinal",
      file: conflicting[0] as string,
      message: `duplicate ADR ordinal ${ordinal}: ${named} — renumber one of them to the next free ordinal and update its links`,
    });
  }
  return findings;
}

/** A file's frontmatter mapping, or null when it has none or cannot be parsed. */
function readFrontmatterOrNull(path: string, raw: string, version?: OkfVersion): Record<string, unknown> | null {
  try {
    return tryReadFrontmatter(path, raw, version);
  } catch {
    return null;
  }
}

/** The markdown body for a version: exact fences keep every non-fence byte; older bundles keep bodyText. */
function bodyForVersion(raw: string, exactFences: boolean): string {
  if (!exactFences) return bodyText(raw);
  return exactBody(raw);
}

/** The markdown body for a bundle state, using its version's fence rules. */
export function bodyTextForState(raw: string, state: BundleState): string {
  return bodyText(raw, state.okfVersion);
}

/** OKF 0.3 body: the raw bytes after the exact closing fence, BOM removed and line endings normalized. */
function exactBody(raw: string): string {
  return splitRawConcept(raw)
    .body.replace(/^\uFEFF+/, "")
    .replace(/\r\n?/g, "\n");
}

/**
 * Link targets for the check pass. OKF 0.3 ignores footnote references (`[^s]`), which CommonMark
 * without GFM parses as link reference definitions; a markdown link inside a footnote's text is
 * still a link, including when CommonMark folds it into that definition's destination.
 */
interface ExtractedLinkTarget {
  readonly target: string;
  readonly line?: number;
}

function extractLinkTargetsFor(tree: Nodes, okfPaths: boolean): ExtractedLinkTarget[] {
  if (!okfPaths) return extractLinkTargets(tree).map((target) => ({ target }));
  const definitions = new Map<string, { readonly url: string; readonly line?: number }>();
  walkMdast(tree, (node) => {
    if (node.type === "definition" && !node.identifier.startsWith("^") && !definitions.has(node.identifier)) {
      definitions.set(node.identifier, { url: node.url, line: node.position?.start.line });
    }
  });
  const labels = [...definitions.keys()];
  const events: Array<
    { readonly url: string; readonly line?: number } | { readonly ref: string; readonly line?: number }
  > = [];
  walkMdast(tree, (node) => {
    if (node.type === "definition") {
      const line = node.position?.start.line;
      const footnote = footnoteDefinitionLinks(node, undefined, labels);
      if (footnote !== null) {
        for (const child of footnote.links) {
          if (child.type === "link") {
            events.push({ url: child.url, line });
          } else if (child.type === "linkReference" && !child.identifier.startsWith("^")) {
            events.push({ ref: child.identifier, line });
          }
        }
      }
    } else if (node.type === "link") {
      events.push({ url: node.url, line: node.position?.start.line });
    } else if (node.type === "linkReference") {
      if (!node.identifier.startsWith("^")) {
        events.push({ ref: node.identifier, line: node.position?.start.line });
      }
    }
  });
  const targets: ExtractedLinkTarget[] = [];
  for (const event of events) {
    if ("url" in event) {
      targets.push({ target: event.url, line: event.line });
    } else {
      const definition = definitions.get(event.ref);
      if (definition !== undefined) {
        targets.push({ target: definition.url, line: event.line ?? definition.line });
      }
    }
  }
  return targets;
}

/** Whether any path segment starts with a dot (outside a 0.3 bundle). */
export function isDotPath(path: string): boolean {
  return path.split("/").some((segment) => segment.startsWith("."));
}

/** Stray frontmatter detection using the version's own fence rules. */
function hasStrayExactFrontmatter(source: string, version: OkfVersion): boolean {
  try {
    // `null` covers no block, an empty one and a non-mapping one; a mapping has at least one key.
    return tryReadFrontmatter("<body>", source.replace(/^(?:[ \t]*\n)+/, ""), version) !== null;
  } catch {
    return false;
  }
}

/** Whether the body starts with a blank line, the shape that puts 0.3 frontmatter off line one. */
function startsWithBlankLine(source: string): boolean {
  return /^(?:[ \t]*\n)+/.test(source);
}

/** Line count before the body begins, so a 0.3 link's body-relative line becomes its page line. */
function frontmatterLineCount(raw: string): number {
  const head = splitRawConcept(raw).head;
  return (head.match(/\r\n|\r|\n/g) ?? []).length;
}

/** Every directory named by the available bundle paths, including ancestors and trailing-slash entries. */
function bundleDirectories(availablePaths: ReadonlySet<string>): ReadonlySet<string> {
  const directories = new Set<string>();
  const addAncestors = (path: string): void => {
    let dir = posix.dirname(path);
    while (dir !== "." && dir !== "" && dir !== "/") {
      directories.add(dir);
      const parent = posix.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  };
  for (const path of availablePaths) {
    const trimmed = path.replace(/\/+$/, "");
    if (trimmed === "" || trimmed === ".") continue;
    if (path.endsWith("/")) {
      directories.add(trimmed);
      addAncestors(trimmed);
    } else {
      addAncestors(trimmed);
    }
  }
  return directories;
}

/** Characters a URL path, query and fragment may hold unencoded (RFC 3986), plus valid escapes. */
const URL_SAFE = /^(?:[A-Za-z0-9\-._~!$&'()*+,;=:@/?#]|%[0-9A-Fa-f]{2})*$/;

/**
 * Whether a link-form finding does not apply to a 0.3 body link. {@link validateLink} judges only the
 * spelling and takes every link for a link to a page; OKF 0.3 section 6.1 also allows a link to an
 * asset, a folder or a file that is no concept, and one from the bundle root. So what the path NAMES
 * decides:
 *
 * - something that exists in the bundle, or a place outside it: the missing `.md` is no fault;
 * - nothing, while a page of that name exists: the advice to write `.md` stands;
 * - nothing at all: the broken-link warning says so already, and there is no page to suggest.
 */
function isGoodOkfLinkForm(
  finding: LinkFinding,
  dir: string,
  availablePaths: ReadonlySet<string>,
  directories: ReadonlySet<string>,
  rootName?: string,
): boolean {
  if (finding.issue === "leading-slash") return true;
  const target = finding.target.trim();
  if (isExternalTarget(target)) return false;
  // `null` here is the bundle root itself or a place outside the bundle.
  const resolved = okfPathTarget(target, dir, rootName);
  if (finding.issue === "missing-extension" || finding.issue === "directory-link") {
    if (resolved === null || bundlePathExists(resolved, availablePaths, directories)) return true;
    return !availablePaths.has(`${resolved.replace(/\/+$/, "").replace(/\.md$/i, "")}.md`);
  }
  // Lore's own links encode more than a URL needs; for an asset only what a URL forbids is a fault.
  return (
    finding.issue === "unencoded" &&
    resolved !== null &&
    !resolved.endsWith(".md") &&
    bundlePathExists(resolved, availablePaths, directories) &&
    URL_SAFE.test(target)
  );
}

/** Whether a bundle-relative target names an existing file or directory, with or without a final `/`. */
function bundlePathExists(
  target: string,
  availablePaths: ReadonlySet<string>,
  directories: ReadonlySet<string>,
): boolean {
  const trimmed = target.replace(/\/+$/, "");
  if (trimmed === "") return false;
  return availablePaths.has(target) || availablePaths.has(trimmed) || directories.has(trimmed);
}

/**
 * Report the ADR-0021 relation problems for one file: an unrecognised `kind`, a `target` that
 * resolves to nothing, and a recorded `version` that no longer matches the target's declared
 * `claim_version`.
 *
 * Targets resolve through {@link resolveRef} — the SAME rule the bundle graph uses — rather than a
 * local re-implementation, so a relation that `lore graph` renders as resolved can never be
 * reported as broken here, and vice versa. That is why `frontmatterById` is keyed by concept id:
 * it doubles as the membership set the resolver needs and as the lookup the drift comparison needs.
 *
 * Only the `stale` state produces a finding. `unversioned` and `untracked` are the two "no
 * comparison was possible" states and are the COMMON case, since precision is opt-in; warning on
 * them would bury the one state that is actionable. They stay distinguishable in the data —
 * `lore graph --json` carries `versionState` on every relation edge, including when nothing
 * drifted — which is what keeps the absence of a drift warning from being read as "compared and
 * agreed".
 */
function relationFindings(
  path: string,
  dir: string,
  id: string,
  frontmatterById: ReadonlyMap<string, Record<string, unknown>>,
  version: OkfVersion,
): CheckFinding[] {
  const frontmatter = frontmatterById.get(id);
  if (frontmatter === undefined) {
    return [];
  }
  const { relations, unknownKinds } = readRelations(frontmatter, version);
  const findings: CheckFinding[] = [];
  for (const entry of unknownKinds) {
    findings.push({
      severity: "warning",
      rule: "unknown-relation-kind",
      file: path,
      message: `relations[${entry.ordinal}] has kind ${JSON.stringify(entry.kind)}, which is not one of ${RELATION_KINDS.join(", ")} -- its relation to ${JSON.stringify(entry.target)} is not in the graph`,
    });
  }
  for (const relation of relations) {
    const targetId = resolveRef(relation.target, dir, frontmatterById);
    if (targetId === null) {
      findings.push({
        severity: "warning",
        rule: "broken-relation",
        file: path,
        message: `relations[${relation.ordinal}] ${relation.kind} target ${JSON.stringify(relation.target)} is not in the bundle`,
      });
      continue;
    }
    if (relationVersionState(relation.version, frontmatterById.get(targetId), version) !== "stale") {
      continue;
    }
    const current = claimVersion(frontmatterById.get(targetId) ?? {}, version);
    const statement = relation.statement === undefined ? "" : ` (${relation.statement})`;
    findings.push({
      severity: "warning",
      rule: "relation-version-drift",
      file: path,
      message: `relations[${relation.ordinal}] ${relation.kind} ${targetId}${statement} was recorded against claim_version ${JSON.stringify(relation.version)}, which is now ${JSON.stringify(current)} -- this dependent may need review`,
    });
  }
  return findings;
}

/**
 * Report a missing file-backed computation without opening or evaluating it. External URLs are
 * outside the deterministic bundle gate, while relative and bundle-root paths resolve against the
 * same POSIX namespace the command layer inventories with its symlink-safe walker.
 */
function computationResourceFindings(
  path: string,
  raw: string,
  availablePaths: ReadonlySet<string>,
  version?: OkfVersion,
): CheckFinding[] {
  let frontmatter: Record<string, unknown> | null;
  try {
    frontmatter = tryReadFrontmatter(path, raw, version);
  } catch {
    return [];
  }
  if (
    typeof frontmatter?.type !== "string" ||
    frontmatter.type.trim().toLowerCase() !== ATTESTED_COMPUTATION_TYPE.toLowerCase() ||
    typeof frontmatter.computation !== "string"
  ) {
    return [];
  }
  const target = frontmatter.computation.trim();
  if (target === "" || isExternalTarget(target)) {
    return [];
  }
  const decoded = decodeTarget(pathPart(target));
  if (decoded === "") {
    return [];
  }
  const dir = posix.dirname(path);
  const resolved = posix.normalize(decoded.startsWith("/") ? decoded.slice(1) : posix.join(dir, decoded));
  if (availablePaths.has(resolved)) {
    return [];
  }
  return [
    {
      severity: "warning",
      rule: "broken-computation",
      file: path,
      message: `computation path ${JSON.stringify(target)} points at ${JSON.stringify(resolved)}, which is not in the bundle`,
    },
  ];
}

/** Surface an elapsed OKF stale_after as advisory quality state, never a conformance error. */
function staleAfterFindings(path: string, raw: string, asOf: string, version: OkfVersion): CheckFinding[] {
  let frontmatter: Record<string, unknown> | null;
  try {
    frontmatter = tryReadFrontmatter(path, raw, version);
  } catch {
    return [];
  }
  const staleAfter = frontmatter?.stale_after;
  if (okfCapabilities(version).staleAfterPrecision === "instant") {
    const due = okfInstant(staleAfter);
    const now = okfInstant(asOf);
    if (due === null || now === null || now < due) return [];
    return [
      {
        severity: "warning",
        rule: "stale-after",
        file: path,
        message: `content is stale: stale_after ${String(staleAfter)} has elapsed as of ${asOf}`,
      },
    ];
  }
  if (typeof staleAfter !== "string" || !isIsoCalendarDate(staleAfter)) {
    return [];
  }
  const day =
    isIsoCalendarDate(asOf) || okfInstant(asOf) === null
      ? asOf
      : new Date(okfInstant(asOf) as number).toISOString().slice(0, 10);
  if (day < staleAfter) return [];
  return [
    {
      severity: "warning",
      rule: "stale-after",
      file: path,
      message: `content is stale: stale_after ${staleAfter} has elapsed as of ${day}`,
    },
  ];
}

const OKF_DAY = /^(\d{4}-\d{2}-\d{2})/;
const OKF_DATE_TIME =
  /^\d{4}-\d{2}-\d{2}[Tt](?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:[Zz]|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/;

/** Epoch ms of an OKF date or date-time; a date means the start of its UTC day. Null when unreadable. */
export function okfInstant(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const day = OKF_DAY.exec(value)?.[1];
  if (day === undefined) return null;
  const midnight = Date.parse(`${day}T00:00:00Z`);
  if (Number.isNaN(midnight) || new Date(midnight).toISOString().slice(0, 10) !== day) return null;
  if (value === day) return midnight;
  if (!OKF_DATE_TIME.test(value)) return null;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? null : parsed;
}

/** Whether a whitespace-bearing sources resource names a real bundle file by its literal name. */
function sourceWhitespaceNamesFile(value: string, dir: string, availablePaths: ReadonlySet<string>): boolean {
  const trimmed = value.trim();
  const candidates = [value, trimmed, trimmed.replace(/^\/+/, "")];
  if (!trimmed.startsWith("/")) {
    candidates.push(posix.normalize(posix.join(dir, trimmed)));
  }
  return candidates.some((candidate) => candidate !== "" && availablePaths.has(candidate));
}

/** `superseded_by` without a deprecated lifecycle status is a warning. */
function supersessionFindings(path: string, frontmatter: Record<string, unknown>): CheckFinding[] {
  const raw = frontmatter.superseded_by;
  const present =
    typeof raw === "string"
      ? raw.trim() !== ""
      : Array.isArray(raw)
        ? raw.length > 0
        : raw !== undefined && raw !== null;
  if (!present || frontmatter.status === "deprecated") return [];
  const status = frontmatter.status === undefined ? "unset" : JSON.stringify(frontmatter.status);
  return [
    {
      severity: "warning",
      rule: "supersession",
      file: path,
      message: `superseded_by is set but status is ${status}, not "deprecated"`,
    },
  ];
}

/** The Attested Computation field/fence checks of OKF 0.3 §10.3. */
function missingComputationFindings(
  path: string,
  tree: Nodes,
  source: string,
  frontmatter: Record<string, unknown>,
): CheckFinding[] {
  if (
    typeof frontmatter.type !== "string" ||
    frontmatter.type.trim().toLowerCase() !== ATTESTED_COMPUTATION_TYPE.toLowerCase()
  ) {
    return [];
  }
  const hasField = typeof frontmatter.computation === "string" && frontmatter.computation.trim() !== "";
  const fenceCount = computationFenceCount(tree, source);
  const findings: CheckFinding[] = [];
  if (!hasField && fenceCount === 0) {
    findings.push({
      severity: "warning",
      rule: "broken-computation",
      file: path,
      message: 'Attested Computation has no computation field and no fenced block under a "Computation" heading',
    });
  }
  if (hasField && fenceCount > 0) {
    findings.push({
      severity: "warning",
      rule: "broken-computation",
      file: path,
      message: 'Attested Computation has both a computation field and a fenced block under "Computation"; use one',
    });
  }
  if (fenceCount > 1) {
    findings.push({
      severity: "warning",
      rule: "broken-computation",
      file: path,
      message: `Attested Computation has ${fenceCount} fenced blocks under "Computation"; only the first is used`,
    });
  }
  return findings;
}

/** Count fenced blocks inside ATX `Computation` sections (any heading level, case-insensitive). */
function computationFenceCount(tree: Nodes, source: string): number {
  const nodes: Nodes[] = [];
  walkMdast(tree, (node) => nodes.push(node));
  const counted = new Set<Nodes>();
  for (let i = 0; i < nodes.length; i++) {
    const heading = nodes[i];
    if (
      heading?.type !== "heading" ||
      !isAtxHeading(heading, source) ||
      nodeText(heading).trim().toLowerCase() !== "computation"
    ) {
      continue;
    }
    const depth = heading.depth;
    for (let j = i + 1; j < nodes.length; j++) {
      const node = nodes[j];
      if (node === undefined) continue;
      if (node.type === "heading" && node.depth <= depth) break;
      if (node.type === "code" && isFencedCode(node, source) && !counted.has(node)) {
        counted.add(node);
      }
    }
  }
  return counted.size;
}

function isAtxHeading(node: Nodes, source: string): boolean {
  const raw = rawSourceOf(node, source);
  return raw !== null && /^ {0,3}#{1,6}(?:[ \t]|$)/.test(raw);
}

function isFencedCode(node: Nodes, source: string): boolean {
  const raw = rawSourceOf(node, source);
  return raw !== null && /^ {0,3}(?:`{3,}|~{3,})/.test(raw);
}

/**
 * Read string-valued `sources[].resource` entries for the OKF 0.2 check pass. Malformed YAML is
 * deliberately ignored here because `bodyText` preserves the historical check behavior and
 * `lore validate` owns frontmatter diagnostics; a well-formed but malformed sources shape is
 * likewise validated by the schema layer, not guessed at by this graph-quality pass.
 */
function sourceResourceTargets(path: string, raw: string, version?: OkfVersion): string[] {
  let frontmatter: Record<string, unknown> | null;
  try {
    frontmatter = tryReadFrontmatter(path, raw, version);
  } catch {
    return [];
  }
  if (!Array.isArray(frontmatter?.sources)) {
    return [];
  }
  const targets: string[] = [];
  for (const source of frontmatter.sources) {
    if (typeof source !== "object" || source === null || Array.isArray(source)) {
      continue;
    }
    const resource = (source as Record<string, unknown>).resource;
    if (typeof resource === "string" && resource.trim() !== "") {
      targets.push(resource.trim());
    }
  }
  return targets;
}

// ── Status + managed-block drift (the gate) ──────────────────────────────────────

/** One `tasks:`-linked concept's already-resolved reconciliation data, for {@link reconcileDriftFindings}. */
export interface ReconcileDriftInput {
  /** The bundle-relative POSIX path of the concept, attributed on any finding (bundle-label-prefixed by the caller in multi-root mode). */
  readonly path: string;
  /** The version-selected task-rollup key (`status` for 0.1; `lore_task_status` for 0.2). */
  readonly taskStatusField: TaskRollupField;
  /** The concept's persisted task-rollup value, as currently on disk. */
  readonly currentTaskStatus: unknown;
  /** The recomputed task rollup; `null` when the concept has no linked tasks, so only managed-block drift applies. */
  readonly newTaskStatus: ReconciledStatus | null;
  /** The concept's full raw file bytes, as currently on disk. */
  readonly original: string;
  /** The linked tasks' live data, in the concept's `tasks:` order — {@link regenerateTaskBlock}'s `rows`. */
  readonly rows: readonly ManagedTaskRow[];
  /** The concept's repo-relative path, for {@link regenerateTaskBlock}'s link computation. */
  readonly docPath: string;
  /**
   * Whether `lore sync` would actually reconcile this concept if run — `sync` only ever operates on
   * the default `docs/` bundle (no concept of an alternate root today), while `check` also supports
   * checking any named bundle root (LORE-30's multi-root discovery). Decided by the command layer
   * (which knows the bundle root as the user actually named it, canonicalized) rather than guessed
   * here from `docPath`'s string shape — a non-canonical but equivalent spelling of the default root
   * (`./docs`, a trailing slash) must not silently omit the hint.
   */
  readonly fixable: boolean;
  /** Whether the page's task block is regenerated CRLF-aware, as `sync` does for this bundle. */
  readonly keepingCrlf?: boolean;
}

/**
 * The drift findings for one already-reconciled concept: a **status-drift** error when the
 * recomputed status differs from what is persisted, and a **managed-block-drift** **warning** when
 * re-rendering the `<!-- lore:tasks -->` region from `rows` would change the file's bytes. Both
 * are independent — a concept can have one, both, or neither.
 *
 * The two severities differ deliberately (DEC-282 item 3, LCLI-793). **Task-rollup status drift is
 * an `error`**, always gating: the Story's own authored value disagrees with the tracker, which is a
 * real incoherence. **`lore:tasks` block drift is a `warning`** by default and gates only under
 * `--strict`: any tracker write can stale the block (a title or note edit, not just a status
 * change), and the tracker **cannot** rewrite it — only `lore sync` writes the region — so treating
 * it as a hard failure made every tracker write cost a `sync` + `check` round trip. A report whose
 * drift is *confined* to `lore:tasks` blocks therefore exits `0` by default and `6` under `--strict`
 * (the flag's ordinary "warnings fail the exit code" meaning, not a new one). **Every other drift
 * rule stays `error` in both modes** — `index-drift` (`lore:index`), `schema-drift`, `status-drift`,
 * broken links/anchors — so a report carrying `lore:tasks` drift *plus* any other drift still exits
 * `6`: only drift confined to `lore:tasks` softens.
 *
 * Reuses the exact pure engines `lore sync` writes with ({@link reconcileStatus},
 * {@link regenerateTaskBlock}) so drift can never differ from what a `sync` run would fix.
 *
 * @throws LoreError `validation` (exit 6) — {@link regenerateTaskBlock}'s own contract — when the
 *   concept's managed-block markers are missing, duplicated, crossed, or a collapsed same-line
 *   begin/end pair; `check` refuses to guess at a corrupted region rather than reporting a soft
 *   finding for it, the read-time mirror of `sync`'s "never writes a partial block." A corrupted
 *   region is a thrown error, never the soft `managed-block-drift` warning above.
 */
export function reconcileDriftFindings(input: ReconcileDriftInput): CheckFinding[] {
  const fixable = input.fixable;
  const findings: CheckFinding[] = [];
  if (input.newTaskStatus !== null && input.newTaskStatus !== input.currentTaskStatus) {
    // The task-rollup field is schema-nullish in 0.1 (profile.ts's optional fields accept both an OMITTED key --
    // `undefined` -- and an explicit empty/`null` scalar), and `JSON.stringify` renders each
    // inconsistently: `undefined` becomes the bare, unquoted word "undefined" (not a string at all),
    // while `null` at least stringifies correctly but reads as the literal word "null" rather than
    // "no status set yet". Both are normalized to the same friendly placeholder, distinctly from
    // `newTaskStatus`'s always-quoted form.
    const currentDisplay =
      input.currentTaskStatus === undefined || input.currentTaskStatus === null
        ? "(unset)"
        : JSON.stringify(input.currentTaskStatus);
    const hint = fixable ? " — run `lore sync` to reconcile" : "";
    findings.push({
      severity: "error",
      rule: "status-drift",
      file: input.path,
      message: `${input.taskStatusField} is ${currentDisplay} but the linked tasks recompute to ${JSON.stringify(input.newTaskStatus)}${hint}`,
    });
  }
  const regenerated = input.keepingCrlf
    ? regenerateTaskBlockKeepingCrlf(input.original, input.rows, { docPath: input.docPath })
    : regenerateTaskBlock(input.original, input.rows, { docPath: input.docPath });
  if (regenerated !== input.original) {
    // WARNING, not error (DEC-282 item 3, LCLI-793): a tracker write of any kind can stale this
    // region, the tracker cannot rewrite it, and only `lore sync` can. Confined-to-lore:tasks drift
    // therefore exits 0 by default and 6 under `--strict` (the flag's ordinary warning escalation).
    // Every OTHER drift rule stays error, so a mixed report still exits 6 — only this region softens.
    const hint = fixable ? " — run `lore sync` to regenerate it from live task data" : "";
    findings.push({
      severity: "warning",
      rule: "managed-block-drift",
      file: input.path,
      message: `the <!-- lore:tasks --> block is stale${hint}`,
    });
  }
  return findings;
}

/** Input for {@link indexDriftFindings}. */
export interface IndexDriftInput {
  /** Each live `index.md`'s current on-disk bytes, keyed the same way `existing` is for {@link
   * import("./indexes").generateIndexes} — bundle-relative path, e.g. `"index.md"`, `"adr/index.md"`. */
  readonly existing: ReadonlyMap<string, string>;
  /** The same paths' freshly regenerated bytes — {@link import("./indexes").generateIndexes}'s own
   * return value, given `existing` as its seam input. */
  readonly regenerated: ReadonlyMap<string, string>;
  /** Same meaning as {@link ReconcileDriftInput.fixable}: whether `lore sync` would actually
   * regenerate this bundle root if run, so the message can offer that hint. */
  readonly fixable: boolean;
}

/**
 * The **index-drift** findings: one `error` per live `index.md` whose committed
 * `<!-- lore:index -->` block no longer matches what {@link import("./indexes").generateIndexes}
 * would regenerate for it (LCLI-377) — the same condition `lore sync` would fix by writing.
 *
 * Deliberately narrower than "every mismatch": a path is only judged when its `existing` bytes
 * already carry the `<!-- lore:index:begin -->` marker, i.e. some earlier `lore sync` already
 * wrote it. `generateIndexes` *appends* a fresh block to an index that has none yet (documented
 * scaffold-then-write behavior — a brand-new `lore init` + `lore new`, before the first `lore
 * sync`, is not stale, it is simply never-synced), so comparing bytes with no marker present
 * would flag that ordinary, unexceptional state as drift on every such bundle's very first
 * `check`. An index missing entirely from `existing` is the same "never synced" case and is
 * skipped the same way; {@link import("./indexes").orphanedIndexPaths} is the separate query for
 * an on-disk index whose directory no longer needs one at all — out of scope here.
 */
export function indexDriftFindings(input: IndexDriftInput): CheckFinding[] {
  const findings: CheckFinding[] = [];
  const hint = input.fixable ? " — run `lore sync` to regenerate it" : "";
  for (const [path, regenerated] of input.regenerated) {
    const current = input.existing.get(path);
    if (current === undefined || !current.includes(INDEX_BLOCK_BEGIN)) {
      continue;
    }
    if (current !== regenerated) {
      findings.push({
        severity: "error",
        rule: "index-drift",
        file: path,
        message: `the <!-- lore:index --> block is stale${hint}`,
      });
    }
  }
  return findings;
}

// ── Committed-schema drift (LCLI-539) ────────────────────────────────────────────

/** The inputs {@link schemaDriftFindings} compares: what is committed, versus what the generator emits now. */
export interface SchemaDriftInput {
  /**
   * Every `<slug>.schema.json` currently committed under `.lore/schemas/`, keyed by its
   * repo-relative POSIX path, with its exact on-disk bytes. An ABSENT map (`null`) means the
   * directory does not exist at all, which is never drift — see {@link schemaDriftFindings}.
   */
  readonly committed: ReadonlyMap<string, string> | null;
  /**
   * The same paths' bytes as the active profile's generator emits them right now — the return of
   * the very emitter `lore schema export` and `lore init` write from, so a match here means the two
   * agree by construction rather than by a recorded expectation.
   */
  readonly regenerated: ReadonlyMap<string, string>;
  /**
   * The running binary's own {@link import("./schema").profileDigest} — the only key an orphan's
   * prune decision is taken on. An orphan whose stamp equals it is this binary's own artifact.
   */
  readonly profileDigest: string;
  /** The running lore's version, for the unattributable message only. It never decides anything. */
  readonly loreVersion: string;
  /**
   * The repository-relative schema folder actually in use (resolved through `dataPath` in the command
   * layer), named verbatim in the remedy. Defaults to the legacy-relative {@link SCHEMAS_DIR} for a
   * caller that compares raw emitter paths.
   */
  readonly schemasDir?: string;
  /**
   * The repository-relative profile file in use (resolved like `schemasDir`), named in the
   * unattributable message. Defaults to the legacy-relative {@link PROFILE_REL_PATH}.
   */
  readonly profilePath?: string;
}

/**
 * The **schema-drift** findings: the assertion that `lore schema export` would be a **no-op**, plus
 * the one case where it cannot be judged at all.
 *
 * `.lore/schemas/*.json` is a COMMITTED artifact that looks authoritative — an agent, a human, or
 * an editor's YAML language server following the `$schema` modeline `lore new`/`lore init` stamps
 * reads it to learn what a type may contain. Nothing else in lore compares those committed bytes
 * against what the generator produces today, so a profile-affecting change that ships without a
 * re-export leaves a confident, wrong answer in the repository with every gate green. That is
 * precisely how `story.schema.json` came to be missing four properties the generator had emitted
 * since LCLI-477 (ADR-0021's `relations`, `claim_outcome`, `claim_evidence_level`, `claim_version`)
 * while `lore check` reported "0 errors, 0 warnings" on the stale bundle.
 *
 * Asserted as a PROPERTY — regenerate and compare against the live generator — never as a pinned
 * hash of expected bytes. A hash records which bytes were current when someone wrote it down and
 * can say nothing about whether they still are, which is the same failure this check exists to
 * catch, one level up.
 *
 * Four conditions (the spec's decision table), each with its own {@link SchemaDriftClass}:
 *
 * - **stale** — a committed file whose bytes differ from the regenerated ones (export overwrites;
 *   recoverable from git).
 * - **missing** — a profile type with no committed schema at all (export writes it).
 * - **orphaned** — a committed `<slug>.schema.json` no profile type owns, whose generator stamp
 *   EQUALS this binary's profile digest: the binary affirms the file is its own, so a full export
 *   prunes it (destructive, and affirmed).
 * - **unattributable** — the same orphan, but its stamp differs or is ABSENT. This binary cannot
 *   tell "the type was removed" from "I am older than this tree", so it reports the indeterminate
 *   `schema-unattributable` rule (exit `7`) and NEVER advises a prune. An absent stamp is the
 *   common case on the release that introduces the stamp, not an edge case.
 *
 * Stale and orphaned keep distinct messages on purpose (OPAG-354 item 5): one rewrites a file, the
 * other deletes one, and they must not converge as this grows.
 *
 * A `committed` of `null` — no `.lore/schemas/` directory — yields NO findings. A bundle that has
 * never exported its schemas is not drifted, it simply has none, and failing that would turn this
 * gate into a demand that every repository adopt an optional feature. Absence and disagreement are
 * different facts, and only the second is drift.
 */
export function schemaDriftFindings(input: SchemaDriftInput): CheckFinding[] {
  if (input.committed === null) {
    return [];
  }
  const findings: CheckFinding[] = [];
  const committed = input.committed;
  // LCLI-545: the remedy, named IN FULL at the point of failure. `lore schema export` writes (or
  // prunes) the file, but a regenerated schema left UNCOMMITTED leaves the drift in place for the
  // next reader, so each hint names the commit too. Without it, an integrator's first bump past this
  // check has to derive that step (opum-marketplace, 2026-09-19: 7/7 schemas, exit 6, and the
  // changelog named neither the command nor the commit). Same inline-hint idiom the status-drift and
  // managed-block-drift findings above already use: a local const interpolated into the message.
  // The folder in use is resolved by the command layer through the one data-directory helper; JSON
  // keeps the stored command spelling (rendered in the started name when printed, OCTX-958).
  const schemasDir = `${input.schemasDir ?? SCHEMAS_DIR}/`;
  const hint = `run \`lore schema export\` and commit \`${schemasDir}\``;
  // Orphaned prunes rather than writes, so it gets its own wording -- for the same reason, and in the
  // same idiom.
  const pruneHint = `run \`lore schema export\` to prune it, then commit \`${schemasDir}\``;
  // A committed name that differs from an owned one only in letter case may BE that file on a
  // case-insensitive filesystem (LCLI-565 review). It stands in for the owned schema ONLY when the
  // exact owned name is absent AND the variant carries this binary's own stamp — the APFS state an
  // export leaves behind. An unstamped or foreign-stamped variant may be a separate, hand-written
  // file (it is, on a case-sensitive filesystem), so it is never compared as the owned schema: it is
  // reported below as unattributable under its own path, and the owned name as missing (LCLI-565
  // re-review).
  const committedByFold = new Map<string, string>();
  for (const path of committed.keys()) {
    if (!committedByFold.has(foldSchemaName(path))) {
      committedByFold.set(foldSchemaName(path), path);
    }
  }
  const ownedByFold = new Map([...input.regenerated.keys()].map((path) => [foldSchemaName(path), path] as const));
  const standIns = new Set<string>();
  for (const [path, regenerated] of input.regenerated) {
    let current = committed.get(path);
    const variant = committedByFold.get(foldSchemaName(path));
    if (
      current === undefined &&
      variant !== undefined &&
      !input.regenerated.has(variant) &&
      readGeneratorStamp(committed.get(variant) as string) === input.profileDigest
    ) {
      current = committed.get(variant);
      standIns.add(variant);
    }
    if (current === undefined) {
      findings.push({
        severity: "error",
        rule: "schema-drift",
        schemaClass: "missing",
        file: path,
        message: `the active profile declares this type but no schema is committed for it — ${hint}`,
      });
    } else if (current !== regenerated) {
      findings.push({
        severity: "error",
        rule: "schema-drift",
        schemaClass: "stale",
        file: path,
        message: `the committed schema no longer matches what this profile generates — ${hint}`,
      });
    }
  }
  for (const [path, contents] of committed) {
    if (input.regenerated.has(path) || standIns.has(path)) {
      continue;
    }
    const owner = ownedByFold.get(foldSchemaName(path));
    if (owner !== undefined) {
      findings.push({
        severity: "error",
        rule: "schema-unattributable",
        schemaClass: "unattributable",
        file: path,
        message: `this schema's name differs only in letter case from ${owner}, which the active profile owns, and on a case-insensitive filesystem the two may be one file — do NOT prune it: read \`git log\` on both names, then rename or delete it by hand`,
      });
      continue;
    }
    const stamp = readGeneratorStamp(contents);
    if (stamp === input.profileDigest) {
      findings.push({
        severity: "error",
        rule: "schema-drift",
        schemaClass: "orphaned",
        file: path,
        message: `no type in the active profile owns this schema — ${pruneHint}`,
      });
    } else {
      findings.push({
        severity: "error",
        rule: "schema-unattributable",
        schemaClass: "unattributable",
        file: path,
        message: unattributableMessage(stamp, input.loreVersion, input.profilePath ?? PROFILE_REL_PATH),
      });
    }
  }
  return findings;
}

/**
 * The unattributable message. It names the running version for CONTEXT only (the decision was
 * taken on the digest), says what the reader cannot be told, and routes them to `git log` rather
 * than to any command, because there is no command whose effect here is known to be safe.
 */
function unattributableMessage(stamp: string | null, loreVersion: string, profilePath: string): string {
  const provenance =
    stamp === null
      ? "it carries no generator stamp (it predates stamping, or was written by hand)"
      : `its generator stamp (${stamp.slice(0, 19)}…) is from a profile this lore does not generate`;
  return (
    `no type in the active profile owns this schema, and ${provenance}; this is lore ${loreVersion}, ` +
    "which cannot tell a removed type from a lore older than this tree — do NOT prune it: read " +
    `\`git log\` on this file and on the profile (\`${profilePath}\`, or the lore release supplying the built-in profile) and delete it by hand only if the type was removed`
  );
}

// ── Agent profile capacity (DEC-11) ──────────────────────────────────────────────

/**
 * The severity `agent-profile-capacity` findings are reported at — **the single line DEC-11's flip
 * changes** (LCLI-642, LCLI-646).
 *
 * DEC-11 (opum-agent `.quest/planning.json`, accepted) ruled that a profile whose declared sources
 * cannot fit its `max_tokens` budget becomes a `lore check` error, "shipped first as a warning for
 * one release, then as the error", so external users are not turned red without notice. This
 * release is the warning's: changing `"warning"` to `"error"` here is the whole flip, and it is
 * deliberately this small so the change that turns every over-capacity profile in every repository
 * from advisory to failing is one reviewable line rather than a diff to re-derive.
 *
 * Not exported to the command layer as a second copy: the value flows through the findings this
 * module builds, and {@link tallySeverity} then decides the exit code, so `--strict` escalates the
 * warning exactly as it escalates every other warning (and, once flipped, neither needs `--strict`).
 */
export const AGENT_PROFILE_CAPACITY_SEVERITY: CheckSeverity = "warning";

/** How many unable-to-fit sources a capacity finding names before it says `+N more`. */
const AGENT_PROFILE_CAPACITY_NAMED_SOURCES = 5;

/**
 * One finding per over-capacity profile (LCLI-642, DEC-11; LCLI-662, DEC-98 B). The comparison
 * itself is {@link AgentProfileCapacity.overCapacity}, computed beside the measurement — this
 * function only renders it, so there is no second place the capacity test could drift. The
 * measurement now stands for the largest pack a real task can compile, so the message separates the
 * declared set from the worst-case query section rather than presenting one number as evidence.
 *
 * Every finding it returns is reported at `severity`, which defaults to
 * {@link AGENT_PROFILE_CAPACITY_SEVERITY}; passing one explicitly is how the tests exercise both
 * sides of DEC-11's flip without editing the constant.
 */
export function agentProfileCapacityFindings(
  capacities: readonly AgentProfileCapacity[],
  severity: CheckSeverity = AGENT_PROFILE_CAPACITY_SEVERITY,
): CheckFinding[] {
  return capacities
    .filter((capacity) => capacity.overCapacity)
    .map((capacity) => {
      const unfitting = capacity.sources.filter((source) => !source.fits);
      const named = unfitting.slice(0, AGENT_PROFILE_CAPACITY_NAMED_SOURCES).map((source) => source.reference);
      const more = unfitting.length - named.length;
      return {
        severity,
        rule: "agent-profile-capacity" as const,
        file: capacity.path,
        message:
          `agent profile "${capacity.name}" cannot hold its declared sources against a ` +
          `${capacity.maxTokens}-token budget: the declared set renders to ~${capacity.declaredTokens - capacity.querySectionReserve} ` +
          `tokens and the worst-case bundle-wide query section adds ~${capacity.querySectionReserve}, so ${unfitting.length} of ` +
          `${capacity.sources.length} sources drop (wholly or partly) when the budget is filled in declaration order ` +
          `— ${named.join(", ")}${more > 0 ? `, +${more} more` : ""}. Raise max_tokens to ~${capacity.declaredTokens} ` +
          `(or narrow the declared sources to what ${capacity.maxTokens} holds)`,
      };
    });
}

/**
 * The severity {@link agentProfilePinCapacityFindings} reports at (LCLI-702, DEC-172 (4at)): a FIXED
 * error, deliberately NOT {@link AGENT_PROFILE_CAPACITY_SEVERITY}. DEC-11's flip of that line to
 * "error" is a separate held decision (LCLI-646), and this gate must fail regardless of it.
 */
export const AGENT_PROFILE_PIN_CAPACITY_SEVERITY: CheckSeverity = "error";

/**
 * The multi-profile-pin capacity gate (LCLI-702, DEC-172 (4at)). A source NAMED by several profiles —
 * in their `pinned` OR `sources` lists — costs every one of them when it grows, and an author who
 * raises only the budget they edited leaves the others over capacity. That is the LCLI-677 incident
 * exactly: `reference/cli-contract` grew, only `verification`'s budget moved, and `implementation`'s
 * deficit silently widened.
 *
 * The general per-profile capacity finding ({@link agentProfileCapacityFindings}) is DEC-11's WARNING
 * and stays one. This gate is the ERROR that makes the multi-profile rule enforceable: for each source
 * several profiles name, if ANY of those profiles is over capacity the gate FAILS, one finding apiece
 * naming that profile and its deficit, attributed to its own declaration — so a change must move EVERY
 * pinning profile's budget, never only the one it edited.
 *
 * `pinsByReference` maps each declared source's normalized reference to the names of every profile
 * whose `pinned` or `sources` names it, built by the command layer from the loaded snapshot.
 */
export function agentProfilePinCapacityFindings(
  capacities: readonly AgentProfileCapacity[],
  pinsByReference: ReadonlyMap<string, readonly string[]>,
  declaredByProfile: ReadonlyMap<string, readonly string[]>,
): CheckFinding[] {
  const findings: CheckFinding[] = [];
  for (const capacity of capacities) {
    if (!capacity.overCapacity) {
      continue;
    }
    // Every source this over-capacity profile NAMES — its `pinned` AND its `sources` — that at least
    // one OTHER profile also names. `AgentProfileCapacity.sources` covers only the profile's `sources`
    // array, so the pinned set is read from `declaredByProfile` (LCLI-702 review round 1, blocker:
    // a shared PINNED source — the LCLI-677 incident's own shape, `reference/cli-contract` — was
    // otherwise missed, because the naming count included it but it was never selected as `shared`).
    const declared = declaredByProfile.get(capacity.name) ?? capacity.sources.map((source) => source.reference);
    const shared = [...declared]
      .filter((reference) => (pinsByReference.get(reference)?.length ?? 0) >= 2)
      .sort(compareCodeUnits);
    if (shared.length === 0) {
      continue;
    }
    const unfitting = capacity.sources.filter((source) => !source.fits).length;
    const named = shared.slice(0, AGENT_PROFILE_CAPACITY_NAMED_SOURCES);
    const more = shared.length - named.length;
    findings.push({
      severity: AGENT_PROFILE_PIN_CAPACITY_SEVERITY,
      rule: "agent-profile-pin-capacity",
      file: capacity.path,
      message:
        `agent profile "${capacity.name}" is over capacity and shares ${shared.length} declared source${shared.length === 1 ? "" : "s"} with other profiles ` +
        `(${named.join(", ")}${more > 0 ? `, +${more} more` : ""}): its declared set renders to ~${capacity.declaredTokens} tokens against a ` +
        `${capacity.maxTokens}-token budget — ~${capacity.declaredTokens - capacity.maxTokens} over, ${unfitting} of ${capacity.sources.length} sources dropped. ` +
        "EVERY profile that names a shared source must move its budget in the same change, not only the one edited",
    });
  }
  return findings;
}

// ── Profile-scoped load-time warnings (LCLI-730) ────────────────────────────────

/**
 * The `task-status-enum-inherited` findings (LCLI-730, DEC-192 (8), opum-ai/opum-doc#1023; surface
 * ratified by DEC-192 (10), opum-ai/opum-doc#1053): one warning per OKF **0.1** task-coupled type
 * whose effective `status` enum is DECLARED and closed, yet omits every task-rollup value. The why
 * is the rule's paragraph in this module's header; this is the detector.
 *
 * Computed from the compiled {@link Profile} alone — no filesystem, no document — so it is emitted
 * ONCE per profile load and attributed to the profile file that carries the defect (`profileFile`,
 * a repo-root-relative path, like every other profile-scoped finding). It reads the effective enum
 * ({@link import("./profile").CompiledType.lifecycleStatusEnum}) so the warning names the SAME
 * vocabulary the load check and the emitted schema enforce (DEC-192 (4), LCLI-723), and the three
 * cannot disagree.
 *
 * The version gate is the **BUNDLE's**, per scanned bundle, NOT the producer profile's own
 * `okf_version` — the distinction is the whole of the `bundleStates` parameter and was a measured
 * defect (LCLI-730 review). The schema that refuses a rollup `status` is built per bundle
 * ({@link profileForBundle} overrides `okfVersion` with the bundle's state), and DEC-192 (8) is
 * scoped to "a 0.1 BUNDLE's task-coupled type". Reading the producer version instead fails BOTH
 * ways, each reproduced on the real CLI: a `okf_version = "0.2"` profile over a bundle whose root
 * index omits `okf_version` (legacy 0.1) refused `status: done` and warned NOTHING, and a
 * `okf_version = "0.1"` profile over a bundle declaring 0.2 warned about a collision that cannot
 * happen there (0.2 moved the rollup to a Lore-owned key,
 * {@link import("./okf-version").taskRollupFieldFor}, so `status` is only the lifecycle key).
 *
 * Emitted ONCE per offending TYPE however many 0.1 bundles are scanned — the finding is
 * profile-scoped and carries no bundle, so a second 0.1 bundle must not duplicate it.
 *
 * The "DECLARED" guard reads {@link import("./profile").CompiledType.lifecycleStatusDeclared}, NOT
 * a comparison against the built-in triple. The distinction is load-bearing and was measured: an
 * open `status`, the built-in profile, and a profile whose declared enum is byte-equal to the
 * built-in triple all yield the SAME {@link import("./profile").CompiledType.lifecycleStatusEnum},
 * so a triple comparison silently skips the third case -- a declared closed enum lacking every
 * rollup value, which is exactly the shape this rule exists for. Only an enum that was not declared
 * at all is out of scope; `schema.ts`'s `isBuiltinLifecycleEnum` still makes the conflation
 * deliberately, for the REMEDY text, where naming the triple is right either way.
 */
export function taskStatusEnumInheritedFindings(
  profile: Profile,
  bundleStates: readonly BundleState[],
  profileFile: string,
): CheckFinding[] {
  const findings: CheckFinding[] = [];
  // Deduped by type, so N scanned 0.1 bundles still yield ONE finding per offending type.
  const warnedTypes = new Set<string>();
  for (const state of bundleStates) {
    // The bundle's semantics, not the producer's — see the docstring above.
    const effective = profileForBundle(profile, state);
    if (okfCapabilities(effective.okfVersion).taskRollupField !== "status") {
      continue;
    }
    for (const type of effective.types.values()) {
      if (warnedTypes.has(type.name)) {
        continue; // already warned for this type on an earlier 0.1 bundle
      }
      if (!profileTypeDeclaresField(type.name, "tasks", effective)) {
        continue; // not task-coupled -- no rollup key to collide with
      }
      if (!type.lifecycleStatusDeclared) {
        continue; // no DECLARED enum -- an open `status`, or the built-in profile: the fallback, not a defect
      }
      const enumValues = type.lifecycleStatusEnum;
      if (RECONCILED_STATUSES.every((value) => enumValues.includes(value))) {
        continue; // the remedy is already applied -- the declared enum carries the rollup values
      }
      warnedTypes.add(type.name);
      const named = enumValues.map((value) => JSON.stringify(value)).join(", ");
      const rollup = RECONCILED_STATUSES.map((value) => JSON.stringify(value)).join(", ");
      findings.push({
        severity: "warning",
        rule: "task-status-enum-inherited",
        file: profileFile,
        message:
          `type ${JSON.stringify(type.name)} closes \`status\` to [${named}], which omits the OKF 0.1 task-rollup values [${rollup}], ` +
          `so a written rollup \`status\` cannot load — declare \`status\` on ${JSON.stringify(type.name)} open, or including the rollup values`,
      });
    }
  }
  return findings;
}

// ── Link / anchor resolution (the gate) ──────────────────────────────────────────

/**
 * The error findings for one body-link **destination**: a broken internal cross-link
 * (target file not in the bundle) or a rotted anchor (`#fragment` resolving to no heading
 * in the target). Returns `[]` for anything out of the gate's scope — external URLs,
 * non-`.md` assets, and cross-bundle (`../`-escaping) targets.
 *
 * A **same-file** anchor (`[jump](#section)`, a destination that is *only* a fragment) is
 * validated against the linking file's own headings, so in-page anchor rot is caught too.
 */
interface LinkCheckOptions {
  readonly okfPaths: boolean;
  readonly availablePaths: ReadonlySet<string>;
  readonly directories?: ReadonlySet<string>;
  readonly rootName?: string;
  readonly line?: number;
}

function linkFindings(
  target: string,
  file: string,
  dir: string,
  fromId: string,
  slugsById: ReadonlyMap<string, ReadonlySet<string>>,
  options?: LinkCheckOptions,
): CheckFinding[] {
  if (options?.okfPaths) {
    const internal = resolveOkfInternalTarget(target, dir, fromId, options.rootName);
    if (internal === null) return [];
    const severity: CheckSeverity = "warning";
    const atLine = options.line === undefined ? "" : ` on line ${options.line}`;
    if (internal.path.endsWith(".md") && slugsById.has(internal.targetId)) {
      return anchorFindings(target, file, internal.targetId, internal.fragment, slugsById, severity);
    }
    // A `.md` name that is no read page can still be a folder or a link; a dot-named page is not in the bundle.
    const outsideByName = internal.path.endsWith(".md") && isDotPath(internal.path);
    if (
      !outsideByName &&
      bundlePathExists(
        internal.path,
        options.availablePaths,
        options.directories ?? bundleDirectories(options.availablePaths),
      )
    ) {
      return [];
    }
    return [
      {
        severity,
        rule: "broken-link",
        file,
        message: `link "${target}"${atLine} points at "${internal.path}", which is not in the bundle`,
      },
    ];
  }
  const internal = resolveInternalTarget(target, dir, fromId);
  if (internal === null) {
    return [];
  }
  const { targetId, fragment } = internal;
  if (!slugsById.has(targetId)) {
    return [
      {
        severity: "error",
        rule: "broken-link",
        file,
        message: `link "${target}" points at "${targetId}.md", which is not in the bundle`,
      },
    ];
  }
  return anchorFindings(target, file, targetId, fragment, slugsById);
}

/** OKF 0.3 body-link resolution: exact paths via {@link okfPathTarget}, exact lowercase `.md`. */
function resolveOkfInternalTarget(
  target: string,
  dir: string,
  fromId: string,
  rootName?: string,
): { readonly path: string; readonly targetId: string; readonly fragment: string } | null {
  const trimmed = target.trim();
  const fragment = fragmentOf(trimmed);
  const path = pathPart(trimmed);
  if (path === "") {
    if (!trimmed.startsWith("#")) return null;
    return { path: `${fromId}.md`, targetId: fromId, fragment };
  }
  if (isExternalTarget(path)) return null;
  const resolved = okfPathTarget(path, dir, rootName);
  if (resolved === null) return null;
  return { path: resolved, targetId: idFromPath(resolved), fragment };
}

/**
 * Where a body-link destination points inside the bundle: the target's concept id (the linking
 * file's own for a pure `#fragment`) and its raw fragment, or `null` for anything out of the link
 * gate's scope — an external URL, a non-`.md` asset, or a target that escapes the bundle root. The
 * ONE resolution rule shared by {@link linkFindings} and {@link linksInto}, so a link the gate
 * judges is the same link a type's bundle rules count.
 */
function resolveInternalTarget(
  target: string,
  dir: string,
  fromId: string,
): { readonly targetId: string; readonly fragment: string } | null {
  const trimmed = target.trim();
  const fragment = fragmentOf(trimmed);
  const path = pathPart(trimmed);
  if (path === "") {
    // A pure `#fragment` — an in-page anchor; it resolves against this file's own headings.
    return { targetId: fromId, fragment };
  }
  if (isExternalTarget(path)) {
    return null; // external scheme / protocol-relative — not an internal cross-link
  }
  const decoded = decodeTarget(path);
  if (!/\.md$/i.test(decoded)) {
    return null; // a non-`.md` asset link — not a concept edge (matches the bundle resolver)
  }
  // A `/`-absolute destination resolves against the bundle root, not the linking file's
  // directory (it is non-portable — `validateLink` warns — but its existence is judged from
  // the root so the broken-link message names the path the author meant). A relative path
  // joins to the linking dir as usual.
  const resolved = posix.normalize(decoded.startsWith("/") ? decoded.slice(1) : posix.join(dir, decoded));
  if (resolved === ".." || resolved.startsWith("../")) {
    return null; // escapes the bundle root — a cross-bundle link, out of scope for this pass
  }
  return { targetId: idFromPath(resolved), fragment };
}

/** One link into a file, as {@link linksInto} reports it. */
export interface InboundLinkRecord {
  /** The citing file's bundle-root-relative path. */
  readonly file: string;
  /** The link's fragment, percent-decoded (`""` when it has none). */
  readonly fragment: string;
}

/**
 * Every body link in `files` that resolves to one of `targets` (bundle-root-relative paths), keyed
 * by target path, in file-then-document order — the inbound citations a registered type's bundle
 * rules count and judge (LCLI-596, OPAG-425 R6). Resolution is {@link resolveInternalTarget}, the
 * link gate's own, so a link `lore check` resolves is counted here and one it skips is not. Pure:
 * it parses the bytes it is given. Every target has an entry, empty when nothing links to it.
 */
export function linksInto(
  files: readonly CheckInputFile[],
  targets: readonly string[],
  state?: BundleState,
): Map<string, InboundLinkRecord[]> {
  const byId = new Map<string, string>(targets.map((path) => [idFromPath(path), path]));
  const links = new Map<string, InboundLinkRecord[]>(targets.map((path) => [path, []]));
  if (targets.length === 0) {
    return links;
  }
  const okfPaths = state !== undefined && okfCapabilities(state.okfVersion).pathFields === "okf-paths";
  for (const file of files) {
    const dir = posix.dirname(file.path);
    const fromId = idFromPath(file.path);
    const body = bodyText(file.raw, state?.okfVersion);
    for (const target of extractLinkTargets(fromMarkdown(body), okfPaths)) {
      const internal = resolveInternalTarget(target, dir, fromId);
      const path = internal === null ? undefined : byId.get(internal.targetId);
      if (internal !== null && path !== undefined) {
        links.get(path)?.push({ file: file.path, fragment: decodeTarget(internal.fragment) });
      }
    }
  }
  return links;
}

/** Whether a relative Markdown link escapes the selected bundle root. */
function isOutOfBundleLinkTarget(target: string, dir: string, okfPaths: boolean, rootName?: string): boolean {
  if (!okfPaths) return isOutOfBundleRelativeMarkdownTarget(target, dir);
  const path = pathPart(target.trim());
  if (path === "" || path.startsWith("/") || isExternalTarget(path)) {
    return false;
  }
  const decoded = decodeTarget(path);
  if (!/\.md$/i.test(decoded)) {
    return false;
  }
  return okfPathTarget(path, dir, rootName) === null;
}

function isOutOfBundleRelativeMarkdownTarget(target: string, dir: string): boolean {
  const path = pathPart(target.trim());
  if (path === "" || path.startsWith("/") || isExternalTarget(path)) {
    return false;
  }
  const decoded = decodeTarget(path);
  if (!/\.md$/i.test(decoded)) {
    return false;
  }
  const resolved = posix.normalize(posix.join(dir, decoded));
  return resolved === ".." || resolved.startsWith("../");
}

/**
 * The broken-anchor finding (if any) for a resolved target: an **error** when a non-empty
 * `fragment` resolves to no heading slug in the target file (`targetId`). An empty fragment
 * (a plain file link) is clean. The fragment is only percent-decoded before the compare — it
 * is **not** lower-cased. {@link slugify} already produces lower-case GitHub-style slugs, so a
 * fragment that differs from the real anchor only in case (`#My-Section` vs. slug
 * `my-section`) must still miss: GitHub (and every other case-sensitive anchor consumer) never
 * normalizes the href fragment, so a case mismatch is a real broken anchor, not a cosmetic one.
 */
function anchorFindings(
  target: string,
  file: string,
  targetId: string,
  fragment: string,
  slugsById: ReadonlyMap<string, ReadonlySet<string>>,
  severity: CheckSeverity = "error",
): CheckFinding[] {
  const anchor = decodeTarget(fragment);
  if (anchor === "") {
    return [];
  }
  const slugs = slugsById.get(targetId);
  if (slugs?.has(anchor)) {
    return [];
  }
  return [
    {
      severity,
      rule: "broken-anchor",
      file,
      message: `link "${target}" has anchor "#${fragment}", which is not a heading in "${targetId}.md"`,
    },
  ];
}

/** The fragment of a destination — the text after its first `#`, or `""` when it has none. */
function fragmentOf(target: string): string {
  const hash = target.indexOf("#");
  return hash === -1 ? "" : target.slice(hash + 1);
}

// ── Heading anchors (GitHub-style slugs) ─────────────────────────────────────────

/**
 * The set of heading-anchor slugs a markdown body exposes, computed the way **GitHub** —
 * the reference renderer (portable-markdown.md) — derives them: each heading's text is
 * {@link slugify}d, and a repeated slug gets a `-1`/`-2`/… disambiguator in document
 * order. Other renderers (MkDocs, Docusaurus) may slug differently; `lore check` validates
 * against the GitHub slug because that is the form lore writes and the matrix targets.
 *
 * Headings are read from an already-parsed mdast tree (shared with the link and portability
 * passes) and walked with the stack-safe {@link walkMdast}, so a `#` inside a fenced/indented
 * code block is not mistaken for a heading. A string overload is offered for tests.
 */
export function extractHeadingSlugs(source: Nodes | string): ReadonlySet<string> {
  const tree = typeof source === "string" ? fromMarkdown(source) : source;
  const slugger = new GithubSlugger();
  const slugs = new Set<string>();
  walkMdast(tree, (node) => {
    if (node.type === "heading") {
      slugs.add(slugger.slug(nodeText(node)));
    }
  });
  return slugs;
}

/**
 * Slugify already-extracted heading text with the same package primitive used by
 * {@link extractHeadingSlugs}, without retaining duplicate state. The package lower-cases,
 * removes GitHub-excluded punctuation and Unicode code points, and maps literal spaces to
 * hyphens. It deliberately does not trim or normalize Unicode: those details are part of
 * GitHub-compatible anchor behavior rather than Lore policy.
 */
export function slugify(text: string): string {
  return githubSlug(text);
}

// ── Portability lint (warn-only body-text scan) ──────────────────────────────────

/** One non-portable-syntax detector: a global regex over body text, and the warning it raises. */
interface Detector {
  readonly re: RegExp;
  readonly describe: (match: RegExpExecArray) => string;
}

/**
 * The Obsidian-ism detectors (portable-markdown.md). Each renders as literal characters (or
 * not at all) outside Obsidian, so lore detects and **warns** — it never rewrites. Wikilinks,
 * embeds, and callouts are LORE-30 AC#2; highlights and `%%`-comments round out the
 * low-false-positive subset of the portable-markdown.md table.
 *
 * The patterns are tuned to flag the real syntax without crying wolf on ordinary prose:
 * wikilinks/embeds (`[[…]]`/`![[…]]`), highlights (`==…==`), and `%%`-comments are
 * distinctive enough to match anywhere in a text node. A **callout** (`[!type]`) is *not*
 * in this list — unlike those, it is only a callout at the structural **start of a
 * blockquote**, not merely at the start of some text node (inline formatting earlier in an
 * ordinary paragraph — `ordinary **bold** [!note] prose` — splits the paragraph so `[!note]`
 * would start a later text node and a per-text-node regex would wrongly flag it, LORE-239) —
 * so it is judged structurally by {@link calloutFinding} instead, the same way the Obsidian
 * **block-reference** `^id`, the MDX raw-`<`/`{` hazard, and the `_`-prefix/`.mdx` filename
 * rules are handled separately — {@link blockReferenceFinding}, {@link mdxHazardFindings}, and
 * the command layer — not as body-text regexes, because each needs structural context a
 * per-text-node regex cannot see.
 */
const DETECTORS: readonly Detector[] = [
  {
    // `![[embed]]` before `[[wikilink]]` so the leading `!` is attributed to the embed.
    re: /(!?)\[\[[^\]\n]*\]\]/g,
    describe: (m) =>
      m[1] === "!"
        ? `non-portable embed "${m[0]}"; use a normal markdown link or image (renders literally off Obsidian)`
        : `non-portable wikilink "${m[0]}"; use the relative .md link form (renders literally off Obsidian)`,
  },
  {
    re: /==[^=\n]+==/g,
    describe: (m) => `non-portable highlight "${m[0]}"; renders literally off Obsidian — use bold/italic`,
  },
  {
    re: /%%[^\n]*?%%/g,
    describe: () => `non-portable Obsidian comment "%% … %%"; use an HTML comment <!-- … -->, which hides everywhere`,
  },
];

/**
 * An Obsidian block-reference marker `^id`, matched only at the very **end of its block**: the
 * caret must be preceded by whitespace or the block start (so `x^2`, a GFM footnote `[^1]`, and any
 * mid-prose caret are spared) and the id — which may be digit-leading, e.g. `^3f9a2b` — runs to the
 * end. This is judged against a **block's last text child** (see {@link blockReferenceFinding}), not
 * an arbitrary text node, so `see note ^id **bold**` (where the caret is mid-paragraph, before the
 * bold) is *not* flagged. The `[[note#^id]]` reference form is already caught by the wikilink detector.
 */
const BLOCK_REFERENCE = /(?:^|\s)\^([A-Za-z0-9][A-Za-z0-9-]*)$/;

/**
 * An Obsidian callout marker `[!type]`, matched only when it **leads a blockquote paragraph**
 * (see {@link calloutFinding}) — the structural position Obsidian requires for `> [!type]` to
 * render as a callout rather than a plain blockquote. Optional leading whitespace tolerates a
 * blockquote line like `>  [!note]` (extra space after the `>` marker).
 */
const CALLOUT = /^\s*\[!([A-Za-z][\w-]*)\]/;

/**
 * The portability warnings for a body's prose: the {@link DETECTORS Obsidian-ism detectors} plus
 * the {@link calloutFinding callout} and {@link mdxHazardFindings MDX-safety} scans, over the
 * parsed tree. The Obsidian detectors run over **text nodes only** — scanning text (never
 * `inlineCode`/`code`) excludes fenced and inline code for free, so a `[[x]]` inside a code span
 * is correctly left alone — while the MDX scan also inspects raw-`html` nodes (the form
 * CommonMark pulls a `<tag>` out of the text as), skipping HTML comments, and `link` nodes that are
 * angle-bracket autolinks (whose URL text is then excluded from the raw-character arms, LCLI-701).
 */
function portabilityScan(tree: Nodes, file: string, source: string): CheckFinding[] {
  const findings: CheckFinding[] = [];
  // The SOURCE spans of an angle-bracket autolink's text child. That text is the raw URL, and a
  // `<`/`{` inside a URL is not prose: the autolink arm reports the whole construct with a rewrite
  // remedy, so {@link mdxHazardFindings} skips its raw-character arms for a text node an autolink
  // covers (LCLI-701). walkMdast is a PRE-ORDER walk, so the link is visited — and its child's span
  // recorded — before that child is.
  const autolinkInner = new Set<string>();
  walkMdast(tree, (node) => {
    if (node.type === "link" && autolinkSource(node, source) !== null) {
      for (const child of node.children) {
        const start = child.position?.start.offset;
        const end = child.position?.end.offset;
        if (typeof start === "number" && typeof end === "number") autolinkInner.add(`${start}:${end}`);
      }
    }
    if (node.type === "text") {
      for (const detector of DETECTORS) {
        detector.re.lastIndex = 0;
        let match: RegExpExecArray | null = detector.re.exec(node.value);
        while (match !== null) {
          findings.push({ severity: "warning", rule: "portability", file, message: detector.describe(match) });
          match = detector.re.exec(node.value);
        }
      }
    }
    findings.push(...blockReferenceFinding(node, file));
    findings.push(...calloutFinding(node, file));
    findings.push(...mdxHazardFindings(node, file, source, autolinkInner));
  });
  return findings;
}

/**
 * The Obsidian block-reference warning for a block, judged from its **last inline child** so the
 * `^id` marker is only flagged when it truly ends the block ({@link BLOCK_REFERENCE}). Only a
 * `paragraph` is inspected — the block kind an Obsidian `^id` attaches to (a list item's text lives
 * in a nested paragraph, so it is covered too) — and only when that paragraph's last child is a text
 * node ending in `^id`. A caret followed by inline formatting (`^id **bold**`, where the last child
 * is the `strong`, not text) or sitting mid-prose is therefore not a false positive.
 */
function blockReferenceFinding(node: Nodes, file: string): CheckFinding[] {
  if (node.type !== "paragraph") {
    return [];
  }
  const last = node.children.at(-1);
  if (last?.type !== "text") {
    return [];
  }
  const match = BLOCK_REFERENCE.exec(last.value.trimEnd());
  if (match === null) {
    return [];
  }
  return [
    {
      severity: "warning",
      rule: "portability",
      file,
      message: `non-portable Obsidian block reference "^${match[1]}"; renders literally off Obsidian — link to a heading anchor instead`,
    },
  ];
}

/**
 * The Obsidian callout warning for a block, judged from a **blockquote's first child**
 * ({@link CALLOUT}) — mirroring {@link blockReferenceFinding}'s structural approach — so
 * `[!type]` is only flagged when it genuinely **leads a blockquote**, the position Obsidian
 * requires for `> [!type]` to render as a callout, never merely because it starts some
 * arbitrary text node. Only a `blockquote` is inspected, and only when its first child is a
 * `paragraph` whose own first child is a text node starting with `[!type]`. This is why inline
 * formatting earlier in an *ordinary* (non-blockquote) paragraph — `ordinary **bold** [!note]
 * prose` — is not a false positive even though mdast splits that paragraph into a `strong` node
 * followed by a text node starting with `[!note]` (LORE-239): the paragraph is never a
 * blockquote's first child, so it's never inspected here at all. A blockquote-leading `[!type]`
 * followed by more content on the same line (`> [!note] more text`) is still flagged, since only
 * the paragraph's *first* child needs to start with the marker.
 */
function calloutFinding(node: Nodes, file: string): CheckFinding[] {
  if (node.type !== "blockquote") {
    return [];
  }
  const firstBlock = node.children[0];
  if (firstBlock?.type !== "paragraph") {
    return [];
  }
  const firstInline = firstBlock.children[0];
  if (firstInline?.type !== "text") {
    return [];
  }
  const match = CALLOUT.exec(firstInline.value);
  if (match === null) {
    return [];
  }
  return [
    {
      severity: "warning",
      rule: "portability",
      file,
      message: `non-portable callout "[!${match[1]}]"; GitHub shows it as a plain blockquote with literal text`,
    },
  ];
}

/**
 * The **raw source text** a mdast node spans, or `null` when the parser recorded no offsets.
 *
 * `node.value` is DECODED — mdast resolves character references before a value reaches us, so a
 * source `&#123;` arrives as `{` and `&lt;` as `<`. A finding that judges SOURCE-level syntax (the
 * MDX raw-`<`/`{` hazard, LCLI-663) must therefore read the source span, never the value.
 */
function rawSourceOf(
  node: { position?: { start: { offset?: number }; end: { offset?: number } } },
  source: string,
): string | null {
  const start = node.position?.start.offset;
  const end = node.position?.end.offset;
  if (typeof start !== "number" || typeof end !== "number") {
    return null;
  }
  return source.slice(start, end);
}

/**
 * The raw SOURCE of a node when it is an angle-bracket autolink — a `link` node whose source begins
 * with `<` (`<https://x/>`, `<a@b.com>`) — else `null`. Shared by {@link mdxHazardFindings}, which
 * reports it, and {@link portabilityScan}, which excludes the covered text from the raw-character
 * arms so a `<`/`{` in the URL is not reported a second time (LCLI-701).
 */
function autolinkSource(node: Nodes, source: string): string | null {
  if (node.type !== "link") return null;
  const raw = rawSourceOf(node, source);
  return raw !== null && raw.startsWith("<") ? raw : null;
}

/**
 * MDX-safety warnings (portable-markdown.md §MDX): Docusaurus parses Markdown as **MDX**, where a
 * raw `<` starts a JSX element and a raw `{` a JSX expression — so un-escaped, non-code `<`/`{` in
 * prose make its build throw even though the same source renders fine on GitHub/Obsidian/MkDocs.
 * lore detects (never escapes) three shapes, one finding apiece to keep the report readable:
 *
 * - a `<` or `{` CommonMark left literal in a **text** node (`temperature < 0`, `{ "k": 1 }`),
 *   except a text node an angle-bracket autolink covers — its raw URL, reported below as a whole;
 * - a **link** node whose SOURCE begins with `<` — an angle-bracket autolink (`<https://x/>`,
 *   `<a@b.com>`) — whose `<` and `>` are link syntax and so never reach a `text` node (LCLI-701).
 *   A `[text](url)` link's source begins with `[`, and a bare URL stays a `text` node under the
 *   CommonMark parser this scan uses, so neither is flagged;
 * - a raw-`html` node that carries any non-comment markup (`<T>`, `<div>`, `<Component>` — what
 *   CommonMark pulled out of the text as inline/block HTML). HTML **comments** (`<!-- … -->`) are
 *   portable and are what lore writes for its managed regions, so they are stripped first; a node
 *   that is *only* comments is left alone, but `<!-- … --><div>` still flags the `<div>`.
 *
 * Code spans/blocks are `inlineCode`/`code` nodes, never `text`/`link`/`html`, so they never reach here.
 */
function mdxHazardFindings(
  node: Nodes,
  file: string,
  source: string,
  autolinkInner: ReadonlySet<string>,
): CheckFinding[] {
  const findings: CheckFinding[] = [];
  if (node.type === "text") {
    // A text node an angle-bracket autolink covers is its raw URL, not prose: the autolink arm below
    // reports the whole construct, and a `<`/`{` in a URL never surfaces for a `[text](url)` link
    // either. Skipping its arms here keeps one finding per construct (LCLI-701).
    const start = node.position?.start.offset;
    const end = node.position?.end.offset;
    if (typeof start === "number" && typeof end === "number" && autolinkInner.has(`${start}:${end}`)) {
      return findings;
    }
    // Scan the SOURCE the node covers, never its decoded `value` (LCLI-663): mdast resolves
    // character references before the value reaches us, so a source `&#123;` arrives as a literal
    // `{` and a source `&lt;` as `<`. Scanning `value` therefore flagged the very escape this
    // finding's own message recommends. The MDX hazard is a SOURCE-level character, so the source
    // slice is what decides it. `?? node.value` keeps the pre-LCLI-663 behaviour only on the
    // degenerate case where the parser recorded no offsets at all.
    const raw = rawSourceOf(node, source) ?? node.value;
    if (raw.includes("<")) {
      findings.push(mdxHazard(file, "<"));
    }
    if (raw.includes("{")) {
      findings.push(mdxHazard(file, "{"));
    }
  } else if (node.type === "link") {
    // An angle-bracket autolink (`<https://x/>`, `<a@b.com>`) is a `link` node whose SOURCE begins
    // with `<`: the `<` and `>` are link syntax, so neither reaches a text node and the raw-`<` arm
    // above never sees them (LCLI-701). A `[text](url)` link's source begins with `[`, and a bare
    // URL stays a plain `text` node under the CommonMark parser this scan uses, so both are left
    // alone. The remedy is a rewrite rather than an escape — the source already means a link.
    const raw = autolinkSource(node, source);
    if (raw !== null) {
      findings.push(autolinkHazard(file, raw));
    }
  } else if (node.type === "html" && node.value.replace(HTML_COMMENT, "").trim() !== "") {
    findings.push({
      severity: "warning",
      rule: "portability",
      file,
      message: `non-portable raw HTML "${clip(node.value)}"; the portable subset has no raw HTML outside comments, and MDX (Docusaurus) parses it as JSX`,
    });
  }
  return findings;
}

/** An HTML comment span — stripped before judging whether an `html` node carries real (non-comment) markup. */
const HTML_COMMENT = /<!--[\s\S]*?-->/g;

/** One MDX raw-character warning, naming the hazard and the portable escape. */
function mdxHazard(file: string, ch: "<" | "{"): CheckFinding {
  const role = ch === "<" ? "a JSX/HTML element" : "a JSX expression";
  const entity = ch === "<" ? "&lt;" : "&#123;";
  return {
    severity: "warning",
    rule: "portability",
    file,
    message: `non-portable raw "${ch}" in prose; MDX (Docusaurus) reads it as the start of ${role} — escape it (${entity}) or wrap the text in backticks`,
  };
}

/**
 * One MDX angle-bracket autolink warning (LCLI-701), naming the hazard and the portable rewrite. A
 * distinct message from {@link mdxHazard}'s, because the repair differs: escaping the `<` (that
 * function's first remedy) would break the link, where dropping the angle brackets keeps it.
 */
function autolinkHazard(file: string, raw: string): CheckFinding {
  return {
    severity: "warning",
    rule: "portability",
    file,
    message: `non-portable angle-bracket autolink "${clip(raw)}"; MDX (Docusaurus) reads "<" as the start of a JSX element — use [text](url)`,
  };
}

/** Collapse whitespace and clip a raw-HTML snippet to a single readable line for a finding message. */
function clip(value: string): string {
  const flat = value.replace(/\s+/g, " ").trim();
  return flat.length > 50 ? `${flat.slice(0, 50)}…` : flat;
}

// ── Helpers ──────────────────────────────────────────────────────────────────────

/** Tally findings into the aggregate {@link CheckReport} counts. `checkBundle` is fully synchronous and never partial, so `complete` is always `true` here — only `commands/check.ts` ever sets it `false` (LORE-112). */
function summarize(
  findings: readonly CheckFinding[],
  fileCount: number,
  skippedOutOfBundleLinkCount: number,
): CheckReport {
  const { errorCount, warningCount } = tallySeverity(findings);
  return { findings, errorCount, warningCount, fileCount, skippedOutOfBundleLinkCount, complete: true };
}

/**
 * Count `error`/`warning` findings — the one shared tally every aggregation reuses (this module's
 * own {@link summarize}, and `commands/check.ts`'s multi-bundle and drift-merge aggregations), so a
 * future severity-tier change is one edit, not a hunt across three near-identical loops.
 */
export function tallySeverity(findings: readonly CheckFinding[]): { errorCount: number; warningCount: number } {
  let errorCount = 0;
  let warningCount = 0;
  for (const finding of findings) {
    if (finding.severity === "error") {
      errorCount++;
    } else {
      warningCount++;
    }
  }
  return { errorCount, warningCount };
}

/**
 * The markdown **body** of a file — its content with a leading YAML frontmatter fence
 * removed — so heading and link extraction see the same body for a concept (frontmatter
 * stripped) and a frontmatter-free `index.md`/`log.md` (returned unchanged). Stripping the
 * fence matters: a `#`-prefixed YAML comment inside it would otherwise parse as a phantom
 * heading.
 *
 * Reuses the concept parser's normalization and js-yaml `JSON_SCHEMA` so `lore check` and concept
 * parsing agree on the body boundary. This is plain `JSON_SCHEMA`, without the concept parser's
 * omitted-value tags (OCTX-955), which makes no difference here because only whether the
 * frontmatter parses is checked, never its values. Malformed YAML degrades to scanning the whole
 * normalized file; `lore validate` remains responsible for reporting the frontmatter error. A
 * tagged, unsupported fence language still fails loud (LORE-138).
 *
 * A file with **no** frontmatter fence takes a separate path that skips normalizeInput's leading-`\s+`
 * strip: that strip exists only so a *whitespace-padded fence* (blank lines before `---`) still
 * parses, but applied to a body that never has a fence at all it deletes the body's own first-line
 * indentation — an indented (4-space/tab) code block opening a frontmatter-free file would lose its
 * indentation and get reparsed as a lazy-continuation prose paragraph, exposing any `{`/`[[…]]`/etc.
 * inside it to the portability scan as if it were prose (LORE-240). BOM-strip and CRLF/CR
 * normalization still apply on this path — only the leading-whitespace strip is skipped. A file
 * that *does* open with the fence delimiter (including a malformed, empty, or non-mapping one) is
 * unaffected by this branch and keeps the exact behavior above.
 *
 * Exported (alongside this module's other internals such as {@link slugify} and
 * {@link extractHeadingSlugs}) so the normalization contract itself — leading indentation
 * preserved, BOM/CRLF still stripped, frontmatter path untouched — has a direct unit-level
 * regression test, not only an indirect one through {@link checkBundle}'s findings.
 */
export function bodyText(raw: string, version?: OkfVersion): string {
  if (version !== undefined && okfCapabilities(version).exactFences) return exactBody(raw);
  const normalized = normalizeInput(raw);
  if (!normalized.startsWith("---")) {
    // No frontmatter fence attempted anywhere in this file: normalize BOM and line endings only
    // (normalizeInput's other two steps), and deliberately skip its leading-whitespace strip so a
    // leading indented code block keeps the indentation that makes it parse as code, not prose.
    return raw.replace(/^\uFEFF+/, "").replace(/\r\n?/g, "\n");
  }
  if (!normalized.startsWith("---\n")) {
    const engine = normalized.slice(3, normalized.indexOf("\n"));
    throw new Error(`gray-matter engine "${engine}" is not registered`);
  }
  const closeStart = normalized.indexOf("\n---", 4);
  if (closeStart < 0) return normalized;
  try {
    yaml.load(normalized.slice(4, closeStart), { schema: yaml.JSON_SCHEMA });
    const bodyStart = closeStart + (normalized.charAt(closeStart + 4) === "\n" ? 5 : 4);
    return normalized.slice(bodyStart);
  } catch (error) {
    if (error instanceof Error) {
      return normalized;
    }
    throw error;
  }
}
