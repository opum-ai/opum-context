/**
 * release-provenance.test.ts — exercises `scripts/release-provenance.mjs` (LCLI-481) against a
 * stub registry + stub GitHub API.
 *
 * THIS FILE IS THE ENTIRE SAFETY NET FOR THAT SCRIPT. `biome.json`'s `files.includes` and
 * `tsconfig.json`'s `include` are both `src|test|benchmark`, so nothing in `scripts/` is linted
 * or type-checked at all — that gap is tracked as LCLI-486 and deliberately not fixed on this
 * branch. Until it lands, no linter and no type checker will ever look at the script: a typo in
 * a rarely-taken branch reaches a release run unexamined. So these tests cover the error and
 * refusal paths as deliberately as the happy one, including the ones that only fire when
 * something has already gone wrong.
 *
 * WHY A STUB AND NOT THE REAL ENDPOINTS: the gate's outcomes are defined by what two remote
 * services answer, and the only one reproducible against production today is "absent" (every
 * version at or below the baseline is deliberately not re-checked, and no post-baseline version
 * carries provenance yet). A release-path check that can only be exercised by cutting a release
 * is a check nobody runs, so the script takes its two base URLs from LORE_PROVENANCE_REGISTRY /
 * LORE_PROVENANCE_GITHUB_API and this file points them at a local server that can produce every
 * answer, including the ones we hope never to see again.
 *
 * The assertions that matter most are the negative ones: a 404 from the GitHub API (repository
 * not found / not readable) and a rate limit must NOT be reported as a dangling commit, and a
 * check that inspected nothing must NOT be reported as a pass.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expectedCandidateTarballs } from "../scripts/candidate-receipt.mjs";
import { ALIAS_NAME } from "../scripts/lore-alias-package.mjs";

const SCRIPT = join(import.meta.dir, "..", "scripts", "release-provenance.mjs");
/** The release package set, read from the real manifest exactly as the script reads it. */
const MANIFEST = JSON.parse(readFileSync(join(import.meta.dir, "..", "package.json"), "utf8")) as {
  optionalDependencies?: Record<string, string>;
};
const PLATFORM_NAMES = Object.keys(MANIFEST.optionalDependencies ?? {});

/** A destroyed commit — the shape 0.6.0's real attestation has today. */
const GONE_SHA = "59ba30e497f8e98aa6c6be022d9363fd718fb4ee";
/** Also destroyed, but the stub answers it with wording the script does not recognise. */
const GONE_SHA_ODD_WORDING = "3333333333333333333333333333333333333333";
/** A commit the stub GitHub API resolves. */
const LIVE_SHA = "a694b40c5cfe9e0e02b4a2f712f25a6428c68b6b";
/** A second commit the stub resolves, so a wrong-commit case can be refused by BINDING alone. */
const OTHER_LIVE_SHA = "abcdef0123456789abcdef0123456789abcdef01";
/** Resolving this one exhausts the stub's rate limit instead of answering. */
const RATE_LIMITED_SHA = "1111111111111111111111111111111111111111";
/** Attested against a repository the stub answers 404 for. */
const UNKNOWN_REPO_SHA = "2222222222222222222222222222222222222222";
/** 422 on the commit, but its repo is ALSO unreadable — proves nothing, must be inconclusive. */
const GONE_SHA_IN_DARK_REPO = "4444444444444444444444444444444444444444";

const REPO = "opum-ai/opum-context";
const MISSING_REPO = "opum-ai/does-not-exist";
/** Readable enough to 422 a commit, but `GET /repos/...` is 403 — the corroboration fails. */
const DARK_REPO = "opum-ai/dark-repo";

const LAUNCHER = "@opum-ai/context";
const PLATFORM = "@opum-ai/context-darwin-arm64";

/**
 * DEC-331 (a5) fixtures. The positive control is the REAL one, judged against the pin recorded in
 * the script (measured 2026-12-10 from the npm registry): its attestation names the pre-rebrand
 * repository `opum-ai/lore-cli` and the commit destroyed by the 2026-09-10 rewrite.
 */
const CONTROL_SPEC = "@opum-ai/lore@0.6.0";
const CONTROL_REPO = "opum-ai/lore-cli";
/** A repository the release is never expected to have been built from. */
const WRONG_SOURCE_REPO = "opum-ai/lore-cli";

/** What the stub serves for one package@version. `undefined` means "no attestation". */
type Pin = {
  commit: string;
  repo: string;
  /** The predicateType label on the registry entry (default: SLSA v1). */
  entryPredicateType?: string;
  /** The decoded statement's own `_type` (default: in-toto Statement v1). */
  statementType?: string;
  /** The decoded statement's own `predicateType` (default: SLSA v1). */
  statementPredicateType?: string;
  /** Serve the SLSA entry twice, so a duplicate can be refused. */
  duplicateSlsa?: boolean;
  /** The resolvedDependencies gitCommit values (default: [commit]); [] is zero commits. */
  commits?: string[];
  /** An exact workflow.repository URL, for `.git`/trailing-slash/case variants. */
  repoUrl?: string;
  /** Serve the response as a bare `dist.attestations` {url, provenance} object. */
  distShaped?: boolean;
  /** Serve the dist.attestations value as an ARRAY of {url, provenance} entries. */
  distArray?: boolean;
  /** An exact url for the bare object (URL-pinning tests). */
  distUrl?: string;
  /** A kind of deliberately bad url, built at request time from the stub's base. */
  distUrlKind?: "foreign-host" | "userinfo" | "bad-path" | "not-absolute" | "protocol" | "redirect";
  /** The attestation endpoint 404s; only the version document's dist.attestations names it. */
  directAbsent?: boolean;
  /** The version document publishes the canonical dist.attestations url. */
  versionDocDist?: boolean;
  /** Sibling entries placed BEFORE the signed SLSA entry (B2 --pre shapes). */
  siblingsBefore?: ("null" | "empty" | "foreign-url" | "missing-url")[];
  /** A SECOND SLSA entry naming this repository, for the two-repository shape. */
  secondSlsaRepo?: string;
  /** The primary attestation endpoint answers a redirect, which the check must refuse (read manual). */
  redirectEndpoint?: boolean;
  /** The primary attestation endpoint answers this HTTP status (B1: a 5xx stays inconclusive). */
  endpointFailure?: number;
  /** The followed dist.attestations document answers this HTTP status (5xx stays inconclusive). */
  documentFailure?: number;
  /** The version document answers a redirect, which redirect:"error" must refuse. */
  redirectVersionDoc?: boolean;
  /** Omit the signed SLSA entry, leaving only the npm entry and any siblings (diagnostic (1)). */
  omitSlsa?: boolean;
};

/** A minimally faithful npm attestation response: the SLSA statement, base64 in a DSSE envelope. */
function attestationBody(pin: Pin, ref: string): string {
  const makeSlsa = (source: Pin): unknown => {
    const commits = source.commits ?? [source.commit];
    const repoUrl = source.repoUrl ?? `https://github.com/${source.repo}`;
    const statement = {
      _type: source.statementType ?? "https://in-toto.io/Statement/v1",
      predicateType: source.statementPredicateType ?? "https://slsa.dev/provenance/v1",
      predicate: {
        buildDefinition: {
          resolvedDependencies: commits.map((commit) => ({
            uri: `git+https://github.com/${source.repo}@${ref}`,
            digest: { gitCommit: commit },
          })),
          externalParameters: {
            workflow: { ref, repository: repoUrl, path: ".github/workflows/release.yml" },
          },
        },
      },
    };
    return {
      predicateType: source.entryPredicateType ?? "https://slsa.dev/provenance/v1",
      bundle: { dsseEnvelope: { payload: Buffer.from(JSON.stringify(statement)).toString("base64") } },
    };
  };
  const siblings: unknown[] = [];
  for (const kind of pin.siblingsBefore ?? []) {
    if (kind === "null") siblings.push(null);
    else if (kind === "empty") siblings.push({});
    else if (kind === "foreign-url") {
      siblings.push({
        url: "http://evil.example/-/npm/v1/attestations/x",
        provenance: { predicateType: "https://slsa.dev/provenance/v1" },
      });
    } else {
      // A url on the pinned registry whose document does not exist (the stub 404s an unknown spec).
      siblings.push({
        url: `${base}/-/npm/v1/attestations/${encodeURIComponent("@opum-ai/missing")}@0.0.0?document=1`,
        provenance: { predicateType: "https://slsa.dev/provenance/v1" },
      });
    }
  }
  const signed = pin.omitSlsa
    ? []
    : [
        makeSlsa(pin),
        ...(pin.duplicateSlsa ? [makeSlsa(pin)] : []),
        ...(pin.secondSlsaRepo
          ? [makeSlsa({ ...pin, repo: pin.secondSlsaRepo, commit: OTHER_LIVE_SHA, commits: undefined })]
          : []),
      ];
  return JSON.stringify({
    attestations: [
      // npm publishes its own publish attestation alongside the SLSA one; the script must
      // match on predicateType rather than index into the array.
      { predicateType: "https://github.com/npm/attestation/tree/main/specs/publish/v0.1", bundle: {} },
      ...siblings,
      ...signed,
    ],
  });
}

/**
 * What the stub registry serves, per package per version. `undefined` means "no attestation",
 * served as the 404 npm really answers with.
 *
 * 0.7.4 is the case that killed the launcher-only shortcut: release.yml's `publish_or_skip` can
 * resume a partial publish from a different run when its tarballs are byte-identical, so one
 * version can hold packages published from two commits. Here the launcher pins a live commit and
 * the platform package pins a destroyed one —
 * probing the launcher alone would report that release clean.
 */
const PINS: Record<string, Record<string, Pin | undefined>> = {
  "0.5.0": { [LAUNCHER]: { commit: GONE_SHA, repo: REPO } }, // below baseline
  "0.6.0": { [LAUNCHER]: { commit: GONE_SHA, repo: REPO } }, // the baseline itself
  "0.6.1": {}, // manual publish, no provenance at all
  "0.7.0": { [LAUNCHER]: { commit: LIVE_SHA, repo: REPO }, [PLATFORM]: { commit: LIVE_SHA, repo: REPO } },
  "0.7.1": { [LAUNCHER]: { commit: GONE_SHA, repo: REPO } },
  "0.7.2": { [LAUNCHER]: { commit: RATE_LIMITED_SHA, repo: REPO } },
  "0.7.3": { [LAUNCHER]: { commit: UNKNOWN_REPO_SHA, repo: MISSING_REPO } },
  "0.7.4": { [LAUNCHER]: { commit: LIVE_SHA, repo: REPO }, [PLATFORM]: { commit: GONE_SHA, repo: REPO } },
  "0.7.5": { [LAUNCHER]: { commit: GONE_SHA_ODD_WORDING, repo: REPO } },
  "0.7.6": { [LAUNCHER]: { commit: GONE_SHA_IN_DARK_REPO, repo: DARK_REPO } },
};
// The REAL positive control (measured 2026-12-10 from the npm registry): its attestation names
// the pre-rebrand repository and the commit destroyed by the 2026-09-10 rewrite. It is judged
// against this pin, never against a release's expectations.
const baselinePins = PINS["0.6.0"];
if (baselinePins) baselinePins["@opum-ai/lore"] = { commit: GONE_SHA, repo: CONTROL_REPO };

/**
 * --post checks the launcher at X-rc.N, never at X (LCLI-625), so the outcome tests below probe
 * the launcher at `<X>-rc.1`. The stub serves each such rc with the same pin as that X's launcher,
 * so every outcome the launcher at X exercised is exercised at its rc. The lookup stays exact:
 * a --post that asked for the launcher at X would get X's answer under X's spec, and the tests
 * assert on the rc spec, so they would not find their line.
 */
const STAGED_PINS: Record<string, Record<string, Pin | undefined>> = { ...PINS };
for (const [version, pins] of Object.entries(PINS)) {
  const launcherPin = pins[LAUNCHER];
  if (launcherPin) STAGED_PINS[`${version}-rc.1`] = { [LAUNCHER]: launcherPin };
}

/**
 * The release the package-set test runs --post against. Its launcher at X is attested with a
 * DESTROYED commit, so a --post that checked the launcher at X would go red on it, and its
 * launcher at X-rc.2 is attested with a live one. The platforms at X carry no attestation.
 */
const SET_VERSION = "0.8.0";
const SET_RC = "2";
STAGED_PINS[SET_VERSION] = { [LAUNCHER]: { commit: GONE_SHA, repo: REPO } };
STAGED_PINS[`${SET_VERSION}-rc.${SET_RC}`] = { [LAUNCHER]: { commit: LIVE_SHA, repo: REPO } };

/**
 * A release whose LAUNCHER is the lagging package: its platform at X is attested, and its
 * launcher at X-rc.1 has no attestation, so --post's propagation window retries the launcher.
 * The launcher at X is attested here on purpose: a retry that asked for X instead of X-rc.1
 * would find an answer and stop, which only the request log can tell apart (LCLI-625 review).
 */
const LAG_VERSION = "0.9.0";
STAGED_PINS[LAG_VERSION] = {
  [LAUNCHER]: { commit: LIVE_SHA, repo: REPO },
  [PLATFORM]: { commit: LIVE_SHA, repo: REPO },
};

/**
 * A release whose launcher packument holds ONLY an rc (LCLI-627): staged, never promoted. Its
 * launcher at X-rc.1 resolves; its platform at X pins a DESTROYED commit. So --pre goes red only
 * if it re-verifies the platforms at X for a release that has no launcher at X, and a --pre that
 * asked for the platforms at the rc string would find nothing there and pass.
 */
const RC_ONLY_VERSION = "0.10.0";
STAGED_PINS[`${RC_ONLY_VERSION}-rc.1`] = { [LAUNCHER]: { commit: LIVE_SHA, repo: REPO } };
STAGED_PINS[RC_ONLY_VERSION] = { [PLATFORM]: { commit: GONE_SHA, repo: REPO } };

/**
 * LCLI-628: a second platform package, published and unattested wherever it is asked for, so a
 * release can hold one attested platform, one lagging one, and an unpublished launcher at once.
 */
const PLATFORM2 = "@opum-ai/context-linux-x64";

/**
 * Specs the stub registry has NEVER PUBLISHED (LCLI-628). Everything else is published: the
 * version document answers 200 and every packument lists it, which is what the stub's 404
 * attestations meant before this task ("published, no attestation"). A spec here gets a 404
 * version document and is left out of its package's packument — and its attestation endpoint
 * still answers the same 404 as a published unattested version, exactly as the real registry
 * does (measured 2026-09-28: @opum-ai/context@0.11.0 and @opum-ai/context@9.9.9-rc.1 get identical
 * 404 bodies).
 *
 * 0.13.0 / 0.14.0 are the partial publish the task describes: the platforms went out, the
 * launcher X-rc.1 (published last) did not. At 0.14.0 a platform IS attested, which is what used
 * to make --post spend the propagation window on the launcher.
 */
const PARTIAL_VERSION = "0.13.0";
const PARTIAL_ATTESTED_VERSION = "0.14.0";
STAGED_PINS[PARTIAL_ATTESTED_VERSION] = { [PLATFORM]: { commit: LIVE_SHA, repo: REPO } };
const NEVER_PUBLISHED = new Set([
  `${LAUNCHER}@${PARTIAL_VERSION}-rc.1`,
  `${LAUNCHER}@${PARTIAL_ATTESTED_VERSION}-rc.1`,
]);

/**
 * Specs whose VERSION DOCUMENT 404s while the package's packument already lists them (LCLI-628
 * review F2): the two reads of a propagating registry disagreeing. Published, so the package-level
 * answer must win. The platform packument lists every STAGED_PINS key, so 0.16.0 is registered
 * there with no pins: published, unattested.
 */
const DOC_LAG_VERSION = "0.16.0";
STAGED_PINS[DOC_LAG_VERSION] = {};
const VERSION_DOC_LAGGING = new Set([`${PLATFORM}@${DOC_LAG_VERSION}`]);

/**
 * DEC-331 (a5) source-binding fixtures. Each version's launcher at X-rc.1 carries ONE deliberate
 * property, so a test can prove one refusal without another changing the answer. The expected
 * source for the release is REPO@LIVE_SHA; the control is CONTROL_SPEC, pinned to its own source.
 */
const G3_GREEN_VERSION = "2.0.0";
const G3_NO_ATTESTATION_VERSION = "2.1.0";
const G3_WRONG_PREDICATE_VERSION = "2.2.0";
const G3_WRONG_STATEMENT_TYPE_VERSION = "2.3.0";
const G3_WRONG_REPO_VERSION = "2.4.0";
const G3_WRONG_COMMIT_VERSION = "2.5.0";
const G3_DUPLICATE_VERSION = "2.6.0";
const G3_DIST_VERSION = "2.7.0";
const G3_FOREIGN_HOST_VERSION = "2.8.0";
const G3_USERINFO_VERSION = "2.9.0";
const G3_BAD_PATH_VERSION = "2.10.0";
const G3_REDIRECT_VERSION = "2.11.0";
const G3_VERSION_DOC_VERSION = "2.12.0";
const G3_WRONG_STATEMENT_PREDICATE_VERSION = "2.13.0";
const G3_REPO_VARIANT_GIT_VERSION = "2.14.0";
const G3_REPO_VARIANT_SLASH_VERSION = "2.15.0";
const G3_REPO_VARIANT_CASE_VERSION = "2.16.0";
const G3_ZERO_COMMITS_VERSION = "2.17.0";
const G3_EXTRA_COMMIT_VERSION = "2.18.0";
const G3_DIST_ARRAY_VERSION = "2.19.0";
/**
 * --pre no-weaker fixtures: shapes the new source checks call a mismatch, but whose readable
 * gitCommits must still be RESOLVED so a dangling one fails the run as it did before.
 */
const PRE_DUPLICATE_DANGLING_VERSION = "3.0.0";
const PRE_EXTRA_COMMIT_DANGLING_VERSION = "3.1.0";

