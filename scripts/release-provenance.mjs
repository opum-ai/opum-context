#!/usr/bin/env node
/**
 * release-provenance.mjs — the release-time gate for dangling SLSA provenance (LCLI-481).
 *
 * WHAT WENT WRONG, AND WHAT THIS CAN AND CANNOT FIX
 *
 * Every `@opum-ai/lore*` version published from CI before 0.6.1 carries an npm SLSA
 * provenance attestation pinning a git commit in `resolvedDependencies[0].digest.gitCommit`.
 * This repository's history was destroyed and recreated on 2026-09-10, so those commits no
 * longer exist on GitHub: npmjs.com's provenance panel links a 404, and verification against
 * the source repo cannot reach the tree it names. 0.6.0 pins
 * 59ba30e497f8e98aa6c6be022d9363fd718fb4ee, which the live GitHub API answers 422 for.
 *
 * NOTHING REPAIRS THOSE LINKS — an attestation is signed and immutable, and republishing a
 * consumed version is impossible. This script is therefore NOT a repair. It exists so that
 * the NEXT history rewrite is caught here, on a release run, instead of being discovered
 * months later on a package page where a provenance link to a non-existent commit reads as
 * tampering rather than as housekeeping.
 *
 * THE DESIGN CONSTRAINT THAT SHAPED EVERYTHING BELOW
 *
 * A gate that fails the only publish path that currently works gets disabled on first
 * contact, and then nobody trusts the next one either. Three consequences, all deliberate:
 *
 *   1. A MISSING attestation is a PASS, not a failure — but a loud one. 0.6.1 shipped with
 *      no attestation at all and 0.6.2 will too: OIDC trusted publishing is broken for this
 *      repository (LCLI-482, OPEN as of 2026-09-13, do not read this comment as saying it is
 *      fixed), so releases go out through the manual scripts/publish-release.sh path, which
 *      cannot mint provenance. Failing on absence would red every release for a condition
 *      the release cannot fix. Passing SILENTLY would be just as bad the other way: the
 *      unattested releases would accumulate invisibly and only be noticed by someone reading
 *      a packument. So absence is reported as a `::warning::` annotation plus a job-summary
 *      line — a recorded fact on every single release run.
 *
 *   2. An INCONCLUSIVE check is a PASS too, also loud. Rate limiting, a 5xx, or a DNS blip
 *      is not evidence of a dangling commit, and turning GitHub's flakiness into a red
 *      release is how gates get deleted. Only a definitive negative answer fails the run.
 *
 *   3. A TRUE POSITIVE HAS A SANCTIONED WAY OUT — see THE ESCAPE HATCH below. Without one,
 *      the first real detection makes `publish` permanently unreachable and the only move
 *      left to an operator is to delete the gate.
 *
 * The only FAILURE is: an attestation is PRESENT and pins a commit the live GitHub API
 * definitively does not have. That is the LCLI-481 defect, and nothing else is. (A defect in
 * THIS SCRIPT is the one other way the run goes red — exit 3 — because a gate that crashed
 * checked nothing, and silently passing on our own bug is how a gate becomes decoration.)
 *
 * WHY THE LIVE GITHUB API AND NEVER `git cat-file`
 *
 * This is the whole point, not an implementation detail. A local clone that predates (or was
 * fetched across) the rewrite still holds the destroyed commits as loose objects — verified
 * in this repository on 2026-09-13: `git cat-file -t 59ba30e497f8e98aa6c6be022d9363fd718fb4ee`
 * prints `commit` and exits 0, while api.github.com answers 422 for the same SHA. A local
 * check therefore PASSES on exactly the artifacts this gate exists to catch, and passes
 * silently. The authority for "does this commit exist" is the remote, so every lookup here
 * goes to api.github.com. There is no git invocation anywhere in this file, and adding one
 * would quietly convert the gate into a no-op.
 *
 * HOW A MISSING COMMIT IS ESTABLISHED (not by reading English)
 *
 * GitHub answers a destroyed SHA with 422 and the message "No commit found for SHA: <sha>".
 * Classifying on that sentence alone would mean one reworded GitHub error turns the gate
 * into a silent pass — the failure this whole file is built to prevent, reintroduced at its
 * own core. So a 422 is CORROBORATED: the repository itself is fetched, and only
 * `repo resolves 200` + `commit endpoint 422` is called missing. That inference does not
 * depend on wording at all. The message is still matched, but only to label the log line
 * `recognised`/`unrecognised`, never to decide the verdict.
 *
 * THE TWO MODES
 *
 *   --pre   Runs BEFORE the publish job, and gates it. Looks at what is ALREADY on the
 *           registry: for each published release of the launcher newer than the
 *           KNOWN_DANGLING_THROUGH baseline, re-resolves the commit pinned by EVERY package
 *           of that release (see RELEASES, NOT VERSION STRINGS below). This is the mode that detects a history rewrite that happened
 *           between two releases — the damage is done to the earlier release, and the signal
 *           is that its previously-good provenance stopped resolving. Catching it here stops
 *           the release in progress from adding another version to the pile before anyone
 *           has decided what to do about the rewrite.
 *
 *           WHY ALL SEVEN PACKAGES AND NOT JUST THE LAUNCHER. An earlier revision sampled the
 *           launcher alone, justified as "verify-versions asserts one version across every
 *           manifest, so they share a commit". That warrant was FALSE and is recorded here so
 *           it does not get reintroduced: verify-versions asserts version/license/author/
 *           os/cpu/pin equality and says nothing whatsoever about commits. And one version CAN
 *           be published by two runs: release.yml's `publish_or_skip` skips an already-published
 *           package when its registry integrity equals the resuming run's tarball, so a
 *           partially-failed publish finished by a different run (or by
 *           scripts/publish-release.sh) whose tarballs are byte-identical leaves packages
 *           published from two commits. That needs byte-identical rebuilds: a same-commit
 *           rebuild was byte-identical the one time it was measured, and a rebuild from a
 *           different commit is unmeasured. When it happens a launcher-only probe sees one
 *           commit of two. Commit lookups are cached per repo+sha, so the
 *           normal case (all seven pinning one commit) still costs a single GitHub call.
 *
 *           RELEASES, NOT VERSION STRINGS (LCLI-627). Since LCLI-621 the launcher stages as
 *           X-rc.N, so its packument holds rc strings the platform packages never have: a
 *           Release run publishes the platforms at X only. --pre therefore groups the launcher's
 *           versions into releases by X — a version with ONLY a trailing -rc.N stripped, so a
 *           prerelease X such as 1.0.0-beta.1 is a release of its own and every other string is
 *           its own release too (see groupReleases) — and, per release, checks every
 *           platform package at X exactly once and the launcher at each version it actually
 *           has — each rc, and X once promote-latest.mjs has published it — exactly once. A
 *           release whose launcher packument holds only rcs (staged, not yet promoted, or
 *           abandoned) still has its platforms re-verified at X. --limit counts releases. An
 *           earlier revision checked all seven packages at every version string: each rc asked
 *           for six platform versions that can never exist, the platforms at X went unchecked
 *           until promotion (forever, for an abandoned rc), and three rcs of one release filled
 *           a --limit 3 window on their own.
 *
 *           The package set comes from the CURRENT package.json, so a platform package added
 *           after a scanned version existed reads as `absent` for it. That is honest (that
 *           package really has no attestation at that version) and loud rather than red — the
 *           alternative, reconstructing each historical release's package set, would infer it
 *           from the same registry data whose trustworthiness is the thing in question.
 *
 *   --post  Runs AFTER the operator has approved the staged release (DEC-331), from
 *           release-verify.yml. Looks at what THIS release produced: the six platform packages at
 *           X and the launcher at X-rc.N (LCLI-625). It cannot un-publish anything; what it does
 *           is put the verdict on the verify run, so an attested release that pins an
 *           unreachable commit is known before `latest` moves rather than after a user reports it.
 *           (Until DEC-331 it ran in release.yml's provenance-post job, minutes after a direct
 *           publish; under staging there is nothing on the registry to read until approval.)
 *
 *           WHY THE LAUNCHER IS CHECKED AT X-rc.N AND NEVER AT X. Since LCLI-621 (constitution
 *           Article 3 clause 5 as amended by ODOC-302) a Release run stages the launcher as
 *           X-rc.N; the launcher at X reaches npm only later, when scripts/promote-latest.mjs
 *           fresh-publishes it --tag latest from an operator's machine. An earlier revision
 *           checked every package at X, so on a publish:true run it asked for a launcher
 *           version that did not exist yet and never looked at the rc the run DID publish —
 *           a check on the wrong object that still passed. N is release.yml's `launcher_rc`
 *           input, passed as --launcher-rc and REQUIRED in this mode: a default here would
 *           quietly check rc.1 on a re-stage that published rc.2. The version is assigned by
 *           package NAME (the launcher is package.json's own `name`), so a --package override
 *           cannot route the launcher back to X either. The X launcher carries no provenance
 *           at all — "provenance-missing, byte-bound to the qualified rc" — and restoring it is
 *           opum-agent's OPAG-127, for both CLIs; this mode says so on every run.
 *
 *           NOT PUBLISHED IS NOT ABSENT (LCLI-628). npm's attestation endpoint answers a version
 *           that was never published with the SAME 404 `{"error":"Not found"}` it gives a
 *           published version with no attestation — measured 2026-09-28 (npm 12.1.0) against
 *           @opum-ai/lore@0.11.0 (published, unattested) and @opum-ai/lore@9.9.9-rc.1 (never
 *           published): identical status, identical body. So an attestation 404 alone cannot say
 *           which one it is. That matters on the run this job exists for: release.yml publishes the
 *           six platform packages first and the launcher X-rc.N LAST, and provenance-post still
 *           runs when publish failed, so a publish that died before the launcher used to report the
 *           launcher `absent` with the LCLI-482 manual-publish explanation — wrong cause — and, if
 *           any platform package was attested, spend the whole propagation window polling for an
 *           attestation on a version that does not exist.
 *
 *           So pass 1 of --post reads the attestation FIRST, exactly as before, and only when that
 *           says `absent` asks whether the version exists at all (checkPublishedOne ->
 *           versionOnRegistry). Version document 404 AND the package's packument answers without
 *           it -> `not-published`: its own outcome and warning, naming a partial publish, never
 *           `absent`, never waited on. Version present -> `absent`, as before. Anything short of
 *           that (network, 5xx, a 404 for the whole package, no versions map) -> unknown, which is
 *           NEVER read as not-published: "existence unknown AND attestation 404" is reported as
 *           `inconclusive`. The existence read never runs in front of the attestation: the
 *           registry's read API lags a publish (LCLI-460), and an existence-first order let a stale
 *           packument report a readable, DANGLING attestation as `not-published` without reading
 *           it (see checkPublishedOne). --pre does not take this read: every version it checks
 *           comes from the packument it already read.
 *
 *           WHICH CAUSE THE NOT-PUBLISHED WARNING LEADS WITH IS AN INPUT, NOT A GUESS (LCLI-635).
 *           A `not-published` result has two explanations, and which of them is possible is decided
 *           by an event this script cannot observe: whether the publish job succeeded. It succeeded
 *           -> every package is on the registry, so the read API is lagging (LCLI-460) and there is
 *           nothing to resume. It did not -> a publish that stopped partway is the likely cause and
 *           "Re-run failed jobs" is the sanctioned move, but the result does NOT settle it: a job
 *           can go red after its last package went out, which is why the failure wording sends the
 *           reader to the publish job's log rather than asserting the cause. The warning used to lead with the partial
 *           publish in BOTH cases because it could not tell them apart, so on the run where lag was
 *           the only possibility it named a cause that was not true and prescribed a resume that
 *           could not help (LCLI-628's reviewer, F4). release.yml now passes needs.publish.result as
 *           --publish-result, and it is REQUIRED in this mode for the same reason --launcher-rc is:
 *           a default would print a lead cause -- and a remedy -- this check never established.
 *
 *           --require-attestations TURNS ABSENT FROM A WARNING INTO A FAILURE (DEC-331, G3). Every
 *           version a DEC-331 release stages is staged with `npm stage publish --provenance`, so a
 *           staged-then-approved version with no attestation is a finding about the release, not
 *           the standing LCLI-482 gap it was under trusted publishing. The mechanism it catches is
 *           silent by design: npm attempts the OIDC exchange first and, when that fails, falls back
 *           to the configured stage token, so a broken exchange stages the version WITHOUT
 *           provenance and exits 0.
 *
 *           It CANNOT be used without --control, and the pair is the point (the fleet rule: a check
 *           whose clean answer authorises an action needs a positive control in the same
 *           invocation). --control NAME@VERSION names a published version whose attestation is
 *           known to be present; the run reads it first and fails if it cannot, so an `absent`
 *           verdict afterwards is a fact about this release rather than about a broken reader or
 *           endpoint. The control is judged against ITS OWN recorded pinned source repository and
 *           commit (CONTROL_SPEC, CONTROL_SOURCE_REPO and CONTROL_SOURCE_COMMIT below), never
 *           against this release's expectations; its pinned commit is never RESOLVED, because the
 *           name chosen for it sits at or below KNOWN_DANGLING_THROUGH and its commit is a known,
 *           accepted loss that must not red a run for an unrelated reason. A mismatched-commit
 *           negative control runs in the SAME invocation: the control's own attestation, checked
 *           against a deliberately wrong commit, must be refused. If it is not, the binding check
 *           cannot refuse a mismatch at all, and the run fails rather than certifying anything.
 *
 *           SOURCE BINDING (DEC-331 (a5), opum-ai/opum-doc#2331). On the G3 route the attestation
 *           is no longer read for presence alone: --expect-repo OWNER/REPO and --expect-commit
 *           40HEX name the releasing repository and the PROVEN head commit, and every release
 *           package must REFUSE unless its SLSA statement names exactly those two values. The
 *           comparison is a plain STRING comparison of what the attestation says; nothing is
 *           resolved for it (resolveCommit is the dangling-commit check, not this one). The four
 *           refusals are: (1) no attestation; (2) a predicateType other than
 *           https://slsa.dev/provenance/v1, checked on the registry entry AND on the decoded
 *           in-toto statement, whose _type must be https://in-toto.io/Statement/v1; (3) a source
 *           repository other than the expected one; (4) a source commit other than the expected
 *           one. --require-attestations given WITHOUT both expectations is refused at startup
 *           (exit 2) rather than silently skipping refusals 3 and 4. The attestation document is
 *           found through the registry version document's `dist.attestations` (a bare
 *           {url, provenance} object or an array of them) as well as the endpoint's
 *           {attestations: [...]}; every followed url is pinned by PARSED url (same scheme and
 *           host as the registry, no userinfo, the /-/npm/v1/attestations/ path prefix) and read
 *           with redirect: "manual", so a 3xx is REFUSED rather than followed. A duplicate
 *           package spec, and a package carrying more than one
 *           SLSA attestation, are refused.
 *
 *           With --require-attestations the propagation window also runs when NO package is
 *           attested (without it, that case skips the wait: under LCLI-482 nothing was ever
 *           attested, so waiting re-learned it). Here it is exactly the lag case the window exists
 *           for, and each package's wait stays bounded by --wait-seconds.
 *
 *           --promoted IS THE POST-PROMOTION G3 READ (OCTX-867). It applies only to --post, is
 *           mutually exclusive with --candidate, and REQUIRES --require-attestations, so --control
 *           and both --expect-repo/--expect-commit remain mandatory and --package/--acknowledge
 *           stay refused. It checks ALL EIGHT packages at X -- the six platform packages, the
 *           launcher and @opum-ai/lore -- because on the stored-candidate route promote and alias
 *           staged the launcher and alias at X with provenance minted at the dispatch GITHUB_SHA,
 *           and promote/alias step 0 refuses unless that dispatch GITHUB_SHA equals S (DEC-317
 *           (a47): M == S), so the attestations bind S. No X-rc.N exists on this route, so
 *           --launcher-rc and --publish-result are refused and their ordinary --post requirement
 *           is exempted.
 *
 * THE BASELINE, AND WHY --pre WOULD OTHERWISE BE USELESS
 *
 * Every attested version at or below KNOWN_DANGLING_THROUGH already dangles, permanently. A
 * --pre that failed on those would fail EVERY future release, forever, for damage no release
 * can repair — the exact "disabled on first contact" failure above. So --pre LISTS those
 * versions by version number on every run (it does not fetch their attestations, so it does
 * not print the commits they pin; --post on such a version does, as outcome `baseline`) and
 * never fails on them. Versions ABOVE the baseline are the ones a new rewrite would break,
 * and those fail.
 *
 * THE ESCAPE HATCH (read this before deleting anything)
 *
 * --pre re-checks PUBLISHED history, so a true positive does not clear by itself: once a
 * post-baseline version dangles it dangles on every subsequent run, `provenance-pre` exits 1
 * every time, and because `publish` lists it in `needs:` the release path is blocked until
 * someone acts. That is intended — an unexamined rewrite should stop a release — but it must
 * not leave "delete the job" as the only available action. Two sanctioned exits, both louder
 * than deletion:
 *
 *   TEMPORARY: dispatch the release with the `acknowledge_dangling_provenance` input set to
 *   the task id tracking the loss. Every dangling finding is then reported as `acknowledged`,
 *   with the reference echoed into the log and the job summary, and the run proceeds. It is
 *   per-dispatch: it never persists, never hides a NEW dangling version from the next run,
 *   and leaves the acknowledgement in that run's record.
 *
 *   DURABLE: once the loss is accepted and recorded on a task, raise KNOWN_DANGLING_THROUGH
 *   to cover those versions, in a commit whose message cites that task. Do this only when the
 *   commits are genuinely gone for good — raising it to silence a failure nobody investigated
 *   is how this gate becomes ceremony.
 *
 * EXIT CODES
 *   0  pass — including "no attestation", "not published", "could not determine", and
 *      "acknowledged", all annotated loudly
 *   1  gate failure — an attestation pins a commit GitHub definitively does not have, or a
 *      required attestation does not bind the expected source repository and commit
 *   2  usage error
 *   3  this script itself failed (a bug here, not a finding about any artifact)
 *
 * TESTING WITHOUT A RELEASE
 *   LORE_PROVENANCE_REGISTRY / LORE_PROVENANCE_GITHUB_API override the two endpoints, so the
 *   whole gate runs against a local stub server. Anything in a release path that cannot be
 *   exercised locally will not be exercised at all; see test/release-provenance.test.ts.
 */

import { appendFileSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Versions at or below this carry provenance destroyed by the 2026-09-10 history rewrite
 * (LCLI-481). 0.3.5 through 0.6.0 are the attested set; 0.6.1 and later were published
 * manually and carry no attestation at all.
 *
 * THIS LITERAL IS THE MOST DANGEROUS EDIT IN THIS FILE: raising it retires the gate's memory
 * of everything below the new value, permanently and silently. test/release-provenance.test.ts
 * pins it so the change cannot pass review unnoticed. Read THE ESCAPE HATCH above first.
 */
const KNOWN_DANGLING_THROUGH = "0.6.0";

const SLSA_PREDICATE_TYPE = "https://slsa.dev/provenance/v1";
const IN_TOTO_STATEMENT_TYPE = "https://in-toto.io/Statement/v1";
/** Every attestation document URL must live under this path on the registry's own origin. */
const ATTESTATION_PATH_PREFIX = "/-/npm/v1/attestations/";
/** The strict grammar of --expect-repo: an owner/name GitHub repository slug. */
const REPO_SLUG = /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?\/[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/;
/** The strict grammar of --expect-commit, and of the control's recorded commit: 40 lowercase hex. */
const COMMIT_SHA = /^[0-9a-f]{40}$/;
/** A readable attestation commit: 7-40 lowercase hex. Anything else is NEVER resolved (N3). */
const ATTESTED_COMMIT = /^[0-9a-f]{7,40}$/;
const REGISTRY = process.env.LORE_PROVENANCE_REGISTRY || "https://registry.npmjs.org";
const GITHUB_API = process.env.LORE_PROVENANCE_GITHUB_API || "https://api.github.com";
const GITHUB_TOKEN = process.env.GITHUB_TOKEN || process.env.GH_TOKEN || "";

/**
 * THE POSITIVE CONTROL AND ITS OWN RECORDED PROVENANCE PIN (DEC-331 (a5)).
 *
 * @opum-ai/lore@0.6.0 is a published version whose attestation is known to be present. Its
 * source is recorded here because the control is judged against ITS OWN pin, never against the
 * releasing repository or the proven SHA: it proves the binding check can bind a source the
 * current release does not share.
 *
 * Measured 2026-12-10 from
 * https://registry.npmjs.org/-/npm/v1/attestations/@opum-ai%2flore@0.6.0:
 *   attestations[1].predicateType = https://slsa.dev/provenance/v1
 *   decoded statement._type = https://in-toto.io/Statement/v1
 *   predicate.buildDefinition.externalParameters.workflow.repository =
 *     https://github.com/opum-ai/lore-cli
 *   predicate.buildDefinition.resolvedDependencies[0].digest.gitCommit =
 *     59ba30e497f8e98aa6c6be022d9363fd718fb4ee
 * The commit is the one destroyed by the 2026-09-10 history rewrite (KNOWN_DANGLING_THROUGH):
 * it is COMPARED AS A STRING and never resolved, so the loss does not red a verify run.
 */
const CONTROL_SPEC = "@opum-ai/lore@0.6.0";
const CONTROL_SOURCE_REPO = "opum-ai/lore-cli";
const CONTROL_SOURCE_COMMIT = "59ba30e497f8e98aa6c6be022d9363fd718fb4ee";
/** A valid-shaped commit the control never pinned, so the negative arm can never match by luck. */
const NEGATIVE_CONTROL_COMMIT = "0".repeat(40);
/** The @opum-ai/lore alias package, promoted at X with the launcher on the stored-candidate route (OCTX-867). */
const PROMOTED_ALIAS_PACKAGE = "@opum-ai/lore";

/**
 * Per-request ceiling. A hung connection would otherwise hold a CI runner for the full job
 * timeout while `publish` waits on this job — an outage must degrade to a loud pass in
 * seconds, not occupy a runner for hours.
 */
const REQUEST_TIMEOUT_MS = Number.parseInt(process.env.LORE_PROVENANCE_TIMEOUT_MS || "20000", 10);

/**
 * The grammar `--wait-seconds` accepts: a whole number of seconds, 0 to 999999999, no leading
 * zero. ONE GRAMMAR with REGISTRY_WINDOW, which scripts/promote-latest.mjs exports, and with the
 * `window_re` literals in scripts/publish-release.sh, scripts/readme-readback.sh and
 * `.github/workflows/release.yml`: the same duration, and the fifth of the five places in this
 * repository that read it.
 * test/lcli634-release-window-preflight.test.ts holds this literal to REGISTRY_WINDOW.source and
 * runs the refusal, so a drift here is caught rather than read.
 *
 * WHY IT REPLACES parseInt (LCLI-634). Number.parseInt reads a PREFIX, so `--wait-seconds 30m`
 * silently waited 30 seconds, `08` silently waited 8, and `1e3` silently waited 1 — three
 * different windows, none of them reported, on the one input that decides how long a lagging
 * attestation is given before it is called unattested. `abc` did throw, but only after the
 * release had already published, from a job whose whole purpose is to report on bytes that are
 * already on the registry. The value arrives from vars.PROVENANCE_WAIT_SECONDS via release.yml,
 * so the workflow refuses it before the publish as well (LCLI-634); this is the same refusal at
 * the reader, where it cannot be bypassed by a hand-run command.
 *
 * Deliberately a literal copy rather than an import of promote-latest.mjs: that module pulls in
 * its own graph (github-release.mjs, launcher-equivalence.mjs, pair-receipt.mjs) for one regex,
 * and importing it here would also import a script that runs main() at module scope. The pin is
 * the test, the same arrangement publish-release.sh already uses.
 */
const WAIT_SECONDS_GRAMMAR = /^(0|[1-9][0-9]{0,8})$/;

/**
 * The complete set of values GitHub sets `needs.<job>.result` to (LCLI-635), passed through
 * verbatim as --publish-result. `success` is the one value that decides anything here: it is the
 * only one under which a `not-published` result cannot be a publish that stopped partway. The
 * other three are accepted rather than refused because they are what the expression really
 * produces, and a refusal would make the script invent a rule about a workflow it does not own.
 *
 * A value outside this set is REFUSED (exit 2), not defaulted. Unknown here means release.yml and
 * this script disagree about the vocabulary, and guessing between "the publish succeeded" and "it
 * did not" is exactly the guess this flag exists to remove.
 */
const PUBLISH_RESULTS = new Set(["success", "failure", "cancelled", "skipped"]);

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const PACKAGE_JSON = join(SCRIPT_DIR, "..", "package.json");

/** Per-package verdicts. Only `dangling` fails the run; the rest are pass-with-a-note. */
const OUTCOME = {
  /** attestation present, pinned commit resolves on GitHub */
  OK: "ok",
  /** attestation present, GitHub definitively does not have the commit */
  DANGLING: "dangling",
  /** dangling, but waived for this one dispatch against a named reference */
  ACKNOWLEDGED: "acknowledged",
  /** at or below KNOWN_DANGLING_THROUGH — the accepted, unrepairable 2026-09-10 loss */
  BASELINE: "baseline",
  /** the version is on the registry, with no attestation published for it */
  ABSENT: "absent",
  /**
   * --post only: the package's packument answered and does not list this version, so there is
   * no attestation to be missing — the version itself is (see NOT PUBLISHED IS NOT ABSENT).
   */
  NOT_PUBLISHED: "not-published",
  /** attestation present but not in a shape we can read a commit from */
  UNREADABLE: "unreadable",
  /**
   * A readable attestation that does not BIND the expected source (DEC-331 (a5)): a decoded
   * statement of another type, more than one SLSA attestation, a dist.attestations url outside
   * the pinned origin/path, or a source repository/commit other than the expected one.
   */
  MISMATCH: "mismatch",
  /** the network, not the artifact, is what could not be resolved */
  INCONCLUSIVE: "inconclusive",
  /**
   * --pre only (B1): the attestation endpoint answered a REDIRECT, which this check refuses to
   * follow rather than reading whatever it points at. Fails the run: a redirect would move the
   * provenance read off the endpoint the check pins, so the attestation behind it was never seen.
   */
  REDIRECTED: "redirected",
};

/** Thrown for a remote that would not answer — distinct from a bug in this script (exit 3). */
class RemoteUnavailableError extends Error {}

// ---------------------------------------------------------------------------
// version ordering
// ---------------------------------------------------------------------------

/**
 * Parse a semver-shaped version into a numeric triple, or return null when it is not
 * semver-shaped at all.
 *
 * Returning null rather than coercing is load-bearing. An earlier revision ran every string
 * through `parseInt(...) || 0`, which quietly turned `"abc"`, `""` and `"0.6"` into values at
 * or below the baseline — i.e. SILENTLY SKIPPED them. In a file whose doctrine is "when
 * unsure, pass loudly", a version we cannot parse must be checked and reported, never
 * assumed harmless.
 *
 * A prerelease/build suffix is stripped rather than ordered, so `0.6.0-rc.1` compares as
 * `0.6.0` — the conservative answer for a baseline test, and the same answer semver precedence
 * gives against a release baseline (X-rc.N sits above every release below X). It also means
 * compareVersions treats X-rc.N and X as EQUAL, so nothing may rely on it to separate or order
 * them: --pre groups and orders them itself (groupReleases, LCLI-627).
 *
 * @param {string} version
 * @returns {number[] | null}
 */
function parseVersion(version) {
  const core = String(version).split(/[-+]/)[0] ?? "";
  if (!/^\d+\.\d+\.\d+$/.test(core)) return null;
  return core.split(".").map((n) => Number.parseInt(n, 10));
}

/**
 * Order two versions. Unparseable versions sort after every parseable one, deterministically
 * by string, so a packument carrying junk keys still sorts stably.
 *
 * @param {string} a
 * @param {string} b
 */
function compareVersions(a, b) {
  const left = parseVersion(a);
  const right = parseVersion(b);
  if (!left || !right) {
    if (left) return -1;
    if (right) return 1;
    return a < b ? -1 : a > b ? 1 : 0;
  }
  for (let i = 0; i < 3; i++) {
    const diff = (left[i] ?? 0) - (right[i] ?? 0);
    if (diff !== 0) return diff < 0 ? -1 : 1;
  }
  return 0;
}

/** True only for a version we could parse AND that sits at or below the baseline. */
function isAtOrBelowBaseline(version) {
  if (!parseVersion(version)) return false;
  return compareVersions(version, KNOWN_DANGLING_THROUGH) <= 0;
}

/**
 * A TRAILING `-rc.N`, N a positive integer with no leading zero. This is the same N grammar as
 * --launcher-rc and release.yml's `launcher_rc`: the launcher at X-rc.N is the one shape LCLI-621
 * stages that the platform packages never have. Group 1 is X, whatever X is.
 */
const LAUNCHER_RC = /^(.+)-rc\.([1-9][0-9]*)$/;

/** Plain code-unit string order: deterministic, locale-free. */
const byString = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * The release a launcher version belongs to: X for `X-rc.N` (when X is itself semver-shaped),
 * and otherwise the version string itself. Only a trailing -rc.N is stripped — nothing else.
 *
 * @param {string} version
 * @returns {{release: string, rc: number}} rc is N, or 0 for the release's own version
 */
function releaseOf(version) {
  const rc = LAUNCHER_RC.exec(version);
  const release = rc?.[1] ?? "";
  if (rc && parseVersion(release)) return { release, rc: Number(rc[2]) };
  return { release: version, rc: 0 };
}

/**
 * Order two releases, oldest first. Decided here, NOT by compareVersions, which strips every
 * suffix and so calls 1.0.0-beta.1 and 1.0.0 (and X-rc.N and X) equal, leaving their order to
 * whatever key order the registry served.
 *   1. semver-shaped releases before unparseable ones, which sort last by string — the same
 *      place compareVersions puts them;
 *   2. by numeric M.m.p core;
 *   3. same core: a suffixed release (a prerelease X such as 1.0.0-beta.1) before the bare one,
 *      as semver precedence has it; two suffixed releases of one core by plain string order.
 *      That is NOT full semver prerelease precedence (beta.10 sorts before beta.2) — it is only
 *      a deterministic tiebreak, and it matters only to where --limit cuts and to report order.
 *
 * @param {{release: string, parseable: boolean}} a
 * @param {{release: string, parseable: boolean}} b
 */
function compareReleases(a, b) {
  if (a.parseable !== b.parseable) return a.parseable ? -1 : 1;
  if (!a.parseable) return byString(a.release, b.release);
  const core = compareVersions(a.release, b.release);
  if (core !== 0) return core;
  const aSuffixed = /[-+]/.test(a.release);
  const bSuffixed = /[-+]/.test(b.release);
  if (aSuffixed !== bSuffixed) return aSuffixed ? -1 : 1;
  return byString(a.release, b.release);
}

/**
 * Group the launcher's published versions into RELEASES, oldest release first (LCLI-627).
 *
 * WHY GROUP AT ALL. A release X is the unit a Release run publishes: the platform packages at X
 * and the launcher at X-rc.N, with the launcher at X following later from promote-latest.mjs. So
 * the launcher's packument can hold several strings for one release (X-rc.1, X-rc.2, X) while the
 * platforms hold exactly one (X). Checking every package at every string asks for platform
 * versions that cannot exist and lets rcs crowd releases out of --limit.
 *
 * GROUPING. X is found by stripping ONLY a trailing -rc.N (see LAUNCHER_RC), and only when what
 * is left is semver-shaped: X-rc.N and X share one group, and the platforms are checked at X.
 * EVERY OTHER VERSION STRING IS ITS OWN RELEASE, checked at that exact string for every package.
 * That includes a prerelease X — 1.0.0-beta.1 is a release of its own, distinct from 1.0.0, and
 * 1.0.0-beta.1-rc.1 is its rc; scripts/publish-release.sh accepts any version that starts with a
 * digit, so that shape is possible. An earlier revision of this fix grouped by numeric core, so it
 * checked the platforms at 1.0.0 (which did not exist) instead of 1.0.0-beta.1 (which did), and
 * merged the two releases into one --limit slot (LCLI-627 review). A string that does not match
 * the rc grammar exactly (X-rc.0, X-rc.01) is also its own release. A version that is not
 * semver-shaped at all is likewise its own release, checked at every package: nothing is known
 * about it, so nothing is assumed (see parseVersion).
 *
 * ORDER: releases by compareReleases; within a release, X-rc.N ascending by NUMERIC N (rc.2
 * before rc.10), then X itself last, because X is published after its rcs. The in-release order
 * fixes the report order only; it never changes WHICH specs are checked.
 *
 * @param {string[]} versions the launcher packument's version keys, in any order
 * @returns {{release: string, parseable: boolean, launcherVersions: string[]}[]}
 */
function groupReleases(versions) {
  /** @type {Map<string, {release: string, parseable: boolean, launcherVersions: string[], rcOf: Map<string, number>}>} */
  const byRelease = new Map();
  for (const version of new Set(versions)) {
    const { release, rc } = releaseOf(version);
    let group = byRelease.get(release);
    if (!group) {
      group = { release, parseable: parseVersion(release) !== null, launcherVersions: [], rcOf: new Map() };
      byRelease.set(release, group);
    }
    group.launcherVersions.push(version);
    group.rcOf.set(version, rc);
  }

  // X itself (rc 0) goes last; rcs by numeric N.
  const inRelease = (group) => (version) => {
    const n = group.rcOf.get(version) ?? 0;
    return n === 0 ? Number.POSITIVE_INFINITY : n;
  };
  return [...byRelease.values()]
    .map((group) => {
      const rank = inRelease(group);
      const launcherVersions = [...group.launcherVersions].sort((a, b) => rank(a) - rank(b));
      return { release: group.release, parseable: group.parseable, launcherVersions };
    })
    .sort(compareReleases);
}

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------

/**
 * @param {string} url
 * @param {Record<string, string>} headers
 * @param {{redirect?: "error" | "manual"}} [options]
 * @returns {Promise<Response>}
 */
async function request(url, headers, options = {}) {
  return await fetch(url, { headers, redirect: options.redirect, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
}

/** The statuses that are a redirect of the request, not a response to it. */
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/**
 * Did the endpoint answer a REDIRECT? Read with `redirect: "manual"` so the redirect is returned
 * rather than followed, and detected by status here instead of by parsing a runtime's thrown
 * error: bun throws `UnexpectedRedirect` and node throws `fetch failed` with an "unexpected
 * redirect" cause, so the error text differs by runtime. An opaque redirect (status 0) is the
 * browser-shaped answer to the same mode and is treated the same way.
 *
 * @param {Response} response
 * @returns {boolean}
 */
function isRedirectResponse(response) {
  return response.type === "opaqueredirect" || REDIRECT_STATUSES.has(response.status);
}

// ---------------------------------------------------------------------------
// registry: read the attestation
// ---------------------------------------------------------------------------

/** npm's attestation endpoint wants the scope slash percent-encoded, the `@version` plain. */
const attestationUrl = (name, version) => `${REGISTRY}/-/npm/v1/attestations/${encodeURIComponent(name)}@${version}`;

/**
 * Why an attestation-document url may not be fetched, or "" when it may. The url comes from the
 * registry's own `dist.attestations`, so it is remote-controlled input: parsed, never string-
 * prefixed, and pinned to the configured registry's scheme and host, without userinfo, under the
 * attestation path. In production that is https, registry.npmjs.org and /-/npm/v1/attestations/;
 * a url anywhere else is refused before a byte is fetched.
 *
 * @param {unknown} raw
 * @returns {string}
 */
function attestationUrlProblem(raw) {
  let parsed;
  try {
    parsed = new URL(String(raw));
  } catch {
    return `attestation url ${JSON.stringify(raw)} is not an absolute url`;
  }
  let registry;
  try {
    registry = new URL(REGISTRY);
  } catch {
    return `the registry base ${JSON.stringify(REGISTRY)} is not an absolute url`;
  }
  if (parsed.username || parsed.password) return `attestation url ${JSON.stringify(raw)} carries userinfo`;
  if (parsed.protocol !== registry.protocol) {
    return `attestation url ${JSON.stringify(raw)} uses ${parsed.protocol}, not ${registry.protocol}`;
  }
  if (parsed.host !== registry.host) {
    return `attestation url ${JSON.stringify(raw)} is on ${parsed.host}, not ${registry.host}`;
  }
  if (!parsed.pathname.startsWith(ATTESTATION_PATH_PREFIX)) {
    return `attestation url ${JSON.stringify(raw)} does not start with ${ATTESTATION_PATH_PREFIX}`;
  }
  return "";
}

/**
 * The attestation entries a registry response names, in every shape npm serves:
 *   {attestations: [<entry>, ...]}                the attestation document
 *   {url, provenance}                             a bare dist.attestations entry
 *   [<entry>, ...]                                dist.attestations as an array
 *   {dist: {attestations: <any of the above>}}    a version document
 * An entry carrying a payload is signed; an entry carrying only a url is a pointer that
 * resolveAttestationEntries follows.
 *
 * @returns {any[] | null}
 */
function attestationEntriesOf(body) {
  if (Array.isArray(body)) return body;
  if (!body || typeof body !== "object") return null;
  if ("attestations" in body) return attestationEntriesOf(body.attestations);
  if (body.dist && typeof body.dist === "object" && "attestations" in body.dist) {
    return attestationEntriesOf(body.dist.attestations);
  }
  if (typeof body.url === "string") return [body];
  return null;
}

/**
 * Resolve the entries a response names into signed attestation entries, following a
 * `dist.attestations` url when an entry is a pointer rather than a signed bundle. Every followed
 * url is pinned by PARSED url (see attestationUrlProblem) and read with redirect: "manual", so a
 * 3xx is REFUSED (its own `redirected` problem) and cannot move the read onto another origin.
 *
 * A BAD SIBLING NEVER ABORTS THE READ (fence review, B2). Base took the first SLSA entry and
 * ignored its siblings, so a dangling signed entry beside an unreadable one still failed the run.
 * Here every directly-signed entry is collected whatever its siblings do; each sibling problem is
 * carried in `problems` and becomes a mismatch. That keeps --pre no weaker than base: the signed
 * entry's commit is still resolved, and a dangling one still fails.
 *
 * @returns {Promise<{state: "found", entries: any[],
 *                    problems: {state: "absent"|"error"|"unreadable"|"mismatch"|"redirected", detail: string}[]} |
 *                    {state: "absent"|"error"|"unreadable"|"mismatch"|"redirected", detail: string}>}
 */
async function resolveAttestationEntries(body, seen = new Set(), depth = 0) {
  if (depth > 4) return { state: "unreadable", detail: "attestation documents nest more than four levels deep" };
  const entries = attestationEntriesOf(body);
  if (!entries) return { state: "unreadable", detail: "the registry response names no attestations list" };
  const resolved = [];
  /** @type {{state: "absent"|"error"|"unreadable"|"mismatch"|"redirected", detail: string}[]} */
  const problems = [];
  for (const entry of entries) {
    // An attestation entry carries its own predicateType/bundle (npm's publish attestation is one
    // too, with no DSSE payload we read). summarizeAttestations selects the SLSA one; this loop
    // must not reject the others.
    if (entry && typeof entry === "object" && (typeof entry.predicateType === "string" || entry.bundle)) {
      resolved.push(entry);
      continue;
    }
    if (entry && typeof entry === "object" && typeof entry.url === "string") {
      const problem = attestationUrlProblem(entry.url);
      if (problem) {
        problems.push({ state: "mismatch", detail: problem });
        continue;
      }
      // Fetch the PARSED href, never the raw string: the parsed form is what the pin above
      // measured, so normalization cannot route the request somewhere the check did not see.
      const target = new URL(entry.url);
      if (seen.has(target.href)) {
        problems.push({ state: "unreadable", detail: `attestation url ${entry.url} is named twice` });
        continue;
      }
      seen.add(target.href);
      let response;
      try {
        response = await request(target.href, { accept: "application/json" }, { redirect: "manual" });
      } catch (error) {
        problems.push({
          state: "error",
          detail: `could not fetch the attestation document ${entry.url}: ${describeError(error)}`,
        });
        continue;
      }
      if (isRedirectResponse(response)) {
        // A REDIRECT IS REFUSED, NEVER FOLLOWED (fence 5b). It is its own state so the caller can
        // fail it in --pre rather than fold it into a generic unreadable/error sibling.
        problems.push({
          state: "redirected",
          detail: `the attestation document ${entry.url} answered with a redirect (HTTP ${response.status}); this check refuses to follow it, so the document behind the redirect was never read`,
        });
        continue;
      }
      if (response.status === 404) {
        problems.push({ state: "absent", detail: `the attestation document ${entry.url} is absent` });
        continue;
      }
      if (!response.ok) {
        problems.push({
          state: "error",
          detail: `the attestation document ${entry.url} returned HTTP ${response.status}`,
        });
        continue;
      }
      /** @type {any} — the attestation document's shape is the registry's, guarded below. */
      let document;
      try {
        document = await response.json();
      } catch (error) {
        problems.push({
          state: "unreadable",
          detail: `the attestation document ${entry.url} was not JSON: ${describeError(error)}`,
        });
        continue;
      }
      if (document?.error) {
        problems.push({ state: "absent", detail: `registry: ${document.error}` });
        continue;
      }
      const nested = await resolveAttestationEntries(document, seen, depth + 1);
      if (nested.state === "found") {
        resolved.push(...nested.entries);
        problems.push(...nested.problems);
      } else {
        problems.push({ state: nested.state, detail: nested.detail });
      }
      continue;
    }
    // A null or shapeless sibling is a problem too, not a reason to abandon the signed entries.
    problems.push({ state: "unreadable", detail: "an attestation entry is neither a signed bundle nor a url" });
  }
  if (resolved.length === 0) {
    // Nothing signed was collected: report the first problem as the read's own answer. This is the
    // old behaviour for a response with no usable entries at all. A REFUSED REDIRECT takes
    // precedence over any other sibling problem, so it can never be downgraded to a generic error
    // by an earlier entry (fence 5b).
    const first = problems.find((problem) => problem.state === "redirected") ?? problems[0];
    if (first) return { state: first.state, detail: first.detail };
    return { state: "absent", detail: "no attestations published" };
  }
  return { state: "found", entries: resolved, problems };
}

/**
 * The SLSA statement(s) one attestation document carries, and the source values they name. This
 * is where refusal (2) is decided: the registry's label is not proof of what the statement says,
 * so the decoded statement's own _type and predicateType are both checked (DEC-331 (a5)).
 *
 * A response whose attestations are all npm's publish attestation stays `absent`. A response
 * that carries a mislabelled SLSA entry, more than one SLSA attestation, more than one distinct
 * gitCommit, or an unreadable sibling is `mismatch` — but the readable source values are carried
 * WITH it, ONE SOURCE PER STATEMENT, so checkOne resolves each statement's commits against the
 * repository THAT statement names. That keeps --pre no weaker than it was: a dangling commit
 * reported alongside a shape problem still fails the run (LCLI-481), while the shape problem
 * alone is a warning outside the G3 gate.
 *
 * @param {any[]} entries directly-signed attestation entries
 * @param {{state: "absent"|"error"|"unreadable"|"mismatch"|"redirected", detail: string}[]} [problems] sibling entries that could not be read
 * @returns {{state: "found", commit: string, repo: string, repoUrl: string, ref: string} |
 *           {state: "absent"|"unreadable"|"redirected", detail: string} |
 *           {state: "mismatch", detail: string, redirected?: boolean, redirectDetail?: string,
 *            sources: {repo: string, repoUrl: string, commits: string[]}[]}}
 */
function summarizeAttestations(entries, problems = []) {
  if (entries.length === 0) return { state: "absent", detail: "no attestations published" };
  // A REFUSED REDIRECT IS NEVER DOWNGRADED (fence 5b): it wins over "no SLSA entry" and over a
  // generic unreadable answer, and a signed entry that survives beside it carries the flag.
  const redirectedProblem = problems.find((problem) => problem.state === "redirected");
  /** @returns {{state: "unreadable"|"redirected", detail: string}} */
  const unreadable = (detail) =>
    redirectedProblem ? { state: "redirected", detail: redirectedProblem.detail } : { state: "unreadable", detail };
  const slsa = entries.filter((entry) => entry?.predicateType === SLSA_PREDICATE_TYPE);
  if (slsa.length === 0) {
    if (redirectedProblem) return { state: "redirected", detail: redirectedProblem.detail };
    // A sibling problem that is itself a MISMATCH (a bad dist url, say) is the more specific
    // answer: returning `absent` would hide a refusal behind "no SLSA attestation" (diagnostic).
    const problem = problems.find((entry) => entry.state === "mismatch");
    if (problem) return { state: "mismatch", detail: problem.detail, sources: [] };
    return {
      state: "absent",
      detail: "attestations published, but none has predicateType https://slsa.dev/provenance/v1",
    };
  }

  // Decode every SLSA entry we can. A duplicate entry whose payload is unreadable must not hide the
  // source values the readable one names.
  const statements = [];
  let decodeFailure = "the SLSA attestation carries no bundle.dsseEnvelope.payload";
  for (const entry of slsa) {
    const payload = entry?.bundle?.dsseEnvelope?.payload;
    if (typeof payload !== "string" || payload === "") continue;
    try {
      statements.push(JSON.parse(Buffer.from(payload, "base64").toString("utf8")));
    } catch (error) {
      decodeFailure = `could not decode the DSSE payload: ${describeError(error)}`;
    }
  }
  if (statements.length === 0) return unreadable(decodeFailure);

  // One source per STATEMENT. `repo` is normalized for display and the existing package.json
  // mismatch warning; the BINDING compares the raw repoUrl, so a rewritten or forked url cannot
  // pass by being normalized into the expected slug.
  let ref = "";
  const sources = statements.map((statement) => {
    const build = statement?.predicate?.buildDefinition;
    const workflow = build?.externalParameters?.workflow;
    const repoUrl = typeof workflow?.repository === "string" ? workflow.repository : "";
    if (!ref && typeof workflow?.ref === "string") ref = workflow.ref;
    const commits = new Set();
    if (Array.isArray(build?.resolvedDependencies)) {
      for (const dependency of build.resolvedDependencies) {
        const candidate = dependency?.digest?.gitCommit;
        if (typeof candidate === "string" && candidate !== "") commits.add(candidate);
      }
    }
    const repo = repoUrl ? repoUrl.replace(/^https?:\/\/github\.com\//, "").replace(/\.git$/, "") : "";
    return { repo, repoUrl, commits: [...commits] };
  });

  // A sibling problem is CARRIED as a mismatch, never a reason to drop the signed entries (B2).
  // A refused redirect is the sibling named first, and the mismatch carries it as a flag so --pre
  // can fail it even when a readable signed entry supplied the source values.
  const notedProblem = redirectedProblem ?? problems[0];
  const problemDetail =
    problems.length > 0
      ? `; the attestation list also carries an unreadable sibling: ${notedProblem?.detail ?? "an entry could not be read"}`
      : "";
  /** @returns {{state: "mismatch", detail: string, redirected?: boolean, redirectDetail?: string, sources: {repo: string, repoUrl: string, commits: string[]}[]}} */
  const mismatch = (detail) => ({
    state: "mismatch",
    detail: `${detail}${problemDetail}`,
    sources,
    ...(redirectedProblem ? { redirected: true, redirectDetail: redirectedProblem.detail } : {}),
  });

  if (slsa.length !== 1) {
    return mismatch(`expected exactly one ${SLSA_PREDICATE_TYPE} attestation, found ${slsa.length}`);
  }
  const statement = statements[0];
  const source = sources[0];
  if (!source) return unreadable("provenance names no readable source statement");
  if (statement?._type !== IN_TOTO_STATEMENT_TYPE) {
    return mismatch(
      `the decoded statement _type is ${JSON.stringify(statement?._type)}, not ${IN_TOTO_STATEMENT_TYPE}`,
    );
  }
  if (statement?.predicateType !== SLSA_PREDICATE_TYPE) {
    return mismatch(
      `the decoded statement predicateType is ${JSON.stringify(statement?.predicateType)}, not ${SLSA_PREDICATE_TYPE}`,
    );
  }
  if (!source.repoUrl) return unreadable("provenance names no source repository");
  if (source.commits.length === 0) {
    return unreadable("provenance carries no readable resolvedDependencies digest.gitCommit");
  }
  if (source.commits.length !== 1) {
    return mismatch(`the attestation names ${source.commits.length} distinct gitCommits, expected exactly one`);
  }
  const commit = source.commits[0];
  if (typeof commit !== "string" || !ATTESTED_COMMIT.test(commit)) {
    return unreadable(`provenance names an unreadable gitCommit ${JSON.stringify(commit)}`);
  }
  if (problems.length > 0) {
    return mismatch(
      `a readable SLSA attestation was found, but a sibling entry could not be read (${notedProblem?.detail ?? "an entry could not be read"})`,
    );
  }
  return { state: "found", commit, repo: source.repo, repoUrl: source.repoUrl, ref };
}

/**
 * The version document's `dist.attestations` (the canonical npm field), read only when the
 * attestation endpoint answers 404. It is a FALLBACK, never a replacement: a readable attestation
 * is read first and can never be masked by a stale version document (LCLI-628). The version
 * document is also the existing existence read, so a 404 here says nothing new — but a 5xx, a
 * network failure or a refused redirect is NOT "absent", and the caller reports it as such (N4).
 *
 * @returns {Promise<{state: "found", entries: any[],
 *                    problems: {state: "absent"|"error"|"unreadable"|"mismatch"|"redirected", detail: string}[]} |
 *                    {state: "absent"|"unavailable"|"error"|"unreadable"|"mismatch"|"redirected", detail: string}>}
 */
async function readDistAttestations(name, version) {
  let response;
  try {
    response = await request(
      `${REGISTRY}/${encodeURIComponent(name)}/${encodeURIComponent(version)}`,
      { accept: "application/json" },
      { redirect: "manual" },
    );
  } catch (error) {
    // A network failure is an ERROR, not "no attestations" (N4).
    return { state: "error", detail: describeError(error) };
  }
  if (isRedirectResponse(response)) {
    // REFUSED, NEVER FOLLOWED (fence 5b): its own state, so --pre fails it rather than warning.
    return {
      state: "redirected",
      detail: `the version document answered with a redirect (HTTP ${response.status}); this check refuses to follow it, so its dist.attestations was never read`,
    };
  }
  // A 404 version document is the ordinary "not published" answer the existence read already
  // handles; the attestation endpoint's 404 plus this says nothing new.
  if (response.status === 404) return { state: "absent", detail: "the version document is not published" };
  if (!response.ok) return { state: "unavailable", detail: `HTTP ${response.status}` };
  /** @type {any} — the version document's shape is the registry's, guarded below. */
  let body;
  try {
    body = await response.json();
  } catch (error) {
    return { state: "unreadable", detail: describeError(error) };
  }
  const entries = body?.dist?.attestations;
  if (!entries) return { state: "absent", detail: "the version document carries no dist.attestations" };
  return await resolveAttestationEntries(entries);
}

/**
 * Fetch and decode the SLSA provenance for one package@version.
 *
 * The attestation endpoint is read FIRST (LCLI-628): its answer is the authoritative one, and a
 * lagging version document must never stand in front of a readable attestation. Only a 404 sends
 * the read to the version document's `dist.attestations`, which accepts both the bare
 * {url, provenance} object and an array of them.
 *
 * @param {string} name
 * @param {string} version
 * @returns {Promise<{state: "found", commit: string, repo: string, repoUrl: string, ref: string, detail?: string, redirected?: boolean, redirectDetail?: string} |
 *                    {state: "absent"|"error"|"unreadable"|"redirected", detail: string, redirected?: boolean, redirectDetail?: string} |
 *                    {state: "mismatch", detail: string, redirected?: boolean, redirectDetail?: string,
 *                     sources?: {repo: string, repoUrl: string, commits: string[]}[]}>}
 */
async function readProvenance(name, version) {
  let response;
  try {
    // REFUSED, NEVER FOLLOWED (B1). A redirect here would move the provenance read off the
    // endpoint this check pins, and following it is what made --pre weaker than base: base
    // followed it, found a dangling commit and failed; this branch must also FAIL, not turn the
    // refusal into an inconclusive warning. `manual` returns the 3xx so it is classified below,
    // rather than throwing a runtime-specific error text.
    response = await request(attestationUrl(name, version), { accept: "application/json" }, { redirect: "manual" });
  } catch (error) {
    return { state: "error", detail: `registry request failed: ${describeError(error)}` };
  }
  if (isRedirectResponse(response)) {
    return {
      state: "redirected",
      detail: `registry request failed: the attestation endpoint answered with a redirect (HTTP ${response.status}); this check refuses to follow it, so the attestation behind the redirect was never read`,
    };
  }
  // 404 is npm's answer for "this version has no attestations", which is the normal,
  // expected answer for every manually published version — AND, byte for byte, for a version
  // that was never published (LCLI-628). `absent` here therefore means "no attestation"; it is
  // checkPublishedOne's existence read, not this 404, that says whether the version is there.
  if (response.status === 404) {
    // Before concluding absent, the canonical `dist.attestations` field may name a document the
    // endpoint is lagging on. Follow it so a readable attestation is never reported absent. A
    // fallback that FAILED is reported as what it is, never dressed up as "no attestations" (N4).
    const viaDocument = await readDistAttestations(name, version);
    if (viaDocument.state === "found") {
      return summarizeAttestations(viaDocument.entries, viaDocument.problems);
    }
    if (viaDocument.state === "redirected") {
      // REFUSED, NEVER FOLLOWED (fence 5b): carried as its own state so --pre fails it, with the
      // fallback's own detail naming what redirected.
      return {
        state: "redirected",
        detail: `the attestation endpoint answered 404, and the version document's dist.attestations redirected: ${viaDocument.detail}`,
      };
    }
    if (viaDocument.state === "mismatch") return { state: "mismatch", detail: viaDocument.detail };
    // error/unreadable AND a 5xx ("unavailable") are failures to check, never "no attestations".
    if (viaDocument.state === "error" || viaDocument.state === "unreadable" || viaDocument.state === "unavailable") {
      return {
        state: "error",
        detail: `the attestation endpoint answered 404, and the version document's dist.attestations could not be read: ${viaDocument.detail}`,
      };
    }
    // Only a genuinely absent version document still means "no attestations".
    return { state: "absent", detail: "registry has no attestations for this version" };
  }
  if (!response.ok) return { state: "error", detail: `registry returned HTTP ${response.status}` };

  /** @type {any} — the registry's response shape is not ours to declare; guarded below. */
  let body;
  try {
    body = await response.json();
  } catch (error) {
    return { state: "error", detail: `registry response was not JSON: ${describeError(error)}` };
  }
  // The endpoint has also been observed answering 200 with `{"error":"Not found"}`.
  if (body?.error) return { state: "absent", detail: `registry: ${body.error}` };

  const resolved = await resolveAttestationEntries(body);
  if (resolved.state !== "found") return resolved;
  return summarizeAttestations(resolved.entries, resolved.problems);
}

// ---------------------------------------------------------------------------
// GitHub: does the commit still exist?
// ---------------------------------------------------------------------------

function githubHeaders() {
  /** @type {Record<string, string>} */
  const headers = { accept: "application/vnd.github+json", "user-agent": "lore-cli-release-provenance" };
  if (GITHUB_TOKEN) headers.authorization = `Bearer ${GITHUB_TOKEN}`;
  return headers;
}

/**
 * Is the repository itself readable right now? This is the corroboration that lets a 422 be
 * classified without trusting GitHub's prose (see the header).
 *
 * @param {string} repo
 * @returns {Promise<boolean>}
 */
async function repositoryIsReadable(repo) {
  try {
    const response = await request(`${GITHUB_API}/repos/${repo}`, githubHeaders());
    return response.status === 200;
  } catch {
    return false;
  }
}

/**
 * Ask the live GitHub API whether a commit exists.
 *
 * The classification here is the part that must not be sloppy, because every wrong answer is
 * expensive in one direction or the other:
 *
 *   200                        -> exists. Pass.
 *   422, repo readable         -> DEFINITIVELY gone. The only answer that fails the gate. The
 *                                 "No commit found for SHA" wording is logged but not relied
 *                                 on: 422 on a well-formed 7-40 hex sha in a repo we can
 *                                 otherwise read has no other meaning, and pinning the verdict
 *                                 to an English sentence would make one GitHub copy edit turn
 *                                 this gate into a silent pass.
 *   422, repo NOT readable     -> inconclusive. Without knowing the repo is visible to us, a
 *                                 422 proves nothing about the commit.
 *   404                        -> inconclusive, NOT missing. On this endpoint 404 means the
 *                                 REPOSITORY is not found or not accessible (renamed, private,
 *                                 bad token) — a missing commit in a visible repo is 422.
 *                                 Conflating the two reports every token problem as tampering.
 *   401/403/429                -> inconclusive (auth or rate limit).
 *   5xx / thrown fetch         -> retried, then inconclusive.
 *
 * Retries cover only the transient classes; a 200 or a corroborated 422 is a final answer.
 *
 * @param {string} repo
 * @param {string} sha
 * @returns {Promise<{state: "resolved"|"missing"|"inconclusive", detail: string}>}
 */
async function resolveCommitUncached(repo, sha, { attempts = 3, backoffMs = 1000, sleep = defaultSleep } = {}) {
  let last = "no attempt made";
  for (let attempt = 1; attempt <= attempts; attempt++) {
    let response;
    try {
      response = await request(`${GITHUB_API}/repos/${repo}/commits/${sha}`, githubHeaders());
    } catch (error) {
      last = `request failed: ${describeError(error)}`;
      if (attempt < attempts) await sleep(backoffMs * attempt);
      continue;
    }

    if (response.status === 200) return { state: "resolved", detail: `GitHub resolves ${sha} in ${repo}` };

    const text = await response.text().catch(() => "");
    if (response.status === 422) {
      const worded = /No commit found for SHA/i.test(text) ? "recognised" : "UNRECOGNISED";
      if (await repositoryIsReadable(repo)) {
        return {
          state: "missing",
          detail: `GitHub: 422 (${worded} wording) for SHA ${sha} while ${repo} itself resolves — the commit is gone`,
        };
      }
      return {
        state: "inconclusive",
        detail: `GitHub returned 422 for SHA ${sha} but ${repo} itself is not readable, so this says nothing about the commit: ${firstLine(text)}`,
      };
    }
    if (response.status === 404) {
      return {
        state: "inconclusive",
        detail: `GitHub returned 404 for repository ${repo} — the repo is missing or not readable with these credentials; this is NOT evidence about the commit`,
      };
    }
    if (response.status === 401 || response.status === 403 || response.status === 429) {
      const remaining = response.headers.get("x-ratelimit-remaining");
      const rateLimited = remaining === "0" || response.status === 429;
      last = rateLimited
        ? `GitHub rate limit exhausted (HTTP ${response.status}, resets at ${resetAt(response)})`
        : `GitHub returned HTTP ${response.status}: ${firstLine(text)}`;
      // A rate limit does not clear inside a few seconds of backoff; do not burn the budget.
      if (rateLimited) return { state: "inconclusive", detail: last };
      if (attempt < attempts) await sleep(backoffMs * attempt);
      continue;
    }

    last = `GitHub returned HTTP ${response.status}: ${firstLine(text)}`;
    if (response.status >= 500 && attempt < attempts) {
      await sleep(backoffMs * attempt);
      continue;
    }
    return { state: "inconclusive", detail: last };
  }
  return { state: "inconclusive", detail: last };
}

/**
 * Memoised commit resolution. Every package of a release normally pins the SAME commit, so
 * checking all seven costs one GitHub call rather than seven — which is what makes the
 * all-packages sweep in --pre affordable.
 *
 * @type {Map<string, Promise<{state: "resolved"|"missing"|"inconclusive", detail: string}>>}
 */
const commitCache = new Map();

function resolveCommit(repo, sha) {
  const key = `${repo}@${sha}`;
  const hit = commitCache.get(key);
  if (hit) return hit;
  const pending = resolveCommitUncached(repo, sha);
  commitCache.set(key, pending);
  return pending;
}

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const firstLine = (text) => String(text).replace(/\s+/g, " ").slice(0, 200);
const describeError = (error) => (error instanceof Error ? `${error.name}: ${error.message}` : String(error));

/**
 * Escape text for the DATA part of a workflow command (`::error::<data>`), per GitHub's
 * workflow-command rules: `%` -> `%25`, CR -> `%0D`, LF -> `%0A`. `%` goes first, or the `%`
 * the other two introduce would itself be escaped. The runner reads the log line by line
 * BEFORE it parses a command, so an unescaped interior line break ends this command and lets
 * whatever follows print as a new one (LCLI-636). Property values (`title=`, `file=`) would
 * also need `:` and `,` escaped; nothing in this script prints a property, so this helper
 * deliberately does not claim to cover them.
 * @param {string} text
 */
const workflowCommandData = (text) => String(text).replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");

/**
 * Characters an `--acknowledge` reference may not contain: `%`, every C0 control (CR and LF
 * among them) and DEL. See parseArgs for why these are refused rather than escaped.
 */
// biome-ignore lint/suspicious/noControlCharactersInRegex: matching control characters is the point.
const UNSAFE_REFERENCE_CHARACTER = /[%\u0000-\u001f\u007f]/;

/**
 * Render a refused value so that none of its unsafe characters appears raw. JSON escapes CR,
 * LF and every other C0 control as a visible `\n` / `\uXXXX`; DEL, which JSON leaves raw, is
 * spelled out too. `%` stays a `%` here and becomes `%25` when the message is printed through
 * workflowCommandData, so the annotation shows it literally and the runner decodes nothing.
 * @param {string} value
 */
const renderRefusedValue = (value) => JSON.stringify(value).replace(/\u007f/g, "\\u007f");

function resetAt(response) {
  const reset = Number.parseInt(response.headers.get("x-ratelimit-reset") || "", 10);
  return Number.isFinite(reset) ? new Date(reset * 1000).toISOString() : "unknown";
}

// ---------------------------------------------------------------------------
// one package@version, end to end
// ---------------------------------------------------------------------------

/**
 * Why a readable SLSA statement does not bind the expected releasing source, or "" when it does
 * (DEC-331 (a5)). This is a plain STRING comparison of what the attestation says: no commit is
 * resolved and no repository is fetched, so the control's dangling commit stays a comparison and
 * never a dangling finding. Both expected values are shape-checked first, so an empty or
 * malformed comparand refuses instead of comparing as an empty string.
 *
 * @param {{repoUrl?: string, commit?: string}} provenance
 * @param {{repo: string, commit: string}} expected
 * @returns {string}
 */
function bindingViolation(provenance, expected) {
  if (!REPO_SLUG.test(expected.repo)) {
    return `the expected source repository ${JSON.stringify(expected.repo)} is not an owner/name slug`;
  }
  if (!COMMIT_SHA.test(expected.commit)) {
    return `the expected source commit ${JSON.stringify(expected.commit)} is not 40 lowercase hex`;
  }
  const expectedUrl = `https://github.com/${expected.repo}`;
  if (provenance.repoUrl !== expectedUrl) {
    return `the attestation names source repository ${JSON.stringify(provenance.repoUrl || "")}, not ${JSON.stringify(expectedUrl)}`;
  }
  if (provenance.commit !== expected.commit) {
    return `the attestation pins source commit ${JSON.stringify(provenance.commit || "")}, not ${expected.commit}`;
  }
  return "";
}

/**
 * Read the positive control and judge it against the source recorded beside it. `found` means the
 * attestation was read, bound its own pinned source, AND both negative controls were refused.
 *
 * @param {{name: string, version: string}} control
 * @returns {Promise<{spec: string, found: boolean, detail: string}>}
 */
async function checkControl(control) {
  const spec = `${control.name}@${control.version}`;
  const expected = { repo: CONTROL_SOURCE_REPO, commit: CONTROL_SOURCE_COMMIT };
  const read = await readProvenance(control.name, control.version);
  if (read.state !== "found") {
    return { spec, found: false, detail: `positive control FAILED: ${read.detail ?? read.state}` };
  }
  const violation = bindingViolation(read, expected);
  if (violation) {
    return {
      spec,
      found: false,
      detail: `positive control FAILED: its attestation does not bind its own pinned source ${CONTROL_SOURCE_REPO}@${CONTROL_SOURCE_COMMIT} (${violation})`,
    };
  }
  // NEGATIVE CONTROLS, in this SAME invocation. The control's own document, checked against a
  // deliberately wrong commit and a deliberately wrong repository, must be REFUSED BY THE
  // COMPARISON IT TARGETS. A non-empty refusal alone is not enough: if the repository comparison
  // were broken, the wrong-commit arm would still refuse on the repository and the control would
  // pass while the check cannot discriminate commits at all. So each arm's refusal is required to
  // name the value it was built to test.
  const wrongCommit = bindingViolation(read, { repo: CONTROL_SOURCE_REPO, commit: NEGATIVE_CONTROL_COMMIT });
  const wrongRepo = bindingViolation(read, { repo: `${CONTROL_SOURCE_REPO}-fork`, commit: CONTROL_SOURCE_COMMIT });
  const commitRefused = wrongCommit.startsWith("the attestation pins source commit");
  const repoRefused = wrongRepo.startsWith("the attestation names source repository");
  if (!commitRefused || !repoRefused) {
    return {
      spec,
      found: false,
      detail: `positive control FAILED: a negative control was not refused by the comparison it targets (mismatched commit: ${commitRefused ? "refused on the commit" : `not refused on the commit — ${wrongCommit || "PASSED"}`}; mismatched repository: ${repoRefused ? "refused on the repository" : `not refused on the repository — ${wrongRepo || "PASSED"}`}), so the source-binding check cannot refuse a mismatch and this run's G3 verdict is unproven`,
    };
  }
  return {
    spec,
    found: true,
    detail: `positive control: the attestation binds its own pinned source ${CONTROL_SOURCE_REPO}@${CONTROL_SOURCE_COMMIT}; the mismatched-commit and mismatched-repository negative controls were both refused`,
  };
}

/**
 * @param {string} name
 * @param {string} version
 * @param {string} expectedRepo the repository package.json names, for the mismatch warning only
 * @param {{repo: string, commit: string} | null} [expectations] the releasing source to bind to
 */
async function checkOne(name, version, expectedRepo, expectations = null) {
  const provenance = await readProvenance(name, version);
  const result = await checkProvenanceOne(provenance, name, version, expectedRepo, expectations);
  // B1 / fence 5b: a refused redirect ANYWHERE in the attestation read -- the primary endpoint, a
  // dist.attestations document, or the version-document fallback -- travels with the verdict, so
  // report() can fail it in --pre even when a readable signed entry supplied an outcome.
  if (provenance.state === "redirected" || provenance.redirected) {
    return {
      ...result,
      redirected: true,
      redirectDetail: provenance.redirectDetail ?? provenance.detail ?? result.detail,
    };
  }
  return result;
}

/**
 * @param {any} provenance the readProvenance answer
 * @param {string} name
 * @param {string} version
 * @param {string} expectedRepo the repository package.json names, for the mismatch warning only
 * @param {{repo: string, commit: string} | null} expectations the releasing source to bind to
 */
async function checkProvenanceOne(provenance, name, version, expectedRepo, expectations) {
  const base = { name, version, spec: `${name}@${version}` };

  if (provenance.state === "absent") return { ...base, outcome: OUTCOME.ABSENT, detail: provenance.detail };
  if (provenance.state === "unreadable") return { ...base, outcome: OUTCOME.UNREADABLE, detail: provenance.detail };
  // B1: carried as a flag, not a separate outcome, so --post (and the G3 gate) keeps base's
  // handling -- inconclusive, which G3 already fails through `unattested` -- while report()
  // promotes it to the failing `redirected` outcome in --pre, where base followed the redirect
  // and failed and this check must not be weaker.
  if (provenance.state === "redirected") {
    return { ...base, outcome: OUTCOME.INCONCLUSIVE, detail: provenance.detail, redirected: true };
  }
  if (provenance.state === "error") return { ...base, outcome: OUTCOME.INCONCLUSIVE, detail: provenance.detail };
  if (provenance.state === "mismatch") {
    const sources = provenance.sources ?? [];
    const only = sources.length === 1 ? sources[0] : undefined;
    // Cosmetic: a duplicate same-repo SLSA has two sources naming the same commit; show it.
    const namedCommits = [...new Set(sources.flatMap((source) => source.commits))];
    const record = {
      ...base,
      commit: namedCommits.length === 1 ? namedCommits[0] : undefined,
      repo: only?.repo ?? "",
      repoUrl: only?.repoUrl ?? "",
      outcome: OUTCOME.MISMATCH,
      detail: provenance.detail,
    };
    // DEC-331 (a5) FAIL-CLOSED, BEFORE THE DANGLING RESOLUTION: under the G3 gate the source
    // binding is final. Resolving a readable commit here would turn a MISMATCH into DANGLING,
    // which report() may WAIVE for --acknowledge; a G3 run must not be waivable that way, and the
    // answer is a finding about the attested source either way. --pre (no expectations) still
    // resolves, so a dangling commit there fails exactly as base did.
    if (expectations) return record;
    // NO WEAKER than before (LCLI-481): every readable gitCommit is still RESOLVED, against the
    // repository THAT statement names (a duplicate may name two). A definitive missing commit
    // fails the run even when the statement also has a shape problem; the shape problem alone
    // stays a mismatch (a warning outside the G3 gate, e.g. in --pre).
    // N3: a non-hex value is never put into a GitHub API path or read as a false dangling.
    for (const source of sources) {
      if (!source.repo) continue;
      for (const commit of source.commits) {
        if (!ATTESTED_COMMIT.test(commit)) continue;
        const resolution = await resolveCommit(source.repo, commit);
        if (resolution.state === "missing") {
          return { ...record, commit, repo: source.repo, outcome: OUTCOME.DANGLING, detail: resolution.detail };
        }
      }
    }
    return record;
  }
  if (provenance.state !== "found") {
    // Unreachable: every non-found arm returned above. Kept so the union narrows for the checker.
    return { ...base, outcome: OUTCOME.INCONCLUSIVE, detail: "provenance returned an unknown state" };
  }

  const { commit, repo, repoUrl, ref } = provenance;
  const record = { ...base, commit, repo, repoUrl, ref, repoMismatch: "" };

  if (!repo || !commit) {
    return {
      ...record,
      outcome: OUTCOME.UNREADABLE,
      detail: "provenance names no source repository to resolve against",
    };
  }
  if (expectedRepo && repo !== expectedRepo) {
    // Not a failure by itself: a rename or a legitimate fork looks exactly like this, and the
    // commit is still resolved against the repo the attestation itself names. The EXPLICIT
    // expectations below are the source binding, and they are strict.
    record.repoMismatch = `provenance names ${repo}, package.json names ${expectedRepo}`;
  }

  // DEC-331 (a5): bind the attested SOURCE by plain string comparison. This runs BEFORE the
  // baseline branch, so a release package at or below KNOWN_DANGLING_THROUGH (which --pre filters
  // out, but --post does not) still has to name the expected source to pass.
  if (expectations) {
    const violation = bindingViolation(record, expectations);
    if (violation) {
      return {
        ...record,
        outcome: OUTCOME.MISMATCH,
        detail: `did not bind to ${expectations.repo}@${expectations.commit}: ${violation}`,
      };
    }
  }

  // The accepted, unrepairable loss. Reported with the commit it pins, never failed on. Note
  // this branch is only reachable from --post: --pre filters baseline versions out before it
  // gets here (it lists them by version instead of fetching seven attestations apiece).
  if (isAtOrBelowBaseline(version)) {
    return {
      ...record,
      outcome: OUTCOME.BASELINE,
      detail: `pins ${commit} (${ref || "no ref"}); at or below the ${KNOWN_DANGLING_THROUGH} baseline destroyed by the 2026-09-10 rewrite — not re-checked, not failed`,
    };
  }

  const resolution = await resolveCommit(repo, commit);
  if (resolution.state === "resolved") return { ...record, outcome: OUTCOME.OK, detail: resolution.detail };
  if (resolution.state === "missing") return { ...record, outcome: OUTCOME.DANGLING, detail: resolution.detail };
  return { ...record, outcome: OUTCOME.INCONCLUSIVE, detail: resolution.detail };
}

// ---------------------------------------------------------------------------
// modes
// ---------------------------------------------------------------------------

/**
 * Published versions of a package, from its packument. Sorted by compareVersions, which leaves
 * X and X-rc.N in key order — --pre does its own ordering in groupReleases and needs none here.
 * @param {string} name
 */
async function publishedVersions(name) {
  return (await packumentVersions(name)).sort(compareVersions);
}

/**
 * The version keys of a package's abbreviated packument, in the registry's key order. Throws
 * RemoteUnavailableError for EVERY answer that is not "200 with a versions map" — including a
 * 404 for the whole package — so a caller can never mistake a registry that did not answer for
 * one that answered "no such version".
 *
 * @param {string} name
 * @returns {Promise<string[]>}
 */
async function packumentVersions(name) {
  let response;
  try {
    response = await request(`${REGISTRY}/${encodeURIComponent(name)}`, {
      accept: "application/vnd.npm.install-v1+json",
    });
  } catch (error) {
    throw new RemoteUnavailableError(`could not reach the registry for ${name}: ${describeError(error)}`);
  }
  if (!response.ok) {
    throw new RemoteUnavailableError(`could not read the packument for ${name}: HTTP ${response.status}`);
  }
  /** @type {any} — packument shape is the registry's, not ours; validated on the next line. */
  const body = await response.json().catch(() => null);
  const versions = body?.versions;
  if (!versions || typeof versions !== "object") {
    throw new RemoteUnavailableError(`the packument for ${name} carried no versions map`);
  }
  return Object.keys(versions);
}

/**
 * Is package@version on the registry at all? (LCLI-628; see NOT PUBLISHED IS NOT ABSENT.)
 *
 * Same shape as the GitHub side's "422 corroborated by the repository resolving": a VERSIONED
 * 404 is never believed on its own, because it looks the same whether the version is missing or
 * something between here and the registry is. It is believed only once a PACKAGE-level read has
 * answered and does not list the version either.
 *
 *   version document 200                         -> published
 *   version document 404, packument 200 without  -> not-published. The only way to get it.
 *   version document 404, packument 200 with     -> published (the package-level answer wins;
 *                                                   two reads of a propagating registry can
 *                                                   disagree for a while)
 *   version document 404, packument unreadable   -> unknown (thrown fetch, 5xx, a 404 for the
 *                                                   whole package, no versions map)
 *   version document anything else, or thrown    -> unknown
 *
 * `unknown` is NEVER not-published: see checkPublishedOne for what it does instead.
 *
 * @param {string} name
 * @param {string} version
 * @returns {Promise<{state: "published"|"not-published"|"unknown", detail: string}>}
 */
async function versionOnRegistry(name, version) {
  let response;
  try {
    response = await request(`${REGISTRY}/${encodeURIComponent(name)}/${encodeURIComponent(version)}`, {
      accept: "application/json",
    });
  } catch (error) {
    return { state: "unknown", detail: `the registry did not answer for ${name}@${version}: ${describeError(error)}` };
  }
  if (response.ok) return { state: "published", detail: `the registry serves ${name}@${version}` };
  if (response.status !== 404) {
    return { state: "unknown", detail: `the registry answered HTTP ${response.status} for ${name}@${version}` };
  }

  let versions;
  try {
    versions = await packumentVersions(name);
  } catch (error) {
    if (!(error instanceof RemoteUnavailableError)) throw error;
    return {
      state: "unknown",
      detail: `the registry answered 404 for ${name}@${version}, and a 404 alone is not proof of absence; the package-level read that would corroborate it failed: ${error.message}`,
    };
  }
  if (versions.includes(version)) {
    return {
      state: "published",
      detail: `the packument for ${name} lists ${version} (its version document did not answer yet)`,
    };
  }
  return {
    state: "not-published",
    detail: `the registry answered 404 for ${name}@${version}, and ${name}'s packument answers without it (${versions.length} version(s) listed)`,
  };
}

/**
 * --post pass 1 for one package@version: the attestation FIRST, then — only when it says `absent`
 * — whether the version exists at all (LCLI-628).
 *
 * WHY THIS ORDER, AND NOT EXISTENCE FIRST. An earlier revision of this fix asked for existence
 * first and returned `not-published` without reading the attestation. But the version document
 * and packument lag a publish (LCLI-460 measured the read API up to ~25 minutes behind), and a
 * partial publish is exactly when --post runs soonest after one. So a stale packument could say
 * "not listed" while the attestation was already readable — and a DANGLING pin was then reported
 * `not-published`, exit 0, never having been looked at (the LCLI-628 reviewer's F1, measured in
 * the stub; the pre-fix code said `dangling`, exit 1). The existence read can only ever REFINE an
 * attestation 404; it must never stand in front of the one finding this script fails on.
 *
 * @param {string} name
 * @param {string} version
 * @param {string} expectedRepo the repository package.json names, for the mismatch warning only
 * @param {{repo: string, commit: string} | null} [expectations] the releasing source to bind to
 */
async function checkPublishedOne(name, version, expectedRepo, expectations = null) {
  const result = await checkOne(name, version, expectedRepo, expectations);
  // Every answer other than `absent` stands as checkOne gave it: a readable attestation proves the
  // version exists, and an unreadable or unreachable one is already reported as such.
  if (result.outcome !== OUTCOME.ABSENT) return result;

  const existence = await versionOnRegistry(name, version);
  if (existence.state === "not-published") {
    return { name, version, spec: `${name}@${version}`, outcome: OUTCOME.NOT_PUBLISHED, detail: existence.detail };
  }
  // Existence unknown, and the attestation endpoint's 404 cannot say whether the version exists
  // either: neither `absent` (which asserts it is published) nor `not-published` (which asserts
  // it is not) is warranted.
  if (existence.state === "unknown") {
    return {
      ...result,
      outcome: OUTCOME.INCONCLUSIVE,
      detail: `could not confirm ${name}@${version} is on the registry (${existence.detail}), and the attestation endpoint's answer (${result.detail}) is the same for a version that was never published — so whether it is published without an attestation, or not published at all, is unknown`,
    };
  }
  return result;
}

/** The launcher plus every platform package it pins — this release's full package set. */
function releasePackages(options, manifest) {
  if (options.packages.length > 0) return options.packages;
  return [manifest.name, ...Object.keys(manifest.optionalDependencies ?? {})];
}

/**
 * The exact package@version set a Release run publishes (LCLI-625): every platform package at X
 * and the launcher at X-rc.N. The version is chosen by NAME, not by position or by whether a
 * --package override was given, so no path through --post can ask for the launcher at X.
 *
 * DEC-317 (a17): with `candidate`, the release staged the six platform packages only. The
 * launcher and alias are carried, exactly as packed, for P8c's publish at latest, so this gate
 * reads the platforms alone; the launcher's own attestation is P8c's to verify after it publishes.
 *
 * OCTX-867: with `promoted`, the stored-candidate route has already staged the launcher and alias
 * at X as well, so the gate reads ALL EIGHT packages at X: the six platform packages, the
 * launcher and the @opum-ai/lore alias. There is no X-rc.N on that route.
 *
 * @param {{launcherRc: string, packages: string[], candidate?: boolean, promoted?: boolean}} options
 * @param {{name: string, optionalDependencies?: Record<string, string>}} manifest
 * @param {string} version X
 * @returns {{name: string, version: string}[]}
 */
function postReleaseSpecs(options, manifest, version) {
  if (options.promoted) {
    const platforms = Object.keys(manifest.optionalDependencies ?? {});
    return [manifest.name, ...platforms, PROMOTED_ALIAS_PACKAGE].map((name) => ({ name, version }));
  }
  const rcVersion = `${version}-rc.${options.launcherRc}`;
  const names = releasePackages(options, manifest);
  if (options.candidate) {
    return names.filter((name) => name !== manifest.name).map((name) => ({ name, version }));
  }
  return names.map((name) => ({
    name,
    version: name === manifest.name ? rcVersion : version,
  }));
}

/**
 * The exact package@version set --pre checks for one release group (LCLI-627). Platform packages
 * are checked at X ONLY — never at an X-rc.N string, which no platform is ever published at — and
 * exactly once per release however many launcher versions it has, including a release whose
 * launcher packument holds only rcs. The launcher is checked at each version it actually has,
 * once each; it is chosen by NAME, as in postReleaseSpecs. X is the exact string groupReleases
 * derived (a prerelease X such as 1.0.0-beta.1 included), so a release with no rcs has every
 * package checked at that one string. An unparseable group is checked at every package too.
 *
 * @param {{release: string, parseable: boolean, launcherVersions: string[]}} group
 * @param {string[]} packages
 * @param {string} launcherName
 * @returns {{name: string, version: string}[]}
 */
function preReleaseSpecs(group, packages, launcherName) {
  if (!group.parseable) return packages.map((name) => ({ name, version: group.release }));
  /** @type {{name: string, version: string}[]} */
  const specs = [];
  for (const name of packages) {
    if (name === launcherName) {
      for (const version of group.launcherVersions) specs.push({ name, version });
    } else {
      specs.push({ name, version: group.release });
    }
  }
  return specs;
}

async function runPre(options, manifest) {
  const launcher = manifest.name;
  const packages = releasePackages(options, manifest);
  const all = await publishedVersions(launcher);

  // Group first, then decide baseline and window on RELEASES (LCLI-627). A release is at or below
  // the baseline exactly when its X is, and every launcher string of it (rcs included) goes with
  // it. isAtOrBelowBaseline reads X's numeric core, so a prerelease X of the baseline's own core
  // (0.6.0-beta.1) counts as at or below it, which is what semver precedence says too.
  const groups = groupReleases(all);
  const baselineGroups = groups.filter((g) => g.parseable && isAtOrBelowBaseline(g.release));
  const baseline = baselineGroups.flatMap((g) => g.launcherVersions);
  const unparseable = all.filter((v) => parseVersion(v) === null);
  const candidates = groups.filter((g) => !(g.parseable && isAtOrBelowBaseline(g.release)));
  // --limit counts releases, not version strings: three rcs of one release take one slot.
  const scanned = candidates.slice(-options.limit);
  const specs = scanned.flatMap((g) => preReleaseSpecs(g, packages, launcher));

  console.log(`--pre  re-verifying provenance already on the registry for ${launcher}`);
  console.log(
    `       ${all.length} published version(s) in ${groups.length} release(s); ${baselineGroups.length} release(s) at or below the ${KNOWN_DANGLING_THROUGH} baseline; ${candidates.length} release(s) to re-verify, taking the most recent ${scanned.length}: ${scanned.map((g) => g.release).join(", ") || "none"} — ${specs.length} package version(s)`,
  );
  console.log(
    "       per release X: the platform packages at X only (never at an X-rc.N string), the launcher at each version it has (X-rc.N and/or X), each exactly once; X is a version with only a trailing -rc.N stripped",
  );
  if (baseline.length > 0) {
    console.log(
      `       baseline set (provenance destroyed by the 2026-09-10 rewrite, unrepairable, listed not re-checked): ${baseline.join(", ")}`,
    );
  }
  if (unparseable.length > 0) {
    // Loudly, because the alternative is the silent skip an earlier revision had.
    console.log(
      `::warning::the registry lists ${unparseable.length} version(s) that are not semver-shaped: ${unparseable.join(", ")}. They are NOT assumed to be below the baseline — each is its own release, sorted after every semver-shaped one, and checked at that exact string for every package.`,
    );
  }

  const results = [];
  for (const spec of specs) {
    results.push(await checkOne(spec.name, spec.version, options.expectedRepo));
  }
  return { results, scannedVersions: scanned.length, notes: [] };
}

async function runPost(options, manifest) {
  const version = options.version || manifest.version;
  // verify-versions has already asserted every manifest shares X and that root's
  // optionalDependencies pin it exactly. The Release run publishes those six platform packages
  // at X and the launcher at X-rc.N (LCLI-621), so THAT is the set this release published —
  // not the launcher at X, which scripts/promote-latest.mjs publishes later (LCLI-625).
  const specs = postReleaseSpecs(options, manifest, version);
  const rcVersion = `${version}-rc.${options.launcherRc}`;
  const launcherFinal = `${manifest.name}@${version}`;

  console.log(
    `--post checking the provenance this release just produced: ${specs.length} package(s): ${specs.map((s) => `${s.name}@${s.version}`).join(", ")}`,
  );
  // Printed on every run, so an operator reading a not-published warning can see the input that
  // chose its lead cause without going back to the workflow run (LCLI-635). On the promoted
  // route there is no release.yml publish job input: the promote/alias stages are the writers.
  if (!options.promoted) {
    console.log(
      `       needs.publish.result was '${options.publishResult}', which decides the lead cause of the not-published warning below, if any (LCLI-635)`,
    );
  }
  // Said on every run, in the log and the job summary, so the absence of a launcher@X row is
  // never read as that launcher having been checked and found clean (OPAG-127 wording).
  const notes = options.promoted
    ? [
        `On the promoted route ALL EIGHT packages are checked at X here: the six platform packages, the launcher ${manifest.name}, and the alias ${PROMOTED_ALIAS_PACKAGE}. No X-rc.N exists on this route: the promote and alias jobs staged the launcher and alias at X with --provenance at the dispatch GITHUB_SHA, and their step 0 refuses unless that dispatch GITHUB_SHA equals the candidate commit S (DEC-317 (a47): M == S). Every package's SLSA statement must bind ${options.expectRepo}@${options.expectCommit} (DEC-331 (a5)).`,
      ]
    : [
        `${launcherFinal} is NOT checked here, because this run does not publish it: the Release run stages the launcher as ${rcVersion}, and scripts/promote-latest.mjs will publish ${launcherFinal} later with --tag latest, outside the CI OIDC path, so it will carry no provenance. It will be provenance-missing, byte-bound to the qualified rc: before that publish, promote-latest.mjs will require the equivalence gate to find it identical to the qualified ${rcVersion} once ${rcVersion} is substituted for ${version}, and its sha256 to equal finalTarball.sha256 in the pass-1 qualification receipt, which does not exist yet when this check runs. That binding is not a substitute for provenance, which attests where and from what the bytes were built (workflow, commit, runner). Restoring provenance on that final publish is opum-agent's OPAG-127, for both CLIs.`,
      ];
  for (const note of notes) console.log(`       ${note}`);

  // THE POSITIVE CONTROL, READ FIRST (DEC-331, G3). It proves the attestation reader works in THIS
  // run, before any verdict about this release depends on it. It is judged against its OWN recorded
  // pinned source (see the header), never this release's expectations, and its pinned commit is
  // never resolved. The mismatched-commit and mismatched-repository negative controls run in this
  // SAME invocation; if either passes, the run fails below because the check cannot refuse a
  // mismatch. A control that cannot be read also fails the run.
  /** @type {{spec: string, found: boolean, detail: string} | null} */
  let control = null;
  if (options.control) {
    control = await checkControl(options.control);
    console.log(`${(control.found ? "control-ok" : "control-failed").padEnd(12)} ${control.spec}  ${control.detail}`);
  }
  if (options.requireAttestations) {
    console.log(
      "       --require-attestations: a package of this release with NO attestation FAILS this run (DEC-331, G3); under trusted publishing the same finding was only a warning (LCLI-482).",
    );
    console.log(
      `       --require-attestations source binding: every release package must name ${options.expectRepo}@${options.expectCommit} in its SLSA statement (DEC-331 (a5)); the comparison is a string comparison, never a commit resolution.`,
    );
  }

  // DEC-331 (a5): the source every release package must bind. Present only when the caller gave
  // both expectations; --require-attestations refuses at startup without them, so this is never a
  // silent skip on the G3 route.
  const expectations =
    options.expectRepo && options.expectCommit ? { repo: options.expectRepo, commit: options.expectCommit } : null;

  // PASS 1 — no waiting. Ask every package once: what does its attestation say, and, only when
  // that is a 404, is it on the registry at all (LCLI-628). A `not-published` result is final here — pass 2 only ever
  // revisits `absent`, which now means "published, no attestation yet" and nothing else.
  const results = [];
  for (const spec of specs) {
    results.push(await checkPublishedOne(spec.name, spec.version, options.expectedRepo, expectations));
  }

  // PASS 2 — propagation grace, but ONLY when it can possibly pay out. Attestations lag the
  // registry read API the same way tarballs do (LCLI-460: 0.5.0 took ~25 minutes), so a
  // genuinely attested release could be reported unattested purely because the check was
  // fast. But if NOT ONE package of this release has an attestation, the release was not
  // attested at all — the structural case with LCLI-482 open — and polling would burn the
  // whole window to re-learn what pass 1 already established. Each package that does wait
  // gets its OWN deadline; an earlier revision shared one across all seven, so the first
  // package could consume the entire window and leave the rest no grace at all.
  // A version that is not on the registry gets no window at all (LCLI-628): there is no
  // attestation propagating for a version nobody published, however many siblings are attested.
  // `commit` is absent on the early-return arms (provenance absent/unreadable/error), which
  // is precisely the case this asks about: no commit means not attested. Reading a property
  // that only some union arms carry is intentional here, not an oversight.
  const anyAttested = results.some((r) => Boolean(/** @type {any} */ (r).commit));
  // With --require-attestations the window runs even when NOTHING is attested: under LCLI-482 that
  // case could only mean "the release was never attested", but a DEC-331 stage always asks for
  // `--provenance`, so it is the attestation read API lagging (LCLI-460) -- exactly what the window
  // exists to absorb. Without the flag the old shortcut stays: waiting would re-learn LCLI-482.
  const waitingPays = anyAttested || Boolean(options.requireAttestations);
  if (options.waitSeconds > 0 && waitingPays) {
    for (let i = 0; i < results.length; i++) {
      if (results[i]?.outcome !== OUTCOME.ABSENT) continue;
      // Each result carries its OWN version: the launcher's is X-rc.N, the platforms' X.
      const name = results[i]?.name ?? "";
      const specVersion = results[i]?.version ?? "";
      const deadline = Date.now() + options.waitSeconds * 1000;
      while (Date.now() < deadline) {
        const remaining = Math.ceil((deadline - Date.now()) / 1000);
        console.log(
          `       ${name}@${specVersion}: no attestation yet${anyAttested ? ", but other packages in this release have one" : " (the attestation read API can lag a stage the way it lags a tarball, LCLI-460)"}; ${remaining}s of its propagation window left`,
        );
        await defaultSleep(Math.min(15000, Math.max(1000, deadline - Date.now())));
        // specVersion, NOT the release's X: for the launcher that would retry a version this
        // run never published. Pinned by the lagging-launcher test (LCLI-625 review).
        const retry = await checkOne(name, specVersion, options.expectedRepo, expectations);
        results[i] = retry;
        if (retry.outcome !== OUTCOME.ABSENT) break;
      }
    }
  } else if (options.waitSeconds > 0) {
    console.log(
      `       not one package of this release carries an attestation, so there is nothing propagating to wait for — skipping the ${options.waitSeconds}s window rather than spending it to re-learn that.`,
    );
  }

  return { results, scannedVersions: 1, notes, control };
}

// ---------------------------------------------------------------------------
// reporting
// ---------------------------------------------------------------------------

/**
 * @param {{results: any[], scannedVersions: number, notes: string[], control?: {spec: string, found: boolean, detail: string} | null}} checked
 * @param {string} mode
 * @param {{acknowledge: string, publishResult: string, requireAttestations?: boolean, promoted?: boolean, expectRepo?: string, expectCommit?: string}} options
 */
function report(checked, mode, options) {
  const { results, scannedVersions } = checked;
  const acknowledged = options.acknowledge.length > 0;
  // DEC-331 (G3): the positive control and the required-attestation rule are both decided here, so
  // the log's last words and the exit code cannot disagree with the summary.
  const requiresAttestations = Boolean(options.requireAttestations);
  // DEC-331 (a5): expectations are given as a pair (parseArgs refuses them apart), so their
  // presence is what makes a source mismatch a FAILURE, whether or not the caller also passed the
  // flag. A caller that names the expected source must not get a warning for a different one.
  const bindingExpected = Boolean(options.expectRepo && options.expectCommit);
  const controlFailed = Boolean(checked.control && !checked.control.found);

  // B1 / fence 5b: in --pre a refused redirect on ANY attestation read is a FAILING finding, not
  // the inconclusive warning it stays in --post. Promote an inconclusive one to its own outcome,
  // and keep every redirected result in a failing set even when a readable signed entry supplied
  // a more specific outcome (ok/dangling/mismatch). --post is unchanged: its redirect stays
  // inconclusive and G3 still fails it through `unattested`.
  if (mode === "pre") {
    for (const r of results) {
      if (r.redirected && r.outcome === OUTCOME.INCONCLUSIVE) r.outcome = OUTCOME.REDIRECTED;
    }
  }

  /** @type {string[]} */
  const summary = [];
  for (const r of results) {
    if (acknowledged && r.outcome === OUTCOME.DANGLING) r.outcome = OUTCOME.ACKNOWLEDGED;
    // One stable line per package: outcome first so a log is greppable and a test can assert
    // on it without parsing prose.
    console.log(`${String(r.outcome).padEnd(12)} ${r.spec}  ${r.detail}`);
    if (r.repoMismatch) console.log(`::warning::${r.spec}: ${r.repoMismatch}`);
    summary.push(`| \`${r.outcome}\` | \`${r.spec}\` | ${r.commit ? `\`${r.commit}\`` : "—"} | ${r.detail} |`);
  }

  const dangling = results.filter((r) => r.outcome === OUTCOME.DANGLING);
  const waived = results.filter((r) => r.outcome === OUTCOME.ACKNOWLEDGED);
  const absent = results.filter((r) => r.outcome === OUTCOME.ABSENT);
  // B1 / fence 5b: --pre fails every redirected read; --post keeps base's handling (G3 fails it
  // through `unattested`, and outside G3 it stays a warning).
  const redirected = mode === "pre" ? results.filter((r) => r.redirected === true) : [];
  // DEC-331 (G3): under --require-attestations, a version that does not DEMONSTRATE a readable
  // attestation fails the run. That is `absent` (published, none), `not-published` (not on the
  // registry at all, so none to read), and `unreadable`/`inconclusive` (the check could not read
  // one). A dangling attestation is NOT in this set: it has one, and it fails on its own rule
  // above. Passing any of these would be a gate certifying provenance it never saw.
  const unattested = requiresAttestations
    ? results.filter(
        (r) =>
          r.outcome === OUTCOME.ABSENT ||
          r.outcome === OUTCOME.NOT_PUBLISHED ||
          r.outcome === OUTCOME.UNREADABLE ||
          r.outcome === OUTCOME.INCONCLUSIVE ||
          r.outcome === OUTCOME.REDIRECTED,
      )
    : [];
  const notPublished = results.filter((r) => r.outcome === OUTCOME.NOT_PUBLISHED);
  // DEC-331 (a5): a readable attestation that does not bind the expected source. It is NOT folded
  // into `unattested` (it HAS an attestation; the failure is the source it names), so it gets its
  // own error text and its own summary verdict. Outside --require-attestations it is a warning:
  // --pre scans many releases, which no single expected commit can bind.
  const mismatched = results.filter((r) => r.outcome === OUTCOME.MISMATCH);
  const inconclusive = results.filter((r) => r.outcome === OUTCOME.INCONCLUSIVE || r.outcome === OUTCOME.UNREADABLE);

  // NOTHING CHECKED IS NOT A PASS. Reachable if the packument shape changes, the package is
  // renamed, or the baseline is raised to the current version — after which a silent "passed"
  // would be a gate reporting success for work it never did.
  const verifiedNothing = results.length === 0;
  if (verifiedNothing) {
    console.log(
      `::warning::the ${mode} provenance check verified ZERO package versions${scannedVersions === 0 ? " (no version was in scope)" : ""}. This is NOT a pass: no attestation was inspected and no commit was resolved. Check that the package name still resolves on the registry and that KNOWN_DANGLING_THROUGH has not been raised past every published version.`,
    );
  }

  for (const r of dangling) {
    console.log(
      `::error::${r.spec} carries SLSA provenance pinning commit ${r.commit}, which the live GitHub API says does not exist in ${r.repo}. That is the LCLI-481 failure mode: on npmjs.com this reads as tampering, and it cannot be repaired after the fact because the attestation is signed and the version cannot be republished. Something rewrote this repository's history after that release. THIS WILL NOT CLEAR ON ITS OWN and it blocks publish. The two sanctioned ways forward, both of which leave a record (deleting or neutering this job does not): (1) to release now, re-dispatch with the 'acknowledge_dangling_provenance' input set to the task id tracking this loss — a per-dispatch waiver, not a suppression; (2) once the loss is accepted and recorded on a task, raise KNOWN_DANGLING_THROUGH in scripts/release-provenance.mjs to cover these versions in a commit citing that task. Do not raise it merely to make this green.`,
    );
  }
  for (const r of redirected) {
    // DISTINCT FROM AN INCONCLUSIVE WARNING (B1 / fence 5b). An attestation read was redirected,
    // and this check refused to follow it: following base's redirect is what let this check pass
    // where base failed. A redirect is not "could not determine" -- it is a refusal, and in --pre
    // it fails even when a readable entry supplied an outcome.
    console.log(
      `::error::${r.spec}: an attestation read was redirected, and this check REFUSES to follow a redirect (B1). ${r.redirectDetail ?? r.detail}. Following it would move the provenance read off the endpoint this check pins, so the attestation behind it was never read, and a run that never read it cannot certify the release. Re-run once the endpoint answers in place; do not treat this as propagation.`,
    );
  }
  if (waived.length > 0) {
    // options.acknowledge is safe raw here only because parseArgs refuses %, CR, LF and every
    // other control character in it (LCLI-636). Relax that refusal and this line must escape.
    console.log(
      `::warning::${waived.length} DANGLING provenance finding(s) were waived for this dispatch against reference "${options.acknowledge}": ${waived.map((r) => r.spec).join(", ")}. The commits they pin are still gone and this waiver does not persist — the next run fails again unless KNOWN_DANGLING_THROUGH is raised in a commit citing that reference.`,
    );
  }
  if (controlFailed && checked.control) {
    // THE CONTROL FAILS THE RUN, AND ITS MESSAGE MUST NOT BE READ AS A FINDING ABOUT THE RELEASE.
    // It is a published version whose attestation is known to be present and pinned to its own
    // recorded source; if this run cannot read or bind THAT one, no `absent` or mismatch verdict
    // below is trustworthy -- the reader, the registry's answer, or the binding check is what is
    // broken. Refusing here is the point of having a control at all.
    console.log(
      `::error::the positive control ${checked.control.spec} failed in this run (${checked.control.detail}). It is a published version whose attestation is known to be present and bound to its own pinned source, so this is a defect in the READER, in the registry's answer, or in the BINDING CHECK, NOT a finding about this release: with the control unproven, no verdict below about this release's attestations can be trusted. Nothing about this release was verified; re-dispatch once the registry's attestation endpoint answers and the control binds its own pin for ${checked.control.spec}.`,
    );
  }
  if (unattested.length > 0) {
    // NOT the LCLI-482 warning: that one explains a manual publish with no attestation and calls it
    // expected. Every version this release staged was staged with `--provenance`, so a missing
    // attestation here means the OIDC exchange failed and npm silently fell back to the stage
    // token -- or the check could not read the registry, which is not a pass either.
    if (options.promoted) {
      console.log(
        `::error::${unattested.length} package version(s) of this release did not DEMONSTRATE a provenance attestation: ${unattested.map((r) => `${r.spec} (${r.outcome})`).join(", ")}. Every version here was staged with provenance (DEC-331), so under G3 this fails the run: the stage fallback can stage a version WITHOUT provenance and exit 0. One exception is honest but still red: a version the registry does not list yet may be the read API lagging a promote/alias stage that did complete (LCLI-460), so re-dispatch THIS finalize run once propagation completes. Until then finalize must not create the tag or cut the release.`,
      );
    } else {
      console.log(
        `::error::${unattested.length} package version(s) of this release did not DEMONSTRATE a provenance attestation: ${unattested.map((r) => `${r.spec} (${r.outcome})`).join(", ")}. Every version here was staged with 'npm stage publish --provenance' (DEC-331), so under G3 this fails the run rather than being the LCLI-482 gap it was under trusted publishing: npm attempts the OIDC exchange first and silently falls back to the configured stage token when it fails, which stages the version WITHOUT provenance and exits 0. One exception is honest but still red: a version the registry does not list yet may be the read API lagging a publish that did succeed (LCLI-460), so re-dispatch THIS verify run once propagation completes. Until then, 'latest' must not move: scripts/promote-latest.mjs is what would move it.`,
      );
    }
  } else if (absent.length > 0) {
    console.log(
      `::warning::${absent.length} package(s) in this ${mode} check have NO provenance attestation: ${absent.map((r) => r.spec).join(", ")}. This is expected and is not a gate failure — OIDC trusted publishing is broken for this repository (LCLI-482, still OPEN), so releases go out through the manual scripts/publish-release.sh path, which cannot mint an attestation. It is recorded on every release run rather than passed over silently: these versions ship without verifiable provenance, and that is a standing gap, not a resolved one.`,
    );
  }
  if (notPublished.length > 0) {
    // Deliberately NOT the LCLI-482 text above: that explains a published version with no
    // attestation, and these versions are not published at all (LCLI-628).
    //
    // WHICH CAUSE LEADS IS DECIDED BY THE PUBLISH JOB'S OWN RESULT (LCLI-635), passed in by
    // release.yml. Leading with a partial publish on a run whose publish job SUCCEEDED names a
    // cause that cannot be true and prescribes a resume that cannot help: the packages are on the
    // registry, and what has not caught up is the read API (LCLI-460).
    const specs = notPublished.map((r) => r.spec).join(", ");
    const publishSucceeded = options.publishResult === "success";
    const cause = options.promoted
      ? "The registry does not list a package promote/alias reported complete: on this route the promote and alias jobs are the writers and no release.yml publish job result applies here. The registry read API can lag a completed promote/alias stage (LCLI-460); re-dispatch THIS finalize run once propagation completes."
      : publishSucceeded
        ? `The cause is the registry read API lagging a publish that did succeed (LCLI-460). needs.publish.result: success is what settles that: the publish job finished green, so every one of these versions is on the registry — published by this run, or found there with matching bytes by its own skip check — and no PARTIAL PUBLISH can leave a version a green publish job put there. The publish job's read-back step reports the same lag when a package is not yet visible inside its window, and re-reading the registry later is what clears this: re-running the publish job cannot, because its skip check either finds each package and does nothing, or hits the same lag and fails on the publish conflict.`
        : `The likely cause is a PARTIAL PUBLISH — the publish job did not succeed (needs.publish.result: ${options.publishResult}), and a publish that stops partway leaves exactly this. release.yml publishes the platform packages first and the launcher X-rc.N last, so a job that dies partway leaves the launcher unpublished. The one other explanation is the registry read API lagging a publish that did succeed (LCLI-460): a job can still go red after its last package went out, because the read-back step reports a lagging package and exits 0 but a content mismatch there fails it, so the publish job's log is where the two are told apart. The sanctioned resume is "Re-run failed jobs" on the same run.`;
    console.log(
      `::warning::${notPublished.length} package version(s) this ${mode} check expected are NOT ON THE REGISTRY: ${specs}. This is not a missing attestation, and LCLI-482 does not explain it: each package's packument answered and does not list that version. ${cause} No propagation window was spent waiting on these: there is no attestation to wait for on a version the registry does not list. ${requiresAttestations ? "Under --require-attestations (DEC-331, G3) this FAILS the run: a version the registry does not list demonstrates no attestation." : "This check does not fail the run."}`,
    );
  }
  for (const r of inconclusive) {
    console.log(
      `::warning::${r.spec}: provenance could NOT be determined — ${r.detail}. This is a failure to check, not a failed check: it is explicitly not being reported as a dangling commit. ${requiresAttestations ? "Under --require-attestations (DEC-331, G3) it FAILS the run: this gate certifies a provenance it never saw, so it must not certify at all." : "It is not failing the run."}`,
    );
  }
  if (mismatched.length > 0) {
    // DEC-331 (a5). This is not "no attestation": the attestation is readable and names a source.
    // It names a DIFFERENT source, so the release this run proved is not the release the
    // attestation describes. A string comparison cannot be repaired by resolving the commit.
    if (bindingExpected) {
      console.log(
        `::error::${mismatched.length} package version(s) of this release did not BIND the expected source ${options.expectRepo}@${options.expectCommit} (DEC-331 (a5)): ${mismatched.map((r) => `${r.spec} (${r.detail})`).join(", ")}. The comparison is a plain string comparison of what the attestation says; resolving the commit cannot change it. A release whose provenance names another repository, another commit, another predicate type, or more than one SLSA statement is not the release this run proved, so 'latest' must not move.`,
      );
    } else {
      console.log(
        `::warning::${mismatched.length} package version(s) did not bind a source: ${mismatched.map((r) => `${r.spec} (${r.detail})`).join(", ")}. No --expect-repo/--expect-commit was given, so this is not a gate failure in this ${mode} check; it is reported because a readable attestation whose source cannot be trusted must never be read as a clean one.`,
      );
    }
  }

  writeStepSummary(mode, summary, {
    dangling,
    waived,
    absent,
    notPublished,
    mismatched,
    redirected,
    bindingExpected,
    verifiedNothing,
    acknowledge: options.acknowledge,
    // The same discriminator the warning above leads with, so the summary cannot contradict the
    // log line an operator read first (LCLI-635).
    publishResult: options.publishResult,
    promoted: Boolean(options.promoted),
    notes: checked.notes,
    // DEC-331 (G3), both of which can be the reason this run is red.
    control: checked.control ?? null,
    unattested,
  });

  return dangling.length > 0 ||
    unattested.length > 0 ||
    controlFailed ||
    redirected.length > 0 ||
    (bindingExpected && mismatched.length > 0)
    ? 1
    : 0;
}

function writeStepSummary(mode, rows, state) {
  if (!process.env.GITHUB_STEP_SUMMARY) return;
  const controlRow = state.control
    ? `| \`${state.control.found ? "control-ok" : "control-failed"}\` | \`${state.control.spec}\` | — | ${state.control.detail} |`
    : null;
  const verdict =
    state.control && !state.control.found
      ? `**FAILED** — the positive control ${state.control.spec} failed (it must carry a readable attestation bound to its own pinned source), so no verdict here about this release can be trusted (DEC-331, G3).`
      : state.verifiedNothing
        ? "**VERIFIED NOTHING** — zero package versions were in scope. Not a pass; see the job log."
        : state.dangling.length > 0
          ? `**FAILED** — ${state.dangling.length} attestation(s) pin a commit GitHub cannot resolve (LCLI-481).`
          : state.redirected.length > 0
            ? `**FAILED** — ${state.redirected.length} package version(s) redirected the attestation read, and this check refuses to follow a redirect (B1): ${state.redirected.map((r) => `\`${r.spec}\``).join(", ")}.`
            : state.mismatched.length > 0 && state.bindingExpected
              ? `**FAILED** — ${state.mismatched.length} package version(s) did not bind the expected source (DEC-331, a5): ${state.mismatched.map((r) => `\`${r.spec}\` (${r.outcome})`).join(", ")}.`
              : state.unattested.length > 0
                ? `**FAILED** — ${state.unattested.length} package version(s) did not demonstrate a provenance attestation (DEC-331, G3): ${state.unattested.map((r) => `\`${r.spec}\` (${r.outcome})`).join(", ")}.`
                : state.waived.length > 0
                  ? `**WAIVED for this dispatch** against "${state.acknowledge}" — ${state.waived.length} dangling finding(s) are still dangling.`
                  : state.notPublished.length > 0
                    ? `Passed, but ${state.notPublished.length} package version(s) this release should have published are **NOT ON THE REGISTRY** — ${
                        state.promoted
                          ? "the registry does not list a package promote/alias reported complete (the promote and alias jobs are the writers on this route, so no release.yml publish job result applies); this may be the registry read API lagging (LCLI-460)"
                          : state.publishResult === "success"
                            ? "the publish job succeeded, so this is the registry read API lagging (LCLI-460)"
                            : `the publish job did not succeed (needs.publish.result: ${state.publishResult}), so this is most likely a partial publish`
                      }; see the job log. That is not a missing attestation${state.absent.length > 0 ? `; separately, ${state.absent.length} published package(s) ship no provenance at all (LCLI-482, open)` : ""}.`
                    : state.absent.length > 0
                      ? `Passed, with ${state.absent.length} package(s) shipping no provenance at all (LCLI-482, open).`
                      : "Passed.";
  const lines = [
    `### Release provenance (${mode})`,
    "",
    "| outcome | package | pinned commit | detail |",
    "| --- | --- | --- | --- |",
    ...(controlRow ? [controlRow] : []),
    ...rows,
    "",
    verdict,
    "",
    ...state.notes.flatMap((note) => [note, ""]),
  ];
  try {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${lines.join("\n")}\n`);
  } catch {
    // A summary that cannot be written must never change the verdict.
  }
}

// ---------------------------------------------------------------------------
// entry point
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  /** @type {{ mode: string, limit: number, waitSeconds: number, version: string, launcherRc: string, publishResult: string, acknowledge: string, expectedRepo: string, expectRepo: string, expectCommit: string, packages: string[], requireAttestations: boolean, candidate: boolean, promoted: boolean, control: {name: string, version: string} | null }} */
  const options = {
    mode: "",
    limit: 10,
    waitSeconds: 0,
    version: "",
    launcherRc: "",
    publishResult: "",
    acknowledge: "",
    expectedRepo: "",
    expectRepo: "",
    expectCommit: "",
    packages: [],
    requireAttestations: false,
    candidate: false,
    promoted: false,
    control: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--pre" || arg === "--post") {
      if (options.mode) throw new Error("--pre and --post are mutually exclusive");
      options.mode = arg.slice(2);
    } else if (arg === "--limit") {
      options.limit = Number.parseInt(argv[++i] ?? "", 10);
      if (!Number.isFinite(options.limit) || options.limit < 1) throw new Error("--limit needs a positive integer");
    } else if (arg === "--wait-seconds") {
      // REFUSED BY GRAMMAR, NOT PARSED (LCLI-634). See WAIT_SECONDS_GRAMMAR: parseInt turned
      // 30m, 08 and 1e3 into 30, 8 and 1 without a word. The refusal names the grammar and shows
      // the value escaped, before any request is made, and is applied here rather than only in
      // release.yml so a hand-run `--wait-seconds` cannot reintroduce the silent misread.
      const raw = argv[++i] ?? "";
      if (!WAIT_SECONDS_GRAMMAR.test(raw)) {
        throw new Error(
          `--wait-seconds must be a whole number of seconds (0 to 999999999, no leading zero); got ${renderRefusedValue(raw)}`,
        );
      }
      options.waitSeconds = Number(raw);
    } else if (arg === "--version") {
      options.version = argv[++i] ?? "";
      if (!options.version) throw new Error("--version needs a value");
    } else if (arg === "--launcher-rc") {
      // N in X-rc.N, the launcher version this Release run staged. Same rule as release.yml's
      // own launcher_rc checks: a positive integer with no leading zero. Fail closed — a
      // malformed N would otherwise check a launcher version nobody published (LCLI-625).
      const rc = argv[++i] ?? "";
      if (!/^[1-9][0-9]*$/.test(rc)) {
        throw new Error(`--launcher-rc must be a positive integer with no leading zero (X-rc.N, N >= 1); got '${rc}'`);
      }
      options.launcherRc = rc;
    } else if (arg === "--publish-result") {
      // needs.publish.result, passed through verbatim (LCLI-635). Ends are trimmed so a shell's
      // trailing newline is accepted -- the same tolerance --acknowledge has -- but the value
      // itself must then be exactly one of the four, so nothing else can reach the wording.
      const raw = (argv[++i] ?? "").trim();
      if (!PUBLISH_RESULTS.has(raw)) {
        throw new Error(
          `--publish-result must be one of ${[...PUBLISH_RESULTS].join(", ")} (release.yml passes needs.publish.result); got ${renderRefusedValue(raw)}`,
        );
      }
      options.publishResult = raw;
    } else if (arg === "--expect-repo") {
      // DEC-331 (a5): the releasing repository. A strict owner/name slug, so an empty or
      // malformed comparand refuses here rather than at the comparison.
      const raw = (argv[++i] ?? "").trim();
      if (options.expectRepo) throw new Error("--expect-repo was given twice");
      if (!REPO_SLUG.test(raw)) {
        throw new Error(
          `--expect-repo must be an owner/name repository slug (for example opum-ai/opum-context); got ${renderRefusedValue(raw)}`,
        );
      }
      options.expectRepo = raw;
    } else if (arg === "--expect-commit") {
      // DEC-331 (a5): the PROVEN head commit the release was staged from, as 40 lowercase hex.
      const raw = (argv[++i] ?? "").trim();
      if (options.expectCommit) throw new Error("--expect-commit was given twice");
      if (!COMMIT_SHA.test(raw)) {
        throw new Error(
          `--expect-commit must be a 40-character lowercase hex git commit SHA; got ${renderRefusedValue(raw)}`,
        );
      }
      options.expectCommit = raw;
    } else if (arg === "--require-attestations") {
      // DEC-331 (G3). Presence-only: no value. Its one rule -- a positive control in the SAME run --
      // is enforced after the loop, because --control may appear on either side of it.
      if (options.requireAttestations) throw new Error("--require-attestations was given twice");
      options.requireAttestations = true;
    } else if (arg === "--control") {
      // NAME@VERSION of a published package whose attestation is known to be present. Split at the
      // LAST `@`, because a scoped name starts with one. Refused, not escaped, if it carries
      // anything that could forge a workflow command: the spec is printed in the log line below.
      const raw = (argv[++i] ?? "").trim();
      const at = raw.lastIndexOf("@");
      const name = at > 0 ? raw.slice(0, at) : "";
      const version = at > 0 ? raw.slice(at + 1) : "";
      if (!name || !version || /\s/.test(raw) || UNSAFE_REFERENCE_CHARACTER.test(raw)) {
        throw new Error(
          `--control needs a NAME@VERSION of a published package (for example @opum-ai/lore@0.6.0); got ${renderRefusedValue(raw)}`,
        );
      }
      options.control = { name, version };
    } else if (arg === "--candidate") {
      // DEC-317 (a17): the release staged the six platform packages only; the launcher and
      // alias are carried for P8c and are not part of this post-approval gate.
      options.candidate = true;
    } else if (arg === "--promoted") {
      // OCTX-867: the post-promotion G3 read over all eight packages at X (six platforms, the
      // launcher and @opum-ai/lore). Post-only, mutually exclusive with --candidate, and requires
      // --require-attestations so --control and both source expectations stay mandatory.
      if (options.promoted) throw new Error("--promoted was given twice");
      options.promoted = true;
    } else if (arg === "--package") {
      const name = argv[++i] ?? "";
      if (!name) throw new Error("--package needs a value");
      options.packages.push(name);
    } else if (arg === "--acknowledge") {
      // Deliberately NOT a boolean. A bare "--yes I know" flag would be indistinguishable in
      // the log from a gate nobody read; requiring a reference means the waiver names the
      // record it is accountable to.
      options.acknowledge = (argv[++i] ?? "").trim();
      if (!options.acknowledge) throw new Error("--acknowledge needs a reference (the task id tracking the loss)");
      // REFUSED, NOT ESCAPED (LCLI-636). This is the `acknowledge_dangling_provenance` dispatch
      // input, echoed inside `::warning::` lines and the job summary. An API dispatch can carry
      // an interior line break, which would end that command and let the rest of the value print
      // as a forged `::error::` (or any other) workflow command, and a literal `%0A` would be
      // decoded by the runner into the same break. A reference is a task id: no legitimate one
      // contains any of these characters. Refusing here, before any request is made or any
      // annotation printed, makes every later print site safe by construction instead of relying
      // on each one remembering to escape. The refusal itself shows the value escaped. Only the
      // ENDS are trimmed above, so a shell's trailing newline is still accepted.
      if (UNSAFE_REFERENCE_CHARACTER.test(options.acknowledge)) {
        throw new Error(
          `--acknowledge must be a single-line reference (the task id tracking the loss) containing no '%' and no control characters such as CR or LF; got ${renderRefusedValue(options.acknowledge)}`,
        );
      }
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  if (!options.mode) throw new Error("one of --pre or --post is required");
  if (options.promoted && options.mode !== "post") {
    throw new Error("--promoted applies only to --post: it is the post-promotion G3 read over all eight packages at X");
  }
  if (options.promoted && options.candidate) {
    throw new Error("--promoted and --candidate are mutually exclusive");
  }
  if (options.promoted && !options.requireAttestations) {
    throw new Error(
      "--promoted needs --require-attestations: the promoted eight-package set is checked only through the G3 gate with --control and both source expectations",
    );
  }
  if (options.promoted && options.launcherRc) {
    throw new Error(
      "--launcher-rc cannot be used with --promoted: the promoted route stages the launcher and alias at X, with no X-rc.N",
    );
  }
  // Required, not defaulted, for --post: the launcher this run published is X-rc.N, and a
  // silent default of 1 would check the wrong rc on every re-stage (LCLI-625). --pre scans
  // published history and has no use for it, so passing it there is a mistake worth naming.
  // --promoted exempts both --post requirements: that route has no X-rc.N and no release.yml
  // publish job result, and its own flags are refused with it above and below.
  if (options.mode === "post" && !options.launcherRc && !options.promoted) {
    throw new Error("--post needs --launcher-rc N: the launcher a Release run publishes is X-rc.N, never X");
  }
  if (options.mode === "pre" && options.launcherRc) {
    throw new Error("--launcher-rc applies only to --post");
  }
  if (options.candidate && options.mode !== "post") {
    throw new Error(
      "--candidate applies only to --post: it names the six-platform set a stored-candidate release stages",
    );
  }
  // Required, not defaulted, for --post (LCLI-635), and for the same reason --launcher-rc is: a
  // default here would pick the lead cause of the not-published warning for the caller, and the
  // two candidates prescribe opposite actions (re-read the registry / re-run the publish job).
  // Guessing wrong names a cause that is not true and sends the operator to a resume that cannot
  // help. --pre has no not-published branch at all, so passing it there is a mistake worth naming.
  if (options.promoted && options.publishResult) {
    throw new Error(
      "--publish-result cannot be used with --promoted: the promote and alias jobs are the writers on this route, not release.yml's publish job",
    );
  }
  if (options.mode === "post" && !options.publishResult && !options.promoted) {
    throw new Error(
      "--post needs --publish-result success|failure|cancelled|skipped: needs.publish.result decides which cause the not-published warning leads with",
    );
  }
  if (options.mode === "pre" && options.publishResult) {
    throw new Error("--publish-result applies only to --post");
  }
  // DEC-331 (G3): the two flags are one gate and are refused apart. A required-attestation check
  // with no positive control cannot tell "this release is unattested" from "the reader or the
  // endpoint is broken", and it would certify the first from the second on its worst day.
  if (options.requireAttestations && options.mode !== "post") {
    throw new Error("--require-attestations applies only to --post (DEC-331 G3)");
  }
  if (options.control && options.mode !== "post") {
    throw new Error("--control applies only to --post");
  }
  if (options.requireAttestations && !options.control) {
    throw new Error(
      "--require-attestations needs --control NAME@VERSION: a required attestation gate with no positive control in the same run cannot tell an unattested release from a broken reader",
    );
  }
  // DEC-331 (a5): the G3 source binding is fail-closed and must not be waivable. --acknowledge
  // exists to waive a DANGLING release finding; under --require-attestations a bad source is a
  // MISMATCH, and the combination is refused outright rather than letting a waiver change a G3
  // verdict (B1). Redundant with checkOne's early return, deliberately: both are gates.
  if (options.requireAttestations && options.acknowledge) {
    throw new Error(
      "--acknowledge cannot be used with --require-attestations: a G3 source-binding refusal is not waivable",
    );
  }
  // N2: --package narrows the set the gate reads. Under G3 that narrowing could certify a release
  // whose unlisted packages were never read at all, which is a weaker gate than the one this flag
  // turns on. Refused before any registry or GitHub request is made.
  if (options.requireAttestations && options.packages.length > 0) {
    throw new Error(
      "--package cannot be used with --require-attestations: the G3 gate must read every package of the release, and a narrowed package set could certify a release whose other packages were never checked",
    );
  }
  // DEC-331 (a5): the expectations are part of the required-attestation gate and have ONE route.
  // Naming the source without the flag would otherwise enforce a different mode's behavior, so it
  // is refused here, before any registry or GitHub request is made.
  if ((options.expectRepo || options.expectCommit) && !options.requireAttestations) {
    throw new Error(
      "--expect-repo and --expect-commit are valid only with --require-attestations: the source binding is part of the G3 gate",
    );
  }
  // A half-given pair is refused rather than silently enforcing one clause.
  if (Boolean(options.expectRepo) !== Boolean(options.expectCommit)) {
    throw new Error(
      "--expect-repo and --expect-commit must be given together: a source binding with one half missing would silently skip a refusal",
    );
  }
  // THE STARTUP REFUSAL THE G3 GATE DEPENDS ON. Without both expectations the check would run and
  // silently skip refusals 3 and 4, which is worse than not running at all. This is refused before
  // any registry or GitHub request is made.
  if (options.requireAttestations && (!options.expectRepo || !options.expectCommit)) {
    throw new Error(
      "--require-attestations needs BOTH --expect-repo <owner/repo> and --expect-commit <40-hex>: without them the source-repository and source-commit refusals would be skipped rather than enforced (DEC-331 a5)",
    );
  }
  // The control is judged against its OWN recorded pin, so a control whose pin is not recorded
  // here cannot be judged at all. Fail closed rather than falling back to checking presence alone.
  if (options.control && `${options.control.name}@${options.control.version}` !== CONTROL_SPEC) {
    throw new Error(
      `--control must be ${CONTROL_SPEC}: it is the only published version whose own pinned source repository and commit are recorded in this script, so any other control cannot be judged against its own pin`,
    );
  }
  return options;
}

async function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    // Escaped: a usage error can quote an argument back (--acknowledge, --launcher-rc), and an
    // argument is caller-controlled text (LCLI-636).
    console.error(`::error::${workflowCommandData(describeError(error))}`);
    console.error(
      "usage: node scripts/release-provenance.mjs (--pre [--limit N] | --post (--launcher-rc N --publish-result R | --promoted --require-attestations) [--wait-seconds N] [--version V] [--candidate] [--require-attestations --control @opum-ai/lore@0.6.0 --expect-repo OWNER/REPO --expect-commit 40HEX]) [--package NAME]... [--acknowledge REF]",
    );
    process.exit(2);
  }

  let manifest;
  try {
    manifest = JSON.parse(readFileSync(PACKAGE_JSON, "utf8"));
  } catch (error) {
    console.error(`::error::could not read ${PACKAGE_JSON}: ${describeError(error)}`);
    process.exit(3);
  }
  options.expectedRepo = String(manifest?.repository?.url ?? "")
    .replace(/^git\+/, "")
    .replace(/^https?:\/\/github\.com\//, "")
    .replace(/\.git$/, "");

  // DEC-331 (a5)(e): a duplicate package spec would check one package twice and could hide a
  // dropped one. Refused before any registry or GitHub request is made.
  const packageNames = releasePackages(options, manifest);
  if (new Set(packageNames).size !== packageNames.length) {
    console.error(
      `::error::the release package set names a package twice (${packageNames.join(", ")}). A duplicate spec is refused rather than checking one package twice and hiding a dropped one (DEC-331 a5).`,
    );
    process.exit(2);
  }

  if (options.acknowledge) {
    // Interpolated raw on purpose: parseArgs has already refused %, CR, LF and every other
    // control character in it (LCLI-636), and the same holds for report()'s waiver line.
    console.log(
      `::warning::running with a dangling-provenance waiver for this dispatch: "${options.acknowledge}". Any dangling finding below is reported and then waived rather than failing the run.`,
    );
  }

  let checked;
  try {
    // THE ONLY TEST HOOK IN THIS FILE. Nothing statically analyses scripts/ (LCLI-486), so the
    // test suite is the whole of the safety net — and the exit-3 path below is unreachable from
    // any test without a way to make this script fail the way a defect in it would. An error
    // path in a gate's own error handling that has never once executed is precisely the thing
    // that turns out to be broken the day it fires.
    if (process.env.LORE_PROVENANCE_SELFTEST_THROW) {
      throw new TypeError("selftest: simulated defect inside the gate itself");
    }
    checked = options.mode === "pre" ? await runPre(options, manifest) : await runPost(options, manifest);
  } catch (error) {
    // A REMOTE that would not answer is a failure to check: loud, not red, for the same
    // reason a rate limit is not. A failure of any OTHER kind is a bug in THIS script, and
    // passing on it would mean a broken gate reports success — so that one goes red (exit 3),
    // named as our defect rather than dressed up as a finding about an artifact.
    if (error instanceof RemoteUnavailableError) {
      console.log(
        `::warning::the ${options.mode} provenance check could not run: ${error.message}. No conclusion is being drawn about any attestation, and nothing was verified.`,
      );
      process.exit(0);
    }
    console.error(
      `::error::the ${options.mode} provenance check CRASHED — this is a defect in scripts/release-provenance.mjs, not a finding about any published artifact. Nothing was verified. ${describeError(error)}`,
    );
    if (error instanceof Error && error.stack) console.error(error.stack);
    process.exit(3);
  }

  process.exit(report(checked, options.mode, options));
}

await main();