STAGED_PINS[`${G3_GREEN_VERSION}-rc.1`] = { [LAUNCHER]: { commit: LIVE_SHA, repo: REPO } };
// G3_NO_ATTESTATION_VERSION has no pin: the endpoint and the version document both answer absent.
STAGED_PINS[`${G3_WRONG_PREDICATE_VERSION}-rc.1`] = {
  [LAUNCHER]: {
    commit: LIVE_SHA,
    repo: REPO,
    entryPredicateType: "https://github.com/npm/attestation/tree/main/specs/publish/v0.1",
  },
};
STAGED_PINS[`${G3_WRONG_STATEMENT_TYPE_VERSION}-rc.1`] = {
  [LAUNCHER]: { commit: LIVE_SHA, repo: REPO, statementType: "https://in-toto.io/Statement/v0.1" },
};
STAGED_PINS[`${G3_WRONG_REPO_VERSION}-rc.1`] = {
  [LAUNCHER]: { commit: LIVE_SHA, repo: WRONG_SOURCE_REPO },
};
// OTHER_LIVE_SHA resolves too, so this is refused by the BINDING, not by the dangling-commit gate.
STAGED_PINS[`${G3_WRONG_COMMIT_VERSION}-rc.1`] = {
  [LAUNCHER]: { commit: OTHER_LIVE_SHA, repo: REPO },
};
STAGED_PINS[`${G3_DUPLICATE_VERSION}-rc.1`] = {
  [LAUNCHER]: { commit: LIVE_SHA, repo: REPO, duplicateSlsa: true },
};
STAGED_PINS[`${G3_DIST_VERSION}-rc.1`] = {
  [LAUNCHER]: { commit: LIVE_SHA, repo: REPO, distShaped: true },
};
STAGED_PINS[`${G3_FOREIGN_HOST_VERSION}-rc.1`] = {
  [LAUNCHER]: { commit: LIVE_SHA, repo: REPO, distShaped: true, distUrlKind: "foreign-host" },
};
STAGED_PINS[`${G3_USERINFO_VERSION}-rc.1`] = {
  [LAUNCHER]: { commit: LIVE_SHA, repo: REPO, distShaped: true, distUrlKind: "userinfo" },
};
STAGED_PINS[`${G3_BAD_PATH_VERSION}-rc.1`] = {
  [LAUNCHER]: { commit: LIVE_SHA, repo: REPO, distShaped: true, distUrlKind: "bad-path" },
};
STAGED_PINS[`${G3_REDIRECT_VERSION}-rc.1`] = {
  [LAUNCHER]: { commit: LIVE_SHA, repo: REPO, distShaped: true, distUrlKind: "redirect" },
};
STAGED_PINS[`${G3_VERSION_DOC_VERSION}-rc.1`] = {
  [LAUNCHER]: { commit: LIVE_SHA, repo: REPO, directAbsent: true, versionDocDist: true },
};
STAGED_PINS[`${G3_WRONG_STATEMENT_PREDICATE_VERSION}-rc.1`] = {
  [LAUNCHER]: {
    commit: LIVE_SHA,
    repo: REPO,
    statementPredicateType: "https://github.com/npm/attestation/tree/main/specs/publish/v0.1",
  },
};
// Raw repoUrl variants that normalize to the expected slug (`.git`) or do not (slash, case). The
// strict STRING binding must refuse every one of them.
STAGED_PINS[`${G3_REPO_VARIANT_GIT_VERSION}-rc.1`] = {
  [LAUNCHER]: { commit: LIVE_SHA, repo: REPO, repoUrl: "https://github.com/opum-ai/opum-context.git" },
};
STAGED_PINS[`${G3_REPO_VARIANT_SLASH_VERSION}-rc.1`] = {
  [LAUNCHER]: { commit: LIVE_SHA, repo: REPO, repoUrl: "https://github.com/opum-ai/opum-context/" },
};
STAGED_PINS[`${G3_REPO_VARIANT_CASE_VERSION}-rc.1`] = {
  [LAUNCHER]: { commit: LIVE_SHA, repo: REPO, repoUrl: "https://github.com/OPUM-AI/opum-context" },
};
STAGED_PINS[`${G3_ZERO_COMMITS_VERSION}-rc.1`] = {
  [LAUNCHER]: { commit: LIVE_SHA, repo: REPO, commits: [] },
};
STAGED_PINS[`${G3_EXTRA_COMMIT_VERSION}-rc.1`] = {
  [LAUNCHER]: { commit: LIVE_SHA, repo: REPO, commits: [LIVE_SHA, OTHER_LIVE_SHA] },
};
STAGED_PINS[`${G3_DIST_ARRAY_VERSION}-rc.1`] = {
  [LAUNCHER]: { commit: LIVE_SHA, repo: REPO, distShaped: true, distArray: true },
};
// STAGED_PINS only: these are scanned by explicit packumentVersions overrides in the --pre tests,
// so they cannot disturb the default --pre windows other tests pin.
STAGED_PINS[PRE_DUPLICATE_DANGLING_VERSION] = {
  [LAUNCHER]: { commit: GONE_SHA, repo: REPO, duplicateSlsa: true },
};
STAGED_PINS[PRE_EXTRA_COMMIT_DANGLING_VERSION] = {
  [LAUNCHER]: { commit: LIVE_SHA, repo: REPO, commits: [LIVE_SHA, GONE_SHA] },
};
/**
 * Fence-review B2: four shapes base resolved (it took the first SLSA entry and ignored siblings)
 * and that must STILL resolve, plus a shape-only case that must stay a warning.
 */
const PRE_SIBLING_NULL_DANGLING_VERSION = "4.0.0";
const PRE_SIBLING_EMPTY_DANGLING_VERSION = "4.1.0";
const PRE_FOREIGN_URL_SIBLING_VERSION = "4.2.0";
const PRE_MISSING_URL_SIBLING_VERSION = "4.3.0";
const PRE_TWO_REPOS_DANGLING_VERSION = "4.4.0";
const PRE_SHAPE_ONLY_VERSION = "4.5.0";
const PRE_NON_HEX_COMMIT_VERSION = "4.6.0";
STAGED_PINS[PRE_SIBLING_NULL_DANGLING_VERSION] = {
  [LAUNCHER]: { commit: GONE_SHA, repo: REPO, siblingsBefore: ["null"] },
};
STAGED_PINS[PRE_SIBLING_EMPTY_DANGLING_VERSION] = {
  [LAUNCHER]: { commit: GONE_SHA, repo: REPO, siblingsBefore: ["empty"] },
};
STAGED_PINS[PRE_FOREIGN_URL_SIBLING_VERSION] = {
  [LAUNCHER]: { commit: GONE_SHA, repo: REPO, siblingsBefore: ["foreign-url"] },
};
STAGED_PINS[PRE_MISSING_URL_SIBLING_VERSION] = {
  [LAUNCHER]: { commit: GONE_SHA, repo: REPO, siblingsBefore: ["missing-url"] },
};
STAGED_PINS[PRE_TWO_REPOS_DANGLING_VERSION] = {
  [LAUNCHER]: { commit: GONE_SHA, repo: REPO, secondSlsaRepo: "opum-ai/other" },
};
STAGED_PINS[PRE_SHAPE_ONLY_VERSION] = {
  [LAUNCHER]: { commit: LIVE_SHA, repo: REPO, duplicateSlsa: true },
};
// N3: a non-hex gitCommit beside a readable dangling one must never become a GitHub API path.
STAGED_PINS[PRE_NON_HEX_COMMIT_VERSION] = {
  [LAUNCHER]: { commit: GONE_SHA, repo: REPO, duplicateSlsa: true, commits: ["not-hex", GONE_SHA] },
};
/**
 * B1 (fence 5 and 5b): --pre must fail a REFUSED redirect on the primary endpoint OR either
 * secondary attestation read (the dist.attestations document url, and the version-document
 * fallback), while a network or 5xx failure stays the inconclusive warning it always was, a
 * DANGLING commit still fails, and a clean attestation still passes.
 */
const PRE_ENDPOINT_REDIRECT_VERSION = "4.7.0";
const PRE_ENDPOINT_FAILURE_VERSION = "4.8.0";
const PRE_CLEAN_VERSION = "4.9.0";
const PRE_ENDPOINT_DANGLING_VERSION = "4.10.0";
const PRE_VERSION_DOC_REDIRECT_VERSION = "4.11.0";
const PRE_DOCUMENT_REDIRECT_VERSION = "4.12.0";
const PRE_DOCUMENT_FAILURE_VERSION = "4.13.0";
const PRE_VERSION_DOC_FAILURE_VERSION = "4.14.0";
STAGED_PINS[PRE_ENDPOINT_REDIRECT_VERSION] = {
  [LAUNCHER]: { commit: LIVE_SHA, repo: REPO, redirectEndpoint: true },
};
STAGED_PINS[PRE_ENDPOINT_FAILURE_VERSION] = {
  [LAUNCHER]: { commit: LIVE_SHA, repo: REPO, endpointFailure: 503 },
};
STAGED_PINS[PRE_CLEAN_VERSION] = {
  [LAUNCHER]: { commit: LIVE_SHA, repo: REPO },
};
STAGED_PINS[PRE_ENDPOINT_DANGLING_VERSION] = {
  [LAUNCHER]: { commit: GONE_SHA, repo: REPO },
};
STAGED_PINS[PRE_VERSION_DOC_REDIRECT_VERSION] = {
  [LAUNCHER]: { commit: LIVE_SHA, repo: REPO, directAbsent: true, redirectVersionDoc: true },
};
STAGED_PINS[PRE_DOCUMENT_REDIRECT_VERSION] = {
  [LAUNCHER]: { commit: LIVE_SHA, repo: REPO, distShaped: true, distUrlKind: "redirect" },
};
STAGED_PINS[PRE_DOCUMENT_FAILURE_VERSION] = {
  [LAUNCHER]: { commit: LIVE_SHA, repo: REPO, distShaped: true, documentFailure: 503 },
};
STAGED_PINS[PRE_VERSION_DOC_FAILURE_VERSION] = {
  [LAUNCHER]: { commit: LIVE_SHA, repo: REPO, directAbsent: true },
};
// N2: the parsed-url grammar, and the redirect refusal on all three attestation reads.
const G3_NOT_ABSOLUTE_URL_VERSION = "2.20.0";
const G3_PROTOCOL_URL_VERSION = "2.21.0";
const G3_ENDPOINT_REDIRECT_VERSION = "2.22.0";
const G3_VERSION_DOC_REDIRECT_VERSION = "2.23.0";
STAGED_PINS[`${G3_NOT_ABSOLUTE_URL_VERSION}-rc.1`] = {
  [LAUNCHER]: { commit: LIVE_SHA, repo: REPO, distShaped: true, distUrlKind: "not-absolute" },
};
STAGED_PINS[`${G3_PROTOCOL_URL_VERSION}-rc.1`] = {
  [LAUNCHER]: { commit: LIVE_SHA, repo: REPO, distShaped: true, distUrlKind: "protocol" },
};
STAGED_PINS[`${G3_ENDPOINT_REDIRECT_VERSION}-rc.1`] = {
  [LAUNCHER]: { commit: LIVE_SHA, repo: REPO, redirectEndpoint: true },
};
STAGED_PINS[`${G3_VERSION_DOC_REDIRECT_VERSION}-rc.1`] = {
  [LAUNCHER]: { commit: LIVE_SHA, repo: REPO, directAbsent: true, redirectVersionDoc: true },
};
/**
 * Fence 4. (a) G3 shapes whose signed SLSA is DANGLING beside a bad sibling or a second
 * repository: with expectations the mismatch branch must return MISMATCH before resolving, so
 * report()'s --acknowledge waiver never sees a DANGLING to waive. (b) a bad sibling beside a
 * LIVE SLSA that MATCHES the expectations: the sibling guard alone must refuse it.
 */
const G3_SIBLING_NULL_DANGLING_VERSION = "2.24.0";
const G3_SIBLING_MISSING_URL_DANGLING_VERSION = "2.25.0";
const G3_SIBLING_FOREIGN_URL_DANGLING_VERSION = "2.26.0";
const G3_TWO_REPOS_DANGLING_VERSION = "2.27.0";
const G3_SIBLING_LIVE_VERSION = "2.28.0";
const G3_SIBLING_NULL_LIVE_VERSION = "2.29.0";
const G3_PROBLEM_ONLY_VERSION = "2.30.0";
STAGED_PINS[`${G3_SIBLING_NULL_DANGLING_VERSION}-rc.1`] = {
  [LAUNCHER]: { commit: GONE_SHA, repo: REPO, siblingsBefore: ["null"] },
};
STAGED_PINS[`${G3_SIBLING_MISSING_URL_DANGLING_VERSION}-rc.1`] = {
  [LAUNCHER]: { commit: GONE_SHA, repo: REPO, siblingsBefore: ["missing-url"] },
};
STAGED_PINS[`${G3_SIBLING_FOREIGN_URL_DANGLING_VERSION}-rc.1`] = {
  [LAUNCHER]: { commit: GONE_SHA, repo: REPO, siblingsBefore: ["foreign-url"] },
};
STAGED_PINS[`${G3_TWO_REPOS_DANGLING_VERSION}-rc.1`] = {
  [LAUNCHER]: { commit: GONE_SHA, repo: REPO, secondSlsaRepo: "opum-ai/other" },
};
STAGED_PINS[`${G3_SIBLING_LIVE_VERSION}-rc.1`] = {
  [LAUNCHER]: { commit: LIVE_SHA, repo: REPO, siblingsBefore: ["missing-url"] },
};
STAGED_PINS[`${G3_SIBLING_NULL_LIVE_VERSION}-rc.1`] = {
  [LAUNCHER]: { commit: LIVE_SHA, repo: REPO, siblingsBefore: ["null"] },
};
STAGED_PINS[`${G3_PROBLEM_ONLY_VERSION}-rc.1`] = {
  [LAUNCHER]: { commit: LIVE_SHA, repo: REPO, omitSlsa: true, siblingsBefore: ["foreign-url"] },
};

/**
 * N2: --require-attestations now REFUSES --package, so the G3 tests must exercise the whole release
 * package set. Every platform at X mirrors the launcher's X-rc.1 pin for these versions only, so a
 * fixture keeps the single property (wrong repo, dangling commit, redirect, ...) it was built to
 * prove, and no other test's packument or outcome is disturbed.
 */
const G3_ALL_PACKAGE_VERSIONS = [
  G3_GREEN_VERSION,
  G3_NO_ATTESTATION_VERSION,
  G3_WRONG_PREDICATE_VERSION,
  G3_WRONG_STATEMENT_TYPE_VERSION,
  G3_WRONG_REPO_VERSION,
  G3_WRONG_COMMIT_VERSION,
  G3_DUPLICATE_VERSION,
  G3_DIST_VERSION,
  G3_FOREIGN_HOST_VERSION,
  G3_USERINFO_VERSION,
  G3_BAD_PATH_VERSION,
  G3_REDIRECT_VERSION,
  G3_VERSION_DOC_VERSION,
  G3_WRONG_STATEMENT_PREDICATE_VERSION,
  G3_REPO_VARIANT_GIT_VERSION,
  G3_REPO_VARIANT_SLASH_VERSION,
  G3_REPO_VARIANT_CASE_VERSION,
  G3_ZERO_COMMITS_VERSION,
  G3_EXTRA_COMMIT_VERSION,
  G3_DIST_ARRAY_VERSION,
  G3_NOT_ABSOLUTE_URL_VERSION,
  G3_PROTOCOL_URL_VERSION,
  G3_ENDPOINT_REDIRECT_VERSION,
  G3_VERSION_DOC_REDIRECT_VERSION,
  G3_SIBLING_NULL_DANGLING_VERSION,
  G3_SIBLING_MISSING_URL_DANGLING_VERSION,
  G3_SIBLING_FOREIGN_URL_DANGLING_VERSION,
  G3_TWO_REPOS_DANGLING_VERSION,
  G3_SIBLING_LIVE_VERSION,
  G3_SIBLING_NULL_LIVE_VERSION,
  G3_PROBLEM_ONLY_VERSION,
] as const;
for (const version of G3_ALL_PACKAGE_VERSIONS) {
  const launcherEntry = Object.entries(STAGED_PINS).find(
    ([key, pins]) => key.startsWith(`${version}-rc.`) && pins[LAUNCHER],
  );
  const launcherPin = launcherEntry?.[1]?.[LAUNCHER];
  if (!launcherPin) continue;
  let pins = STAGED_PINS[version];
  if (!pins) {
    pins = {};
    STAGED_PINS[version] = pins;
  }
  for (const platform of PLATFORM_NAMES) if (!pins[platform]) pins[platform] = launcherPin;
}

/** Every `name@version` the stub's version-document endpoint was asked for, in order. */
const versionDocRequests: string[] = [];
/** Set to a status to make the version-document endpoint fail (LCLI-628 outage paths). */
let versionDocFailure: number | null = null;

/** The LCLI-625 reviewer's scratch packument, the one the pre-fix --pre never got past. */
const REVIEWER_PACKUMENT = ["0.7.0", "0.7.1", "0.8.0-rc.1", "0.8.0-rc.2", "0.8.0-rc.3"];

/** Every `name@version` the stub's attestation endpoint was asked for, in order. */
const attestationRequests: string[] = [];
/** Every `repo@sha` the stub's GitHub commit endpoint was asked for, in order. */
const commitRequests: string[] = [];
/** Every request the stub answered, of any kind (N2: a startup refusal must make none). */
let requestCount = 0;
/** Every request to a redirect's Location target. A refused redirect must leave this at ZERO. */
let redirectTargetRequests = 0;

/** Versions the stub packument lists. Overridable per test (see `packumentVersions`). */
let packumentVersions: string[] = Object.keys(PINS);
/** Set to a status to make the packument endpoint fail, for the remote-outage path. */
let packumentFailure: number | "no-versions" | null = null;

let server: ReturnType<typeof Bun.serve>;
let base: string;

/** The url a dist.attestations-shaped response names, per the test's deliberate kind. */
function distAttestationUrl(pin: Pin, name: string, version: string): string {
  const canonical = `${base}/-/npm/v1/attestations/${encodeURIComponent(name)}@${version}`;
  if (pin.distUrl) return pin.distUrl;
  switch (pin.distUrlKind) {
    case "foreign-host":
      return `http://evil.example/-/npm/v1/attestations/${encodeURIComponent(name)}@${version}`;
    case "userinfo":
      return `http://user:pass@${base.replace(/^http:\/\//, "")}/-/npm/v1/attestations/${encodeURIComponent(name)}@${version}`;
    case "bad-path":
      return `${base}/npm/v1/attestations/${encodeURIComponent(name)}@${version}`;
    case "not-absolute":
      return "this is not an absolute url";
    case "protocol":
      return `ftp://${base.replace(/^https?:\/\//, "")}/-/npm/v1/attestations/${encodeURIComponent(name)}@${version}`;
    default:
      return `${canonical}?document=1`;
  }
}

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    fetch(request) {
      requestCount += 1;
      const url = new URL(request.url);
      const path = decodeURIComponent(url.pathname);

      // The Location target every redirect in this stub points at. A refused redirect must never
      // reach here; a test that follows one would, so the counter is the proof of non-following.
      if (path === "/elsewhere") {
        redirectTargetRequests += 1;
        return Response.json({ followed: true });
      }

      // --- stub GitHub API: repository readability (the 422 corroboration) ----
      const repoMatch = /^\/repos\/([^/]+\/[^/]+)$/.exec(path);
      if (repoMatch) {
        const repo = repoMatch[1] ?? "";
        if (repo === REPO) return Response.json({ full_name: repo });
        if (repo === DARK_REPO) return Response.json({ message: "Forbidden" }, { status: 403 });
        return Response.json({ message: "Not Found", status: "404" }, { status: 404 });
      }

      // --- stub GitHub API: commits -----------------------------------------
      const commitMatch = /^\/repos\/([^/]+\/[^/]+)\/commits\/([0-9a-f]+)$/.exec(path);
      if (commitMatch) {
        const repo = commitMatch[1] ?? "";
        const sha = commitMatch[2] ?? "";
        commitRequests.push(`${repo}@${sha}`);
        if (repo === MISSING_REPO) {
          // GitHub's answer when the REPOSITORY is missing or unreadable — never when a
          // commit is missing from a visible repo.
          return Response.json({ message: "Not Found", status: "404" }, { status: 404 });
        }
        if (sha === RATE_LIMITED_SHA) {
          return Response.json(
            { message: "API rate limit exceeded" },
            { status: 403, headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "4102444800" } },
          );
        }
        if (sha === LIVE_SHA || sha === OTHER_LIVE_SHA) return Response.json({ sha });
        if (sha === GONE_SHA_ODD_WORDING) {
          // ONE WORD INSERTED. If the verdict depended on this sentence, the gate would
          // silently pass here — which is the whole reason it corroborates with the repo
          // lookup instead of parsing prose.
          return Response.json({ message: `No commit object found for SHA: ${sha}` }, { status: 422 });
        }
        return Response.json({ message: `No commit found for SHA: ${sha}`, status: "422" }, { status: 422 });
      }

      // --- stub npm registry -------------------------------------------------
      const attestationMatch = /^\/-\/npm\/v1\/attestations\/(.+)@([^@]+)$/.exec(path);
      if (attestationMatch) {
        const name = attestationMatch[1] ?? "";
        const version = attestationMatch[2] ?? "";
        attestationRequests.push(`${name}@${version}`);
        const pin = STAGED_PINS[version]?.[name];
        if (!pin) return Response.json({ error: "Not found" }, { status: 404 });
        // A dist.attestations pointer is followed with `?document=1`, which serves the signed
        // document the pointer names.
        const documentRead = url.searchParams.get("document") === "1";
        if (pin.redirectEndpoint && !documentRead) {
          // The primary endpoint answers a redirect: the script must REFUSE it (it reads with
          // redirect: "manual" and classifies the 3xx), never follow it.
          return new Response(null, { status: 302, headers: { location: `${base}/elsewhere` } });
        }
        if (pin.endpointFailure && !documentRead) {
          // A 5xx, not a redirect: the script must keep reporting this as inconclusive (B1).
          return Response.json({ error: "unavailable" }, { status: pin.endpointFailure });
        }
        if (pin.directAbsent && !documentRead) return Response.json({ error: "Not found" }, { status: 404 });
        if (pin.distShaped && !documentRead) {
          const entry = {
            url: distAttestationUrl(pin, name, version),
            provenance: { predicateType: "https://slsa.dev/provenance/v1" },
          };
          // npm serves `dist.attestations` as a bare object in some shapes and as an array in
          // others; the script must read both.
          return Response.json(pin.distArray ? [entry] : entry);
        }
        if (pin.distUrlKind === "redirect" && documentRead) {
          // The url passes the parsed-url pin, then answers a redirect: the script must REFUSE it
          // (redirect: "manual") rather than follow the read onto another location.
          return new Response(null, { status: 302, headers: { location: `${base}/elsewhere` } });
        }
        if (pin.documentFailure && documentRead) {
          // A 5xx document read, not a redirect: the script must keep reporting inconclusive.
          return Response.json({ error: "unavailable" }, { status: pin.documentFailure });
        }
        return new Response(attestationBody(pin, `refs/tags/v${version}`), {
          headers: { "content-type": "application/json" },
        });
      }
      // Version document, `/<name>/<version>` (LCLI-628's existence read). Matched on the scoped
      // name shape, so it cannot swallow a GitHub `/repos/...` path.
      const versionDocMatch = /^\/(@[^/]+\/[^/]+)\/([^/]+)$/.exec(path);
      if (versionDocMatch) {
        const spec = `${versionDocMatch[1]}@${versionDocMatch[2]}`;
        versionDocRequests.push(spec);
        if (versionDocFailure !== null) return Response.json({ error: "unavailable" }, { status: versionDocFailure });
        // The real registry's body for a missing version is a bare JSON string.
        if (NEVER_PUBLISHED.has(spec) || VERSION_DOC_LAGGING.has(spec)) {
          return Response.json(`version not found: ${versionDocMatch[2]}`, { status: 404 });
        }
        const name = versionDocMatch[1] ?? "";
        const version = versionDocMatch[2] ?? "";
        const pin = STAGED_PINS[version]?.[name];
        if (pin?.redirectVersionDoc) {
          // The version document answers a redirect: the fallback read uses redirect:"manual" and
          // must refuse it rather than follow the read elsewhere.
          return new Response(null, { status: 302, headers: { location: `${base}/elsewhere` } });
        }
        if (pin?.directAbsent && pin.versionDocDist) {
          // The canonical dist.attestations field, as a bare {url, provenance} object. The
          // endpoint 404s; this is the only place the document is named.
          return Response.json({
            name,
            version,
            dist: {
              attestations: {
                url: `${base}/-/npm/v1/attestations/${encodeURIComponent(name)}@${version}?document=1`,
                provenance: { predicateType: "https://slsa.dev/provenance/v1" },
              },
            },
          });
        }
        return Response.json({ name, version });
      }
      const packumentMatch = /^\/(@[^/]+\/[^/]+)$/.exec(path);
      if (packumentMatch) {
        const name = packumentMatch[1] ?? "";
        if (typeof packumentFailure === "number") {
          return Response.json({ error: "gone" }, { status: packumentFailure });
        }
        if (packumentFailure === "no-versions") return Response.json({ name });
        // The launcher's packument is what --pre scans, so it keeps its per-test override. A
        // platform's lists every version the stub knows of, minus what was never published.
        const listed = name === LAUNCHER ? packumentVersions : Object.keys(STAGED_PINS).filter((v) => !/-rc\./.test(v));
        const versions: Record<string, unknown> = {};
        for (const version of listed) {
          if (!NEVER_PUBLISHED.has(`${name}@${version}`)) versions[version] = { version };
        }
        return Response.json({ name, versions });
      }

      return new Response(`unexpected stub request: ${path}`, { status: 500 });
    },
  });
  base = `http://127.0.0.1:${server.port}`;
});

afterAll(() => {
  server.stop(true);
});

async function runScript(
  script: string,
  args: string[],
  extraEnv: Record<string, string> = {},
): Promise<{ code: number; out: string }> {
  const proc = Bun.spawn(["node", script, ...args], {
    env: {
      ...process.env,
      LORE_PROVENANCE_REGISTRY: base,
      LORE_PROVENANCE_GITHUB_API: base,
      // Keep the real token out of the stub, and keep the job summary out of the test run.
      GITHUB_TOKEN: "",
      GH_TOKEN: "",
      GITHUB_STEP_SUMMARY: "",
      LORE_PROVENANCE_SELFTEST_THROW: "",
      ...extraEnv,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, out: out + err };
}

async function runGate(args: string[], extraEnv: Record<string, string> = {}): Promise<{ code: number; out: string }> {
  return await runScript(SCRIPT, args, extraEnv);
}

/**
 * Run a MUTATED copy of the gate. Used to prove the binding CHECK is what refuses, not something
 * else in the fixture: the mutation neutralises the check and a PREDICTED subset of cases must
 * change verdict. One mutation or an ordered list of them is applied. The copy lives in a
 * throwaway directory; the real script is never modified.
 */
async function runMutatedGate(
  replacement: [string, string] | [string, string][],
  args: string[],
  extraEnv: Record<string, string> = {},
): Promise<{ code: number; out: string }> {
  const dir = mkdtempSync(join(tmpdir(), "lore-provenance-mutant-"));
  const scriptsDir = join(dir, "scripts");
  mkdirSync(scriptsDir);
  const mutated = join(scriptsDir, "release-provenance.mjs");
  let source = readFileSync(SCRIPT, "utf8");
  const replacements = Array.isArray(replacement[0])
    ? (replacement as [string, string][])
    : [replacement as [string, string]];
  for (const [from, to] of replacements) {
    expect(source).toContain(from);
    source = source.replace(from, to);
  }
  writeFileSync(mutated, source);
  // The script reads package.json one level above itself; give the copy the real manifest.
  writeFileSync(join(dir, "package.json"), readFileSync(join(import.meta.dir, "..", "package.json")));
  try {
    return await runScript(mutated, args, extraEnv);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * The outcome column of the report line for one spec, or undefined if it was never reported.
 *
 * Anchored at the start of the line, because the report pads the outcome to a fixed width: a
 * 12-character outcome (`inconclusive`, `acknowledged`) leaves exactly one space before the
 * spec while a shorter one leaves several, and matching on the gap silently found nothing for
 * precisely those two. The outcome class admits a hyphen for `not-published` (LCLI-628), whose
 * 13 characters overrun the pad and so also leave exactly one space.
 */
function outcomeOf(out: string, spec: string): string | undefined {
  const pattern = new RegExp(`^([a-z-]+)\\s+${spec.replace(/[.*+?^${}()|[\]\\/@-]/g, "\\$&")}\\s\\s`);
  for (const line of out.split("\n")) {
    const match = pattern.exec(line);
    if (match) return match[1];
  }
  return undefined;
}

describe("release-provenance gate outcomes", () => {
  test("attestation ABSENT passes, loudly, naming the manual-publish cause (LCLI-482)", async () => {
    const { code, out } = await runGate([
      "--post",
      "--publish-result",
      "success",
      "--launcher-rc",
      "1",
      "--version",
      "0.6.1",
      "--package",
      LAUNCHER,
    ]);
    expect(code).toBe(0);
    expect(outcomeOf(out, `${LAUNCHER}@0.6.1-rc.1`)).toBe("absent");
    // Loud, not silent: the gap has to be a recorded fact on the run, every run.
    expect(out).toContain("::warning::");
    expect(out).toContain("LCLI-482");
    expect(out).not.toContain("::error::");
  });

  test("attestation PRESENT pinning a resolvable commit passes with no annotation", async () => {
    const { code, out } = await runGate([
      "--post",
      "--publish-result",
      "success",
      "--launcher-rc",
      "1",
      "--version",
      "0.7.0",
      "--package",
      LAUNCHER,
    ]);
    expect(code).toBe(0);
    expect(outcomeOf(out, `${LAUNCHER}@0.7.0-rc.1`)).toBe("ok");
    expect(out).not.toContain("::error::");
    expect(out).not.toContain("::warning::");
  });

  test("attestation PRESENT pinning a commit the API cannot resolve FAILS (the LCLI-481 defect)", async () => {
    const { code, out } = await runGate([
      "--post",
      "--publish-result",
      "success",
      "--launcher-rc",
      "1",
      "--version",
      "0.7.1",
      "--package",
      LAUNCHER,
    ]);
    expect(code).toBe(1);
    expect(outcomeOf(out, `${LAUNCHER}@0.7.1-rc.1`)).toBe("dangling");
    expect(out).toContain("::error::");
    expect(out).toContain(GONE_SHA);
  });

  test("the failure message states BOTH sanctioned ways out, so deleting the job is never the only move", async () => {
    // A gate whose only reachable remedy is deletion gets deleted. `--pre` re-checks published
    // history, so this finding never clears on its own and `publish` stays unreachable until
    // someone acts; the error text is where an operator finds out what the legitimate action is.
    const { out } = await runGate([
      "--post",
      "--publish-result",
      "success",
      "--launcher-rc",
      "1",
      "--version",
      "0.7.1",
      "--package",
      LAUNCHER,
    ]);
    expect(out).toContain("acknowledge_dangling_provenance");
    expect(out).toContain("KNOWN_DANGLING_THROUGH");
    expect(out).toContain("WILL NOT CLEAR ON ITS OWN");
  });

  test("a commit is established as missing WITHOUT trusting GitHub's wording", async () => {
    // 0.7.5's 422 says "No commit object found for SHA" — one word inserted. If the single
    // substring match were the deciding branch, this would pass silently and the gate would be
    // dead the day GitHub reworded its error. The verdict comes from 422 + the repository
    // itself resolving, so it still fails; the wording only labels the log line.
    const { code, out } = await runGate([
      "--post",
      "--publish-result",
      "success",
      "--launcher-rc",
      "1",
      "--version",
      "0.7.5",
      "--package",
      LAUNCHER,
    ]);
    expect(code).toBe(1);
    expect(outcomeOf(out, `${LAUNCHER}@0.7.5-rc.1`)).toBe("dangling");
    expect(out).toContain("UNRECOGNISED wording");
  });

  test("a 422 whose repository is ALSO unreadable is inconclusive, not dangling", async () => {
    // Without being able to read the repo, a 422 corroborates nothing: it could be a token or
    // visibility problem rather than a destroyed commit.
    const { code, out } = await runGate([
      "--post",
      "--publish-result",
      "success",
      "--launcher-rc",
      "1",
      "--version",
      "0.7.6",
      "--package",
      LAUNCHER,
    ]);
    expect(code).toBe(0);
    expect(outcomeOf(out, `${LAUNCHER}@0.7.6-rc.1`)).toBe("inconclusive");
    expect(out).toContain("is not readable");
  });

  test("a rate limit is inconclusive, never dangling, and never red", async () => {
    const { code, out } = await runGate([
      "--post",
      "--publish-result",
      "success",
      "--launcher-rc",
      "1",
      "--version",
      "0.7.2",
      "--package",
      LAUNCHER,
    ]);
    expect(code).toBe(0);
    expect(outcomeOf(out, `${LAUNCHER}@0.7.2-rc.1`)).toBe("inconclusive");
    expect(out).toContain("rate limit");
    expect(out).not.toContain("::error::");
  });

  test("a 404 on the repository is inconclusive, not a missing commit", async () => {
    const { code, out } = await runGate([
      "--post",
      "--publish-result",
      "success",
      "--launcher-rc",
      "1",
      "--version",
      "0.7.3",
      "--package",
      LAUNCHER,
    ]);
    expect(code).toBe(0);
    expect(outcomeOf(out, `${LAUNCHER}@0.7.3-rc.1`)).toBe("inconclusive");
    expect(out).toContain("NOT evidence about the commit");
  });

  test("a version at or below the baseline reports its pinned commit and does not fail", async () => {
    const { code, out } = await runGate([
      "--post",
      "--publish-result",
      "success",
      "--launcher-rc",
      "1",
      "--version",
      "0.6.0",
      "--package",
      LAUNCHER,
    ]);
    expect(code).toBe(0);
    expect(outcomeOf(out, `${LAUNCHER}@0.6.0-rc.1`)).toBe("baseline");
    expect(out).toContain(GONE_SHA);
    expect(out).not.toContain("::error::");
  });
});

describe("release-provenance acknowledgement (the escape hatch)", () => {
  test("a waiver turns a dangling finding into a loud pass, naming the reference", async () => {
    const { code, out } = await runGate([
      "--post",
      "--publish-result",
      "success",
      "--launcher-rc",
      "1",
      "--version",
      "0.7.1",
      "--package",
      LAUNCHER,
      "--acknowledge",
      "LCLI-481",
    ]);
    expect(code).toBe(0);
    expect(outcomeOf(out, `${LAUNCHER}@0.7.1-rc.1`)).toBe("acknowledged");
    expect(out).toContain("LCLI-481");
    expect(out).toContain("does not persist");
    // Waived, not hidden: the commit is still named and the annotation is still loud.
    expect(out).toContain(GONE_SHA);
    expect(out).toContain("::warning::");
  });

  test("a waiver must name a reference — it is not a bare yes", async () => {
    const { code, out } = await runGate([
      "--post",
      "--publish-result",
      "success",
      "--version",
      "0.7.1",
      "--acknowledge",
    ]);
    expect(code).toBe(2);
    expect(out).toContain("--acknowledge needs a reference");
  });

  test("without a waiver the same finding is still red", async () => {
    const { code } = await runGate([
      "--post",
      "--publish-result",
      "success",
      "--launcher-rc",
      "1",
      "--version",
      "0.7.1",
      "--package",
      LAUNCHER,
    ]);
    expect(code).toBe(1);
  });
});

/**
 * LCLI-636. `--acknowledge` carries the `acknowledge_dangling_provenance` dispatch input, and an
 * API dispatch can put anything in it. The runner reads the log line by line before it parses a
 * workflow command, so an interior line break inside a `::warning::` would end that command and
 * print the rest of the value as a forged one; a literal `%0A` would be decoded into the same
 * break. The script refuses such a value outright rather than escaping it at each print site.
 *
 * Every run here is `--post` on 0.7.1, the dangling fixture, so if the refusal were missing the
 * value would reach BOTH print sites that echo it — the "running with a waiver" line in main()
 * and the "waived for this dispatch" line in report() — and the forged line would be visible.
 */
describe("release-provenance refuses an --acknowledge value that could forge a workflow command (LCLI-636)", () => {
  const waiverArgs = (reference: string) => [
    "--post",
    "--publish-result",
    "success",
    "--launcher-rc",
    "1",
    "--version",
    "0.7.1",
    "--package",
    LAUNCHER,
    "--acknowledge",
    reference,
  ];

  /** Lines as the runner sees them: it breaks on LF and on a bare CR alike. */
  const logLines = (out: string) => out.split(/\r\n|\r|\n/);

  /** Every line that the runner would parse as a workflow command. */
  const commandLines = (out: string) => logLines(out).filter((line) => line.startsWith("::"));

  const hostile: Array<{ name: string; value: string; shownAs: string }> = [
    {
      name: "an interior LF",
      value: "LCLI-481\n::error::forged",
      shownAs: '"LCLI-481\\n::error::forged"',
    },
    {
      name: "an interior CR",
      value: "LCLI-481\r::error::forged",
      shownAs: '"LCLI-481\\r::error::forged"',
    },
    {
      // The encoded form: no raw break at all, but the runner decodes %0A in command data.
      name: "a literal %0A",
      value: "LCLI-481%0A::error::forged",
      shownAs: '"LCLI-481%250A::error::forged"',
    },
    {
      name: "a bare percent sign",
      value: "LCLI-481 at 100%",
      shownAs: '"LCLI-481 at 100%25"',
    },
    {
      name: "a DEL character",
      value: "LCLI-481\u007f",
      shownAs: '"LCLI-481\\u007f"',
    },
    {
      // The other C0 controls, which the refusal covers as a class: no legitimate task id
      // contains any of them, and each is JSON-escaped to visible text in the refusal.
      name: "an interior TAB",
      value: "LCLI-481\t::error::forged",
      shownAs: '"LCLI-481\\t::error::forged"',
    },
    {
      name: "an ESC character",
      value: "LCLI-481\x1b::error::forged",
      shownAs: '"LCLI-481\\u001b::error::forged"',
    },
    {
      name: "a vertical TAB",
      value: "LCLI-481\x0b::error::forged",
      shownAs: '"LCLI-481\\u000b::error::forged"',
    },
  ];

  for (const { name, value, shownAs } of hostile) {
    test(`${name} is refused as a usage error before anything runs, and shown escaped`, async () => {
      const { code, out } = await runGate(waiverArgs(value));
      expect(code).toBe(2);

      // No forged command: the only command line is the refusal itself.
      expect(logLines(out).some((line) => line.startsWith("::error::forged"))).toBe(false);
      const commands = commandLines(out);
      expect(commands).toHaveLength(1);
      expect(commands[0]).toStartWith("::error::Error: --acknowledge must be a single-line reference");

      // Shown escaped, so the reader can see exactly what was refused and nothing is decoded.
      expect(commands[0]).toContain(`got ${shownAs}`);

      // Refused before anything ran: no waiver was announced and no package was reported.
      expect(out).not.toContain("running with a dangling-provenance waiver");
      expect(outcomeOf(out, `${LAUNCHER}@0.7.1-rc.1`)).toBeUndefined();
    });
  }

  test("CONTROL: a trailing newline is trimmed, not refused — a shell-supplied value still waives", async () => {
    const { code, out } = await runGate(waiverArgs("LCLI-481\n"));
    expect(code).toBe(0);
    expect(outcomeOf(out, `${LAUNCHER}@0.7.1-rc.1`)).toBe("acknowledged");
  });

  test("CONTROL: ordinary punctuation, colons and commas included, is not refused", async () => {
    const reference = "LCLI-481 (accepted: operator, 2026-09-28)";
    const { code, out } = await runGate(waiverArgs(reference));
    expect(code).toBe(0);
    expect(outcomeOf(out, `${LAUNCHER}@0.7.1-rc.1`)).toBe("acknowledged");
    expect(out).toContain(`against reference "${reference}"`);
  });

  test("any usage error that quotes an argument back is escaped, not only --acknowledge's", async () => {
    // --launcher-rc echoes its rejected value inside the ::error:: line. The escaping at that
    // print site is what keeps an interior LF there from forging a command.
    const { code, out } = await runGate([
      "--post",
      "--publish-result",
      "success",
      "--launcher-rc",
      "1\n::error::forged",
    ]);
    expect(code).toBe(2);
    expect(logLines(out).some((line) => line.startsWith("::error::forged"))).toBe(false);
    const commands = commandLines(out);
    expect(commands).toHaveLength(1);
    expect(commands[0]).toContain("got '1%0A::error::forged'");
  });
});

describe("release-provenance --pre over the published history", () => {
  test("EVERY package of a scanned release is checked, not just the launcher", async () => {
    // 0.7.4 is a release whose packages were published from two commits (possible when
    // release.yml's publish_or_skip resumes from a byte-identical run): the launcher pins a live
    // commit, a platform package pins a destroyed one. A launcher-only probe would call this
    // release clean, which is exactly the false warrant the first revision of this gate shipped.
    const { code, out } = await runGate(["--pre", "--limit", "6", "--package", LAUNCHER, "--package", PLATFORM]);
    expect(outcomeOf(out, `${LAUNCHER}@0.7.4`)).toBe("ok");
    expect(outcomeOf(out, `${PLATFORM}@0.7.4`)).toBe("dangling");
    expect(code).toBe(1);
  });

  test("baseline versions are listed but never failed on; a post-baseline dangle fails", async () => {
    const { code, out } = await runGate(["--pre", "--package", LAUNCHER]);
    expect(code).toBe(1);
    expect(outcomeOf(out, `${LAUNCHER}@0.7.1`)).toBe("dangling");
    // 0.5.0/0.6.0 dangle too, but they are the accepted, unrepairable 2026-09-10 loss. They
    // stay on the record without reding every release forever.
    expect(out).toContain("baseline set");
    expect(out).toContain("0.5.0, 0.6.0");
    expect(outcomeOf(out, `${LAUNCHER}@0.6.0`)).toBeUndefined();
  });

  test("--limit bounds how much history is re-verified", async () => {
    const { out } = await runGate(["--pre", "--limit", "1", "--package", LAUNCHER]);
    expect(out).toContain("the most recent 1");
    expect(outcomeOf(out, `${LAUNCHER}@0.7.1`)).toBeUndefined();
  });

  test("checking ZERO versions is a loud warning, never a pass claim", async () => {
    // Reachable in production if the packument shape changes, the package is renamed, or the
    // baseline is raised past every published version — after which a silent "passed" would be
    // a gate reporting success for work it never did.
    const previous = packumentVersions;
    packumentVersions = ["0.5.0", "0.6.0"];
    try {
      const { code, out } = await runGate(["--pre", "--package", LAUNCHER]);
      expect(code).toBe(0);
      expect(out).toContain("verified ZERO package versions");
      expect(out).toContain("This is NOT a pass");
    } finally {
      packumentVersions = previous;
    }
  });

  test("a version string that is not semver-shaped is checked, not silently skipped", async () => {
    // The trap: coercing "abc"/""/"0.6" through parseInt yields 0.0.0, which reads as "below
    // the baseline" and drops it with no output at all — "when unsure, pass quietly" in a file
    // whose doctrine is "when unsure, pass loudly".
    const previous = packumentVersions;
    packumentVersions = ["0.6.0", "abc", "0.6"];
    try {
      const { code, out } = await runGate(["--pre", "--package", LAUNCHER]);
      expect(code).toBe(0);
      expect(out).toContain("not semver-shaped");
      expect(out).toContain("They are NOT assumed to be below the baseline");
      expect(outcomeOf(out, `${LAUNCHER}@abc`)).toBe("absent");
      expect(outcomeOf(out, `${LAUNCHER}@0.6`)).toBe("absent");
    } finally {
      packumentVersions = previous;
    }
  });
});

describe("release-provenance --pre groups launcher rcs into releases (LCLI-627)", () => {
  /**
   * Since LCLI-621 the launcher stages as X-rc.N, so its packument holds rc strings the platform
   * packages never have. These tests read the stub's request log, not only the report, so a spec
   * that was queried but not reported (or the reverse) cannot pass. Each names the acceptance
   * criterion it pins; the mutation proof on the task maps a revert of each part of the fix to
   * the tests below that must go red.
   */
  const manifest = JSON.parse(readFileSync(join(import.meta.dir, "..", "package.json"), "utf8")) as {
    name: string;
    optionalDependencies?: Record<string, string>;
  };
  const platforms = Object.keys(manifest.optionalDependencies ?? {});

  async function withPackument<T>(versions: string[], body: () => Promise<T>): Promise<T> {
    const previous = packumentVersions;
    packumentVersions = versions;
    attestationRequests.length = 0;
    try {
      return await body();
    } finally {
      packumentVersions = previous;
    }
  }

  test("AC1: no platform package is ever requested at an X-rc.N version", async () => {
    await withPackument(REVIEWER_PACKUMENT, async () => {
      await runGate(["--pre"]);
      // Positive control: the run did read the rcs, so an empty log cannot pass this.
      expect(attestationRequests).toContain(`${LAUNCHER}@0.8.0-rc.1`);
      expect(platforms.length).toBeGreaterThan(0);
      const platformAtRc = attestationRequests.filter((spec) => !spec.startsWith(`${LAUNCHER}@`) && /-rc\./.test(spec));
      expect(platformAtRc).toEqual([]);
    });
  });

  test("the reviewer packument's exact request set: platforms once per release at X, launcher once per version", async () => {
    await withPackument(REVIEWER_PACKUMENT, async () => {
      const { out } = await runGate(["--pre"]);
      const expected = [
        ...["0.7.0", "0.7.1", "0.8.0"].flatMap((x) => platforms.map((p) => `${p}@${x}`)),
        ...["0.7.0", "0.7.1", "0.8.0-rc.1", "0.8.0-rc.2", "0.8.0-rc.3"].map((v) => `${LAUNCHER}@${v}`),
      ].sort();
      expect([...attestationRequests].sort()).toEqual(expected);
      // The launcher at 0.8.0 is not in the packument, so it is never asked for. The stub attests
      // it with a destroyed commit, so asking for it would also show up as a dangling row.
      expect(attestationRequests).not.toContain(`${LAUNCHER}@0.8.0`);
      expect(outcomeOf(out, `${LAUNCHER}@0.8.0`)).toBeUndefined();
    });
  });

  test("AC2: a release whose launcher has only rcs still has its platforms re-verified at X", async () => {
    await withPackument([`${RC_ONLY_VERSION}-rc.1`], async () => {
      const { code, out } = await runGate(["--pre"]);
      for (const platform of platforms) expect(attestationRequests).toContain(`${platform}@${RC_ONLY_VERSION}`);
      // The stub's platform at X pins a destroyed commit: re-verified, it is red.
      expect(outcomeOf(out, `${PLATFORM}@${RC_ONLY_VERSION}`)).toBe("dangling");
      expect(outcomeOf(out, `${LAUNCHER}@${RC_ONLY_VERSION}-rc.1`)).toBe("ok");
      expect(attestationRequests).not.toContain(`${LAUNCHER}@${RC_ONLY_VERSION}`);
      expect(code).toBe(1);
    });
  });

  test("AC3: --limit counts releases, so three rcs of one release do not push 0.7.1 out of --limit 3", async () => {
    await withPackument(REVIEWER_PACKUMENT, async () => {
      const three = await runGate(["--pre", "--limit", "3"]);
      expect(three.out).toContain("taking the most recent 3: 0.7.0, 0.7.1, 0.8.0");
      // 0.7.1's launcher pins a destroyed commit in the stub, so reaching it is a red run.
      expect(outcomeOf(three.out, `${LAUNCHER}@0.7.1`)).toBe("dangling");
      expect(three.code).toBe(1);

      // And the window is exactly releases: --limit 2 reaches 0.7.1 and stops before 0.7.0.
      attestationRequests.length = 0;
      const two = await runGate(["--pre", "--limit", "2"]);
      expect(two.out).toContain("taking the most recent 2: 0.7.1, 0.8.0");
      expect(attestationRequests).toContain(`${LAUNCHER}@0.7.1`);
      expect(attestationRequests.some((spec) => spec.endsWith("@0.7.0"))).toBe(false);
    });
  });

  test("within a release, rcs order by numeric N then X last, and each launcher version is checked once", async () => {
    // Keys served out of order on purpose: the order must not come from the packument, and
    // compareVersions calls X-rc.N and X equal, so it cannot supply one either.
    await withPackument(["1.2.0", "1.2.0-rc.10", "1.1.0", "1.2.0-rc.2"], async () => {
      const { code, out } = await runGate(["--pre", "--limit", "1"]);
      expect(code).toBe(0);
      const launcherSpecs = [`${LAUNCHER}@1.2.0-rc.2`, `${LAUNCHER}@1.2.0-rc.10`, `${LAUNCHER}@1.2.0`];
      expect([...attestationRequests].sort()).toEqual([...launcherSpecs, ...platforms.map((p) => `${p}@1.2.0`)].sort());
      const lines = out.split("\n");
      const at = (spec: string) => lines.findIndex((line) => outcomeOf(`${line}\n`, spec) !== undefined);
      const positions = launcherSpecs.map(at);
      expect(positions.every((p) => p >= 0)).toBe(true);
      expect([...positions].sort((a, b) => a - b)).toEqual(positions);
    });
  });

  test("a prerelease X is its own release: the platforms are checked at 1.0.0-beta.1, never at 1.0.0", async () => {
    // The LCLI-627 reviewer's packument. Only a trailing -rc.N is stripped to find X, so
    // 1.0.0-beta.1-rc.1 is an rc of 1.0.0-beta.1 — and 1.0.0-beta.1 is where the platforms really
    // are. An earlier revision of the fix grouped by numeric core and asked for them at 1.0.0,
    // which does not exist (publish-release.sh accepts any version that starts with a digit).
    await withPackument(["0.11.0", "1.0.0-beta.1-rc.1", "1.0.0-beta.1"], async () => {
      const { out } = await runGate(["--pre"]);
      expect(out).toContain("taking the most recent 2: 0.11.0, 1.0.0-beta.1");
      const expected = [
        ...[LAUNCHER, ...platforms].map((p) => `${p}@0.11.0`),
        `${LAUNCHER}@1.0.0-beta.1-rc.1`,
        `${LAUNCHER}@1.0.0-beta.1`,
        ...platforms.map((p) => `${p}@1.0.0-beta.1`),
      ].sort();
      expect([...attestationRequests].sort()).toEqual(expected);
      expect(attestationRequests.some((spec) => spec.endsWith("@1.0.0"))).toBe(false);
    });
  });

  test("a prerelease X and the bare X are two releases, two --limit slots, prerelease first", async () => {
    // Served bare-first on purpose: the order is semver's (1.0.0-beta.1 before 1.0.0), not the
    // registry's key order, so --limit 1 takes 1.0.0 alone.
    await withPackument(["1.0.0", "1.0.0-beta.1"], async () => {
      const one = await runGate(["--pre", "--limit", "1", "--package", LAUNCHER, "--package", PLATFORM]);
      expect(one.out).toContain("taking the most recent 1: 1.0.0 ");
      expect([...attestationRequests].sort()).toEqual([`${LAUNCHER}@1.0.0`, `${PLATFORM}@1.0.0`].sort());

      attestationRequests.length = 0;
      const two = await runGate(["--pre", "--limit", "2", "--package", LAUNCHER, "--package", PLATFORM]);
      expect(two.out).toContain("taking the most recent 2: 1.0.0-beta.1, 1.0.0 ");
      expect(attestationRequests).toContain(`${PLATFORM}@1.0.0-beta.1`);
    });
  });

  test("an rc string outside the -rc.N grammar (N = 0, a leading zero) is its own release", async () => {
    // The grammar is --launcher-rc's: N is a positive integer with no leading zero. Anything else
    // is not a staged rc, so nothing is assumed about it — every package at the exact string.
    await withPackument(["0.12.0-rc.0", "0.12.0-rc.01"], async () => {
      await runGate(["--pre", "--package", LAUNCHER, "--package", PLATFORM]);
      expect([...attestationRequests].sort()).toEqual(
        [
          `${LAUNCHER}@0.12.0-rc.0`,
          `${PLATFORM}@0.12.0-rc.0`,
          `${LAUNCHER}@0.12.0-rc.01`,
          `${PLATFORM}@0.12.0-rc.01`,
        ].sort(),
      );
    });
  });

  test("an unparseable version is checked at EVERY package, not the launcher alone", async () => {
    // The other unparseable test passes --package LAUNCHER only, so it cannot tell "every
    // package" from "launcher only" (the reviewer's M5 turned 0 of 48 red). This one uses the
    // default package set and reads the request log.
    await withPackument(["abc"], async () => {
      const { out } = await runGate(["--pre"]);
      expect(out).toContain("not semver-shaped");
      expect([...attestationRequests].sort()).toEqual([LAUNCHER, ...platforms].map((p) => `${p}@abc`).sort());
      expect(attestationRequests).toContain(`${PLATFORM}@abc`);
    });
  });

  test("the rcs of a baseline release are baseline too, listed and never fetched", async () => {
    await withPackument(["0.6.0-rc.1", "0.6.0", "0.6.1-rc.1"], async () => {
      const { out } = await runGate(["--pre", "--package", LAUNCHER, "--package", PLATFORM]);
      expect(out).toContain("baseline set");
      expect(out).toContain("0.6.0-rc.1, 0.6.0");
      expect(attestationRequests.some((spec) => spec.includes("@0.6.0"))).toBe(false);
      // 0.6.1-rc.1 sits above the baseline under semver precedence, and so it is checked.
      expect([...attestationRequests].sort()).toEqual([`${LAUNCHER}@0.6.1-rc.1`, `${PLATFORM}@0.6.1`].sort());
    });
  });
});

describe("release-provenance failure handling", () => {
  test("a registry that will not answer is a loud pass, not a finding", async () => {
    const previous = packumentFailure;
    packumentFailure = 503;
    try {
      const { code, out } = await runGate(["--pre", "--package", LAUNCHER]);
      expect(code).toBe(0);
      expect(out).toContain("could not run");
      expect(out).toContain("nothing was verified");
      expect(out).not.toContain("::error::");
    } finally {
      packumentFailure = previous;
    }
  });

  test("a packument with no versions map is treated as a remote problem, not a crash", async () => {
    const previous = packumentFailure;
    packumentFailure = "no-versions";
    try {
      const { code, out } = await runGate(["--pre", "--package", LAUNCHER]);
      expect(code).toBe(0);
      expect(out).toContain("carried no versions map");
    } finally {
      packumentFailure = previous;
    }
  });

  test("a defect in the gate itself exits 3 and says so — it is not dressed up as an outage", async () => {
    // The distinction that matters: an unreachable registry means "could not check" (exit 0,
    // loud). A TypeError in our own code means the gate is broken, and a broken gate reporting
    // success is how this whole mechanism would quietly stop working.
    const { code, out } = await runGate(["--pre", "--package", LAUNCHER], {
      LORE_PROVENANCE_SELFTEST_THROW: "1",
    });
    expect(code).toBe(3);
    expect(out).toContain("::error::");
    expect(out).toContain("defect in scripts/release-provenance.mjs");
    expect(out).toContain("Nothing was verified");
  });
});

describe("release-provenance propagation window", () => {
  test("no package attested means no waiting — the answer is already known", async () => {
    // With LCLI-482 open this is EVERY release: nothing is attested, so polling would spend the
    // whole window to re-learn what the first pass established. Bounded at 3s of tolerance so a
    // regression to "wait anyway" fails here instead of adding 7×180s to a real release.
    const started = Date.now();
    const { code, out } = await runGate([
      "--post",
      "--publish-result",
      "success",
      "--launcher-rc",
      "1",
      "--version",
      "0.6.1",
      "--package",
      LAUNCHER,
      "--package",
      PLATFORM,
      "--wait-seconds",
      "30",
    ]);
    expect(code).toBe(0);
    expect(Date.now() - started).toBeLessThan(3000);
    expect(out).toContain("nothing propagating to wait for");
  });

  test("an attested release DOES give a lagging package its own window", async () => {
    // 0.7.1-rc.1's launcher is attested and the platform package at 0.7.1 is not, so the
    // platform package is the lagging case. One second of window is enough to prove the branch
    // is taken and that the window is per package rather than shared. The retry must ask for
    // the platform at X, its own version, not the launcher's rc.
    attestationRequests.length = 0;
    const { out } = await runGate([
      "--post",
      "--publish-result",
      "success",
      "--launcher-rc",
      "1",
      "--version",
      "0.7.1",
      "--package",
      LAUNCHER,
      "--package",
      PLATFORM,
      "--wait-seconds",
      "1",
    ]);
    expect(out).toContain("propagation window left");
    expect(out).toContain(`${PLATFORM}@0.7.1`);
    // Pass 1 plus at least one retry, each at the platform's own version.
    expect(attestationRequests.filter((spec) => spec === `${PLATFORM}@0.7.1`).length).toBeGreaterThanOrEqual(2);
    expect(attestationRequests).not.toContain(`${LAUNCHER}@0.7.1`);
  });

  test("a lagging LAUNCHER is retried at X-rc.N, never at X", async () => {
    // The platform at X is attested and the launcher at X-rc.1 is not, so the window is spent on
    // the launcher. The previous test cannot catch a retry that uses the release's X instead of
    // the package's own version, because for a platform the two are the same string.
    attestationRequests.length = 0;
    const { out } = await runGate([
      "--post",
      "--publish-result",
      "success",
      "--launcher-rc",
      "1",
      "--version",
      LAG_VERSION,
      "--package",
      LAUNCHER,
      "--package",
      PLATFORM,
      "--wait-seconds",
      "1",
    ]);
    expect(out).toContain(`${LAUNCHER}@${LAG_VERSION}-rc.1: no attestation yet`);
    expect(
      attestationRequests.filter((spec) => spec === `${LAUNCHER}@${LAG_VERSION}-rc.1`).length,
    ).toBeGreaterThanOrEqual(2);
    expect(attestationRequests).not.toContain(`${LAUNCHER}@${LAG_VERSION}`);
    expect(outcomeOf(out, `${LAUNCHER}@${LAG_VERSION}-rc.1`)).toBe("absent");
  });
});

describe("release-provenance --post checks what a Release run published (LCLI-625)", () => {
  /**
   * Since LCLI-621 a Release run publishes the six platform packages at X and the launcher at
   * X-rc.N. The launcher at X is published later, by scripts/promote-latest.mjs. An earlier
   * --post checked every package at X, so it asked for a launcher that did not exist yet and
   * never looked at the rc the run did publish. These tests pin the exact set, read from the
   * stub's request log rather than from the report, so a spec that was queried but not reported
   * (or reported but not queried) cannot pass.
   */
  const manifest = JSON.parse(readFileSync(join(import.meta.dir, "..", "package.json"), "utf8")) as {
    name: string;
    optionalDependencies?: Record<string, string>;
  };
  const platforms = Object.keys(manifest.optionalDependencies ?? {});

  test("the default set is the six platforms at X and the launcher at X-rc.N, and nothing else", async () => {
    // Guard the premise: the set is only "six platforms" while package.json pins six.
    expect(manifest.name).toBe(LAUNCHER);
    expect(platforms).toHaveLength(6);
    expect(platforms).toContain(PLATFORM);

    const expected = [...platforms.map((p) => `${p}@${SET_VERSION}`), `${LAUNCHER}@${SET_VERSION}-rc.${SET_RC}`].sort();

    attestationRequests.length = 0;
    const { code, out } = await runGate([
      "--post",
      "--publish-result",
      "success",
      "--version",
      SET_VERSION,
      "--launcher-rc",
      SET_RC,
    ]);

    expect([...new Set(attestationRequests)].sort()).toEqual(expected);
    expect(attestationRequests).toHaveLength(expected.length);
    // The launcher at X is absent from the set: never queried, never reported.
    expect(attestationRequests).not.toContain(`${LAUNCHER}@${SET_VERSION}`);
    expect(outcomeOf(out, `${LAUNCHER}@${SET_VERSION}`)).toBeUndefined();

    // The stub attests the launcher at X with a DESTROYED commit; a --post that asked for it
    // would exit 1. The rc resolves and the platforms are unattested, so this passes.
    expect(code).toBe(0);
    expect(outcomeOf(out, `${LAUNCHER}@${SET_VERSION}-rc.${SET_RC}`)).toBe("ok");
    for (const platform of platforms) expect(outcomeOf(out, `${platform}@${SET_VERSION}`)).toBe("absent");
  });

  test("the run says, in the log and the job summary, that the launcher at X was not checked and why", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lore-provenance-summary-"));
    const summaryPath = join(dir, "summary.md");
    writeFileSync(summaryPath, "");
    try {
      const { out } = await runGate(
        ["--post", "--publish-result", "success", "--version", SET_VERSION, "--launcher-rc", SET_RC],
        {
          GITHUB_STEP_SUMMARY: summaryPath,
        },
      );
      const summary = readFileSync(summaryPath, "utf8");
      for (const text of [out, summary]) {
        expect(text).toContain(`${LAUNCHER}@${SET_VERSION} is NOT checked here`);
        expect(text).toContain("provenance-missing, byte-bound to the qualified rc");
        expect(text).toContain("is not a substitute for provenance");
        expect(text).toContain("OPAG-127");
      }
      // The summary table names the rc launcher, not the launcher at X.
      expect(summary).toContain(`\`${LAUNCHER}@${SET_VERSION}-rc.${SET_RC}\``);
      expect(summary).not.toContain(`\`${LAUNCHER}@${SET_VERSION}\``);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a --package override cannot route the launcher back to X", async () => {
    attestationRequests.length = 0;
    const { code } = await runGate([
      "--post",
      "--publish-result",
      "success",
      "--version",
      SET_VERSION,
      "--launcher-rc",
      SET_RC,
      "--package",
      LAUNCHER,
    ]);
    expect(code).toBe(0);
    expect(attestationRequests).toEqual([`${LAUNCHER}@${SET_VERSION}-rc.${SET_RC}`]);
  });

  test("--post without --launcher-rc fails closed rather than guessing N", async () => {
    attestationRequests.length = 0;
    const { code, out } = await runGate(["--post", "--publish-result", "success", "--version", SET_VERSION]);
    expect(code).toBe(2);
    expect(out).toContain("--post needs --launcher-rc N");
    expect(attestationRequests).toHaveLength(0);
  });

  for (const bad of ["0", "01", "-1", "1.5", "abc", "1 ", "rc.1", ""]) {
    test(`a malformed --launcher-rc ${JSON.stringify(bad)} fails closed`, async () => {
      attestationRequests.length = 0;
      const { code, out } = await runGate([
        "--post",
        "--publish-result",
        "success",
        "--version",
        SET_VERSION,
        "--launcher-rc",
        bad,
      ]);
      expect(code).toBe(2);
      expect(out).toContain("--launcher-rc must be a positive integer with no leading zero");
      expect(attestationRequests).toHaveLength(0);
    });
  }

  test("--launcher-rc is refused on --pre, whose behaviour it does not change", async () => {
    const { code, out } = await runGate(["--pre", "--launcher-rc", "1", "--package", LAUNCHER]);
    expect(code).toBe(2);
    expect(out).toContain("--launcher-rc applies only to --post");
  });

  test("--post without --publish-result fails closed rather than choosing a lead cause", async () => {
    // LCLI-635. The two candidate causes of a not-published finding prescribe opposite actions
    // (re-read the registry / re-run the publish job), so a default here would pick one for a
    // caller that never observed which is possible -- the same reason --launcher-rc is required.
    attestationRequests.length = 0;
    const { code, out } = await runGate(["--post", "--launcher-rc", "1", "--version", SET_VERSION]);
    expect(code).toBe(2);
    expect(out).toContain("--post needs --publish-result success|failure|cancelled|skipped");
    expect(attestationRequests).toHaveLength(0);
  });

  for (const bad of ["", "Success", "ok", "true", "succeeded", "x\n::error::forged"]) {
    test(`--publish-result ${JSON.stringify(bad)} is refused, shown escaped`, async () => {
      // An unknown value means release.yml and this script disagree about the vocabulary, which
      // is precisely the question the flag exists to answer, so it is refused rather than read
      // as "not success". These run offline: the refusal precedes every request.
      attestationRequests.length = 0;
      const { code, out } = await runGate(["--post", "--launcher-rc", "1", "--publish-result", bad]);
      expect(code).toBe(2);
      expect(out).toContain("--publish-result must be one of success, failure, cancelled, skipped");
      expect(out).toContain(JSON.stringify(bad));
      // The forged text stays INSIDE the refusal line, JSON-escaped, so no line the runner reads
      // begins as the workflow command the value tried to become (LCLI-636's rule, same shape).
      expect(out.split(/\r\n|\r|\n/).some((line) => line.startsWith("::error::forged"))).toBe(false);
      expect(attestationRequests).toHaveLength(0);
    });
  }

  test("--publish-result is refused on --pre, which has no not-published branch", async () => {
    const { code, out } = await runGate(["--pre", "--publish-result", "success", "--package", LAUNCHER]);
    expect(code).toBe(2);
    expect(out).toContain("--publish-result applies only to --post");
  });
});

describe("release-provenance --post tells a version that was never published from one with no attestation (LCLI-628)", () => {
  /**
   * The mutation proof on the task removes the existence read (versionOnRegistry) from --post
   * pass 1. Each test says which of its assertions that removal must turn red, so the
   * prediction is a reading of this file rather than of the run. Since the review (F1) the
   * attestation is read first and the existence read runs only when it 404s.
   */
  const lineWith = (out: string, needle: string) => out.split("\n").find((line) => line.includes(needle)) ?? "";

  /**
   * Where one of the two CAUSES first appears in a warning, by concept rather than by one spelling
   * (LCLI-635). Case-insensitive on purpose: the uppercase marker is a style, and a wording that
   * opened with "a partial publish is one way to reach this" would otherwise read as leading with
   * the lag. -1 when the cause is not named at all, which the callers assert against.
   */
  const causeIndex = (warning: string, cause: "lag" | "partial") =>
    warning.search(cause === "lag" ? /read api lagging/i : /partial publish/i);

  function reset() {
    attestationRequests.length = 0;
    versionDocRequests.length = 0;
  }

  test("AC1: a launcher X-rc.N that was never published is not-published, never absent", async () => {
    reset();
    const dir = mkdtempSync(join(tmpdir(), "lore-provenance-notpub-"));
    const summaryPath = join(dir, "summary.md");
    writeFileSync(summaryPath, "");
    try {
      const { code, out } = await runGate(
        [
          "--post",
          // needs.publish.result here is the FAILED publish, which is the case a partial
          // publish explains (LCLI-635). The succeeded case is its own test below.
          "--publish-result",
          "failure",
          "--launcher-rc",
          "1",
          "--version",
          PARTIAL_VERSION,
          "--package",
          LAUNCHER,
          "--package",
          PLATFORM,
        ],
        { GITHUB_STEP_SUMMARY: summaryPath },
      );
      expect(code).toBe(0);
      // Mutant: red here — the launcher reads `absent`.
      expect(outcomeOf(out, `${LAUNCHER}@${PARTIAL_VERSION}-rc.1`)).toBe("not-published");
      // Control in the same run: a published platform with no attestation is still `absent`.
      expect(outcomeOf(out, `${PLATFORM}@${PARTIAL_VERSION}`)).toBe("absent");
      // The existence read happened for both, at each package's own version.
      expect(versionDocRequests).toContain(`${LAUNCHER}@${PARTIAL_VERSION}-rc.1`);
      expect(versionDocRequests).toContain(`${PLATFORM}@${PARTIAL_VERSION}`);
      // The attestation is read FIRST, for every package (LCLI-628 review F1): not-published is
      // concluded only from an attestation 404 plus a corroborated existence miss, never from the
      // existence read alone — a stale packument must not be able to hide a readable attestation.
      expect(attestationRequests).toContain(`${LAUNCHER}@${PARTIAL_VERSION}-rc.1`);
      expect(attestationRequests).toContain(`${PLATFORM}@${PARTIAL_VERSION}`);

      // AC3's wording half: the not-published warning names a partial publish and not LCLI-482,
      // and the LCLI-482 warning names only the package that really is published unattested.
      const notPublishedWarning = lineWith(out, "NOT ON THE REGISTRY");
      expect(notPublishedWarning).toStartWith("::warning::");
      expect(notPublishedWarning).toContain(`${LAUNCHER}@${PARTIAL_VERSION}-rc.1`);
      expect(notPublishedWarning).toContain("PARTIAL PUBLISH");
      expect(notPublishedWarning).not.toContain("publish-release.sh");
      expect(notPublishedWarning).toContain("LCLI-482 does not explain it");
      const absentWarning = lineWith(out, "have NO provenance attestation");
      expect(absentWarning).toContain(`${PLATFORM}@${PARTIAL_VERSION}`);
      expect(absentWarning).not.toContain(`${LAUNCHER}@${PARTIAL_VERSION}-rc.1`);

      const summary = readFileSync(summaryPath, "utf8");
      expect(summary).toContain(`| \`not-published\` | \`${LAUNCHER}@${PARTIAL_VERSION}-rc.1\` |`);
      expect(summary).toContain("**NOT ON THE REGISTRY**");
      expect(summary).toContain("a partial publish");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  /**
   * LCLI-635 (LCLI-628's reviewer, F4). A not-published result has two explanations — a publish
   * that stopped partway, and the registry read API lagging a publish that DID succeed (LCLI-460)
   * — and which of them is even possible is decided by an event this script cannot observe:
   * whether the publish job succeeded. The warning led with the partial publish in both cases, so
   * on a green publish it named a cause that could not be true and prescribed "Re-run failed
   * jobs" for bytes that were already on the registry. release.yml now passes needs.publish.result
   * as --publish-result; these two tests pin the resulting order in BOTH wordings.
   *
   * Both assert the INDEX of one cause against the other, not merely presence: a warning naming
   * both causes in the wrong order is exactly the defect. The causes are matched CASE-INSENSITIVELY
   * on their concepts (`/read api lagging/i`, `/partial publish/i`), because a wording that opened
   * with a partial-publish narrative in lowercase would satisfy an uppercase-literal comparison
   * while leading with exactly the wrong cause (LCLI-635's reviewer, F2's mutant).
   *
   * The two runs are NOT otherwise identical: the succeeded one sets GITHUB_STEP_SUMMARY and the
   * not-succeeded ones are looped over three results, because an earlier version exercised only
   * `success` and `failure` and a classifier written as `!== "failure"` — which prints the success
   * wording for `cancelled` and `skipped` — passed the entire suite (F1). Only `success` may take
   * the lag branch, so all three other values are run.
   *
   * Mutant: restoring the old single wording puts the partial publish first in both runs,
   * reddening the succeeded one and leaving the others green.
   */
  test("a not-published finding leads with read-API lag when the publish job SUCCEEDED", async () => {
    reset();
    const dir = mkdtempSync(join(tmpdir(), "lore-provenance-lag-lead-"));
    const summaryPath = join(dir, "summary.md");
    writeFileSync(summaryPath, "");
    try {
      const { code, out } = await runGate(
        [
          "--post",
          "--publish-result",
          "success",
          "--launcher-rc",
          "1",
          "--version",
          PARTIAL_VERSION,
          "--package",
          LAUNCHER,
        ],
        { GITHUB_STEP_SUMMARY: summaryPath },
      );
      expect(code).toBe(0);
      expect(outcomeOf(out, `${LAUNCHER}@${PARTIAL_VERSION}-rc.1`)).toBe("not-published");

      const warning = lineWith(out, "NOT ON THE REGISTRY");
      expect(warning).toStartWith("::warning::");
      const lag = causeIndex(warning, "lag");
      const partial = causeIndex(warning, "partial");
      expect(lag).toBeGreaterThan(-1);
      expect(partial).toBeGreaterThan(-1);
      expect(lag).toBeLessThan(partial);
      // The value the wording was chosen from is named, so a reader can check the choice rather
      // than trust it, and the remedy that cannot help here is not prescribed.
      expect(warning).toContain("needs.publish.result: success");
      expect(warning).not.toContain("Re-run failed jobs");
      expect(out).toContain("needs.publish.result was 'success'");

      // The job summary carries the same discriminator; a summary contradicting the log line an
      // operator read first is its own defect.
      const summary = readFileSync(summaryPath, "utf8");
      expect(summary).toContain("**NOT ON THE REGISTRY**");
      expect(summary).toContain("the publish job succeeded, so this is the registry read API lagging (LCLI-460)");
      expect(summary).not.toContain("most likely a partial publish");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // Every value that is NOT `success`. All three, not just `failure`: the discriminator is
  // "succeeded", and a classifier written as `!= "failure"` would print the success wording --
  // including the sentence naming `success` -- into a run whose own log line one line above says
  // the result was `cancelled` (LCLI-635's reviewer, F1).
  for (const result of ["failure", "cancelled", "skipped"]) {
    test(`a not-published finding leads with the PARTIAL PUBLISH when the publish job reports ${result}`, async () => {
      reset();
      const dir = mkdtempSync(join(tmpdir(), "lore-provenance-partial-lead-"));
      const summaryPath = join(dir, "summary.md");
      writeFileSync(summaryPath, "");
      try {
        const { code, out } = await runGate(
          [
            "--post",
            "--publish-result",
            result,
            "--launcher-rc",
            "1",
            "--version",
            PARTIAL_VERSION,
            "--package",
            LAUNCHER,
          ],
          { GITHUB_STEP_SUMMARY: summaryPath },
        );
        expect(code).toBe(0);
        expect(outcomeOf(out, `${LAUNCHER}@${PARTIAL_VERSION}-rc.1`)).toBe("not-published");

        const warning = lineWith(out, "NOT ON THE REGISTRY");
        const lag = causeIndex(warning, "lag");
        const partial = causeIndex(warning, "partial");
        expect(lag).toBeGreaterThan(-1);
        expect(partial).toBeGreaterThan(-1);
        expect(partial).toBeLessThan(lag);
        // The result is named, so a reader can tell a failed publish from a cancelled one — and
        // never reads `success` in a run that reported otherwise — and the sanctioned resume is
        // prescribed, because on this branch it is the move that can help.
        expect(warning).toContain(`needs.publish.result: ${result}`);
        expect(warning).not.toContain("needs.publish.result: success");
        expect(warning).toContain("Re-run failed jobs");
        expect(out).toContain(`needs.publish.result was '${result}'`);

        const summary = readFileSync(summaryPath, "utf8");
        expect(summary).toContain(`the publish job did not succeed (needs.publish.result: ${result})`);
        expect(summary).not.toContain("the publish job succeeded");
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  }

  test("AC2: an unpublished launcher gets NO propagation wait although a platform is attested (bounded time)", async () => {
    // A 30s window: a regression to waiting on the launcher costs 30s, so a 3s bound cannot be
    // met by accident. Mutant: red on the elapsed bound, which is asserted FIRST and under an
    // explicit 45s test timeout, so the failure is the bound itself and never bun's default 5s
    // TimeoutError (LCLI-628 review F3).
    reset();
    const started = Date.now();
    const { code, out } = await runGate([
      "--post",
      "--publish-result",
      "success",
      "--launcher-rc",
      "1",
      "--version",
      PARTIAL_ATTESTED_VERSION,
      "--package",
      LAUNCHER,
      "--package",
      PLATFORM,
      "--wait-seconds",
      "30",
    ]);
    const elapsed = Date.now() - started;
    expect(elapsed).toBeLessThan(3000);
    expect(code).toBe(0);
    // Premise: another package of this release IS attested, so the window is armed. Without this
    // the fast finish could come from "nothing attested, skip the window" instead.
    expect(outcomeOf(out, `${PLATFORM}@${PARTIAL_ATTESTED_VERSION}`)).toBe("ok");
    expect(out).not.toContain("nothing propagating to wait for");
    expect(outcomeOf(out, `${LAUNCHER}@${PARTIAL_ATTESTED_VERSION}-rc.1`)).toBe("not-published");
    expect(out).not.toContain(`${LAUNCHER}@${PARTIAL_ATTESTED_VERSION}-rc.1: no attestation yet`);
  }, 45_000);

  test("positive control: in the same release, a PUBLISHED unattested package still gets its window", async () => {
    // Proves the fast finish above is the launcher being skipped, not the window being broken:
    // PLATFORM2 is published without an attestation, so it waits its 2s and the launcher waits
    // none. Waiting on both would take ~4s. Mutant: the launcher's window line appears.
    reset();
    const started = Date.now();
    const { out } = await runGate([
      "--post",
      "--publish-result",
      "success",
      "--launcher-rc",
      "1",
      "--version",
      PARTIAL_ATTESTED_VERSION,
      "--package",
      LAUNCHER,
      "--package",
      PLATFORM,
      "--package",
      PLATFORM2,
      "--wait-seconds",
      "2",
    ]);
    const elapsed = Date.now() - started;
    expect(out).toContain(`${PLATFORM2}@${PARTIAL_ATTESTED_VERSION}: no attestation yet`);
    expect(
      attestationRequests.filter((s) => s === `${PLATFORM2}@${PARTIAL_ATTESTED_VERSION}`).length,
    ).toBeGreaterThanOrEqual(2);
    expect(out).not.toContain(`${LAUNCHER}@${PARTIAL_ATTESTED_VERSION}-rc.1: no attestation yet`);
    expect(outcomeOf(out, `${LAUNCHER}@${PARTIAL_ATTESTED_VERSION}-rc.1`)).toBe("not-published");
    expect(elapsed).toBeGreaterThanOrEqual(1500);
    expect(elapsed).toBeLessThan(3500);
  }, 20_000);

  test("F1 probe: a readable attestation is resolved even when the registry's reads say not-published", async () => {
    // The LCLI-628 reviewer's probe, kept as a regression test. Right after a partial publish the
    // version document and packument can lag (LCLI-460) while the attestation is already readable.
    // An existence-first check then called a DANGLING pin `not-published` and exited 0 without ever
    // reading the attestation. The pre-fix code said `dangling`, exit 1, and so must this.
    reset();
    const spec = `${LAUNCHER}@0.7.1-rc.1`;
    NEVER_PUBLISHED.add(spec);
    try {
      const { code, out } = await runGate([
        "--post",
        "--publish-result",
        "success",
        "--launcher-rc",
        "1",
        "--version",
        "0.7.1",
        "--package",
        LAUNCHER,
      ]);
      expect(attestationRequests).toContain(spec);
      expect(outcomeOf(out, spec)).toBe("dangling");
      expect(code).toBe(1);
      expect(out).not.toContain("NOT ON THE REGISTRY");
    } finally {
      NEVER_PUBLISHED.delete(spec);
    }
  });

  test("F2: a version document 404 is overruled by a packument that lists the version", async () => {
    // The two reads of a propagating registry disagree: /name/version says 404, the package-level
    // packument already lists it. Published, with no attestation: `absent`, never not-published.
    // Mutant M5 (ignore the packument's listing): red here, and nowhere else.
    reset();
    const spec = `${PLATFORM}@${DOC_LAG_VERSION}`;
    const { code, out } = await runGate([
      "--post",
      "--publish-result",
      "success",
      "--launcher-rc",
      "1",
      "--version",
      DOC_LAG_VERSION,
      "--package",
      PLATFORM,
    ]);
    // Premise: the version document really was asked and really said 404 (the stub's lagging set).
    expect(versionDocRequests).toContain(spec);
    expect(outcomeOf(out, spec)).toBe("absent");
    expect(out).not.toContain("NOT ON THE REGISTRY");
    expect(code).toBe(0);
  });

  test("AC3: a registry outage while checking existence is inconclusive, never not-published", async () => {
    // Version document 503. The launcher really was never published, but this run cannot know
    // that — and an unknown existence plus the attestation 404 is not `absent` either, because
    // `absent` asserts it is published. Mutant: red — with no existence read it reports `absent`,
    // and it never asks for the version document at all.
    reset();
    versionDocFailure = 503;
    try {
      const { code, out } = await runGate([
        "--post",
        "--publish-result",
        "success",
        "--launcher-rc",
        "1",
        "--version",
        PARTIAL_VERSION,
        "--package",
        LAUNCHER,
      ]);
      expect(code).toBe(0);
      expect(versionDocRequests).toContain(`${LAUNCHER}@${PARTIAL_VERSION}-rc.1`);
      expect(outcomeOf(out, `${LAUNCHER}@${PARTIAL_VERSION}-rc.1`)).toBe("inconclusive");
      expect(out).not.toContain("NOT ON THE REGISTRY");
      expect(lineWith(out, "could NOT be determined")).toContain("dist.attestations could not be read");
      expect(lineWith(out, "could NOT be determined")).toContain("HTTP 503");
    } finally {
      versionDocFailure = null;
    }
  });

  test("AC3: a versioned 404 is not believed until the package-level read answers", async () => {
    // Version document 404, packument 503: the 404 alone is exactly what an unreachable or
    // misrouted registry can also produce (the npm E404 lesson), so this is inconclusive.
    reset();
    const previous = packumentFailure;
    packumentFailure = 503;
    try {
      const { code, out } = await runGate([
        "--post",
        "--publish-result",
        "success",
        "--launcher-rc",
        "1",
        "--version",
        PARTIAL_VERSION,
        "--package",
        LAUNCHER,
      ]);
      expect(code).toBe(0);
      expect(outcomeOf(out, `${LAUNCHER}@${PARTIAL_VERSION}-rc.1`)).toBe("inconclusive");
      expect(out).toContain("a 404 alone is not proof of absence");
      expect(out).not.toContain("NOT ON THE REGISTRY");
    } finally {
      packumentFailure = previous;
    }
  });

  test("a 404 for the WHOLE package is inconclusive too, not not-published", async () => {
    reset();
    const previous = packumentFailure;
    packumentFailure = 404;
    try {
      const { out } = await runGate([
        "--post",
        "--publish-result",
        "success",
        "--launcher-rc",
        "1",
        "--version",
        PARTIAL_VERSION,
        "--package",
        LAUNCHER,
      ]);
      expect(outcomeOf(out, `${LAUNCHER}@${PARTIAL_VERSION}-rc.1`)).toBe("inconclusive");
      expect(out).not.toContain("NOT ON THE REGISTRY");
    } finally {
      packumentFailure = previous;
    }
  });

  test("an existence outage does not skip the dangling check: a readable attestation is still resolved", async () => {
    // 0.7.1-rc.1 pins a destroyed commit. With the version document down, existence is unknown,
    // but the attestation answers — which itself proves the version exists — so the gate must
    // still go red. Skipping it because a different endpoint was down would silence the one
    // finding this script exists to raise. Mutant: green on this one (it never read existence).
    reset();
    versionDocFailure = 503;
    try {
      const { code, out } = await runGate([
        "--post",
        "--publish-result",
        "success",
        "--launcher-rc",
        "1",
        "--version",
        "0.7.1",
        "--package",
        LAUNCHER,
      ]);
      expect(outcomeOf(out, `${LAUNCHER}@0.7.1-rc.1`)).toBe("dangling");
      expect(code).toBe(1);
    } finally {
      versionDocFailure = null;
    }
  });
});

describe("release-provenance argument handling", () => {
  test("a mode is required", async () => {
    const { code, out } = await runGate([]);
    expect(code).toBe(2);
    expect(out).toContain("one of --pre or --post is required");
  });

  test("an unknown argument is a usage error, not a silent pass", async () => {
    const { code, out } = await runGate(["--post", "--publish-result", "success", "--nope"]);
    expect(code).toBe(2);
    expect(out).toContain("unknown argument: --nope");
  });
});

describe("release-provenance baseline literal", () => {
  test("KNOWN_DANGLING_THROUGH is pinned, so raising it cannot pass review unnoticed", () => {
    // Raising this retires the gate's memory of everything below the new value — permanently,
    // silently, and with no other signal anywhere. Pinning the literal means the most dangerous
    // edit in that file also has to edit this line, in the same diff, with a reason.
    //
    // If you are here because this test failed: raising the baseline is legitimate ONLY when a
    // rewrite has ALREADY destroyed the commits of the versions being folded under it and that
    // loss is recorded on a task. Cite the task in the commit message, then update this literal.
    const source = readFileSync(SCRIPT, "utf8");
    expect(source).toContain('const KNOWN_DANGLING_THROUGH = "0.6.0";');
  });

  test("the script never consults local git for a commit's existence", () => {
    // The destroyed SHAs still resolve in a pre-rewrite clone's loose objects (verified in this
    // repository: `git cat-file -t 59ba30e4...` prints `commit`), so any local check passes on
    // exactly the artifacts this gate exists to catch. There must be no git invocation at all.
    const source = readFileSync(SCRIPT, "utf8").replace(/gitCommit|git\+https|git cat-file|git history/g, "");
    expect(source).not.toMatch(/child_process|execSync|spawnSync|\bgit rev-parse\b/);
  });
});

describe("release-provenance live GitHub canary", () => {
  test("a destroyed SHA still answers 422, not 404 or 200", async () => {
    // The gate's central inference is "422 on the commit + 200 on the repo means the commit is
    // gone". That is an observed property of a live API, not a contract, and the stub above
    // cannot notice if GitHub changes it. This canary can.
    //
    // OFFLINE-TOLERANT ON PURPOSE: a unit suite that goes red on an aeroplane or behind a rate
    // limit gets `.skip`ped and then never runs again. Anything other than a clear answer is
    // reported and passed over.
    let response: Response;
    try {
      response = await fetch(`https://api.github.com/repos/${REPO}/commits/${GONE_SHA}`, {
        headers: { accept: "application/vnd.github+json", "user-agent": "lore-cli-release-provenance-canary" },
        signal: AbortSignal.timeout(10000),
      });
    } catch (error) {
      console.warn(`canary skipped — GitHub unreachable: ${String(error)}`);
      return;
    }
    if (response.status === 403 || response.status === 429) {
      console.warn("canary skipped — rate limited by GitHub");
      return;
    }
    expect(response.status).toBe(422);
    const body = await response.text();
    if (!/No commit found for SHA/i.test(body)) {
      // Not a failure: the gate deliberately does not depend on this wording. Worth saying out
      // loud, because the log line the script prints would change.
      console.warn(`canary: GitHub's 422 wording has changed — ${body.slice(0, 160)}`);
    }
  });
});

// ── DEC-331 (G3): --require-attestations, with a positive control in the same run ─────────────
//
// Under trusted publishing "published, no attestation" was a WARNING (LCLI-482 explained it, and a
// gate that reds on the expected case gets switched off). Every DEC-331 release is staged with
// `--provenance`, so the same finding is now a FAILURE -- but only if the reader can be shown to
// work in this very run, which is what the control is for. DEC-331 (a5) adds SOURCE BINDING: with
// --expect-repo and --expect-commit, every package must name the releasing repository and the
// proven commit, by plain string comparison. The control is judged against its OWN recorded pin,
// and a mismatched-commit negative control runs in the same invocation; its pinned commit is never
// resolved.
describe("release-provenance --require-attestations and --control (DEC-331 G3)", () => {
  /** The release source every G3 case is expected to bind: this repository at the live commit. */
  const G3_ARGS = (version: string, extra: string[] = []): string[] => [
    "--post",
    "--publish-result",
    "success",
    "--version",
    version,
    "--launcher-rc",
    "1",
    // N2: --package is refused with --require-attestations, so this harness never narrows the set;
    // every fixture mirrors its pin to the platforms (see G3_ALL_PACKAGE_VERSIONS above).
    "--require-attestations",
    "--control",
    CONTROL_SPEC,
    "--expect-repo",
    REPO,
    "--expect-commit",
    LIVE_SHA,
    ...extra,
  ];
  const green = () => G3_ARGS(G3_GREEN_VERSION);
  /**
   * N2: --package may no longer narrow a G3 run, so a fixture that pinned only the launcher and
   * one platform temporarily attests every other platform at the same live source, then restores
   * exactly what it replaced.
   */
  const withEveryPlatformAttested = async (version: string, run: () => Promise<void>) => {
    let pins = STAGED_PINS[version];
    if (!pins) {
      pins = {};
      STAGED_PINS[version] = pins;
    }
    const saved = new Map<string, Pin | undefined>();
    for (const platform of PLATFORM_NAMES) {
      saved.set(platform, pins[platform]);
      if (!pins[platform]) pins[platform] = { commit: LIVE_SHA, repo: REPO };
    }
    try {
      await run();
    } finally {
      for (const platform of PLATFORM_NAMES) {
        const previous = saved.get(platform);
        if (previous === undefined) delete pins[platform];
        else pins[platform] = previous;
      }
    }
  };

  test("the pair is refused apart: --require-attestations needs --control, before any request", async () => {
    attestationRequests.length = 0;
    const { code, out } = await runGate([
      "--post",
      "--publish-result",
      "success",
      "--launcher-rc",
      "1",
      "--require-attestations",
    ]);
    expect(code).toBe(2);
    expect(out).toContain("--require-attestations needs --control NAME@VERSION");
    expect(out).toContain("cannot tell an unattested release from a broken reader");
    expect(attestationRequests).toHaveLength(0);
  });

  test("both flags are refused on --pre, which has no release to attest", async () => {
    for (const args of [
      ["--pre", "--require-attestations", "--control", CONTROL_SPEC],
      ["--pre", "--control", CONTROL_SPEC],
    ]) {
      attestationRequests.length = 0;
      const { code, out } = await runGate(args);
      expect(code).toBe(2);
      expect(out).toContain("applies only to --post");
      expect(attestationRequests).toHaveLength(0);
    }
  });

  for (const bad of ["", "@opum-ai/lore", "no-version@", "a b@1.0.0", "@opum-ai/lore@1.0.0\n::error::forged"]) {
    test(`a malformed --control ${JSON.stringify(bad)} is refused before any request, shown escaped`, async () => {
      attestationRequests.length = 0;
      const { code, out } = await runGate([
        "--post",
        "--publish-result",
        "success",
        "--launcher-rc",
        "1",
        "--control",
        bad,
      ]);
      expect(code).toBe(2);
      expect(out).toContain("--control needs a NAME@VERSION of a published package");
      expect(out).toContain(JSON.stringify(bad));
      expect(out.split(/\r\n|\r|\n/).some((line) => line.startsWith("::error::forged"))).toBe(false);
      expect(attestationRequests).toHaveLength(0);
    });
  }

  test("a control with no recorded pin is refused at startup rather than judged for presence alone", async () => {
    const { code, out } = await runGate([
      "--post",
      "--publish-result",
      "success",
      "--launcher-rc",
      "1",
      "--require-attestations",
      "--control",
      `${LAUNCHER}@0.7.0`,
      "--expect-repo",
      REPO,
      "--expect-commit",
      LIVE_SHA,
    ]);
    expect(code).toBe(2);
    expect(out).toContain(`--control must be ${CONTROL_SPEC}`);
  });

  test("CONTROL: without the flag, an unattested release still passes with the LCLI-482 warning", async () => {
    // The behaviour --require-attestations changes, proven in the same suite. SET_VERSION's
    // platforms carry no attestation and the run exits 0.
    attestationRequests.length = 0;
    const { code, out } = await runGate([
      "--post",
      "--publish-result",
      "success",
      "--version",
      SET_VERSION,
      "--launcher-rc",
      SET_RC,
    ]);
    expect(code).toBe(0);
    expect(out).toContain("have NO provenance attestation");
    expect(out).toContain("LCLI-482");
  });

  test("WITH the flag, the same release FAILS, naming each package that did not demonstrate one", async () => {
    attestationRequests.length = 0;
    const { code, out } = await runGate([
      "--post",
      "--publish-result",
      "success",
      "--version",
      SET_VERSION,
      "--launcher-rc",
      SET_RC,
      "--require-attestations",
      "--control",
      CONTROL_SPEC,
      "--expect-repo",
      REPO,
      "--expect-commit",
      LIVE_SHA,
    ]);
    expect(code).toBe(1);
    expect(out).toContain("did not DEMONSTRATE a provenance attestation");
    expect(out).toContain("(absent)");
    // It must NOT print the LCLI-482 "this is expected" text: under DEC-331 the same finding is the
    // failure the gate exists for, and two contradictory explanations is how a red gets waved away.
    expect(out).not.toContain("have NO provenance attestation");
    // The control is reported as the proof that the reader worked.
    expect(out).toContain("control-ok");
    expect(out).toContain(CONTROL_SPEC);
  });

  test("a fully attested release passes with the flag on", async () => {
    await withEveryPlatformAttested("0.7.0", async () => {
      attestationRequests.length = 0;
      const { code, out } = await runGate([
        "--post",
        "--publish-result",
        "success",
        "--version",
        "0.7.0",
        "--launcher-rc",
        "1",
        "--require-attestations",
        "--control",
        CONTROL_SPEC,
        "--expect-repo",
        REPO,
        "--expect-commit",
        LIVE_SHA,
      ]);
      expect(code).toBe(0);
      expect(out).not.toContain("::error::");
      expect(out).toContain("control-ok");
    });
  });

  test("the control is bound to ITS OWN pinned source, never the release's, and its commit is never resolved", async () => {
    // 0.6.0 pins the SHA destroyed by the 2026-09-10 rewrite -- the LCLI-481 finding. The control
    // is judged against THAT pin by STRING comparison, and is not resolved: every verify run would
    // otherwise red on a loss this release cannot repair, for a reason about the release being
    // verified. The release here is 0.7.0's live commit, a different source on purpose.
    await withEveryPlatformAttested("0.7.0", async () => {
      attestationRequests.length = 0;
      commitRequests.length = 0;
      const { code, out } = await runGate([
        "--post",
        "--publish-result",
        "success",
        "--version",
        "0.7.0",
        "--launcher-rc",
        "1",
        "--require-attestations",
        "--control",
        CONTROL_SPEC,
        "--expect-repo",
        REPO,
        "--expect-commit",
        LIVE_SHA,
      ]);
      expect(code).toBe(0);
      expect(out).toContain("control-ok");
      expect(out).toContain(`binds its own pinned source ${CONTROL_REPO}`);
      expect(out).toContain(CONTROL_SPEC);
      // The release's commit was resolved; the control's pinned commit was not sent for ANY repo.
      expect(commitRequests).toContain(`${REPO}@${LIVE_SHA}`);
      expect(commitRequests.some((request) => request.endsWith(`@${GONE_SHA}`))).toBe(false);
    });
  });

  test("an unreadable control FAILS the run, and says the fault is the reader, not the release", async () => {
    // Temporarily withdraw the control's attestation, leaving the release's own intact.
    const controlPins = STAGED_PINS["0.6.0"];
    const saved = controlPins?.["@opum-ai/lore"];
    if (controlPins) delete controlPins["@opum-ai/lore"];
    try {
      await withEveryPlatformAttested("0.7.0", async () => {
        attestationRequests.length = 0;
        const { code, out } = await runGate([
          "--post",
          "--publish-result",
          "success",
          "--version",
          "0.7.0",
          "--launcher-rc",
          "1",
          "--require-attestations",
          "--control",
          CONTROL_SPEC,
          "--expect-repo",
          REPO,
          "--expect-commit",
          LIVE_SHA,
        ]);
        expect(code).toBe(1);
        expect(out).toContain("control-failed");
        expect(out).toContain("failed in this run");
        expect(out).toContain("NOT a finding about this release");
        // The release's own packages are still reported; the run just cannot certify them.
        expect(outcomeOf(out, `${LAUNCHER}-darwin-arm64@0.7.0`)).toBe("ok");
      });
    } finally {
      if (controlPins && saved) controlPins["@opum-ai/lore"] = saved;
    }
  });

  for (const [label, controlPin, unsent, violation] of [
    ["a different commit", { commit: OTHER_LIVE_SHA, repo: CONTROL_REPO }, OTHER_LIVE_SHA, "pins source commit"],
    ["a different repository", { commit: GONE_SHA, repo: "opum-ai/other" }, GONE_SHA, "names source repository"],
  ] as const) {
    test(`the control's OWN-PIN check is red for ${label} (B1)`, async () => {
      // The negative arms do not cover this: a control naming lore-cli at another commit (or a
      // different repository) must fail the POSITIVE check, before any negative arm or resolution.
      const controlPins = STAGED_PINS["0.6.0"];
      const saved = controlPins?.["@opum-ai/lore"];
      if (controlPins) controlPins["@opum-ai/lore"] = controlPin;
      try {
        attestationRequests.length = 0;
        commitRequests.length = 0;
        const { code, out } = await runGate(green());
        expect(code).toBe(1);
        expect(out).toContain("control-failed");
        expect(out).toContain("does not bind its own pinned source");
        expect(out).toContain(violation);
        // The control's own commit was COMPARED, never resolved.
        expect(commitRequests.some((request) => request.endsWith(`@${unsent}`))).toBe(false);
      } finally {
        if (controlPins && saved) controlPins["@opum-ai/lore"] = saved;
      }
    });
  }

  test("the job summary's verdict names the failure, so it cannot contradict the log", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lore-provenance-g3-"));
    const summaryPath = join(dir, "summary.md");
    writeFileSync(summaryPath, "");
    try {
      await runGate(
        [
          "--post",
          "--publish-result",
          "success",
          "--version",
          SET_VERSION,
          "--launcher-rc",
          SET_RC,
          "--require-attestations",
          "--control",
          CONTROL_SPEC,
          "--expect-repo",
          REPO,
          "--expect-commit",
          LIVE_SHA,
        ],
        { GITHUB_STEP_SUMMARY: summaryPath },
      );
      const summary = readFileSync(summaryPath, "utf8");
      expect(summary).toContain("did not demonstrate a provenance attestation (DEC-331, G3)");
      expect(summary).toContain("`control-ok`");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // ── the startup refusal: the source binding may never be silently skipped ───────────────────
  test("--require-attestations without BOTH expectations refuses at startup, before any request", async () => {
    const baseArgs = [
      "--post",
      "--publish-result",
      "success",
      "--launcher-rc",
      "1",
      "--require-attestations",
      "--control",
      CONTROL_SPEC,
    ];
    attestationRequests.length = 0;
    const neither = await runGate(baseArgs);
    expect(neither.code).toBe(2);
    expect(neither.out).toContain("needs BOTH --expect-repo");
    expect(attestationRequests).toHaveLength(0);

    attestationRequests.length = 0;
    const onlyRepo = await runGate([...baseArgs, "--expect-repo", REPO]);
    expect(onlyRepo.code).toBe(2);
    expect(onlyRepo.out).toContain("must be given together");
    expect(attestationRequests).toHaveLength(0);

    attestationRequests.length = 0;
    const onlyCommit = await runGate([...baseArgs, "--expect-commit", LIVE_SHA]);
    expect(onlyCommit.code).toBe(2);
    expect(onlyCommit.out).toContain("must be given together");
    expect(attestationRequests).toHaveLength(0);
  });

  test("GREEN: with both expectations the startup refusal does not fire", async () => {
    const { code, out } = await runGate(green());
    expect(code).not.toBe(2);
    expect(out).not.toContain("needs BOTH --expect-repo");
    expect(out).not.toContain("must be given together");
  });

  test("expectations WITHOUT --require-attestations are refused at startup: one route only", async () => {
    // S2: the source binding is part of the G3 gate. A caller that names the source but omits the
    // flag is refused before any request; it is not silently enforced as a different mode's check.
    attestationRequests.length = 0;
    const { code, out } = await runGate([
      "--post",
      "--publish-result",
      "success",
      "--version",
      G3_WRONG_COMMIT_VERSION,
      "--launcher-rc",
      "1",
      "--package",
      LAUNCHER,
      "--expect-repo",
      REPO,
      "--expect-commit",
      LIVE_SHA,
    ]);
    expect(code).toBe(2);
    expect(out).toContain("are valid only with --require-attestations");
    expect(attestationRequests).toHaveLength(0);
  });

  test("the expectation grammars are strict, refused before any request", async () => {
    for (const bad of ["", "opum-ai", "a/b/c", "opum-ai/opum context", "opum-ai/opum-context/"]) {
      attestationRequests.length = 0;
      const { code, out } = await runGate([
        "--post",
        "--publish-result",
        "success",
        "--launcher-rc",
        "1",
        "--expect-repo",
        bad,
        "--expect-commit",
        LIVE_SHA,
      ]);
      expect(code).toBe(2);
      expect(out).toContain("--expect-repo must be an owner/name");
      expect(attestationRequests).toHaveLength(0);
    }
    for (const bad of ["", "abc", "0".repeat(39), "0".repeat(41), "A".repeat(40), "g".repeat(40)]) {
      attestationRequests.length = 0;
      const { code, out } = await runGate([
        "--post",
        "--publish-result",
        "success",
        "--launcher-rc",
        "1",
        "--expect-repo",
        REPO,
        "--expect-commit",
        bad,
      ]);
      expect(code).toBe(2);
      expect(out).toContain("--expect-commit must be a 40-character lowercase hex");
      expect(attestationRequests).toHaveLength(0);
    }
  });

  test("--expect-repo and --expect-commit are each refused when given twice (N2)", async () => {
    for (const extra of [
      ["--expect-repo", REPO, "--expect-repo", REPO, "--expect-commit", LIVE_SHA],
      ["--expect-repo", REPO, "--expect-commit", LIVE_SHA, "--expect-commit", LIVE_SHA],
    ]) {
      attestationRequests.length = 0;
      const { code, out } = await runGate([
        "--post",
        "--publish-result",
        "success",
        "--launcher-rc",
        "1",
        "--require-attestations",
        "--control",
        CONTROL_SPEC,
        ...extra,
      ]);
      expect(code).toBe(2);
      expect(out).toContain("was given twice");
      expect(attestationRequests).toHaveLength(0);
    }
  });

  // N2: --package narrows the set G3 must read, so the combination is refused at startup.
  test("--package is refused with --require-attestations, before ANY request (N2)", async () => {
    attestationRequests.length = 0;
    versionDocRequests.length = 0;
    commitRequests.length = 0;
    requestCount = 0;
    const { code, out } = await runGate([
      "--post",
      "--publish-result",
      "success",
      "--launcher-rc",
      "1",
      "--require-attestations",
      "--control",
      CONTROL_SPEC,
      "--expect-repo",
      REPO,
      "--expect-commit",
      LIVE_SHA,
      "--package",
      LAUNCHER,
    ]);
    expect(code).toBe(2);
    expect(out).toContain("--package cannot be used with --require-attestations");
    expect(requestCount).toBe(0);
    expect(attestationRequests).toHaveLength(0);
    expect(versionDocRequests).toHaveLength(0);
    expect(commitRequests).toHaveLength(0);
  });

  // ── the four refusals, each with the same gate ACCEPTING the matching source ────────────────
  test("GREEN: the matching source binds and the run passes", async () => {
    attestationRequests.length = 0;
    const { code, out } = await runGate(green());
    expect(code).toBe(0);
    expect(out).not.toContain("::error::");
    expect(out).toContain("control-ok");
    expect(outcomeOf(out, `${LAUNCHER}@${G3_GREEN_VERSION}-rc.1`)).toBe("ok");
  });

  test("REFUSES (1) no attestation", async () => {
    const { code, out } = await runGate(G3_ARGS(G3_NO_ATTESTATION_VERSION));
    expect(code).toBe(1);
    expect(out).toContain("did not DEMONSTRATE a provenance attestation");
    expect(out).toContain(`${LAUNCHER}@${G3_NO_ATTESTATION_VERSION}-rc.1`);
    expect(out).toContain("(absent)");
  });

  test("REFUSES (2) a predicateType other than https://slsa.dev/provenance/v1", async () => {
    const { code, out } = await runGate(G3_ARGS(G3_WRONG_PREDICATE_VERSION));
    expect(code).toBe(1);
    expect(out).toContain("none has predicateType https://slsa.dev/provenance/v1");
  });

  test("REFUSES (2a) a decoded statement _type other than in-toto Statement v1", async () => {
    const { code, out } = await runGate(G3_ARGS(G3_WRONG_STATEMENT_TYPE_VERSION));
    expect(code).toBe(1);
    expect(out).toContain("the decoded statement _type is");
    expect(out).toContain("not https://in-toto.io/Statement/v1");
  });

  test("REFUSES (2b) a decoded statement predicateType other than SLSA v1 (B1)", async () => {
    // The registry LABEL says SLSA; the statement inside says otherwise. Only checking the label
    // would pass this, so the decoded predicateType is checked and REFUSES.
    const { code, out } = await runGate(G3_ARGS(G3_WRONG_STATEMENT_PREDICATE_VERSION));
    expect(code).toBe(1);
    expect(out).toContain("the decoded statement predicateType is");
    expect(out).toContain("not https://slsa.dev/provenance/v1");
    expect(outcomeOf(out, `${LAUNCHER}@${G3_WRONG_STATEMENT_PREDICATE_VERSION}-rc.1`)).toBe("mismatch");
  });

  test("REFUSES (3) a source repository other than the expected one", async () => {
    const { code, out } = await runGate(G3_ARGS(G3_WRONG_REPO_VERSION));
    expect(code).toBe(1);
    expect(out).toContain("did not BIND the expected source");
    expect(out).toContain("names source repository");
    expect(out).toContain(WRONG_SOURCE_REPO);
  });

  test("REFUSES (4) a source commit other than the expected one", async () => {
    const { code, out } = await runGate(G3_ARGS(G3_WRONG_COMMIT_VERSION));
    expect(code).toBe(1);
    expect(out).toContain("did not BIND the expected source");
    expect(out).toContain("pins source commit");
    expect(out).toContain(OTHER_LIVE_SHA);
    // OTHER_LIVE_SHA resolves, so this refusal is the BINDING, not the dangling-commit gate.
    expect(outcomeOf(out, `${LAUNCHER}@${G3_WRONG_COMMIT_VERSION}-rc.1`)).toBe("mismatch");
  });

  test("a package carrying two SLSA attestations is refused", async () => {
    const { code, out } = await runGate(G3_ARGS(G3_DUPLICATE_VERSION));
    expect(code).toBe(1);
    expect(out).toContain("expected exactly one");
    expect(out).toContain("found 2");
  });

  // ── the source values: zero, more than one, and URL variants (review carry B/(b)) ───────────
  test("a SLSA statement naming ZERO gitCommits is refused", async () => {
    const { code, out } = await runGate(G3_ARGS(G3_ZERO_COMMITS_VERSION));
    expect(code).toBe(1);
    expect(out).toContain("no readable resolvedDependencies digest.gitCommit");
    expect(out).toContain("(unreadable)");
  });

  test("a SLSA statement naming MORE THAN ONE distinct gitCommit is refused", async () => {
    const { code, out } = await runGate(G3_ARGS(G3_EXTRA_COMMIT_VERSION));
    expect(code).toBe(1);
    expect(out).toContain("2 distinct gitCommits, expected exactly one");
  });

  for (const [label, version, variantUrl] of [
    [".git suffix", G3_REPO_VARIANT_GIT_VERSION, "https://github.com/opum-ai/opum-context.git"],
    ["trailing slash", G3_REPO_VARIANT_SLASH_VERSION, "https://github.com/opum-ai/opum-context/"],
    ["different case", G3_REPO_VARIANT_CASE_VERSION, "https://github.com/OPUM-AI/opum-context"],
  ] as const) {
    test(`a source repository with a ${label} is refused by the strict string comparison`, async () => {
      const { code, out } = await runGate(G3_ARGS(version));
      expect(code).toBe(1);
      expect(out).toContain("did not BIND the expected source");
      expect(out).toContain("names source repository");
      expect(out).toContain(variantUrl);
    });
  }

  test("a dist.attestations value served as an ARRAY of {url, provenance} entries is followed", async () => {
    attestationRequests.length = 0;
    const { code, out } = await runGate(G3_ARGS(G3_DIST_ARRAY_VERSION));
    expect(code).toBe(0);
    expect(out).toContain("control-ok");
    expect(attestationRequests.filter((spec) => spec === `${LAUNCHER}@${G3_DIST_ARRAY_VERSION}-rc.1`)).toHaveLength(2);
  });

  // ── fence 4: G3 sibling shapes, the sibling guard, and the --acknowledge waiver ─────────────
  for (const [label, version] of [
    ["null sibling", G3_SIBLING_NULL_DANGLING_VERSION],
    ["404-url sibling", G3_SIBLING_MISSING_URL_DANGLING_VERSION],
    ["foreign-url sibling", G3_SIBLING_FOREIGN_URL_DANGLING_VERSION],
    ["two-repository SLSA", G3_TWO_REPOS_DANGLING_VERSION],
  ] as const) {
    test(`G3 returns MISMATCH, not DANGLING/ACKNOWLEDGED, for a ${label} beside a dangling SLSA (B1)`, async () => {
      // With expectations, the mismatch branch returns BEFORE resolving, so report() has no
      // DANGLING finding to waive. On 1b396ea this shape resolved and could be acknowledged.
      const { code, out } = await runGate(G3_ARGS(version));
      expect(code).toBe(1);
      expect(outcomeOf(out, `${LAUNCHER}@${version}-rc.1`)).toBe("mismatch");
      expect(out).not.toContain("acknowledged");
      expect(out).not.toContain("were waived");
    });
  }

  test("--acknowledge is refused together with --require-attestations, before any request (B1)", async () => {
    attestationRequests.length = 0;
    const { code, out } = await runGate([...G3_ARGS(G3_SIBLING_NULL_DANGLING_VERSION), "--acknowledge", "OCTX-866"]);
    expect(code).toBe(2);
    expect(out).toContain("--acknowledge cannot be used with --require-attestations");
    expect(attestationRequests).toHaveLength(0);
  });

  for (const [label, version] of [
    ["404-url sibling", G3_SIBLING_LIVE_VERSION],
    ["null sibling", G3_SIBLING_NULL_LIVE_VERSION],
  ] as const) {
    test(`G3 REFUSES a ${label} beside a LIVE SLSA that MATCHES the expectations (B2)`, async () => {
      // The sibling guard is the ONLY thing refusing this: the SLSA itself binds.
      const { code, out } = await runGate(G3_ARGS(version));
      expect(code).toBe(1);
      expect(outcomeOf(out, `${LAUNCHER}@${version}-rc.1`)).toBe("mismatch");
      expect(out).toContain("sibling entry could not be read");
    });
  }

  test("MUTATION: removing the sibling guard makes the matching-LIVE case pass (B2)", async () => {
    const { code, out } = await runMutatedGate(
      ["  if (problems.length > 0) {", "  if (false) {"],
      G3_ARGS(G3_SIBLING_LIVE_VERSION),
    );
    expect(code).toBe(0);
    expect(outcomeOf(out, `${LAUNCHER}@${G3_SIBLING_LIVE_VERSION}-rc.1`)).toBe("ok");
  });

  test("a mismatch-only sibling problem is reported as a mismatch, not absent (diagnostic 1)", async () => {
    const { code, out } = await runGate(G3_ARGS(G3_PROBLEM_ONLY_VERSION));
    expect(code).toBe(1);
    expect(outcomeOf(out, `${LAUNCHER}@${G3_PROBLEM_ONLY_VERSION}-rc.1`)).toBe("mismatch");
    expect(out).toContain("is on evil.example");
  });

  // ── --pre is NO WEAKER: a readable dangling commit still fails (LCLI-481) ──────────────────
  for (const [label, version] of [
    ["duplicate-entry", PRE_DUPLICATE_DANGLING_VERSION],
    ["extra-commit", PRE_EXTRA_COMMIT_DANGLING_VERSION],
    // B2: base took the first SLSA entry and ignored siblings; these four shapes must still
    // resolve the signed entry's dangling commit.
    ["null sibling", PRE_SIBLING_NULL_DANGLING_VERSION],
    ["{} sibling", PRE_SIBLING_EMPTY_DANGLING_VERSION],
    ["foreign-url sibling", PRE_FOREIGN_URL_SIBLING_VERSION],
    ["404-url sibling", PRE_MISSING_URL_SIBLING_VERSION],
    ["two-repository SLSA", PRE_TWO_REPOS_DANGLING_VERSION],
  ] as const) {
    test(`--pre still RESOLVES a readable gitCommit in a ${label} shape and fails a DANGLING one`, async () => {
      const previous = packumentVersions;
      packumentVersions = [version];
      try {
        const { code, out } = await runGate(["--pre", "--limit", "1"]);
        expect(code).toBe(1);
        expect(outcomeOf(out, `${LAUNCHER}@${version}`)).toBe("dangling");
        expect(out).toContain("does not exist in");
      } finally {
        packumentVersions = previous;
      }
    });
  }

  test("--pre stays exit 0 for a SHAPE-ONLY mismatch whose commits are live", async () => {
    // The other half of the --pre pin: a shape problem alone is a warning, not a gate failure.
    const previous = packumentVersions;
    packumentVersions = [PRE_SHAPE_ONLY_VERSION];
    try {
      const { code, out } = await runGate(["--pre", "--limit", "1"]);
      expect(code).toBe(0);
      expect(outcomeOf(out, `${LAUNCHER}@${PRE_SHAPE_ONLY_VERSION}`)).toBe("mismatch");
    } finally {
      packumentVersions = previous;
    }
  });

  test("a non-hex gitCommit is never resolved into a GitHub API path (N3)", async () => {
    const previous = packumentVersions;
    packumentVersions = [PRE_NON_HEX_COMMIT_VERSION];
    commitRequests.length = 0;
    try {
      const { code, out } = await runGate(["--pre", "--limit", "1"]);
      // The readable dangling commit still fails the run; the non-hex value is skipped.
      expect(code).toBe(1);
      expect(outcomeOf(out, `${LAUNCHER}@${PRE_NON_HEX_COMMIT_VERSION}`)).toBe("dangling");
      expect(commitRequests.some((request) => request.includes("not-hex"))).toBe(false);
    } finally {
      packumentVersions = previous;
    }
  });

  // ── the control's negative controls, and a MUTATION proving they are load-bearing ──────────
  test("the mismatched-commit negative control runs in the same invocation and is refused", async () => {
    const { code, out } = await runGate(green());
    expect(code).toBe(0);
    expect(out).toContain("the mismatched-commit and mismatched-repository negative controls were both refused");
  });

  test("MUTATION: neutralising the commit comparison makes the negative control PASS, and the run refuses", async () => {
    // The check is mutated, never the input: with the comparison disabled the control's own
    // document would "bind" a deliberately wrong commit, so the negative commit arm passes. The
    // script must refuse the run rather than certify a check that cannot refuse a mismatch.
    const replacement: [string, string] = ["if (provenance.commit !== expected.commit) {", "if (false) {"];
    const { code, out } = await runMutatedGate(replacement, green());
    expect(code).toBe(1);
    expect(out).toContain("a negative control was not refused by the comparison it targets");
    expect(out).toContain("not refused on the commit");
    expect(out).toContain("cannot refuse a mismatch");

    // N1(ii): the predicted subset for the release path too — refusal (4) stops refusing.
    const wrongCommitRun = await runMutatedGate(replacement, G3_ARGS(G3_WRONG_COMMIT_VERSION));
    expect(outcomeOf(wrongCommitRun.out, `${LAUNCHER}@${G3_WRONG_COMMIT_VERSION}-rc.1`)).toBe("ok");
  });

  test("MUTATION: weakening the right-reason checks to non-empty lets a wrong-repo control pass (N1)", async () => {
    // The own-pin guard catches a wrong-repository control first. Skip that guard so the negative
    // arms decide, then weaken the reason checks to `!== ""`. A control naming the WRONG
    // repository makes BOTH arms refuse on the repository, so "non-empty" accepts both; the
    // right-reason check still rejects the commit arm. This is the mutation N1 asks for.
    const replacements: [string, string][] = [
      [
        "  const violation = bindingViolation(read, expected);\n  if (violation) {",
        "  const violation = bindingViolation(read, expected);\n  if (false && violation) {",
      ],
      [
        'const commitRefused = wrongCommit.startsWith("the attestation pins source commit");',
        'const commitRefused = wrongCommit !== "";',
      ],
      [
        'const repoRefused = wrongRepo.startsWith("the attestation names source repository");',
        'const repoRefused = wrongRepo !== "";',
      ],
    ];
    const controlPins = STAGED_PINS["0.6.0"];
    const saved = controlPins?.["@opum-ai/lore"];
    if (controlPins) controlPins["@opum-ai/lore"] = { commit: GONE_SHA, repo: "opum-ai/other" };
    try {
      // The unmutated script refuses it on the OWN-PIN check.
      const declared = await runGate(green());
      expect(declared.code).toBe(1);
      expect(declared.out).toContain("does not bind its own pinned source");

      // INTERMEDIATE: skip only the own-pin guard; the reason checks are intact and catch the
      // wrong-reason refusal (the commit arm refused on the repository).
      const intermediate = await runMutatedGate([replacements[0] as [string, string]], green());
      expect(intermediate.code).toBe(1);
      expect(intermediate.out).toContain("not refused on the commit");

      // The full mutant wrongly accepts it: the weakened checks are what this test detects.
      const mutant = await runMutatedGate(replacements, green());
      expect(mutant.code).toBe(0);
      expect(mutant.out).toContain("control-ok");
    } finally {
      if (controlPins && saved) controlPins["@opum-ai/lore"] = saved;
    }
  });

  test("MUTATION: a malformed NEGATIVE_CONTROL_COMMIT is caught by the reason checks, not by non-empty (N1)", async () => {
    // A 39-character negative commit makes bindingViolation refuse on the EXPECTED SHAPE, a
    // different reason than "pins source commit". The startsWith checks reject that; `!== ""`
    // accepts it and the control wrongly passes.
    const malformed: [string, string] = [
      'const NEGATIVE_CONTROL_COMMIT = "0".repeat(40);',
      'const NEGATIVE_CONTROL_COMMIT = "0".repeat(39);',
    ];
    const declared = await runMutatedGate([malformed], green());
    expect(declared.code).toBe(1);
    expect(declared.out).toContain("not refused on the commit");

    const weakened = await runMutatedGate(
      [
        malformed,
        [
          'const commitRefused = wrongCommit.startsWith("the attestation pins source commit");',
          'const commitRefused = wrongCommit !== "";',
        ],
        [
          'const repoRefused = wrongRepo.startsWith("the attestation names source repository");',
          'const repoRefused = wrongRepo !== "";',
        ],
      ],
      green(),
    );
    expect(weakened.code).toBe(0);
    expect(weakened.out).toContain("control-ok");
  });

  test("MUTATION: neutralising the repository comparison makes the wrong-repo arm and refusal (3) pass", async () => {
    // B2: a non-empty negative refusal is not enough. With the repository comparison disabled,
    // (i) the mismatched-repository negative control passes, so the control must fail the run, and
    // (ii) refusal (3) no longer refuses — the release package is reported ok.
    const replacement: [string, string] = ["if (provenance.repoUrl !== expectedUrl) {", "if (false) {"];
    const greenRun = await runMutatedGate(replacement, green());
    expect(greenRun.code).toBe(1);
    expect(greenRun.out).toContain("a negative control was not refused by the comparison it targets");
    expect(greenRun.out).toContain("not refused on the repository");

    const wrongRepoRun = await runMutatedGate(replacement, G3_ARGS(G3_WRONG_REPO_VERSION));
    // Predicted red subset: the mismatched-repository refusal disappears (mismatch -> ok).
    expect(outcomeOf(wrongRepoRun.out, `${LAUNCHER}@${G3_WRONG_REPO_VERSION}-rc.1`)).toBe("ok");
  });

  // ── the package set, the attestation shapes, and the pinned url ─────────────────────────────
  test("the G3 read requests the exact release package set plus the control, no more", async () => {
    const manifest = JSON.parse(readFileSync(join(import.meta.dir, "..", "package.json"), "utf8")) as {
      name: string;
      optionalDependencies?: Record<string, string>;
    };
    const platforms = Object.keys(manifest.optionalDependencies ?? {});
    expect(platforms).toHaveLength(6);
    const expected = [
      ...platforms.map((platform) => `${platform}@${SET_VERSION}`),
      `${LAUNCHER}@${SET_VERSION}-rc.${SET_RC}`,
      CONTROL_SPEC,
    ].sort();

    attestationRequests.length = 0;
    await runGate([
      "--post",
      "--publish-result",
      "success",
      "--version",
      SET_VERSION,
      "--launcher-rc",
      SET_RC,
      "--require-attestations",
      "--control",
      CONTROL_SPEC,
      "--expect-repo",
      REPO,
      "--expect-commit",
      LIVE_SHA,
    ]);
    // A dropped package changes this set; a duplicate is refused at startup (below).
    expect([...new Set(attestationRequests)].sort()).toEqual(expected);
    expect(attestationRequests).toHaveLength(expected.length);
  });

  test("a duplicate --package spec is refused before any request", async () => {
    attestationRequests.length = 0;
    const { code, out } = await runGate([
      "--post",
      "--publish-result",
      "success",
      "--version",
      SET_VERSION,
      "--launcher-rc",
      SET_RC,
      "--package",
      LAUNCHER,
      "--package",
      LAUNCHER,
    ]);
    expect(code).toBe(2);
    expect(out).toContain("names a package twice");
    expect(attestationRequests).toHaveLength(0);
  });

  test("a dist.attestations value served as a bare {url, provenance} object is followed", async () => {
    attestationRequests.length = 0;
    const { code, out } = await runGate(G3_ARGS(G3_DIST_VERSION));
    expect(code).toBe(0);
    expect(out).toContain("control-ok");
    // The endpoint served the pointer, then the document it named.
    expect(attestationRequests.filter((spec) => spec === `${LAUNCHER}@${G3_DIST_VERSION}-rc.1`)).toHaveLength(2);
  });

  test("the version document's dist.attestations is read when the endpoint answers 404", async () => {
    attestationRequests.length = 0;
    versionDocRequests.length = 0;
    const { code, out } = await runGate(G3_ARGS(G3_VERSION_DOC_VERSION));
    expect(code).toBe(0);
    expect(out).toContain("control-ok");
    expect(versionDocRequests).toContain(`${LAUNCHER}@${G3_VERSION_DOC_VERSION}-rc.1`);
    expect(attestationRequests.filter((spec) => spec === `${LAUNCHER}@${G3_VERSION_DOC_VERSION}-rc.1`)).toHaveLength(2);
  });

  for (const [label, version, detail] of [
    ["a foreign host", G3_FOREIGN_HOST_VERSION, "is on evil.example"],
    ["userinfo", G3_USERINFO_VERSION, "carries userinfo"],
    ["a path outside the attestation prefix", G3_BAD_PATH_VERSION, "does not start with /-/npm/v1/attestations/"],
    ["not an absolute url", G3_NOT_ABSOLUTE_URL_VERSION, "is not an absolute url"],
    ["a different protocol", G3_PROTOCOL_URL_VERSION, "uses ftp:"],
  ] as const) {
    test(`a dist.attestations url with ${label} is refused before it is fetched`, async () => {
      const { code, out } = await runGate(G3_ARGS(version));
      expect(code).toBe(1);
      expect(out).toContain("attestation url");
      expect(out).toContain(detail);
      expect(out).toContain("did not BIND the expected source");
    });
  }

  test("the dist.attestations DOCUMENT url is REFUSED when it redirects, and never followed", async () => {
    redirectTargetRequests = 0;
    const { code, out } = await runGate(G3_ARGS(G3_REDIRECT_VERSION));
    expect(code).toBe(1);
    expect(out).toContain("the attestation document");
    expect(out).toContain("answered with a redirect (HTTP 302)");
    expect(redirectTargetRequests).toBe(0);
  });

  test("the PRIMARY attestation endpoint REFUSES a redirect and fails the G3 run", async () => {
    redirectTargetRequests = 0;
    const { code, out } = await runGate(G3_ARGS(G3_ENDPOINT_REDIRECT_VERSION));
    expect(code).toBe(1);
    expect(out).toContain("registry request failed");
    expect(out).toContain("answered with a redirect (HTTP 302)");
    expect(redirectTargetRequests).toBe(0);
  });

  test("the VERSION DOCUMENT fallback REFUSES a redirect and fails the G3 run", async () => {
    redirectTargetRequests = 0;
    const { code, out } = await runGate(G3_ARGS(G3_VERSION_DOC_REDIRECT_VERSION));
    expect(code).toBe(1);
    expect(out).toContain("version document's dist.attestations redirected");
    expect(out).toContain("answered with a redirect (HTTP 302)");
    expect(redirectTargetRequests).toBe(0);
  });

  test("all three attestation reads use redirect: manual; the registry metadata reads are untouched", () => {
    // The mode is the mechanism, so it is pinned directly. Three explicit `redirect: "manual"`
    // call sites (primary endpoint, dist.attestations document, version-document fallback), no
    // error-mode read left, and the two registry metadata reads still pass no redirect option
    // (they follow, as before).
    const source = readFileSync(SCRIPT, "utf8");
    expect((source.match(/\{ redirect: "manual" \}/g) ?? []).length).toBe(3);
    expect(source).not.toContain('{ redirect: "error" }');
    const bodyOf = (name: string) => {
      const start = source.indexOf(`async function ${name}`);
      expect(start).toBeGreaterThan(-1);
      const end = source.indexOf("\n}\n", start);
      expect(end).toBeGreaterThan(start);
      return source.slice(start, end);
    };
    expect(bodyOf("packumentVersions")).not.toContain("redirect:");
    expect(bodyOf("versionOnRegistry")).not.toContain("redirect:");
  });

  test("the stale presence-only claim is gone, while 'never resolved' stays true", () => {
    const source = readFileSync(SCRIPT, "utf8");
    expect(source).not.toContain("Presence only: the control's pinned");
    expect(source).not.toContain("checked for PRESENCE only");
    expect(source).toContain("its pinned commit is never RESOLVED");
  });
});

// ── B1: --pre must FAIL a refused redirect, never pass it as inconclusive ────────────────────
// Base followed the attestation endpoint's redirect, found a dangling commit and exited 1. The
// port read it with redirect:"error", so the refusal became `error` -> INCONCLUSIVE -> a --pre
// warning -> exit 0: WEAKER than base. Fence 5 fixed the PRIMARY endpoint; fence 5b extends the
// same fail-closed read to BOTH secondary attestation reads (the dist.attestations document url
// and the version-document fallback). Each read now uses redirect:"manual", a 3xx is its own
// `redirected` state, and report() fails it in --pre. A network error or a 5xx is NOT a redirect
// and stays inconclusive exactly as before; G3 keeps its verdict through `unattested`.
describe("release-provenance --pre refuses a redirected attestation read (B1)", () => {
  const withPackument = async (version: string, run: () => Promise<void>) => {
    const previous = packumentVersions;
    packumentVersions = [version];
    try {
      await run();
    } finally {
      packumentVersions = previous;
    }
  };

  test("CONTROL: the Location target counter records a request that follows the redirect", async () => {
    // Without this, "zero requests to /elsewhere" could mean the counter never works.
    redirectTargetRequests = 0;
    const response = await fetch(`${base}/elsewhere`);
    expect(response.ok).toBe(true);
    expect(redirectTargetRequests).toBe(1);
    redirectTargetRequests = 0;
  });

  test("RED->GREEN: a 302 on the primary endpoint fails --pre with a distinct 'redirected' finding", async () => {
    await withPackument(PRE_ENDPOINT_REDIRECT_VERSION, async () => {
      redirectTargetRequests = 0;
      const { code, out } = await runGate(["--pre", "--limit", "1"]);
      // Before the fix this was exit 0 with an `inconclusive` warning.
      expect(code).toBe(1);
      expect(outcomeOf(out, `${LAUNCHER}@${PRE_ENDPOINT_REDIRECT_VERSION}`)).toBe("redirected");
      expect(out).toContain("answered with a redirect (HTTP 302)");
      expect(out).toContain("REFUSES to follow a redirect");
      // NOT the inconclusive wording: a refusal is a failing finding, not a failure to check.
      expect(out).not.toContain("could NOT be determined");
      // The read refused the redirect, so the Location target was never requested.
      expect(redirectTargetRequests).toBe(0);
    });
  });

  test("RED->GREEN: a 302 on the dist.attestations DOCUMENT url fails --pre (secondary read)", async () => {
    await withPackument(PRE_DOCUMENT_REDIRECT_VERSION, async () => {
      redirectTargetRequests = 0;
      const { code, out } = await runGate(["--pre", "--limit", "1"]);
      // Before the fix this was exit 0 with an `inconclusive` warning.
      expect(code).toBe(1);
      expect(outcomeOf(out, `${LAUNCHER}@${PRE_DOCUMENT_REDIRECT_VERSION}`)).toBe("redirected");
      expect(out).toContain("the attestation document");
      expect(out).toContain("answered with a redirect (HTTP 302)");
      expect(out).not.toContain("could NOT be determined");
      expect(redirectTargetRequests).toBe(0);
    });
  });

  test("RED->GREEN: a 302 on the VERSION-DOCUMENT fallback fails --pre (secondary read)", async () => {
    await withPackument(PRE_VERSION_DOC_REDIRECT_VERSION, async () => {
      redirectTargetRequests = 0;
      const { code, out } = await runGate(["--pre", "--limit", "1"]);
      // Before the fix this was exit 0 with an `inconclusive` warning.
      expect(code).toBe(1);
      expect(outcomeOf(out, `${LAUNCHER}@${PRE_VERSION_DOC_REDIRECT_VERSION}`)).toBe("redirected");
      expect(out).toContain("the version document");
      expect(out).toContain("answered with a redirect (HTTP 302)");
      expect(out).not.toContain("could NOT be determined");
      expect(redirectTargetRequests).toBe(0);
    });
  });

  test("GREEN: the same endpoint answering normally still passes --pre", async () => {
    await withPackument(PRE_CLEAN_VERSION, async () => {
      const { code, out } = await runGate(["--pre", "--limit", "1"]);
      expect(code).toBe(0);
      expect(outcomeOf(out, `${LAUNCHER}@${PRE_CLEAN_VERSION}`)).toBe("ok");
    });
  });

  test("GREEN: a DANGLING commit with no redirect still fails --pre exactly as before", async () => {
    await withPackument(PRE_ENDPOINT_DANGLING_VERSION, async () => {
      const { code, out } = await runGate(["--pre", "--limit", "1"]);
      expect(code).toBe(1);
      expect(outcomeOf(out, `${LAUNCHER}@${PRE_ENDPOINT_DANGLING_VERSION}`)).toBe("dangling");
      expect(out).toContain("does not exist in");
    });
  });

  test("GREEN: a 5xx primary endpoint stays INCONCLUSIVE and exit 0 in --pre (network failures are unchanged)", async () => {
    await withPackument(PRE_ENDPOINT_FAILURE_VERSION, async () => {
      const { code, out } = await runGate(["--pre", "--limit", "1"]);
      expect(code).toBe(0);
      expect(outcomeOf(out, `${LAUNCHER}@${PRE_ENDPOINT_FAILURE_VERSION}`)).toBe("inconclusive");
      expect(out).toContain("could NOT be determined");
      expect(out).not.toContain("REFUSES to follow a redirect");
    });
  });

  test("GREEN: a 5xx dist.attestations DOCUMENT read stays INCONCLUSIVE and exit 0 in --pre", async () => {
    await withPackument(PRE_DOCUMENT_FAILURE_VERSION, async () => {
      const { code, out } = await runGate(["--pre", "--limit", "1"]);
      expect(code).toBe(0);
      expect(outcomeOf(out, `${LAUNCHER}@${PRE_DOCUMENT_FAILURE_VERSION}`)).toBe("inconclusive");
      expect(out).toContain("could NOT be determined");
      expect(out).not.toContain("REFUSES to follow a redirect");
    });
  });

  test("GREEN: a 5xx VERSION-DOCUMENT fallback stays INCONCLUSIVE and exit 0 in --pre", async () => {
    // The version document's failure status is a stub-wide seam, so this also makes the platform
    // reads inconclusive; the launcher's own result is what is pinned here.
    versionDocFailure = 503;
    try {
      await withPackument(PRE_VERSION_DOC_FAILURE_VERSION, async () => {
        const { code, out } = await runGate(["--pre", "--limit", "1"]);
        expect(code).toBe(0);
        expect(outcomeOf(out, `${LAUNCHER}@${PRE_VERSION_DOC_FAILURE_VERSION}`)).toBe("inconclusive");
        expect(out).toContain("could NOT be determined");
        expect(out).not.toContain("REFUSES to follow a redirect");
        expect(redirectTargetRequests).toBe(0);
      });
    } finally {
      versionDocFailure = null;
    }
  });
});

describe("release-provenance --promoted (OCTX-867): the post-promotion G3 read over all eight at X", () => {
  const PROMOTED_PACKAGES = [...PLATFORM_NAMES, LAUNCHER, ALIAS_NAME];
  const PROMOTED_GREEN_VERSION = "5.0.0";
  const PROMOTED_NO_ATTESTATION_VERSION = "5.1.0";
  const PROMOTED_WRONG_PREDICATE_VERSION = "5.1.1";
  const PROMOTED_WRONG_REPO_VERSION = "5.1.2";
  const PROMOTED_WRONG_COMMIT_VERSION = "5.1.3";
  const PROMOTED_NOT_PUBLISHED_VERSION = "5.2.0";
  const promotedArgs = (version: string, extra: string[] = []): string[] => [
    "--post",
    "--version",
    version,
    "--promoted",
    "--require-attestations",
    "--control",
    CONTROL_SPEC,
    "--expect-repo",
    REPO,
    "--expect-commit",
    LIVE_SHA,
    "--wait-seconds",
    "0",
    ...extra,
  ];
  const setPromotedPins = (version: string, override: Record<string, Pin | undefined> = {}) => {
    const pins: Record<string, Pin | undefined> = {};
    for (const name of PROMOTED_PACKAGES) pins[name] = { commit: LIVE_SHA, repo: REPO };
    for (const [name, pin] of Object.entries(override)) pins[name] = pin;
    STAGED_PINS[version] = pins;
  };
  setPromotedPins(PROMOTED_GREEN_VERSION);
  setPromotedPins(PROMOTED_NO_ATTESTATION_VERSION, { [ALIAS_NAME]: undefined });
  setPromotedPins(PROMOTED_WRONG_PREDICATE_VERSION, {
    [ALIAS_NAME]: {
      commit: LIVE_SHA,
      repo: REPO,
      entryPredicateType: "https://github.com/npm/attestation/tree/main/specs/publish/v0.1",
    },
  });
  setPromotedPins(PROMOTED_WRONG_REPO_VERSION, { [PLATFORM]: { commit: LIVE_SHA, repo: WRONG_SOURCE_REPO } });
  setPromotedPins(PROMOTED_WRONG_COMMIT_VERSION, { [ALIAS_NAME]: { commit: OTHER_LIVE_SHA, repo: REPO } });
  setPromotedPins(PROMOTED_NOT_PUBLISHED_VERSION, { [ALIAS_NAME]: undefined });
  NEVER_PUBLISHED.add(`${ALIAS_NAME}@${PROMOTED_NOT_PUBLISHED_VERSION}`);

  test("PROMOTED_ALIAS_PACKAGE is the alias package the validator and candidate receipt name", () => {
    const source = readFileSync(SCRIPT, "utf8");
    const match = /const PROMOTED_ALIAS_PACKAGE = "([^"]+)";/.exec(source);
    expect(match).not.toBeNull();
    const promotedAlias = match?.[1] ?? "";
    expect(promotedAlias).toBe(ALIAS_NAME);
    expect(promotedAlias).toBe("@opum-ai/lore");
    const tarballs = expectedCandidateTarballs({
      version: PROMOTED_GREEN_VERSION,
      platforms: PLATFORM_NAMES.map((name) => name.replace("@opum-ai/context-", "")),
    });
    expect(tarballs).toHaveLength(8);
    expect(tarballs.map((entry) => entry.name).sort()).toEqual([...PLATFORM_NAMES, LAUNCHER, ALIAS_NAME].sort());
    expect(tarballs.map((entry) => entry.name)).toContain(promotedAlias);
  });

  test("GREEN: all eight at X plus the control are requested and pass; no -rc.N anywhere, promoted note not ordinary", async () => {
    attestationRequests.length = 0;
    const { code, out } = await runGate(promotedArgs(PROMOTED_GREEN_VERSION));
    expect(code, out).toBe(0);
    expect(out).not.toContain("::error::");
    expect(out).toContain("control-ok");
    const expected = [...PROMOTED_PACKAGES.map((name) => `${name}@${PROMOTED_GREEN_VERSION}`), CONTROL_SPEC].sort();
    expect([...new Set(attestationRequests)].sort()).toEqual(expected);
    expect(attestationRequests).toHaveLength(expected.length);
    expect(attestationRequests.some((spec) => spec.includes("-rc."))).toBe(false);
    for (const name of PROMOTED_PACKAGES) {
      expect(outcomeOf(out, `${name}@${PROMOTED_GREEN_VERSION}`), name).toBe("ok");
    }
    // The promoted note replaces the ordinary --post launcher-at-X note, and the publish-result
    // log line (which has no meaning on this route) is not printed.
    expect(out).toContain("On the promoted route ALL EIGHT packages are checked at X");
    expect(out).toContain("DEC-317 (a47)");
    expect(out).not.toContain(`${LAUNCHER}@${PROMOTED_GREEN_VERSION} is NOT checked here`);
    expect(out).not.toContain("needs.publish.result was");
  });

  test("RED (1/4): no attestation on one promoted package fails under --promoted", async () => {
    const { code, out } = await runGate(promotedArgs(PROMOTED_NO_ATTESTATION_VERSION));
    expect(code).toBe(1);
    expect(out).toContain("did not DEMONSTRATE a provenance attestation");
    expect(out).toContain(`${ALIAS_NAME}@${PROMOTED_NO_ATTESTATION_VERSION} (absent)`);
    expect(out).toContain("re-dispatch THIS finalize run");
  });

  test("RED (2/4): a predicateType other than https://slsa.dev/provenance/v1 fails under --promoted", async () => {
    const { code, out } = await runGate(promotedArgs(PROMOTED_WRONG_PREDICATE_VERSION));
    expect(code).toBe(1);
    expect(out).toContain("none has predicateType https://slsa.dev/provenance/v1");
    expect(outcomeOf(out, `${ALIAS_NAME}@${PROMOTED_WRONG_PREDICATE_VERSION}`)).not.toBe("ok");
  });

  test("RED (3/4): a source repository other than the releasing one fails under --promoted", async () => {
    const { code, out } = await runGate(promotedArgs(PROMOTED_WRONG_REPO_VERSION));
    expect(code).toBe(1);
    expect(out).toContain("did not BIND the expected source");
    expect(out).toContain("names source repository");
    expect(out).toContain(WRONG_SOURCE_REPO);
    expect(outcomeOf(out, `${PLATFORM}@${PROMOTED_WRONG_REPO_VERSION}`)).toBe("mismatch");
  });

  test("RED (4/4): a source commit other than the proven SHA fails under --promoted", async () => {
    const { code, out } = await runGate(promotedArgs(PROMOTED_WRONG_COMMIT_VERSION));
    expect(code).toBe(1);
    expect(out).toContain("did not BIND the expected source");
    expect(out).toContain("pins source commit");
    expect(out).toContain(OTHER_LIVE_SHA);
    expect(outcomeOf(out, `${ALIAS_NAME}@${PROMOTED_WRONG_COMMIT_VERSION}`)).toBe("mismatch");
  });

  test("--promoted needs --require-attestations, before any request", async () => {
    attestationRequests.length = 0;
    const before = requestCount;
    const { code, out } = await runGate(["--post", "--version", PROMOTED_GREEN_VERSION, "--promoted"]);
    expect(code).toBe(2);
    expect(out).toContain("--promoted needs --require-attestations");
    expect(attestationRequests).toHaveLength(0);
    expect(requestCount).toBe(before);
  });

  test("--promoted applies only to --post", async () => {
    const before = requestCount;
    const { code, out } = await runGate(["--pre", "--promoted"]);
    expect(code).toBe(2);
    expect(out).toContain("--promoted applies only to --post");
    expect(requestCount).toBe(before);
  });

  test("--promoted and --candidate are mutually exclusive, before any request", async () => {
    attestationRequests.length = 0;
    const before = requestCount;
    const { code, out } = await runGate([...promotedArgs(PROMOTED_GREEN_VERSION), "--candidate"]);
    expect(code).toBe(2);
    expect(out).toContain("--promoted and --candidate are mutually exclusive");
    expect(attestationRequests).toHaveLength(0);
    expect(requestCount).toBe(before);
  });

  for (const [label, extra, expected] of [
    ["--launcher-rc", ["--launcher-rc", "1"], "--launcher-rc cannot be used with --promoted"],
    ["--publish-result", ["--publish-result", "success"], "--publish-result cannot be used with --promoted"],
    ["--package", ["--package", LAUNCHER], "--package cannot be used with --require-attestations"],
    ["--acknowledge", ["--acknowledge", "OCTX-1"], "--acknowledge cannot be used with --require-attestations"],
  ] as const) {
    test(`--promoted refuses ${label}, before any request`, async () => {
      attestationRequests.length = 0;
      const before = requestCount;
      const { code, out } = await runGate([...promotedArgs(PROMOTED_GREEN_VERSION), ...extra]);
      expect(code).toBe(2);
      expect(out).toContain(expected);
      expect(attestationRequests).toHaveLength(0);
      expect(requestCount).toBe(before);
    });
  }

  test("--promoted given twice is refused", async () => {
    const { code, out } = await runGate([...promotedArgs(PROMOTED_GREEN_VERSION), "--promoted"]);
    expect(code).toBe(2);
    expect(out).toContain("--promoted was given twice");
  });

  test("--promoted inherits the G3 startup refusals (no --control, no expectations)", async () => {
    for (const [args, expected] of [
      [
        [
          "--post",
          "--version",
          PROMOTED_GREEN_VERSION,
          "--promoted",
          "--require-attestations",
          "--expect-repo",
          REPO,
          "--expect-commit",
          LIVE_SHA,
        ],
        "--require-attestations needs --control",
      ],
      [
        [
          "--post",
          "--version",
          PROMOTED_GREEN_VERSION,
          "--promoted",
          "--require-attestations",
          "--control",
          CONTROL_SPEC,
        ],
        "--require-attestations needs BOTH --expect-repo",
      ],
    ] as const) {
      const { code, out } = await runGate([...args]);
      expect(code).toBe(2);
      expect(out).toContain(expected);
    }
  });

  test("plain --post requirements stay unchanged: no --launcher-rc / --publish-result is still refused without --promoted", async () => {
    for (const [args, expected] of [
      [["--post", "--publish-result", "success", "--version", SET_VERSION], "--post needs --launcher-rc N"],
      [["--post", "--launcher-rc", "1", "--version", SET_VERSION], "--post needs --publish-result"],
    ] as const) {
      const { code, out } = await runGate([...args]);
      expect(code).toBe(2);
      expect(out).toContain(expected);
    }
  });

  test("not-published under --promoted says the registry does not list a package promote/alias reported complete, never a failed publish job", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lore-provenance-promoted-summary-"));
    const summaryPath = join(dir, "summary.md");
    writeFileSync(summaryPath, "");
    try {
      const { code, out } = await runGate(promotedArgs(PROMOTED_NOT_PUBLISHED_VERSION), {
        GITHUB_STEP_SUMMARY: summaryPath,
      });
      expect(code).toBe(1);
      const summary = readFileSync(summaryPath, "utf8");
      // The not-published warning leads with the promoted-route cause, never release.yml's
      // failed-publish-job wording.
      expect(out).toContain("registry does not list a package promote/alias reported complete");
      expect(out).not.toContain("publish job did not succeed");
      expect(out).not.toContain("PARTIAL PUBLISH");
      // Under --require-attestations the summary's verdict is the unattested failure (the
      // not-published branch is unreachable there); it must still not print the bogus cause.
      expect(summary).toContain("did not demonstrate a provenance attestation");
      expect(summary).toContain("On the promoted route ALL EIGHT packages are checked at X");
      expect(summary).not.toContain("publish job did not succeed");
      expect(summary).not.toContain("PARTIAL PUBLISH");
      expect(out).toContain(`${ALIAS_NAME}@${PROMOTED_NOT_PUBLISHED_VERSION} (not-published)`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
