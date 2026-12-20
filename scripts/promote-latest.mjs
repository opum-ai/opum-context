// Moves `latest` to a staged lore release, as a separate, recorded, reversible
// step (LCLI-613, constitution Article 3 clause 5).
//
// scripts/publish-release.sh STAGES a release under the release-candidate
// dist-tag and leaves `latest` where it was. opum-cli-e2e then qualifies the
// staged lore/quest pair from clean registry installs and lands
// receipts/pair/<version>.json, and only after that does `latest` move --
// Quest first, then Lore, on opum-agent's go. This script is lore's move.
//
// THE MIRROR OF quest-cli's scripts/promote-release.mjs (QCLI-385,
// opum-ai/quest-cli#306, commit 654274ab) and its pair-receipt gate (QCLI-388,
// #307, commit 1b6edff9), read unchanged at quest-cli main eb1d9f46. Same record,
// same order of checks, same rollback. Where it differs:
//   - Every registry and GitHub call goes through one injectable runner
//     (`run`), dist-tag READS included, so a test drives the whole script with
//     no network. quest reads dist-tags with an anonymous fetch(); this reads
//     them with `npm view <pkg> dist-tags --json --prefer-online`.
//   - It takes `--dry-run` or `--promote` explicitly; neither is a default.
//   - Auth is publish-release.sh's (Keychain npm-opum-ai-publish, then
//     NPM_TOKEN, into a private temp npmrc; else ~/.npmrc with an optional
//     --otp), with the same token-shape refusal.
//
// THE LAUNCHER IS PUBLISHED, NOT TAG-MOVED (LCLI-621; constitution Article 3
// clause 5 as amended by ODOC-302, read at opum-doc f322cfff). The six platform
// packages still reach `latest` by a dist-tag move. The root launcher stages as
// X-rc.N and reaches `latest` by a FRESH PUBLISH of X, because only a publish
// onto `latest` makes npm derive the packument-level readme (OPAG-474). The X
// published is the never-staged launcher carried in the Release run's
// npm-packages artifact, downloaded here afresh from --release-run. Part B's
// spec is quest-cli's promote clause at e3c59d7b (draft opum-ai/quest-cli#344,
// QCLI-399), which lore agreed to adopt, and opum-cli-e2e's receipts/README.md
// at 4f078e6b (#309, TASK-126) "What a reader must do" steps 5-7. The order:
//   1. v<version> peels to a commit, and --release-run is release.yml's
//      successful run of exactly that commit -- or a run that concluded "failure" ONLY
//      because its Windows release-gate-probe arms failed at setup-quest's Windows source
//      fallback refusal (the residual after the Windows-only newest-published substitution
//      was unavailable or failed, DEC-317 (a36)(3)/(a43)) while quest <version> was not yet
//      on npm (DEC-204 (a4); evaluateWindowsProbeExcuse names the four conditions, and a
//      refusal names the one that failed)
//   2. its npm-packages artifact holds the ten tarballs (six platforms at X,
//      the launcher at X-rc.N, the launcher at X, and the two @opum-ai/lore
//      aliases at X-rc.N and X: the eight it promotes plus the two aliases it
//      admits and does not promote), and the two launchers pass
//      scripts/launcher-equivalence.mjs. While release-promote (P8c, OCTX-838)
//      is unbuilt, the script refuses unless --without-alias names the split
//      (DEC-317 (a21)); a --without-alias run records the split in its summary.
//   3. the PASS-1 receipt (receipts/lore/<version>.json) binds that artifact:
//      run id, commit, every sha256, launcherVersion = the artifact's rc, and
//      opum-cli-e2e's own launcherSubstitution MATCH whose finalTarball is the
//      basename opum-ai-context-<X>.tgz at the artifact X launcher's sha256
//   4. release-candidate reads X on the platforms and X-rc.N on the launcher,
//      and every prior `latest` (the launcher's included) is recorded
//   5. the PAIR receipt verifies, its launcher entry read at launcherVersion
//   6. quest's `latest` already reads X (Article 3 clause 5: quest first)
//   7. STEP 6: npm serves X-rc.N as the artifact's rc, byte for byte by
//      sha256; X is that served rc with only its version substituted; and X
//      still hashes to the receipt's finalTarball.sha256
//   8. X is not on npm yet, or is on npm as exactly the artifact's bytes (a
//      resume); any other bytes refuse here, before anything moves
//   9. THE GITHUB RELEASE PREFLIGHT (LCLI-622, LCLI-639): CHANGELOG.md AT THE
//      COMMIT v<X> PEELS TO (step 1's peeled.commit, never this checkout's copy)
//      has a non-empty `## [X]` section, and scripts/github-release.mjs,
//      read-only, can cut v<X> from those bytes later -- gh can read the
//      repository, and any existing v<X> is published (not a draft or
//      prerelease) and carries exactly those notes
//   -- --dry-run stops here; --promote writes the record, then:
//  10. the six platforms move `latest` by dist-tag
//  11. STEP 6 again, then `npm publish <X> --tag latest`, LAST: the one publish
//      in this repository without --tag release-candidate
//      (test/release-workflow.test.ts holds it to exactly this site). On a
//      resume where X is already on npm as the artifact's bytes, the tag is
//      moved instead of republishing.
//  12. STEP 7: `latest` reads X on all seven, and npm's X dist.integrity is the
//      artifact's.
//  13. THE GITHUB RELEASE (LCLI-622, paired with quest-cli QCLI-398/QCLI-401;
//      the tagged-commit source is LCLI-639): the private npmrc is removed
//      first, then v<X> is created from the CHANGELOG section SEEN AT STEP 9,
//      which is the section at the commit v<X> peels to -- non-draft,
//      non-prerelease, marked latest -- or, when it already exists with those
//      notes, only marked latest. A failure here exits 3, not 1: see
//      README_READBACK_EXIT.
//  14. THE README READ-BACK (A4 of LCLI-510; OPAG-474 AC3; LCLI-616):
//      scripts/readme-readback.sh, run against the X tarball's own package.json
//      and README.md, asserts npm's package-level readme is this release's and is
//      not empty. It fails with exit 3, not 1: see README_READBACK_EXIT.
// A failure at 10 or 11 restores every `latest` this run moved by dist-tag, the
// launcher's included. Nothing is unpublished; retry at the same version.
// --rollback never reaches 9 or 13: it makes no gh release call, so a rolled-back
// release leaves GitHub marking v<X> latest (see the runbook for the remedy).
//
// Registry publication is irreversible, so a failed promotion is never
// repaired by unpublishing. What rolls back is the dist-tags: every prior
// `latest` is written to a record file BEFORE any tag moves, a failure part
// way through restores the tags this run already moved, and `--rollback
// <record>` restores all of them later (for instance when this side's move
// fails after quest's succeeded, or quest's must be undone). The record is
// written once and reused on a rerun, never re-read from the registry: after a
// partial move the registry's current `latest` is the NEW version, and
// recording that as the prior value would make the rollback a no-op.
//
// Refuses unless both opum-cli-e2e receipts verify (scripts/pair-receipt.mjs).
// --rollback is deliberately not gated on either, and needs no Release run:
// restoring prior tags must always be possible.
//
// Usage:
//   node scripts/promote-latest.mjs --record <path> --release-run <id> --without-alias --dry-run   # read and report only
//   node scripts/promote-latest.mjs --record <path> --release-run <id> --without-alias --promote   # move latest
//   node scripts/promote-latest.mjs --rollback <path>                                             # restore it
// Optional: --version <v> (default: this checkout's package.json), --otp <code>.
// --without-alias is REQUIRED on a promote or dry run while release-promote (P8c, OCTX-838) is
// unbuilt (DEC-317 (a21)): without it the run refuses, because @opum-ai/lore is not promoted here
// and the split must be named. It is rejected with --rollback, which promotes nothing.
// Env: REGISTRY_WINDOW_SECONDS bounds the README read-back's wait (default 1800), as it does
// scripts/readme-readback.sh's and publish-release.sh's. Since LCLI-689 it also bounds STEP 7's
// post-write reads (every latest, then the launcher's integrity): a promotion whose writes all
// succeeded is not failed on npm read lag inside that window, so the GitHub Release step still runs.
// --rollback's restore check waits out the same window; an invalid value there falls back to 1800
// (a restore is never refused for it), where --promote refuses it with exit 2.
//
// Exit codes:
//   0  done: the dry run found nothing to refuse, the promotion is complete, its GitHub Release is
//      cut and its README read-back passed, or the rollback restored every latest
//   1  refused or failed; what moved, if anything, and the remedy are printed
//   2  bad arguments, or an unexpected error
//   3  --promote only: the promotion is COMPLETE and verified, but a post-latest step did not
//      complete: the GitHub Release was NOT cut (LCLI-622), or the README read-back did not
//      establish the readme -- DID NOT PASS (a finding, e.g. OPAG-474) or NOT CONFIRMED (lag not
//      ruled out, or a tooling failure) -- or both. Do NOT run --rollback: it cannot cut a release
//      or give an immutable page a readme. The messages say which, and give the repair commands.

import { execFile as execFileCallback } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFile, chmod, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { devNull, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { ensureGitHubRelease, REPAIR_COMMAND, readChangelogAtCommit, releaseNotesFor } from "./github-release.mjs";
import { isMain } from "./is-main.mjs";
import { compareLauncherTarballs, readTarEntries } from "./launcher-equivalence.mjs";
import { ALIAS_NAME } from "./lore-alias-package.mjs";
import {
  describeOverride,
  evaluateReleaseReceipt,
  expectedTarballNames,
  fetchPairReceipt,
  fetchReleaseReceipt,
  isLauncherVersionOf,
  LAUNCHER,
  OWN_REPOSITORY,
  observeRelease,
  PUBLIC_REGISTRY,
  RECEIPT_HOST,
  REGISTRY_PINS,
  RELEASE_PACKAGES,
  requirePairQualification,
  resolveTagCommit,
  tarballName,
} from "./pair-receipt.mjs";

const execFileAsync = promisify(execFileCallback);
const root = dirname(dirname(fileURLToPath(import.meta.url)));

export const STAGE_TAG = "release-candidate";
export const PROMOTE_TAG = "latest";
export const RECORD_KIND = "lore.promotion-record.v1";
export const KEYCHAIN_SERVICE = "npm-opum-ai-publish";
/** Article 3 clause 5 moves quest's `latest` first; this is the package whose tag says it has. */
export const QUEST_PACKAGE = "@opum-ai/quest";
/** The workflow whose run --release-run must name, and the artifact it uploads the ten tarballs as. */
export const RELEASE_WORKFLOW = ".github/workflows/release.yml";
export const ARTIFACT_NAME = "npm-packages";

/** Strict semver 2.0.0, the grammar from semver.org. A dist-tag name or a `v` prefix is not a version. */
export const SEMVER =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$/;

/**
 * A recorded prior `latest`: a plain release version, X.Y.Z with no prerelease or build metadata.
 * The exact grammar quest-cli's promote-release.mjs uses for the same field (QCLI-390,
 * opum-ai/quest-cli#316), so the pair enforces one rule.
 */
export const RELEASE_VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

/**
 * Orders two RELEASE_VERSION strings: negative, zero or positive, as `a` is older than, equal to or
 * newer than `b`. Each of the three components compares by length first, then lexically. That is
 * exact numeric order because the grammar forbids leading zeros, and it stays exact past 2^53, where
 * Number() does not (LCLI-617). The same comparison as quest-cli's compareReleaseVersions
 * (QCLI-391, opum-ai/quest-cli#353), so the pair's verdicts cannot diverge on a large component.
 * Only defined for inputs RELEASE_VERSION accepts; callers check the grammar first.
 * @param {string} a @param {string} b
 */
export function compareReleaseVersions(a, b) {
  const [left, right] = [a.split("."), b.split(".")];
  for (let i = 0; i < 3; i++) {
    const [l, r] = [/** @type {string} */ (left[i]), /** @type {string} */ (right[i])];
    if (l.length !== r.length) return l.length - r.length;
    if (l !== r) return l < r ? -1 : 1;
  }
  return 0;
}

/** A semver-shaped value: the release it leads with, then `-prerelease` and/or `+build`. */
const SEMVER_SHAPED = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?=$|[-+])/;

/**
 * The MAJOR.MINOR.PATCH a semver-shaped `latest` leads with, or null when the value is not one.
 * LCLI-638 review F1: a registry `latest` may hold a prerelease or a build-metadata version, and
 * semver precedence decides those by the release they lead with -- 5.7.0-rc.1 is NEWER than 5.6.7,
 * while 5.6.7-rc.1 is older than 5.6.7 and 5.6.7+build.7 equals it. Comparing this key against a
 * release therefore answers "is the live value strictly newer" exactly, without a precedence
 * comparator; only a value that leads with no release at all returns null.
 * @param {unknown} value
 */
export function leadingReleaseVersion(value) {
  if (typeof value !== "string") return null;
  return SEMVER_SHAPED.exec(value)?.[0] ?? null;
}

/** The one process runner. Tests replace it; nothing below spawns anything else. */
export const defaultRun = (command, args, options = {}) =>
  execFileAsync(command, args, { maxBuffer: 64 * 1024 * 1024, ...options });

/**
 * The one argv a `latest` (or rollback) move is made with. Pinned by REGISTRY_PINS, as every read
 * is: `--registry=https://registry.npmjs.org/` AND `--@opum-ai:registry=https://registry.npmjs.org/`,
 * because npm prefers a configured `@opum-ai:registry` over `--registry` for a scoped package, so
 * the first flag alone would let a scope registry in any npmrc receive the write (LCLI-621 review
 * F6, measured on npm 12.1.0). Auth still resolves: npm keys a token by the chosen registry's
 * nerf-dart, and both the private npmrc this script writes and a web-login ~/.npmrc key it
 * `//registry.npmjs.org/`, which is exactly this registry.
 * @param {string} name @param {string} target @param {string} tag
 * @param {{ otp?: string }} [options]
 */
export function distTagAddArgs(name, target, tag, { otp } = {}) {
  return ["dist-tag", "add", `${name}@${target}`, tag, ...REGISTRY_PINS, ...(otp ? ["--otp", otp] : [])];
}

/**
 * THE ONE `npm publish` IN THIS REPOSITORY THAT DOES NOT STAGE (LCLI-621; the paired design's
 * refinement iv, agreed with quest-cli on QCLI-399): the Release run's X launcher, straight onto
 * `latest`. Every other publish -- publish-release.sh's and release.yml's -- carries
 * `--tag release-candidate`. test/release-workflow.test.ts scans every publish site the repository
 * has and admits exactly this one without it. The tarball is the artifact's file, never a repack.
 * @param {string} tarball @param {{ otp?: string }} [options]
 */
export function launcherPublishArgs(tarball, { otp } = {}) {
  return ["publish", tarball, "--tag", PROMOTE_TAG, ...REGISTRY_PINS, ...(otp ? ["--otp", otp] : [])];
}

/**
 * An anonymous read against the public registry: no ~/.npmrc token is sent (`--userconfig`), and
 * no mirror or scope registry in any npmrc answers (REGISTRY_PINS). Every npm READ uses this --
 * dist-tags, a version view, the readme, and `npm pack` of the served rc.
 */
const ANONYMOUS = Object.freeze([`--userconfig=${devNull}`, ...REGISTRY_PINS]);

/**
 * The one argv every dist-tag READ uses. ANONYMOUS, as quest-cli's anonymous registry fetch is
 * (QCLI-390): an empty user config (so no ~/.npmrc token is sent) against the public registry
 * (so a configured mirror cannot answer for npm). A read the public registry serves to anyone is
 * the fact every check here is about. Exported so a test can pin it.
 * @param {string} name
 */
export function distTagReadArgs(name) {
  return ["view", name, "dist-tags", "--json", "--prefer-online", ...ANONYMOUS];
}

/** The one argv a single version's registry metadata is read with, anonymously. @param {string} spec */
export function versionReadArgs(spec) {
  return ["view", spec, "--json", "--prefer-online", ...ANONYMOUS];
}

/**
 * The one argv the registry-served rc launcher is downloaded with. `npm pack <spec>` fetches the
 * published tarball and checks it against npm's own integrity; its bytes are what step 6 hashes.
 * @param {string} spec @param {string} into
 */
export function packArgs(spec, into) {
  return ["pack", spec, "--pack-destination", into, "--json", "--prefer-online", ...ANONYMOUS];
}

/** The one argv the Release run is read with: host and repository pinned. @param {string} runId */
export function releaseRunReadArgs(runId) {
  return ["api", "--hostname", RECEIPT_HOST, `repos/${OWN_REPOSITORY}/actions/runs/${runId}`];
}

/**
 * The one argv a Release run's jobs are read with (DEC-204 (a4)). One page of 100: the caller
 * refuses when `total_count` exceeds what came back, since an unread job is not a successful one.
 * @param {string} runId
 */
export function releaseRunJobsReadArgs(runId) {
  return ["api", "--hostname", RECEIPT_HOST, `repos/${OWN_REPOSITORY}/actions/runs/${runId}/jobs?per_page=100`];
}

/** The one argv a single job's log is read with (DEC-204 (a4)). @param {string | number} jobId */
export function jobLogReadArgs(jobId) {
  // --allow-escape-sequences: a job log carries ANSI colour codes, and gh refuses to print a response
  // that does (measured on run 39366418979's Windows arms), which would refuse every promotion.
  return [
    "api",
    "--hostname",
    RECEIPT_HOST,
    "--allow-escape-sequences",
    `repos/${OWN_REPOSITORY}/actions/jobs/${jobId}/logs`,
  ];
}

/** The one argv quest's per-version publish times are read with, anonymously (DEC-204 (a4)). */
export function questPublishTimesReadArgs() {
  return ["view", QUEST_PACKAGE, "time", "--json", "--prefer-online", ...ANONYMOUS];
}

/**
 * The one argv the Release run's artifact is downloaded with. `--repo HOST/OWNER/REPO` pins the host
 * the way `--hostname` does for `gh api`, so GH_HOST cannot redirect it.
 * @param {string} runId @param {string} into
 */
export function artifactDownloadArgs(runId, into) {
  return [
    "run",
    "download",
    runId,
    "--repo",
    `${RECEIPT_HOST}/${OWN_REPOSITORY}`,
    "--name",
    ARTIFACT_NAME,
    "--dir",
    into,
  ];
}

/**
 * One package's dist-tags. Throws on anything but an object: an unreadable
 * tag set is not an empty one. npm 12 wraps the answer in a one-element array.
 */
export async function readDistTags(name, { run = defaultRun } = {}) {
  const { stdout } = await run("npm", distTagReadArgs(name));
  const parsed = JSON.parse(stdout);
  const tags = Array.isArray(parsed) ? (parsed.length === 1 ? parsed[0] : null) : parsed;
  if (!tags || typeof tags !== "object" || Array.isArray(tags))
    throw new Error(`npm view ${name} dist-tags did not return a dist-tag object`);
  return tags;
}

/** @param {unknown} error */
const reason = (error) => (error instanceof Error ? error.message : String(error));

/** @param {any} error */
const firstLine = (error) =>
  String(error?.stderr || error?.message || error)
    .trim()
    .split("\n")[0];

/** @param {Uint8Array} bytes */
export const sha256Hex = (bytes) => createHash("sha256").update(bytes).digest("hex");

/** npm's dist.integrity for these bytes: the SRI sha512 string npm verifies installs against. @param {Uint8Array} bytes */
export const integrityOf = (bytes) => `sha512-${createHash("sha512").update(bytes).digest("base64")}`;

/** @typedef {{ name: string, priorLatest: string | null }} RecordEntry */
/** @typedef {{ schemaVersion: 1, kind: string, version: string, launcherVersion?: string, releaseRunId?: string, recordedAt: string, packages: RecordEntry[] }} PromotionRecord */
/** @typedef {(name: string, target: string, tag: string) => Promise<unknown>} SetTag */
/** @typedef {{ filename: string, path: string, sha256: string, integrity: string }} ArtifactFile */

/**
 * Reads every package's tags and builds the record, or says why not. Refuses
 * unless the release is staged under release-candidate on ALL of them -- X on
 * the six platforms, X-rc.N on the launcher (LCLI-621): moving `latest` on a
 * subset would pair a qualified launcher with a platform package nobody staged.
 * The launcher's own prior `latest` is recorded like every other package's, so a
 * rollback restores it by dist-tag. A fresh run (not `resuming`) also refuses a
 * record validateRecord would refuse: a version older than a current `latest`, or
 * not a plain X.Y.Z (LCLI-631). A RESUMED run refuses when any package's CURRENT
 * `latest` is strictly newer than `version`, measured by the release that value
 * leads with so a prerelease counts as newer than an older release (LCLI-638,
 * paired with quest-cli QCLI-405): the reused record says what the prior values
 * were, and a registry that moved ahead since would make the resume move
 * `latest` backwards.
 * @param {{ version: string, launcherVersion?: string, releaseRunId?: string, packages?: readonly string[],
 *   readTags?: (name: string) => Promise<Record<string, string>>, now?: () => Date, resuming?: boolean }} args
 */
export async function planPromotion({
  version,
  launcherVersion,
  releaseRunId = undefined,
  packages = RELEASE_PACKAGES,
  readTags = (name) => readDistTags(name),
  now = () => new Date(),
  resuming = false,
}) {
  /** @type {string[]} */
  const problems = [];
  const entries = [];
  for (const name of packages) {
    let tags;
    try {
      tags = await readTags(name);
    } catch (error) {
      problems.push(`${name}: dist-tags unreadable (${reason(error)})`);
      continue;
    }
    const staged = name === LAUNCHER ? launcherVersion : version;
    if (!staged || tags[STAGE_TAG] !== staged)
      problems.push(
        `${name}: ${STAGE_TAG} is ${JSON.stringify(tags[STAGE_TAG] ?? null)}, not ${staged ?? `${version}-rc.<N>`}; stage it with scripts/publish-release.sh first`,
      );
    const current = tags[PROMOTE_TAG];
    const currentMain = leadingReleaseVersion(current);
    if (typeof current !== "string") problems.push(`${name}: has no ${PROMOTE_TAG} to record as the prior value`);
    else if (current === version && !resuming)
      // Only a lost record reaches here: a fresh record would name the new
      // version as the prior one, and a rollback from it would restore nothing.
      problems.push(
        `${name}: ${PROMOTE_TAG} already reads ${version}; a new record would store that as the prior value -- pass the record written by the first run`,
      );
    // LCLI-638 (paired with quest-cli QCLI-405): the LCLI-631 gate above is
    // fresh-only, because a fresh record is what it validates. A RESUME keeps
    // the record the first run wrote, so nothing there compares the registry
    // NOW with `version` -- and on a registry that moved ahead between the two
    // runs, the resume would move `latest` BACKWARDS, exactly the move the ADR
    // refuses. Equal-to-`version` is the partial state a resume exists for and
    // stays accepted; only strictly newer refuses. `current` is the live value,
    // not the record's, so the record's `priorLatest` is deliberately not used
    // here. The comparison is against the release the live value LEADS WITH
    // (leadingReleaseVersion) so that a prerelease is measured by semver
    // precedence rather than skipped: 5.7.0-rc.1 is newer than 5.6.7 and
    // refuses; 5.6.7-rc.1 and 5.6.7+build.7 are not newer than 5.6.7 and still
    // resume. A live value that leads with no release at all (null) is left as
    // it was before this change -- unorderable, and not this rule's question.
    else if (
      resuming &&
      currentMain !== null &&
      typeof version === "string" &&
      RELEASE_VERSION.test(version) &&
      compareReleaseVersions(currentMain, version) > 0
    )
      problems.push(
        `${name}: ${version} is older than the current ${PROMOTE_TAG} ${current}, so resuming would move ${PROMOTE_TAG} backwards. ${PROMOTE_TAG} has moved on since the record was written, so this record is stale: re-run against the newer release's checkout. Moving ${PROMOTE_TAG} back is a deliberate, manual decision -- --rollback refuses here, because ${current} is neither this record's release nor its recorded prior`,
      );
    entries.push({ name, priorLatest: current ?? null });
  }
  if (problems.length) return /** @type {{ ok: false, problems: string[] }} */ ({ ok: false, problems });
  /** @type {PromotionRecord} */
  const record = {
    schemaVersion: 1,
    kind: RECORD_KIND,
    version,
    ...(launcherVersion ? { launcherVersion } : {}),
    ...(releaseRunId ? { releaseRunId } : {}),
    recordedAt: now().toISOString(),
    packages: entries,
  };
  // LCLI-631 (paired with quest-cli QCLI-402, opum-ai/quest-cli#369; opum-doc ADR
  // refuse-a-lore-quest-promotion-that-would-move-npm-latest-backwards and its Amendment 1): a
  // fresh record must be one that resume and --rollback would accept. Otherwise `latest` starts to
  // move under a record that can be neither resumed nor rolled back. validateRecord is the one gate.
  // It refuses a --version that is not a plain X.Y.Z, and a current `latest` newer than --version
  // (compareReleaseVersions, numeric: 0.9.0 is older than 0.10.0). main() calls this before its
  // first write, on --dry-run and --promote alike; through main(), a non-plain version is already
  // refused one step earlier, by readArtifact's launcher-equivalence check, so this clause is the
  // second line there, and the only one for any other caller. The headlines below only explain the refusal;
  // they never refuse on their own. A RESUMED run keeps the record the first run wrote, so this
  // block never runs: the resume refusal inside the loop above closes that hole (LCLI-638, paired
  // with quest-cli QCLI-405) by comparing every package's CURRENT `latest` with --version, and
  // refusing a strictly newer one. Equal-to-latest stays accepted there -- the partial state a
  // resume exists for -- and on a FRESH run it is the lost-record refusal in the loop above.
  //
  // DO NOT relax this to allow a backport or a prerelease. Neither is a promote use case: `latest`
  // only ever moves forward, onto a release. An older or prerelease version belongs on a
  // non-latest dist-tag, through a separate path that is not built. Build that path; do not
  // teach this one to move `latest` backwards.
  if (!resuming) {
    const valid = validateRecord(record, { version, packages });
    if (!valid.ok) {
      const plain = typeof version === "string" && RELEASE_VERSION.test(version);
      const headlines = plain
        ? [
            ...entries
              .filter(
                (entry) =>
                  typeof entry.priorLatest === "string" &&
                  RELEASE_VERSION.test(entry.priorLatest) &&
                  compareReleaseVersions(entry.priorLatest, version) > 0,
              )
              .map(
                (entry) =>
                  `${entry.name}: ${version} is older than the current ${PROMOTE_TAG} ${entry.priorLatest}, so promoting it would move ${PROMOTE_TAG} backwards. Backports are not a promote use case: an older version belongs on a non-${PROMOTE_TAG} dist-tag through a separate path that is not built`,
              ),
            // From the same LCLI-631 review that found the resume gap (LCLI-638): on a fresh run
            // nothing has been RECORDED yet, so validateRecord's own "recorded prior latest ..."
            // wording names an artifact that does not exist and carries no remedy. The refusal is
            // right -- a record's prior is what --rollback restores from, so it must be a release
            // -- so explain it in the registry's own terms instead.
            ...entries
              .filter((entry) => typeof entry.priorLatest === "string" && !RELEASE_VERSION.test(entry.priorLatest))
              .map(
                (entry) =>
                  `${entry.name}: its current ${PROMOTE_TAG} is ${JSON.stringify(entry.priorLatest)}, not a plain X.Y.Z release. A promotion records the current ${PROMOTE_TAG} as the value --rollback would restore, so ${PROMOTE_TAG} must read a release: move ${entry.name}'s ${PROMOTE_TAG} onto the release it should return to, then re-run`,
              ),
          ]
        : [
            `${version} is not a plain X.Y.Z release, and ${PROMOTE_TAG} only ever takes a release. A prerelease, like a backport, is not a promote use case: it belongs on a non-${PROMOTE_TAG} dist-tag through a separate path that is not built`,
          ];
      return /** @type {{ ok: false, problems: string[] }} */ ({
        ok: false,
        problems: [...headlines, ...valid.problems],
      });
    }
  }
  return /** @type {{ ok: true, record: PromotionRecord }} */ ({ ok: true, record });
}

/**
 * Rejects a record that is not one this script wrote for this release.
 * @param {any} record
 * @param {{ version?: string, packages?: readonly string[] }} [options]
 */
export function validateRecord(record, { version, packages = RELEASE_PACKAGES } = {}) {
  const problems = [];
  if (record?.kind !== RECORD_KIND) problems.push(`record kind is ${JSON.stringify(record?.kind)}, not ${RECORD_KIND}`);
  if (version !== undefined && record?.version !== version)
    problems.push(`record is for ${JSON.stringify(record?.version)}, the release is ${version}`);
  const names = (record?.packages ?? []).map((entry) => entry?.name);
  if (JSON.stringify(names) !== JSON.stringify(packages))
    problems.push(`record names ${JSON.stringify(names)}, expected ${JSON.stringify(packages)}`);
  // LCLI-613 review S1, with quest-cli's exact rule (QCLI-390, opum-ai/quest-cli#316) so the pair
  // enforces one mechanism. A record is the ONLY input --rollback moves `latest` with, and
  // --rollback is deliberately not gated on a receipt, so every prior value must be a plain
  // X.Y.Z release (a hand-written "release-candidate", "v0.9.3" or "0.9.3-rc.1" is refused) and
  // must differ from the record's own version. checkRollbackState below is the other half.
  //
  // LCLI-617 (paired with quest-cli QCLI-391, opum-ai/quest-cli#353): every prior must also be
  // OLDER than the release, and that comparison needs record.version to be a plain X.Y.Z. --rollback
  // validates with no {version}, so the record's own version is checked here rather than assumed;
  // a malformed one is refused and nothing is compared against it. The typeof guard is lore's own:
  // RegExp.test coerces, so without it a JSON array ["9.9.9"] would pass and crash the comparison.
  const comparable = typeof record?.version === "string" && RELEASE_VERSION.test(record.version);
  if (!comparable)
    problems.push(`record's version ${JSON.stringify(record?.version)} is not a plain X.Y.Z release version`);
  for (const entry of record?.packages ?? []) {
    const prior = entry?.priorLatest;
    if (typeof prior !== "string") problems.push(`record has no prior ${PROMOTE_TAG} for ${entry?.name}`);
    else if (!RELEASE_VERSION.test(prior))
      problems.push(
        `${entry?.name}: recorded prior ${PROMOTE_TAG} ${JSON.stringify(prior)} is not a plain X.Y.Z release version`,
      );
    else if (prior === record?.version)
      problems.push(
        `${entry?.name}: recorded prior ${PROMOTE_TAG} is the release itself (${prior}); rolling back to it restores nothing`,
      );
    // LCLI-617: promotion is meant never to move `latest` backwards, so a record's prior should be
    // older than its release. A newer one ("5.7.0" in a 5.6.7 record) passes every check above and
    // checkRollbackState, and --rollback, which no receipt gates, would move `latest` onto it.
    // Since LCLI-631, planPromotion runs this same check on the record it is about to hand a fresh
    // run, so such a record is no longer written; a hand-edited or pre-LCLI-631 one still is refused
    // here on resume and on --rollback (quest-cli alike).
    // Compared against record.version, never launcherVersion: the launcher's prior is its own
    // `latest` before the promotion, held to a plain X.Y.Z above like every other package's, and a
    // rollback restores it by dist-tag, not to the X-rc.N it was staged as.
    else if (comparable && compareReleaseVersions(prior, record.version) > 0)
      problems.push(
        `${entry?.name}: recorded prior ${PROMOTE_TAG} ${prior} is newer than the release ${record.version}; a rollback may only move ${PROMOTE_TAG} backwards`,
      );
  }
  return { ok: problems.length === 0, problems };
}

/**
 * LCLI-613 review S1: what --rollback may touch NOW. Every package's current `latest` must read
 * either this record's release (it was promoted and not moved since) or its recorded prior value
 * (it was already restored; a rerun is idempotent). Anything else means `latest` has moved on
 * since this record was written -- typically a LATER release was promoted -- and rolling back
 * from this record would silently downgrade it. An unreadable tag set refuses too.
 * @param {{ record: PromotionRecord, readTags: (name: string) => Promise<Record<string, string>> }} args
 */
export async function checkRollbackState({ record, readTags }) {
  /** @type {string[]} */
  const problems = [];
  for (const { name, priorLatest } of record.packages) {
    let current;
    try {
      current = (await readTags(name))[PROMOTE_TAG];
    } catch (error) {
      problems.push(`${name}: dist-tags unreadable (${reason(error)})`);
      continue;
    }
    if (current !== record.version && current !== priorLatest)
      problems.push(
        `${name}: ${PROMOTE_TAG} reads ${JSON.stringify(current ?? null)}, neither this record's release ${record.version} nor its recorded prior ${priorLatest}; ${PROMOTE_TAG} has moved on since the record was written, and rolling back from it would move ${PROMOTE_TAG} somewhere this record never saw`,
      );
  }
  return { ok: problems.length === 0, problems };
}

/**
 * Moves `latest` to the version, in record order (platforms first, launcher
 * last). On the first failure it restores every tag it already moved to the
 * recorded prior value and stops.
 *
 * LCLI-621: the launcher, last in the record, is not tag-moved but handed to
 * `publishLauncher`, which publishes X onto `latest` (or, on a resume, moves the
 * tag to an X already on npm as the artifact's bytes). Its failure rolls back
 * exactly like a tag failure, the launcher's own `latest` included.
 * @param {{ record: PromotionRecord, setTag: SetTag, publishLauncher?: () => Promise<string>, log?: (line: string) => void }} args
 * @returns {Promise<{ ok: true, moved: string[] } | { ok: false, moved: string[], failed: string, restored: { ok: boolean, failed: string[] } }>}
 */
export async function promote({ record, setTag, publishLauncher = undefined, log = () => {} }) {
  const moved = [];
  for (const { name } of record.packages) {
    try {
      if (name === LAUNCHER) {
        if (!publishLauncher)
          throw new Error("the launcher reaches latest by a publish of X, and no publisher was given");
        const how = await publishLauncher();
        moved.push(name);
        log(`${name}: ${PROMOTE_TAG} -> ${record.version} (${how})`);
        continue;
      }
      await setTag(name, record.version, PROMOTE_TAG);
      moved.push(name);
      log(`${name}: ${PROMOTE_TAG} -> ${record.version}`);
    } catch (error) {
      log(`${name}: FAILED to move ${PROMOTE_TAG} (${reason(error)})`);
      // LCLI-613 review S2: the FAILED package is restored too. A write can fail on the client
      // after the registry applied it (a timeout), so "it failed" does not mean "it did not
      // move". Restoring its recorded prior value is idempotent either way -- for the launcher
      // too, whose publish may have landed on `latest` before the client heard back.
      const toRestore = [...moved, name];
      const restored = await rollback({
        record: { ...record, packages: record.packages.filter((entry) => toRestore.includes(entry.name)) },
        setTag,
        log,
      });
      return { ok: false, moved, failed: name, restored };
    }
  }
  return { ok: true, moved };
}

/**
 * Restores every package's `latest` to its recorded prior value, past individual failures. By
 * dist-tag, the launcher's included: nothing is ever unpublished.
 * @param {{ record: PromotionRecord, setTag: SetTag, log?: (line: string) => void }} args
 */
export async function rollback({ record, setTag, log = () => {} }) {
  /** @type {string[]} */
  const failed = [];
  for (const { name, priorLatest } of record.packages) {
    try {
      // A string by construction: planPromotion and validateRecord both refuse a record without one.
      await setTag(name, /** @type {string} */ (priorLatest), PROMOTE_TAG);
      log(`${name}: ${PROMOTE_TAG} restored to ${priorLatest}`);
    } catch (error) {
      failed.push(name);
      log(`${name}: FAILED to restore ${PROMOTE_TAG} to ${priorLatest} (${reason(error)})`);
    }
  }
  return { ok: failed.length === 0, failed };
}

/** The pause between STEP 7's reads. */
export const VERIFY_DELAY_MS = 15_000;

/**
 * How many reads fit a REGISTRY_WINDOW_SECONDS window at `delayMs` apart: one at the start, then
 * one per delay until the window is spent. Window 0 is one read, the old fail-fast behaviour.
 * @param {string | number} windowSeconds
 */
export function readLagAttempts(windowSeconds, delayMs = VERIFY_DELAY_MS) {
  const reads = Math.floor((Number(windowSeconds) * 1000) / delayMs) + 1;
  // Zero reads fail closed in both callers, with nothing printed to explain the exit 1, so keep one.
  return Number.isFinite(reads) && reads >= 1 ? reads : 1;
}

/**
 * Confirms the registry now serves the expected `latest` for every package. A
 * tag write returning success is not the registry serving it, so this re-reads,
 * with a bounded wait for the read to catch up.
 */
export async function verifyTags({
  expected,
  readTags = (name) => readDistTags(name),
  attempts = 10,
  delayMs = VERIFY_DELAY_MS,
  sleep = (ms) => new Promise((done) => setTimeout(done, ms)),
}) {
  let wrong = [];
  for (let attempt = 1; attempt <= attempts; attempt++) {
    wrong = [];
    for (const [name, value] of Object.entries(expected)) {
      const tags = await readTags(name).catch(() => ({}));
      if (tags[PROMOTE_TAG] !== value)
        wrong.push(`${name}: ${PROMOTE_TAG} reads ${JSON.stringify(tags[PROMOTE_TAG] ?? null)}, expected ${value}`);
    }
    if (!wrong.length) return { ok: true, attempts: attempt, wrong };
    if (attempt < attempts) await sleep(delayMs);
  }
  return { ok: false, attempts, wrong };
}

// ── The Release run and its artifact (LCLI-621) ─────────────────────────────────────────────────

/**
 * Is `run` (the GitHub API's workflow-run object) this repository's dispatched release.yml run of
 * exactly `commit`, and did it succeed? Returns every problem. quest-cli checks the same three fields of
 * its qualification run (QCLI-399, qualifyBundle).
 *
 * `excused` waives ONLY the conclusion check, and only when evaluateWindowsProbeExcuse (DEC-204
 * (a4)) has accepted the run: every other field is still checked.
 * @param {any} run @param {{ runId: string, commit: string, excused?: boolean }} expected
 */
export function checkReleaseRun(run, { runId, commit, excused = false }) {
  /** @type {string[]} */
  const problems = [];
  if (!run || typeof run !== "object" || Array.isArray(run)) return [`run ${runId} did not read as a workflow run`];
  if (String(run.id ?? "") !== runId) problems.push(`the API answered for run ${JSON.stringify(run.id)}, not ${runId}`);
  if (run.path !== RELEASE_WORKFLOW)
    problems.push(`run ${runId} is ${JSON.stringify(run.path)}, not ${RELEASE_WORKFLOW}`);
  if (run.head_sha !== commit)
    problems.push(`run ${runId} built ${JSON.stringify(run.head_sha)}, but the tag peels to ${commit}`);
  if (run.conclusion !== "success" && !excused)
    problems.push(`run ${runId} concluded ${JSON.stringify(run.conclusion)}, not "success"`);
  // release.yml is workflow_dispatch only, and its artifact must have been built from this
  // repository, never a fork's head (LCLI-621 review F8).
  if (run.event !== "workflow_dispatch")
    problems.push(`run ${runId} was triggered by ${JSON.stringify(run.event)}, not "workflow_dispatch"`);
  if (run.head_repository?.full_name !== OWN_REPOSITORY)
    problems.push(
      `run ${runId} built ${JSON.stringify(run.head_repository?.full_name ?? null)}'s code, not ${OWN_REPOSITORY}'s`,
    );
  return problems;
}

/** A Windows release-gate-probe arm, by EXACT job name as release.yml's probe matrix renders it. */
const WINDOWS_PROBE_JOB =
  /^release gate probe \(win32-(?:x64|arm64): fresh build accepts \[targets\], previous release rejects it\)$/;
/**
 * The jobs a publish:false dry run SKIPS BY CONSTRUCTION, by their FULL EXACT names as release.yml
 * renders them (release.yml gates each on `inputs.publish` or `inputs.ladybug_scale_observation`). Only
 * these may be skipped under DEC-204 (a4) condition 4: any other skipped job is one that did not run,
 * which is not one that succeeded, and a lookalike name (one of these plus a suffix) is another job.
 *
 * DEC-331 RENAMED the publish job (`npm stage publish`, not `npm publish` under OIDC trusted
 * publishing) and DELETED `verify this release's own provenance (LCLI-481)` from release.yml: the
 * provenance check now runs in release-verify.yml, after the operator approves the staged release.
 * Both facts are why the name below is exact, and why the old post-provenance name is GONE from the
 * set rather than left as a harmless entry -- an entry for a job that cannot exist is a stale pin.
 */
const PUBLISH_JOB_NAME = "publish (npm stage, DEC-331)";
const SKIPPED_BY_CONSTRUCTION = new Set([
  PUBLISH_JOB_NAME,
  "Ladybug optional 1 GiB observation (ubuntu-24.04 x64)",
  // OCTX-883: present in release.yml but candidate-mode-only, so skipped on every release run.
  "candidate receipt (pack only)",
]);
/** The whole line setup-quest's source fallback emits on a Windows runner (.github/actions/setup-quest/action.yml), RUNNER_OS filled in. On Windows it is now the residual after the newest-published substitution fails or is unavailable (DEC-317 (a36)(3), narrowed by (a43)). */
const SETUP_QUEST_WINDOWS_REFUSAL =
  "##[error]setup-quest's source fallback does not support Windows runners (this runner is Windows): its shim is an extensionless bash script, which a bare-name lookup cannot resolve there. A Windows caller needs a different mechanism — see ADR-0023 and DEC-55.";
/** The step-failure echo GitHub appends after any failing `run:` step; the one other ##[error] line a refused arm carries. */
const STEP_EXIT_ECHO = /^##\[error\]Process completed with exit code \d+\.$/;

/**
 * The `##[error]` lines of a job log, each stripped of its leading timestamp (and BOM). The log also
 * carries the step's own SOURCE, where the same words sit inside an `echo`, so only a line that
 * STARTS with the annotation counts.
 * @param {string} log
 */
export function errorAnnotations(log) {
  return String(log)
    .split(/\r?\n/)
    .map((line) => line.replace(/^﻿?\d{4}-\d\d-\d\dT[\d:.]+Z /, ""))
    .filter((line) => line.startsWith("##[error]"));
}

/**
 * DEC-204 (a4): may a Release run that concluded "failure" still be promoted? Only when ALL FOUR hold,
 * each evaluated and each named when it fails. On Windows, setup-quest first substitutes the newest
 * PUBLISHED quest when the declared version is unobtainable (DEC-317 (a36)(3), narrowed to Windows
 * by (a43)); the refusal this excuse looks for is therefore the RESIDUAL source-fallback refusal,
 * reached only when that substitution itself failed or was unavailable:
 *   1. every failed job is a Windows release-gate-probe arm (and at least one is);
 *   2. each such arm's ##[error] lines are EXACTLY the setup-quest Windows refusal, then at most one
 *      generic runner line (`Process completed with exit code N.`) AFTER it: a generic line first,
 *      two of them, or any other ##[error] line refuses;
 *   3. @opum-ai/quest@<version> was NOT installable from npm at the run's start: npm's own
 *      `time[<version>]` against the run's created_at, never against now. An absent publish time
 *      counts as not installable; an unreadable registry, or a time that does not parse, does not;
 *   4. every other job concluded success; the only skip allowed is a job that a publish:false dry
 *      run skips by construction (SKIPPED_BY_CONSTRUCTION: publish, this release's provenance
 *      verification, the 1 GiB observation, the candidate receipt job), and only when the publish
 *      job is present and itself
 *      skipped (so the run published nothing); any other skipped job refuses by name.
 * The three readers are injected, so no test needs a network.
 * @param {{ run: any, runId: string, version: string,
 *   readJobs: () => Promise<any>, readJobLog: (jobId: number) => Promise<string>,
 *   readQuestPublishTimes: () => Promise<any> }} input
 * @returns {Promise<{ excused: boolean, excusedJobs: string[], failed: string[] }>}
 */
export async function evaluateWindowsProbeExcuse({ run, runId, version, readJobs, readJobLog, readQuestPublishTimes }) {
  /** @type {string[]} */
  const failed = [];
  /** @type {string[]} */
  const excusedJobs = [];
  const refuse = () => ({ excused: false, excusedJobs: [], failed });

  let jobsDoc;
  try {
    jobsDoc = await readJobs();
  } catch (error) {
    failed.push(`condition 1: the jobs of run ${runId} could not be read (${firstLine(error)})`);
    return refuse();
  }
  const jobs = Array.isArray(jobsDoc?.jobs) ? jobsDoc.jobs : null;
  if (!jobs || !Number.isInteger(jobsDoc.total_count) || jobsDoc.total_count !== jobs.length) {
    failed.push(
      `condition 1: the jobs of run ${runId} did not read in full (${jobs ? `${jobs.length} of ${JSON.stringify(jobsDoc.total_count)}` : "no job list"}), and an unread job is not a successful one`,
    );
    return refuse();
  }

  // DEC-204 (a4), ruling D: the named skips below are excused ONLY when the publish job is present
  // and itself skipped, which shows this run published nothing. A run whose publish job ran, or
  // that has none, cannot have its skips excused.
  const publishJobs = jobs.filter((job) => job.name === PUBLISH_JOB_NAME);
  if (publishJobs.length !== 1 || publishJobs[0].conclusion !== "skipped")
    failed.push(
      `condition 4: the publish job ${publishJobs.length === 0 ? "is absent" : publishJobs.length > 1 ? `appears ${publishJobs.length} times` : `concluded ${JSON.stringify(publishJobs[0].conclusion)}`}, so run ${runId} is not shown to have published nothing, and no skipped job can be excused`,
    );

  const unsuccessful = jobs.filter(
    (job) => job.conclusion !== "success" && !(job.conclusion === "skipped" && SKIPPED_BY_CONSTRUCTION.has(job.name)),
  );
  const windowsFailures = unsuccessful.filter(
    (job) => WINDOWS_PROBE_JOB.test(String(job.name)) && job.conclusion === "failure",
  );
  const others = unsuccessful.filter((job) => !windowsFailures.includes(job));
  if (others.length)
    failed.push(
      `condition 1/4: a job other than a Windows release-gate-probe arm did not succeed: ${others.map((job) => `${JSON.stringify(job.name)} (${job.conclusion})`).join(", ")}`,
    );
  if (!windowsFailures.length && !others.length)
    failed.push(
      `condition 1: run ${runId} concluded failure but no job failed, so there is no Windows probe arm to excuse`,
    );

  if (!others.length) {
    for (const job of windowsFailures) {
      let log;
      try {
        log = await readJobLog(job.id);
      } catch (error) {
        failed.push(`condition 2: the log of ${JSON.stringify(job.name)} could not be read (${firstLine(error)})`);
        continue;
      }
      const annotations = errorAnnotations(log);
      const isRefusal = (/** @type {string} */ line) => line === SETUP_QUEST_WINDOWS_REFUSAL;
      const strangers = annotations.slice(1).filter((line) => !STEP_EXIT_ECHO.test(line));
      // The set must be EXACTLY the refusal, then at most one generic exit line after it.
      if (!annotations.some(isRefusal))
        failed.push(`condition 2: ${JSON.stringify(job.name)} does not show setup-quest's Windows refusal`);
      else if (!isRefusal(annotations[0] ?? ""))
        failed.push(
          `condition 2: ${JSON.stringify(job.name)}'s first ##[error] line is not the setup-quest refusal, and a generic exit line before it refuses: ${JSON.stringify(annotations[0])}`,
        );
      else if (strangers.length)
        failed.push(
          `condition 2: ${JSON.stringify(job.name)} carries another ##[error] line: ${JSON.stringify(strangers[0])}`,
        );
      else if (annotations.length > 2)
        failed.push(
          `condition 2: ${JSON.stringify(job.name)} carries ${annotations.length} ##[error] lines; only the refusal and at most one generic exit line after it are allowed`,
        );
      else excusedJobs.push(String(job.name));
    }
  }

  const startedAt = Date.parse(String(run?.created_at ?? ""));
  if (Number.isNaN(startedAt))
    failed.push(`condition 3: run ${runId} carries no created_at that parses, so the run's start is unknown`);
  else {
    let times;
    try {
      const parsed = JSON.parse(String(await readQuestPublishTimes()));
      times = Array.isArray(parsed) ? (parsed.length === 1 ? parsed[0] : null) : parsed;
      if (!times || typeof times !== "object" || Array.isArray(times)) throw new Error("not an object");
    } catch (error) {
      failed.push(`condition 3: ${QUEST_PACKAGE}'s publish times could not be read (${firstLine(error)})`);
    }
    if (times) {
      // Decided by KEY, never by value: only time[<version>] is read, and an absent key is the
      // ruled "not installable" case. A key that is present with anything but a string refuses.
      if (Object.hasOwn(times, version)) {
        const published = times[version];
        const publishedAt = typeof published === "string" ? Date.parse(published) : Number.NaN;
        if (Number.isNaN(publishedAt))
          failed.push(
            `condition 3: ${QUEST_PACKAGE}@${version}'s publish time ${JSON.stringify(published)} does not parse`,
          );
        else if (publishedAt <= startedAt)
          failed.push(
            `condition 3: ${QUEST_PACKAGE}@${version} was already installable when the run started (published ${published}, run created ${run.created_at})`,
          );
      }
    }
  }

  if (failed.length) return refuse();
  return { excused: true, excusedJobs, failed };
}

/**
 * Reads a downloaded npm-packages artifact. An ORDINARY release artifact holds the eight this
 * script promotes -- the six platforms at X, ONE launcher at X-rc.N (N read from its name, never
 * passed) and the carried launcher at X -- plus the rc alias and the X alias, which are admitted
 * by exact name and not promoted (DEC-317 (a17): the alias stays in the artifact for P8c). The
 * aliases are admitted but NOT required: an eight-name ordinary artifact still passes, deliberately,
 * for artifacts and fixtures predating the alias. Each
 * promoted tarball is hashed from the bytes on disk, and the two launchers are compared by
 * scripts/launcher-equivalence.mjs -- publish-release.sh's resolve_launcher_rc and its equivalence
 * gate, re-run on the bytes this script is about to publish. A CANDIDATE-STAGED artifact (the six
 * platforms at X, the launcher X and the alias X, with no launcher X-rc.N) is refused by name: P8c's
 * release-promote is its promote path (DEC-317 (a17)), not this script.
 * On success `aliases` is the alias tarball names it ACTUALLY found (sorted; empty when the
 * artifact carries neither, as pre-alias fixtures do), and the run summary is built from it
 * (OCTX-908 / DEC-317 (a21)).
 * @param {string} dir @param {string} version
 */
export async function readArtifact(dir, version) {
  /** @type {string[]} */
  const problems = [];
  const present = (await readdir(dir)).filter((name) => name.endsWith(".tgz")).sort();
  const rcPrefix = `opum-ai-context-${version}-rc.`;
  const rcNames = present.filter((name) => name.startsWith(rcPrefix));
  let launcherVersion = null;
  if (rcNames.length !== 1) {
    // The candidate-staged shape is a DIFFERENT eight: the six platforms at X, the launcher X and
    // the alias X, with no rc launcher. Name it, so the operator is sent to P8c rather than to a
    // missing-tarball hunt.
    if (rcNames.length === 0) {
      const candidateShape = [
        ...RELEASE_PACKAGES.filter((name) => name !== LAUNCHER).map((name) => tarballName(name, version)),
        tarballName(LAUNCHER, version),
        tarballName(ALIAS_NAME, version),
      ].sort();
      if (present.length === candidateShape.length && candidateShape.every((name) => present.includes(name)))
        return {
          ok: false,
          problems: [
            `the artifact has the candidate-staged shape (six platforms at ${version}, the launcher ${tarballName(LAUNCHER, version)} and the alias ${tarballName(ALIAS_NAME, version)}, with no launcher ${version}-rc.<N>); a candidate-staged release is promoted by release-promote (P8c, not yet available, OCTX-838) per DEC-317 (a17), not by promote-latest, which reads the ordinary release artifact`,
          ],
        };
    }
    problems.push(
      `the artifact must hold exactly one launcher ${rcPrefix}<N>.tgz, and holds ${rcNames.length}; it holds ${present.length} tarball(s) in all: ${JSON.stringify(present)}`,
    );
  } else {
    const candidate = /** @type {string} */ (rcNames[0]).slice("opum-ai-context-".length, -".tgz".length);
    if (isLauncherVersionOf(version, candidate)) launcherVersion = candidate;
    else problems.push(`${rcNames[0]} does not name a launcher ${version}-rc.<N> with N a positive integer`);
  }
  if (!launcherVersion) return { ok: false, problems };
  const finalName = tarballName(LAUNCHER, version);
  const stagedNames = expectedTarballNames(version, launcherVersion);
  const wanted = [...stagedNames, finalName].sort();
  // The ordinary release artifact also carries the alias at X-rc.N and at X (DEC-317 (a17)). They
  // are admitted by exact name and are not promoted here; any OTHER extra .tgz still refuses.
  const allowedAliases = [tarballName(ALIAS_NAME, launcherVersion), tarballName(ALIAS_NAME, version)];
  // The aliases actually found: the run summary and the --without-alias split are built from this
  // field, never from a hard-coded alias list (OCTX-908 / DEC-317 (a21)).
  const aliases = allowedAliases.filter((name) => present.includes(name)).sort();
  const allowed = [...wanted, ...allowedAliases].sort();
  for (const name of wanted) if (!present.includes(name)) problems.push(`the artifact is missing ${name}`);
  for (const name of present)
    if (!allowed.includes(name)) problems.push(`the artifact carries ${name}, which is not part of release ${version}`);
  if (problems.length) return { ok: false, problems };

  /** @type {(name: string) => Promise<ArtifactFile>} */
  const file = async (name) => {
    const path = join(dir, name);
    const bytes = await readFile(path);
    return { filename: name, path, sha256: sha256Hex(bytes), integrity: integrityOf(bytes) };
  };
  /** @type {Record<string, string>} */
  const staged = {};
  for (const name of stagedNames) staged[name] = (await file(name)).sha256;
  const rc = await file(tarballName(LAUNCHER, launcherVersion));
  const final = await file(finalName);
  try {
    const equivalence = compareLauncherTarballs(await readFile(rc.path), await readFile(final.path), {
      version,
      rcVersion: launcherVersion,
    });
    for (const problem of equivalence.problems) problems.push(`launcher equivalence (artifact): ${problem}`);
  } catch (error) {
    problems.push(`launcher equivalence (artifact) could not be measured: ${reason(error)}`);
  }
  return { ok: problems.length === 0, problems, launcherVersion, staged, rc, final, aliases };
}

/**
 * DEC-317 (a21): the split a `--without-alias` run records in its run summary. It is built from
 * the aliases `readArtifact` reports (the same field the artifact line prints), never a hard-coded
 * alias list: it names the alias tarballs the artifact actually carried, or that there were none.
 * @param {{ version: string, aliases: string[] }} input
 */
export function withoutAliasSplitSummary({ version, aliases }) {
  const found = aliases.length === 0 ? "none found" : aliases.join(", ");
  return `Run summary (--without-alias, DEC-317 (a21)): for ${version}, the alias ${ALIAS_NAME} is not promoted and the six platforms plus the launcher ${LAUNCHER} are promoted without it; alias tarballs found in the artifact: ${found}.`;
}

/**
 * Appends one line to GitHub's step summary when `env.GITHUB_STEP_SUMMARY` names a file (the
 * same delivery the release jobs use). A summary that cannot be written never changes a run's
 * verdict.
 */
async function recordStepSummary(line, env) {
  const path = env.GITHUB_STEP_SUMMARY;
  if (!path) return;
  try {
    await appendFile(path, `${line}\n`);
  } catch {
    // The run's verdict never depends on the summary file.
  }
}

/**
 * Downloads exactly what the registry serves for one package version, into `into`, and returns the
 * file's path. The name npm reports must be a bare filename, so the path cannot leave `into`.
 * @param {string} spec @param {string} into @param {{ run?: Function }} [options]
 */
export async function downloadServedTarball(spec, into, { run = defaultRun } = {}) {
  const { stdout } = await run("npm", packArgs(spec, into));
  const parsed = JSON.parse(stdout);
  // npm 12.1.0 answers with an object keyed by package name ({"@opum-ai/context": {filename, ...}},
  // measured against the real registry); older npm with a one-element array. Exactly one entry.
  const entries = Array.isArray(parsed) ? parsed : parsed && typeof parsed === "object" ? Object.values(parsed) : [];
  const entry = entries.length === 1 ? entries[0] : null;
  const filename = entry?.filename;
  if (typeof filename !== "string" || !filename || basename(filename) !== filename)
    throw new Error(`npm pack ${spec} reported no archive filename (${JSON.stringify(filename)})`);
  return join(into, filename);
}

/**
 * STEP 6 (opum-cli-e2e receipts/README.md, "What a reader must do", read at 4f078e6b), re-derived
 * from the registry each time it is called, never from a recorded verdict:
 *   - the X launcher about to publish still hashes to the pass-1 receipt's
 *     launcherSubstitution.finalTarball.sha256 (the receipt is the authority, not an earlier read);
 *   - `npm pack` of the rc npm serves at launcherVersion RIGHT NOW is sha256-identical to the
 *     artifact's rc, so the rc opum-cli-e2e qualified is still the rc on the registry;
 *   - X is that SERVED rc with only its version substituted (scripts/launcher-equivalence.mjs).
 * Runs before anything moves, and again inside the launcher publish, after the platforms moved.
 * Every failure is returned, not just the first.
 * @param {{ version: string, launcherVersion: string, rc: ArtifactFile, final: ArtifactFile, finalSha256: string,
 *   download: (spec: string, into: string) => Promise<string> }} args
 */
export async function checkServedLauncher({ version, launcherVersion, rc, final, finalSha256, download }) {
  /** @type {string[]} */
  const problems = [];
  const finalBytes = await readFile(final.path);
  const finalDigest = sha256Hex(finalBytes);
  if (finalDigest !== finalSha256)
    problems.push(
      `${final.filename} hashes to sha256 ${finalDigest} now; the pass-1 receipt's launcherSubstitution.finalTarball.sha256 is ${finalSha256}`,
    );
  const scratch = await mkdtemp(join(tmpdir(), "lore-served-launcher-"));
  try {
    let served;
    try {
      served = await download(`${LAUNCHER}@${launcherVersion}`, scratch);
    } catch (error) {
      problems.push(`${LAUNCHER}@${launcherVersion} could not be downloaded from the registry (${firstLine(error)})`);
      return { ok: false, problems };
    }
    const servedBytes = await readFile(served);
    const servedDigest = sha256Hex(servedBytes);
    if (servedDigest !== rc.sha256)
      problems.push(
        `npm serves ${LAUNCHER}@${launcherVersion} as sha256 ${servedDigest}; the artifact's ${rc.filename} is ${rc.sha256}`,
      );
    try {
      const equivalence = compareLauncherTarballs(servedBytes, finalBytes, { version, rcVersion: launcherVersion });
      for (const problem of equivalence.problems)
        problems.push(
          `the served ${launcherVersion} and ${final.filename} differ beyond the version string: ${problem}`,
        );
    } catch (error) {
      problems.push(`launcher equivalence against the served rc could not be measured: ${reason(error)}`);
    }
    return { ok: problems.length === 0, problems };
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

/**
 * Is `name@version` on the registry, and as what? `absent` ONLY for npm's own not-found (E404, "No
 * match found for version" -- measured with npm 12.1.0); anything else that fails to read THROWS,
 * because an unreadable registry read as absent would publish over a version already there. The
 * same rule as publish-release.sh's registry_probe (LCLI-621 review F1). quest-cli's isPublished
 * reads any failure as absent; this deliberately does not.
 * @param {string} name @param {string} version @param {{ run?: Function }} [options]
 * @returns {Promise<{ state: "absent" } | { state: "present", integrity: string | null }>}
 */
export async function probeVersion(name, version, { run = defaultRun } = {}) {
  let stdout;
  try {
    ({ stdout } = await run("npm", versionReadArgs(`${name}@${version}`)));
  } catch (error) {
    const any = /** @type {any} */ (error);
    const text = `${any?.stdout ?? ""}\n${any?.stderr ?? ""}\n${reason(error)}`;
    if (/\bE404\b|No match found for version/.test(text)) return { state: "absent" };
    throw new Error(
      `npm view ${name}@${version} failed with something other than npm's not-found (${firstLine(error)})`,
    );
  }
  let view;
  try {
    const parsed = JSON.parse(stdout);
    view = Array.isArray(parsed) ? (parsed.length === 1 ? parsed[0] : null) : parsed;
  } catch {
    view = null;
  }
  if (!view || typeof view !== "object")
    throw new Error(`npm view ${name}@${version} answered without an error and without a version object`);
  const integrity = view.dist && typeof view.dist.integrity === "string" ? view.dist.integrity : null;
  return { state: "present", integrity };
}

/**
 * Publishes the X launcher onto `latest`, or -- on a rerun after it already landed -- confirms npm
 * holds exactly the artifact's bytes and moves the tag. Step 6 runs first, every time, so nothing
 * irreversible happens on a re-derivation that no longer holds.
 * @param {{ version: string, final: ArtifactFile, recheck: () => Promise<{ ok: boolean, problems: string[] }>,
 *   publish: (tarball: string) => Promise<unknown>, setTag: SetTag,
 *   probe: (name: string, version: string) => Promise<{ state: string, integrity?: string | null }> }} args
 */
export async function publishFinalLauncher({ version, final, recheck, publish, setTag, probe }) {
  const again = await recheck();
  if (!again.ok)
    throw new Error(
      `step 6 no longer holds against the registry, so ${version} was NOT published: ${again.problems.join("; ")}`,
    );
  const state = await probe(LAUNCHER, version);
  if (state.state === "present") {
    // An unreadable integrity is lag or a failed read, not a mismatch: the remedy is a rerun at the
    // same version (Article 3 clause 5).
    if (!state.integrity)
      throw new Error(
        `${LAUNCHER}@${version} is on the registry but its dist.integrity could not be read; re-run the promotion at the same version`,
      );
    if (state.integrity !== final.integrity)
      throw new Error(
        `${LAUNCHER}@${version} is already on the registry as ${state.integrity}, not the artifact's ${final.integrity}; this needs a new version, not a rerun. Do NOT run npm unpublish`,
      );
    await setTag(LAUNCHER, version, PROMOTE_TAG);
    return "already on npm as the artifact's bytes; tag moved";
  }
  await publish(final.path);
  return `published from ${final.filename}`;
}

/**
 * STEP 7's integrity half: npm serves X as the artifact's X launcher. An absent or unreadable
 * answer is retried, because the registry's read lags a publish; a different integrity is not.
 * @param {{ version: string, final: ArtifactFile, probe: (name: string, version: string) => Promise<{ state: string, integrity?: string | null }>,
 *   attempts?: number, delayMs?: number, sleep?: (ms: number) => Promise<void> }} args
 */
export async function verifyFinalLauncher({
  version,
  final,
  probe,
  attempts = 10,
  delayMs = VERIFY_DELAY_MS,
  sleep = (ms) => new Promise((done) => setTimeout(done, ms)),
}) {
  let last = "no read was made";
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      const state = await probe(LAUNCHER, version);
      if (state.state === "present" && state.integrity === final.integrity)
        return { ok: true, attempts: attempt, problems: [] };
      if (state.state === "present" && state.integrity)
        return {
          ok: false,
          mismatch: true,
          attempts: attempt,
          problems: [
            `${LAUNCHER}@${version}: npm serves ${state.integrity}, the artifact's ${final.filename} is ${final.integrity}; restore every latest with \`node scripts/promote-latest.mjs --rollback <record>\`, and do NOT unpublish`,
          ],
        };
      last = state.state === "absent" ? "npm answered not-found" : "npm returned no dist.integrity";
    } catch (error) {
      last = reason(error);
    }
    if (attempt < attempts) await sleep(delayMs);
  }
  return {
    ok: false,
    mismatch: false,
    attempts,
    problems: [`${LAUNCHER}@${version}: ${last} after ${attempts} reads`],
  };
}

/**
 * THE README READ-BACK (LCLI-616): A4 of the shipped-README version contract (LCLI-510) and
 * OPAG-474 AC3, run once, here, after the final X launcher's fresh publish onto `latest` -- the
 * publish that makes npm derive the package-level `readme`. It is scripts/readme-readback.sh, not a
 * second implementation: that script re-runs the generator's own assertions over what npm serves,
 * discriminates propagation lag from a defect, and is driven branch by branch by
 * test/readme-readback.test.ts. It used to run at the end of release.yml's staging job, where a
 * staged X-rc.N never sets the field (and the job's checkout lacked the script: LCLI-616).
 */
export const README_READBACK_SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "readme-readback.sh");

/**
 * The exit code for "promoted, but the README read-back did not establish the readme": its verdict
 * was DID NOT PASS or NOT CONFIRMED. DISTINCT from 1 on purpose. LCLI-621's review argued the
 * read-back should only warn, because a non-zero exit "invites the wrong remedy": the promotion is
 * complete, npm pages are immutable, and --rollback cannot give a page a readme. That argument is
 * about the REMEDY, not about whether to say it failed, and a warning a pipeline exits 0 on is one
 * nobody acts on. So the answer here is a code no refusal or failed move uses, paired with a message
 * that says in as many words: complete, verified, do NOT roll back, and how to re-read by hand.
 *
 * NOT CONFIRMED exits 3 too, not 0 (LCLI-616 review F2). Its cases -- the previous release's README
 * still served, an empty readme on a packument that does not list X yet, a checker or a script that
 * could not run -- all end with the readme unproven, and the operator's remedy is the same as for
 * DID NOT PASS: do not roll back, re-read by hand, record what was read. Exit 0 there would report
 * "verified nothing" as done. The label printed beside it says which of the two it was.
 *
 * WIDENED BY LCLI-622 to "promotion complete and verified, a post-latest step did not complete":
 * a GitHub Release that was not cut exits 3 as well. Same reasoning, same remedy class: `latest`
 * is right, rolling it back would undo a correct release and cut nothing, and the fix is the
 * repair command the message prints. quest-cli exits 1 here, because its read-back is report-only
 * and it has no such code; lore's 1 is the class that can call for --rollback, so a complete
 * promotion never uses it. One code for both needs no precedence rule when both fail: the
 * messages and the checklist say which.
 */
export const README_READBACK_EXIT = 3;

/** The three read-back outcomes, as printed. */
export const READBACK_PASSED = "PASSED";
export const READBACK_NOT_CONFIRMED = "NOT CONFIRMED";
export const READBACK_FAILED = "DID NOT PASS";

/**
 * The grammar REGISTRY_WINDOW_SECONDS must match: a whole number of seconds, 0 to 999999999, no
 * leading zero. main() refuses anything else before step 1, dry run included (LCLI-626 review 1),
 * because scripts/readme-readback.sh refuses it too, and it runs only AFTER every latest move and the
 * X publish -- so an unchecked `30m` completed a promotion and then read back nothing. That script
 * carries the same pattern as its `window_re` literal; test/promote-latest.test.ts holds the two to
 * one string. Unset or empty means the default, 1800, as the script's `:=` makes it.
 */
export const REGISTRY_WINDOW = /^(0|[1-9][0-9]{0,8})$/;

/** scripts/readme-readback.sh's last-line contract: `A4 VERDICT: <PASSED|NOT-CONFIRMED|FAILED> <reason>`. */
export const VERDICT_LINE = /^A4 VERDICT: (PASSED|NOT-CONFIRMED|FAILED) (.+)$/;

/**
 * The environment the read-back runs npm under. The script calls `npm view` with no flags, so the
 * pins travel as npm config variables: `npm_config_@opum-ai:registry` is the one that beats a scope
 * registry set in any npmrc (review F6), `npm_config_userconfig` sends no token, exactly as the
 * ANONYMOUS reads above. Measured on npm 12.1.0 from a directory whose .npmrc sets
 * `@opum-ai:registry=http://127.0.0.1:9/`: these three reach the public registry, and
 * `npm_config_registry` alone does not. REGISTRY_WINDOW_SECONDS passes through from `env`; every
 * other npm config variable, in either case, is dropped.
 * @param {Record<string, string | undefined>} env
 */
export function readbackEnv(env) {
  // Every inherited npm config variable goes first, in ANY case: npm reads NPM_CONFIG_* as well as
  // npm_config_*, and an uppercase `NPM_CONFIG_@OPUM-AI:REGISTRY` beat the lowercase pin below
  // (LCLI-616 review F7, measured). The read-back needs none of the caller's npm configuration.
  const inherited = Object.fromEntries(Object.entries(env).filter(([key]) => !/^npm_config_/i.test(key)));
  return { ...inherited, ...READBACK_NPM_PINS };
}

/** The three npm config variables readbackEnv pins, shared with the printed re-read command. */
const READBACK_NPM_PINS = Object.freeze({
  npm_config_userconfig: devNull,
  npm_config_registry: PUBLIC_REGISTRY,
  "npm_config_@opum-ai:registry": PUBLIC_REGISTRY,
});

/** A POSIX-shell word: bare when it is plainly safe, single-quoted otherwise. @param {string} word */
function shellWord(word) {
  return /^[\w@%+=:,./-]+$/.test(word) ? word : `'${word.replaceAll("'", `'\\''`)}'`;
}

/**
 * The by-hand re-read commands printed when the read-back does not pass (LCLI-626 N2). Pinned
 * exactly as this script's own reads are, or an operator whose ~/.npmrc sets an `@opum-ai` scope
 * registry would read a mirror and record it as the public page: every `npm` word carries ANONYMOUS
 * (`--userconfig=<devNull>` and both REGISTRY_PINS), and the script, which calls `npm view` with no
 * flags, runs under `env` with readbackEnv's three variables. `env` because
 * `npm_config_@opum-ai:registry` is not a shell identifier, so a bare `NAME=value cmd` prefix
 * cannot set it. `env` does not REMOVE an operator's own uppercase NPM_CONFIG_* either, but that
 * leaves no gap here, as LCLI-626's reviewer measured on npm 12.1.0: the one uppercase key that beat
 * the pin in F7, `NPM_CONFIG_@OPUM-AI:REGISTRY`, is not a shell identifier, so an operator's shell
 * cannot export it in the first place; and an exported uppercase NPM_CONFIG_REGISTRY or
 * NPM_CONFIG_USERCONFIG loses to the lowercase pins `env` adds.
 * @param {string} version @param {string} tarballFilename
 * @returns {{ size: string, view: string, rerun: string }}
 */
export function readbackRereadCommands(version, tarballFilename) {
  const flags = ANONYMOUS.map(shellWord).join(" ");
  const pins = Object.entries(READBACK_NPM_PINS)
    .map(([key, value]) => shellWord(`${key}=${value}`))
    .join(" ");
  const view = `npm view ${LAUNCHER} readme ${flags}`;
  return {
    size: `${view} | wc -c`,
    view,
    rerun: `d="$(mktemp -d)" && cd "$d" && npm pack ${LAUNCHER}@${version} ${flags} && tar -xzf ${shellWord(tarballFilename)} && cd package && env ${pins} bash ${shellWord(README_READBACK_SCRIPT)}`,
  };
}

/**
 * Writes the X tarball's OWN package/package.json and package/README.md into `into`: the cwd the
 * read-back reads ./package.json and ./README.md from, so "byte-equal" means equal to the bytes that
 * shipped, not to this checkout's copies. Throws if either is absent.
 * @param {string} tarball @param {string} into
 */
export async function extractReadbackInputs(tarball, into) {
  const entries = readTarEntries(await readFile(tarball));
  for (const name of ["package.json", "README.md"]) {
    const entry = entries.find((e) => e.path === `package/${name}` && e.type === "file");
    if (!entry) throw new Error(`${basename(tarball)} carries no package/${name}`);
    await writeFile(join(into, name), entry.content);
  }
}

/**
 * @typedef {{ state: string, code: number | string | null, output: string, verdict: string, tooling: boolean }} Readback
 */

/**
 * Runs the read-back through the injectable runner and classifies it by the script's VERDICT LINE,
 * never by "the last line it printed" (LCLI-616 review F1): the script's paths print checker findings
 * and multi-line prose in varying order, and stderr lands after stdout here. PASSED needs the
 * PASSED line AND exit 0. Anything that produced no verdict line -- a temp directory that could not
 * be made, an X tarball without its README, a script that could not start or died -- is a TOOLING
 * failure and NOT CONFIRMED, never a claim about the registry. Never throws.
 * @param {{ run?: Function, final: ArtifactFile, env: Record<string, string | undefined>, tempRoot?: string }} args
 * @returns {Promise<Readback>}
 */
export async function runReadmeReadback({ run = defaultRun, final, env, tempRoot = undefined }) {
  /** @param {string} why @param {number | string | null} code @param {string} output */
  const tooling = (why, code, output) => ({
    state: READBACK_NOT_CONFIRMED,
    code,
    output,
    verdict: `tooling failure, nothing was verified: ${why}`,
    tooling: true,
  });
  let dir;
  try {
    dir = await mkdtemp(join(tempRoot ?? tmpdir(), "lore-readme-readback-"));
    await extractReadbackInputs(final.path, dir);
  } catch (error) {
    if (dir) await rm(dir, { recursive: true, force: true });
    return tooling(`the read-back could not be set up (${reason(error)})`, null, "");
  }
  try {
    let code = /** @type {number | string | null} */ (0);
    let output;
    try {
      const done = await run("bash", [README_READBACK_SCRIPT], { cwd: dir, env: readbackEnv(env) });
      output = `${done.stdout ?? ""}${done.stderr ?? ""}`;
    } catch (error) {
      const any = /** @type {any} */ (error);
      code = any?.code ?? null;
      output = `${any?.stdout ?? ""}${any?.stderr ?? ""}` || reason(error);
    }
    const lines = String(output)
      .split("\n")
      .map((line) => line.trimEnd())
      .filter(Boolean);
    const text = lines.join("\n");
    const verdict = lines.findLast((line) => VERDICT_LINE.test(line));
    if (!verdict) return tooling(`the read-back printed no verdict line (exit ${code ?? "none"})`, code, text);
    const kind = /** @type {RegExpExecArray} */ (VERDICT_LINE.exec(verdict))[1];
    if (kind === "FAILED") return { state: READBACK_FAILED, code, output: text, verdict, tooling: false };
    if (kind === "PASSED" && code !== 0)
      return tooling(`the read-back said PASSED but exited ${code ?? "none"}`, code, text);
    return {
      state: kind === "PASSED" ? READBACK_PASSED : READBACK_NOT_CONFIRMED,
      code,
      output: text,
      verdict,
      tooling: false,
    };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** The one argv a commit object is read with, host and repository pinned. @param {string} sha */
export function commitReadArgs(sha) {
  return ["api", "--hostname", RECEIPT_HOST, `repos/${OWN_REPOSITORY}/git/commits/${sha}`];
}

/** The one argv a tree object is read with, host and repository pinned. @param {string} sha */
export function treeReadArgs(sha) {
  return ["api", "--hostname", RECEIPT_HOST, `repos/${OWN_REPOSITORY}/git/trees/${sha}`];
}

/**
 * The `skills/` tree SHA of `commit`, resolved through the same gh api chain the tag was peeled
 * with (commit -> root tree -> its `skills` entry), for the LCLI-469 handshake. opum-marketplace
 * records this value as its federation baseline. Never throws: an unresolved value is reported,
 * because the promotion before it is already complete.
 * @param {string} commit @param {{ run?: Function }} [options]
 * @returns {Promise<{ sha: string } | { error: string }>}
 */
export async function resolveSkillsTree(commit, { run = defaultRun } = {}) {
  try {
    const commitDoc = JSON.parse((await run("gh", commitReadArgs(commit))).stdout);
    // LCLI-626 N3, as resolveTagCommit's LCLI-613 review N5: each answer must be about the object
    // asked for, or a value resolved from some other commit or tree reaches the handshake.
    if (commitDoc?.sha !== commit)
      return { error: `asked for commit ${commit}, the API answered for ${JSON.stringify(commitDoc?.sha ?? null)}` };
    const root = commitDoc?.tree?.sha;
    if (typeof root !== "string" || !/^[0-9a-f]{40}$/.test(root))
      return { error: `commit ${commit} did not read as a commit with a tree` };
    const treeDoc = JSON.parse((await run("gh", treeReadArgs(root))).stdout);
    if (treeDoc?.sha !== root)
      return {
        error: `asked for root tree ${root} of ${commit}, the API answered for ${JSON.stringify(treeDoc?.sha ?? null)}`,
      };
    // A truncated listing cannot say an entry is absent, so it is named as what it is, never as "no
    // skills/ entry". Refused even when the entry IS listed: one rule, and never a guess.
    if (treeDoc.truncated === true)
      return {
        error: `root tree ${root} of ${commit} came back truncated from the API, so its skills/ entry was not read`,
      };
    const entries = Array.isArray(treeDoc?.tree) ? treeDoc.tree : [];
    const skills = entries.find((entry) => entry?.path === "skills" && entry?.type === "tree");
    if (!skills || typeof skills.sha !== "string" || !/^[0-9a-f]{40}$/.test(skills.sha))
      return { error: `root tree ${root} of ${commit} has no skills/ tree entry` };
    return { sha: skills.sha };
  } catch (error) {
    return { error: firstLine(error) || "the gh api read failed with no message" };
  }
}

/** Where the post-latest checklist lives in prose; test/promote-latest.test.ts holds the two to one list. */
export const POST_LATEST_RUNBOOK_ITEM = "docs/runbooks/release-publishing.md, section 3, item 8";

/**
 * THE POST-LATEST CHECKLIST (LCLI-618): what is due once `latest` reads X, printed when --promote
 * finishes, whatever the read-back said, because either way the promotion is complete. It used to
 * be publish-release.sh's closing checklist, printed after STAGING, when npm's package-level readme
 * had not been written and `latest` had not moved. Item 2, the GitHub Release, is an executed step
 * since LCLI-622: it reports what ensureGitHubRelease did, and names the repair command only when
 * the release was NOT cut. Nothing here asks a person to run `gh release create`.
 * @param {{ version: string, releaseRunId: string, recordPath: string, tagObject: string | null,
 *   commit: string, skillsTree: { sha: string } | { error: string },
 *   readback: { state: string, verdict: string },
 *   githubRelease: { ok: boolean, action: string, detail: string } }} args
 * @returns {string[]}
 */
export function postLatestChecklist({
  version,
  releaseRunId,
  recordPath,
  tagObject,
  commit,
  skillsTree,
  readback,
  githubRelease,
}) {
  const tag = `v${version}`;
  const label = {
    [READBACK_PASSED]: "PASSED",
    [READBACK_NOT_CONFIRMED]: "NOT CONFIRMED (see above: re-read it by hand; do NOT roll back)",
    [READBACK_FAILED]: "DID NOT PASS (see above; do NOT roll back)",
  }[readback.state];
  return [
    "",
    `Post-latest checklist for lore ${version} (${POST_LATEST_RUNBOOK_ITEM}):`,
    `  1. README read-back: ${label ?? readback.state}. It ran automatically; its verdict:`,
    `         ${readback.verdict}`,
    "     Record that line in the release-truth record (item 5).",
    `  2. GitHub Release for ${tag}: ${githubRelease.ok ? "DONE" : "NOT CUT (see above; do NOT roll back)"}. It ran automatically, from CHANGELOG.md's [${version}] section at the commit v${version} peels to; its outcome:`,
    `         ${githubRelease.detail}`,
    ...(githubRelease.ok
      ? []
      : ["     Fix the cause, then cut it by hand and record that you did:", `         ${REPAIR_COMMAND(version)}`]),
    `  3. Tell quest-cli that lore ${version} is live on latest; tell opum-e2e the same, for information; and`,
    "     opum-agent, whose go this was. Resolve each session with ListAgents and match on repository;",
    "     session names change on every restart.",
    "  4. The LCLI-469 marketplace handshake, second message: tell opum-marketplace that dist-tags.latest now reads",
    `     ${version}, and send these four values again, to be re-resolved rather than trusted:`,
    `         tag            ${tag}`,
    `         tag object     ${tagObject ?? `none: ${tag} is a lightweight tag`}`,
    `         peeled commit  ${commit}`,
    `         skills/ tree   ${"sha" in skillsTree ? skillsTree.sha : `NOT RESOLVED (${skillsTree.error}); resolve it by hand: git rev-parse '${commit}:skills'`}`,
    "     The pin bump must also regenerate the consumer's committed OKF schemas: run lore schema export under",
    `     this lore version (for example, npx --yes @opum-ai/context@${version} schema export) and commit the result`,
    "     with the pin bump, or the consumer's lore check goes red with exit 6.",
    "  5. Update docs/reference/lore-cli-release-truth.md: REPLACE its current-state claim so it states",
    `     ${version} is released, and record Release run ${releaseRunId}, the promotion record ${recordPath}, the`,
    "     read-back verdict above, and HOW the release was staged. A staging by scripts/publish-release.sh",
    "     carries no provenance attestation; say so rather than let a reader infer it.",
  ];
}

/** Length, prefix and a whitespace flag: the only things ever reported about a credential. */
export function tokenShape(token) {
  return {
    length: token.length,
    prefix: token.startsWith("npm_") ? "npm_" : "OTHER",
    whitespace: /\s/.test(token),
  };
}

/** publish-release.sh's credential order: Keychain, then NPM_TOKEN, else ~/.npmrc. */
export async function resolveToken({ run = defaultRun, env = process.env } = {}) {
  try {
    const { stdout } = await run("security", ["find-generic-password", "-s", KEYCHAIN_SERVICE, "-w"]);
    const token = stdout.replace(/\n$/, "");
    if (token) return { token, source: `keychain:${KEYCHAIN_SERVICE}` };
  } catch {
    // No Keychain entry, or no `security` at all: fall through.
  }
  if (env.NPM_TOKEN) return { token: env.NPM_TOKEN, source: "NPM_TOKEN" };
  return { token: null, source: "~/.npmrc" };
}

function parseArgs(argv) {
  const flag = (name) => {
    const index = argv.indexOf(name);
    if (index === -1) return undefined;
    const value = argv[index + 1];
    if (value === undefined || value.startsWith("--")) throw new Error(`${name} requires a value`);
    return value;
  };
  const known = new Set([
    "--record",
    "--rollback",
    "--otp",
    "--version",
    "--release-run",
    "--without-alias",
    "--dry-run",
    "--promote",
  ]);
  for (let i = 0; i < argv.length; i++) {
    if (!known.has(argv[i])) throw new Error(`unknown argument: ${argv[i]}`);
    if (!["--dry-run", "--promote", "--without-alias"].includes(argv[i])) i++;
  }
  return {
    rollbackPath: flag("--rollback"),
    recordPath: flag("--record"),
    otp: flag("--otp"),
    version: flag("--version"),
    releaseRun: flag("--release-run"),
    withoutAlias: argv.includes("--without-alias"),
    dryRun: argv.includes("--dry-run"),
    promoteRequested: argv.includes("--promote"),
  };
}

/**
 * The whole command. Returns an exit code rather than calling process.exit, so
 * a test can drive it with a stubbed runner and captured output.
 */
export async function main(
  argv,
  {
    run = defaultRun,
    env = process.env,
    out = (line) => console.log(line),
    err = (line) => console.error(line),
    readPackageVersion = async () => JSON.parse(await readFile(join(root, "package.json"), "utf8")).version,
    verifyOptions = {},
    readbackTempRoot = undefined,
  } = {},
) {
  const args = parseArgs(argv);
  if (
    args.rollbackPath &&
    (args.dryRun || args.promoteRequested || args.withoutAlias || args.recordPath || args.releaseRun !== undefined)
  )
    throw new Error("--rollback <record> stands alone: it restores the prior latest values that record names");
  if (!args.rollbackPath) {
    if (!args.recordPath)
      throw new Error(
        "--record <path> is required: it is where every prior latest is written before any tag moves, and what --rollback reads",
      );
    if (args.dryRun === args.promoteRequested)
      throw new Error("say --dry-run (read and report, change nothing) or --promote (move latest); exactly one");
    if (args.releaseRun === undefined)
      throw new Error(
        "--release-run <id> is required: the Release run whose npm-packages artifact was staged, and whose X launcher is what publishes to latest (LCLI-621)",
      );
    if (!/^[1-9][0-9]*$/.test(args.releaseRun))
      throw new Error(`--release-run must be a numeric run id, got ${JSON.stringify(args.releaseRun)}`);
  }
  // LCLI-613 review N4: a version that is not strict semver is refused before anything is read.
  if (args.version !== undefined && !SEMVER.test(args.version))
    throw new Error(
      `--version ${JSON.stringify(args.version)} is not a semver version (no "v" prefix, no dist-tag name)`,
    );
  // LCLI-626 review 1: the read-back's window, refused HERE rather than by the read-back after the
  // promotion. --rollback runs no read-back but its restore check waits out the same window
  // (LCLI-689), so it reads the variable too; an invalid value there is not refused, which would
  // stop a restore, and falls back to the default instead.
  const window = env.REGISTRY_WINDOW_SECONDS;
  const windowSet = window !== undefined && window !== "";
  if (!args.rollbackPath && windowSet && !REGISTRY_WINDOW.test(window))
    throw new Error(
      `REGISTRY_WINDOW_SECONDS ${JSON.stringify(window)} is not a whole number of seconds (0 to 999999999, no leading zero); nothing was read, moved or published`,
    );
  // LCLI-689: STEP 7 (and the rollback's restore check) waits out registry read lag for the same
  // window as the README read-back. An explicit verifyOptions (the tests') wins.
  const lagWindow = windowSet && REGISTRY_WINDOW.test(window) ? window : "1800";
  if (args.rollbackPath && windowSet && lagWindow !== window)
    err(
      `REGISTRY_WINDOW_SECONDS ${JSON.stringify(window)} is not a whole number of seconds (0 to 999999999, no leading zero); the restore check uses the default 1800s`,
    );
  const lagOptions = /** @type {{ attempts?: number, delayMs?: number, sleep?: (ms: number) => Promise<void> }} */ (
    verifyOptions
  );
  const waitOptions = {
    attempts: readLagAttempts(lagWindow, lagOptions.delayMs ?? VERIFY_DELAY_MS),
    ...lagOptions,
  };
  const readTags = (name) => readDistTags(name, { run });
  const execFile = (command, commandArgs, options) => run(command, commandArgs, options);
  const probe = (name, version) => probeVersion(name, version, { run });

  let record;
  /** The Part B facts --promote acts on; unset on --rollback. */
  let release = null;
  let artifactDir;
  let npmrcDir;
  try {
    if (args.rollbackPath) {
      record = JSON.parse(await readFile(args.rollbackPath, "utf8"));
      const valid = validateRecord(record);
      if (!valid.ok) {
        err(`Refusing to roll back from ${args.rollbackPath}:`);
        for (const problem of valid.problems) err(`  - ${problem}`);
        return 1;
      }
      const state = await checkRollbackState({ record, readTags });
      if (!state.ok) {
        err(`Refusing to roll back from ${args.rollbackPath} (release ${record.version}); nothing has moved:`);
        for (const problem of state.problems) err(`  - ${problem}`);
        return 1;
      }
    } else {
      const version = args.version ?? (await readPackageVersion());
      if (typeof version !== "string" || !SEMVER.test(version))
        throw new Error(`this checkout's package.json version ${JSON.stringify(version)} is not a semver version`);
      // DEC-317 (a21): release-promote (P8c, OCTX-838) is unbuilt, so promote-latest cannot
      // promote the alias @opum-ai/lore@X; it refuses unless an explicit --without-alias names the
      // split, so a context-without-lore release cannot happen silently.
      if (!args.withoutAlias) {
        err(
          `Refusing to promote ${version}: release-promote (P8c, OCTX-838) is unbuilt and this script does not promote the alias ${ALIAS_NAME}@${version}, so the promotion splits the context from its alias. Pass --without-alias explicitly to name the split; a run with that flag records it in its run summary. Nothing has moved.`,
        );
        return 1;
      }
      const runId = /** @type {string} */ (args.releaseRun);
      out(
        `Promoting @opum-ai/context ${version}${args.version ? " (--version)" : " (this checkout's package.json)"} from Release run ${runId}.`,
      );

      // 1. The commit v<version> peels to, and the Release run that built it.
      const peeled = await resolveTagCommit(version, { execFile });
      if (!peeled.commit) {
        err(`Refusing to promote ${version}: ${peeled.error}. Nothing has moved.`);
        return 1;
      }
      out(`v${version} peels to ${peeled.commit} (${peeled.chain.join(" -> ")}).`);
      let runMeta;
      try {
        runMeta = JSON.parse((await run("gh", releaseRunReadArgs(runId))).stdout);
      } catch (error) {
        err(
          `Refusing to promote ${version}: Release run ${runId} could not be read (${firstLine(error)}). Nothing has moved.`,
        );
        return 1;
      }
      // DEC-204 (a4): a run that concluded "failure" is looked at again ONLY when that is the one
      // thing wrong with it (the same call with the conclusion waived finds nothing else).
      let excuse = null;
      if (
        runMeta?.conclusion === "failure" &&
        checkReleaseRun(runMeta, { runId, commit: peeled.commit, excused: true }).length === 0
      )
        excuse = await evaluateWindowsProbeExcuse({
          run: runMeta,
          runId,
          version,
          readJobs: async () => JSON.parse((await run("gh", releaseRunJobsReadArgs(runId))).stdout),
          readJobLog: async (jobId) => (await run("gh", jobLogReadArgs(jobId))).stdout,
          readQuestPublishTimes: async () => (await run("npm", questPublishTimesReadArgs())).stdout,
        });
      const runProblems = checkReleaseRun(runMeta, { runId, commit: peeled.commit, excused: excuse?.excused === true });
      if (runProblems.length || (excuse && !excuse.excused)) {
        err(
          `Refusing to promote ${version}: run ${runId} is not a successful Release run of v${version}. Nothing has moved.`,
        );
        for (const problem of runProblems) err(`  - ${problem}`);
        if (excuse) for (const problem of excuse.failed) err(`  - DEC-204 (a4) excuse refused, ${problem}`);
        return 1;
      }
      if (excuse?.excused)
        out(
          `Run ${runId} concluded "failure" and is accepted under DEC-204 (a4): the only failed jobs are ${excuse.excusedJobs.map((name) => JSON.stringify(name)).join(" and ")}, each refused at setup-quest's Windows source fallback (the residual after the Windows newest-published substitution), and ${QUEST_PACKAGE}@${version} was not installable from npm when the run started.`,
        );

      // 2. Its npm-packages artifact, downloaded afresh: the bytes that were staged, and the X launcher.
      artifactDir = await mkdtemp(join(tmpdir(), "lore-promote-artifact-"));
      try {
        await run("gh", artifactDownloadArgs(runId, artifactDir));
      } catch (error) {
        err(
          `Refusing to promote ${version}: the ${ARTIFACT_NAME} artifact of run ${runId} could not be downloaded (${firstLine(error)}). It is the only copy of the ${version} launcher that was qualified; it may have expired. Nothing has moved.`,
        );
        return 1;
      }
      const artifact = await readArtifact(artifactDir, version);
      if (
        !artifact.ok ||
        !artifact.launcherVersion ||
        !artifact.rc ||
        !artifact.final ||
        !artifact.staged ||
        !artifact.aliases
      ) {
        err(
          `Refusing to promote ${version}: the ${ARTIFACT_NAME} artifact of run ${runId} is not a lore ${version} release. Nothing has moved.`,
        );
        for (const problem of artifact.problems) err(`  - ${problem}`);
        return 1;
      }
      const { launcherVersion, rc, final, staged, aliases } = artifact;
      const aliasReport = aliases.length === 0 ? "none found" : aliases.join(", ");
      out(
        `Artifact ${ARTIFACT_NAME} from run ${runId}: the eight it promotes plus the aliases it does not promote (${aliasReport}); the launcher staged as ${launcherVersion}; ${final.filename} sha256 ${final.sha256}; the two launchers differ only by the version string.`,
      );
      if (args.withoutAlias) {
        // DEC-317 (a21): the split is recorded in the run summary from the alias presence
        // readArtifact reported above, never from a hard-coded alias list.
        const split = withoutAliasSplitSummary({ version, aliases });
        out(split);
        await recordStepSummary(split, env);
      }

      // 3. The pass-1 receipt, against these bytes and that commit.
      const pass1Fetched = await fetchReleaseReceipt(version, { execFile });
      if (!pass1Fetched.doc) {
        err(
          `Refusing to promote ${version}: no opum-e2e qualification receipt at ${pass1Fetched.source} (${pass1Fetched.error ?? "unreadable"}). Nothing has moved.`,
        );
        return 1;
      }
      const pass1 = evaluateReleaseReceipt(pass1Fetched.doc, {
        version,
        commit: peeled.commit,
        releaseRunId: runId,
        staged,
        final: { filename: final.filename, sha256: final.sha256 },
        launcherVersion,
      });
      if (!pass1.ok) {
        err(
          `Refusing to promote ${version}: the pass-1 receipt ${pass1Fetched.source} does not bind run ${runId}'s artifact to v${version}. Nothing has moved.`,
        );
        for (const problem of pass1.problems) err(`  - ${problem}`);
        return 1;
      }
      if (pass1.override) out(describeOverride(pass1.override, pass1Fetched.source));
      // Verified equal to final.sha256 just above; kept as the RECEIPT's value, which is the authority.
      const finalSha256 = /** @type {any} */ (pass1Fetched.doc).launcherSubstitution.finalTarball.sha256;
      out(
        `Pass-1 receipt ${pass1Fetched.source} binds run ${runId} at ${peeled.commit.slice(0, 7)}: all seven staged tarballs, launcherVersion ${launcherVersion}, and launcherSubstitution MATCH naming ${final.filename} at sha256 ${finalSha256}.`,
      );

      // 4. The record, and the staging precondition.
      const existing = await readFile(args.recordPath, "utf8").catch(() => null);
      // A PRESENT-but-EMPTY record is a THIRD state and must not collapse into the ABSENT one
      // (LCLI-641). A zero-byte file reads as "", which is falsy, so the `if (existing)` guard below
      // treated it as a fresh run -- but the file DOES exist, so a --promote then reached the
      // `flag: "wx"` write further down and died with an uncaught EEXIST (exit 2, a one-line
      // message on stderr, no remedy). An empty record is not "no prior values": it is a record whose bytes were lost,
      // truncated or never flushed, and the priors it held cannot be recovered here. Refuse, naming
      // the file and its state, before anything is written -- this sits before the --dry-run branch
      // so it refuses on --dry-run and --promote alike. Deleting the file is the deliberate act that
      // means "start fresh"; an empty file is not.
      if (existing !== null && existing.trim() === "") {
        err(
          `Refusing to promote ${version}: the promotion record ${args.recordPath} exists but is EMPTY -- it is a present file carrying no record (zero bytes, or only whitespace). An empty record is not the same as no record: it names no prior ${PROMOTE_TAG} values a rollback could restore, and treating it as fresh would not reuse it -- the fresh path re-plans and then dies at the exclusive record write, which refuses to overwrite the existing file. If nothing has moved, delete ${args.recordPath} to start fresh; otherwise restore its bytes. Nothing has moved.`,
        );
        return 1;
      }
      if (existing) {
        record = JSON.parse(existing);
        const valid = validateRecord(record, { version });
        if (!valid.ok) {
          err(`Refusing to reuse ${args.recordPath}:`);
          for (const problem of valid.problems) err(`  - ${problem}`);
          return 1;
        }
        out(`Reusing the record at ${args.recordPath} (written ${record.recordedAt}); prior values are NOT re-read.`);
      }
      // The staging precondition is checked on every run, a reused record
      // included: it is a fact about the registry now, not about the record.
      // On a fresh run, planPromotion also validates the record it builds (LCLI-631): a --version
      // older than any package's current latest is refused here, before the first write below, on
      // --dry-run and --promote alike. A --version that is not a plain X.Y.Z never gets this far:
      // step 2's launcher-equivalence check refuses it first; planPromotion is its second line.
      const plan = await planPromotion({
        version,
        launcherVersion,
        releaseRunId: runId,
        readTags,
        resuming: Boolean(existing),
      });
      if (!plan.ok) {
        err(`Refusing to promote ${version}:`);
        for (const problem of plan.problems) err(`  - ${problem}`);
        return 1;
      }
      record ??= plan.record;
      out(
        `${version} is staged under ${STAGE_TAG} on all ${record.packages.length} packages (the launcher as ${launcherVersion}). Prior ${PROMOTE_TAG}:`,
      );
      for (const entry of record.packages) out(`  ${entry.name}  ${entry.priorLatest}`);

      // 5. opum-cli-e2e's verdict on the STAGED pair, read here rather than
      // relayed. Dry runs too, so a dry run answers "would this promote".
      const pair = await requirePairQualification({
        version,
        packages: RELEASE_PACKAGES,
        launcherVersion,
        ...pairIo(run),
      });
      if (!pair.ok) {
        err(
          `Refusing to promote ${version}: no opum-e2e pair receipt qualifies the staged pair as it resolves now (Article 3 clause 5).`,
        );
        err(`  receipt: ${pair.source}`);
        for (const problem of pair.problems) err(`  - ${problem}`);
        return 1;
      }
      if (pair.override) out(describeOverride(pair.override, pair.source));
      out(
        `Pair receipt ${pair.source} qualifies lore ${version} with quest ${version}, and all ${RELEASE_PACKAGES.length} tarballs npm serves match it (the launcher at ${launcherVersion}).`,
      );

      // 6. LCLI-613 review S4, Article 3 clause 5: "`latest` moves ... Quest first and then Lore."
      // Read from the registry through the same runner, not remembered: refuse unless
      // @opum-ai/quest's `latest` already reads this version. Dry runs too.
      let questLatest = null;
      let questError = "";
      try {
        questLatest = (await readTags(QUEST_PACKAGE))[PROMOTE_TAG] ?? null;
      } catch (error) {
        questError = ` (${reason(error)})`;
      }
      if (questLatest !== version) {
        err(
          `Refusing to promote ${version}: ${QUEST_PACKAGE}'s ${PROMOTE_TAG} is ${JSON.stringify(questLatest)}${questError}, not ${version}. Article 3 clause 5 moves quest's ${PROMOTE_TAG} first, then lore's: promote quest (quest-cli scripts/promote-release.mjs) and re-run. Nothing has moved.`,
        );
        return 1;
      }
      out(`${QUEST_PACKAGE} ${PROMOTE_TAG} reads ${version}: quest has moved first (Article 3 clause 5).`);

      // 7. STEP 6, before anything moves. It runs again inside the launcher publish, after the
      // platforms have moved and immediately before the one irreversible write.
      const servedCheck = () =>
        checkServedLauncher({
          version,
          launcherVersion,
          rc,
          final,
          finalSha256,
          download: (spec, into) => downloadServedTarball(spec, into, { run }),
        });
      const served = await servedCheck();
      if (!served.ok) {
        err(
          `Refusing to promote ${version}: the ${version} launcher is not the rc npm serves with only its version substituted (Article 3 clause 5). Nothing has moved.`,
        );
        for (const problem of served.problems) err(`  - ${problem}`);
        return 1;
      }
      out(
        `Step 6: npm serves ${LAUNCHER}@${launcherVersion} as the artifact's ${rc.filename} (sha256 ${rc.sha256}), and ${final.filename} differs from it only by the version string.`,
      );

      // 8. X on the registry already? Only as exactly the artifact's bytes (a resume). Read-only,
      // so any other answer refuses here rather than after six platforms have moved.
      let launcherAlready;
      try {
        launcherAlready = await probe(LAUNCHER, version);
      } catch (error) {
        err(
          `Refusing to promote ${version}: ${reason(error)}. Whether ${version} is already on npm decides publish or tag-move. Nothing has moved.`,
        );
        return 1;
      }
      // LCLI-748 (DEC-225): an unread launcher is read lag, not a mismatch. Two shapes, both needing
      // the same wait before this run may decide publish-or-tag-move: npm answers "absent" while a
      // platform's latest already reads X (a resume whose publish the registry has applied but not
      // yet served, which a publish would then fail on and roll back), or answers "present" with no
      // dist.integrity. Nothing has moved yet, so the wait is safe, and a run that never gets an
      // answer refuses here, before anything moves.
      const platformLatestAtX = async () => {
        for (const entry of record.packages) {
          if (entry.name === LAUNCHER) continue;
          // A failed read is NOT "no platform at X": read errors arrive with read lag, and treating
          // one as a negative would disengage the gate and publish over a launcher npm may have
          // applied but not served. It refuses instead (the caller names the read).
          const tags = await readTags(entry.name);
          if (tags[PROMOTE_TAG] === version) return true;
        }
        return false;
      };
      // A window under one delay (REGISTRY_WINDOW_SECONDS=0 included) is one read, so there is nothing
      // to wait out: the operator's escape for a launcher a crash left genuinely unpublished (DEC-225 a1).
      let unreadLauncher;
      try {
        unreadLauncher =
          (waitOptions.attempts ?? 2) > 1 &&
          (launcherAlready.state === "present"
            ? !launcherAlready.integrity
            : Boolean(existing) && (await platformLatestAtX()));
      } catch (error) {
        err(
          `Refusing to promote ${version}: ${LAUNCHER}@${version} reads absent and the ${PROMOTE_TAG} dist-tags read that decides whether it is already published failed (${reason(error)}). Writing over a version npm may have applied but not yet served fails and rolls back a correct release, so this run decides nothing on a failed read. Nothing has moved. Re-read npm view <name> dist-tags and re-run the same command.`,
        );
        return 1;
      }
      if (unreadLauncher) {
        out(
          `\nStep 8: ${LAUNCHER}@${version} reads ${launcherAlready.state === "present" ? "present without a dist.integrity" : `absent while a platform's ${PROMOTE_TAG} already reads ${version}`}; re-reading for up to ${lagWindow}s (REGISTRY_WINDOW_SECONDS) before deciding publish or tag-move. Nothing has moved; do not interrupt.`,
        );
        const settled = await verifyFinalLauncher({ version, final, probe, ...waitOptions });
        if (!settled.ok && !settled.mismatch) {
          for (const problem of settled.problems) err(`  ${problem}`);
          err(
            `Refusing to promote ${version}: npm never served ${LAUNCHER}@${version}'s dist.integrity within the window (REGISTRY_WINDOW_SECONDS ${lagWindow}), so whether it is already published is unknown. Nothing has moved. Re-read it with npm view ${LAUNCHER}@${version} dist.integrity (expect ${final.integrity}) and npm view <name> dist-tags, then re-run the same command. If the re-read confirms the launcher is unpublished (a crash left it so), re-run with REGISTRY_WINDOW_SECONDS=0, which decides on one read and publishes it.`,
          );
          return 1;
        }
        // Converged to the artifact's bytes: the tag-move path. A different integrity is read again
        // so the refusal below names what npm serves.
        launcherAlready = settled.ok
          ? { state: "present", integrity: final.integrity }
          : await probe(LAUNCHER, version);
      }
      if (launcherAlready.state === "present" && launcherAlready.integrity !== final.integrity) {
        err(
          `Refusing to promote ${version}: ${LAUNCHER}@${version} is already on the registry as ${launcherAlready.integrity ?? "<no dist.integrity>"}, not the artifact's ${final.filename} (${final.integrity}). npm versions are immutable, so this needs a new version, not a rerun. Do NOT run npm unpublish. Nothing has moved.`,
        );
        return 1;
      }
      const launcherMove =
        launcherAlready.state === "present"
          ? `npm ${distTagAddArgs(LAUNCHER, version, PROMOTE_TAG).join(" ")}   (${version} is already on npm as the artifact's bytes; a resume)`
          : `npm ${launcherPublishArgs(final.path).join(" ")}`;

      // 9. THE GITHUB RELEASE PREFLIGHT (LCLI-622). Once latest moves, nothing may refuse, so every
      // reason the cut at step 13 could be refused is found here, read-only, dry run and --promote
      // alike: no notes to cut it from, a gh that cannot read the repository, or an existing v<X>
      // that is a draft, a prerelease, or carries other notes. Its honest limit: a read proves gh
      // can SEE the repository, not that its token may create a release; that is found at step 13
      // and reported there.
      //
      // THE NOTES ARE THE TAGGED COMMIT'S BYTES (LCLI-639), read at the `peeled.commit` step 1
      // resolved: never this checkout's CHANGELOG.md, so an uncommitted edit, or a section edited
      // after the tag, cannot become the body of a new release. The commit is immutable, so the
      // capture is sound for step 13 as well -- one read, one compare, one cut, all the same bytes.
      const changelogRead = await readChangelogAtCommit(peeled.commit, { execFile });
      if (!changelogRead.changelog) {
        err(
          `Refusing to promote ${version}: ${changelogRead.source} could not be read (${changelogRead.error}), and the v${version} GitHub Release is cut from those bytes. Nothing has moved.`,
        );
        return 1;
      }
      const releaseNotes = releaseNotesFor(version, { changelog: changelogRead.changelog });
      if (!releaseNotes) {
        err(
          `Refusing to promote ${version}: ${changelogRead.source} has no non-empty "## [${version}]" section, and the v${version} GitHub Release is cut from those bytes once latest moves (LCLI-622). The tag is immutable, so no edit to this checkout can add the section: re-tag v${version} at a commit whose CHANGELOG.md carries it, or cut that release by hand with notes you choose. Nothing has moved.`,
        );
        return 1;
      }
      const plannedRelease = await ensureGitHubRelease({ version, ...releaseNotes, dryRun: true, execFile });
      if (!plannedRelease.ok) {
        err(
          `Refusing to promote ${version}: the v${version} GitHub Release could not be cut after latest moves: ${plannedRelease.detail}. Nothing has moved.`,
        );
        return 1;
      }
      out(`GitHub Release (checked, read-only): ${plannedRelease.detail}.`);

      if (args.dryRun) {
        out(`\nThe record --promote would write to ${args.recordPath} before moving anything:`);
        out(JSON.stringify(record, null, 2));
        for (const entry of record.packages)
          out(
            entry.name === LAUNCHER
              ? `  would    ${launcherMove}   (now ${entry.priorLatest}; step 6 re-runs first)`
              : `  would    npm ${distTagAddArgs(entry.name, version, PROMOTE_TAG).join(" ")}   (now ${entry.priorLatest})`,
          );
        out(
          `  would    cut the GitHub Release after step 7, once the private npmrc is removed: ${plannedRelease.detail}`,
        );
        out(
          `  would    bash ${README_READBACK_SCRIPT} against ${final.filename}'s own package.json and README.md, after step 7 (not run in a dry run)`,
        );
        out(
          `\nDry run only: nothing was written, published or tag-moved. Re-run with --promote to move ${PROMOTE_TAG}.`,
        );
        return 0;
      }
      if (!existing) {
        await writeFile(args.recordPath, `${JSON.stringify(record, null, 2)}\n`, { flag: "wx" });
        out(`Recorded every prior ${PROMOTE_TAG} to ${args.recordPath} before moving anything.`);
      }
      release = { launcherVersion, final, servedCheck, peeled, releaseNotes };
    }

    const { token, source } = await resolveToken({ run, env });
    const npmEnv = { ...env };
    if (token) {
      const shape = tokenShape(token);
      out(
        `Auth: ${source}; token shape: length=${shape.length} prefix=${shape.prefix} internal_whitespace=${shape.whitespace ? "yes" : "no"}.`,
      );
      if (shape.whitespace || shape.prefix !== "npm_")
        throw new Error(`Refusing: the credential from ${source} does not look like an npm token. Nothing has moved.`);
      npmrcDir = await mkdtemp(join(tmpdir(), "lore-promote-npmrc-"));
      const npmrc = join(npmrcDir, ".npmrc");
      await writeFile(npmrc, `//registry.npmjs.org/:_authToken=${token}\n`, { mode: 0o600 });
      await chmod(npmrc, 0o600);
      npmEnv.npm_config_userconfig = npmrc;
    } else {
      out(
        "Auth: no Keychain or NPM_TOKEN credential -- using ~/.npmrc. A web-login session asks for an OTP; pass --otp.",
      );
    }
    const otp = token ? undefined : args.otp;
    const setTag = (name, target, tag) => run("npm", distTagAddArgs(name, target, tag, { otp }), { env: npmEnv });

    const log = (line) => out(`  ${line}`);
    if (args.rollbackPath) {
      out(`Restoring ${PROMOTE_TAG} from ${args.rollbackPath} (release ${record.version}), the launcher's included:`);
      const outcome = await rollback({ record, setTag, log });
      if (!outcome.ok) {
        err(`NOT restored: ${outcome.failed.join(", ")}. Re-run --rollback; it is idempotent.`);
        return 1;
      }
      out(
        `\nRe-reading ${PROMOTE_TAG} on all ${record.packages.length} packages for up to ${lagWindow}s (REGISTRY_WINDOW_SECONDS) to confirm the restore; do not interrupt.`,
      );
      const check = await verifyTags({
        expected: Object.fromEntries(record.packages.map((entry) => [entry.name, entry.priorLatest])),
        readTags,
        ...waitOptions,
      });
      for (const line of check.wrong) err(`  ${line}`);
      if (!check.ok) return 1;
      out(`Rolled back: every ${PROMOTE_TAG} reads its recorded prior value. Nothing was unpublished.`);
      return 0;
    }

    const { final, servedCheck, peeled, releaseNotes } = /** @type {any} */ (release);
    const publishLauncher = () =>
      publishFinalLauncher({
        version: record.version,
        final,
        // Step 6 again, after the platforms moved and immediately before the one irreversible write.
        recheck: servedCheck,
        publish: (tarball) =>
          run("npm", launcherPublishArgs(tarball, { otp }), { env: npmEnv, maxBuffer: 64 * 1024 * 1024 }),
        setTag,
        probe,
      });
    out(
      `\nMoving ${PROMOTE_TAG} to ${record.version}: the six platforms by dist-tag, then ${LAUNCHER}@${record.version} published onto ${PROMOTE_TAG} from ${final.filename}, last:`,
    );
    const outcome = await promote({ record, setTag, publishLauncher, log });
    if (!outcome.ok) {
      err(
        `\nPROMOTION FAILED at ${outcome.failed}. The ${outcome.moved.length} tag(s) this run moved, and ${outcome.failed} itself (its write may have landed), were ` +
          (outcome.restored.ok
            ? "restored to their recorded prior values."
            : `NOT all restored (${outcome.restored.failed.join(", ")}); run --rollback ${args.recordPath}.`) +
          " Nothing was unpublished. Retry at the same version; never skip to a different number (Article 3 clause 5).",
      );
      return 1;
    }
    // STEP 7: `latest` reads X on all seven...
    out(
      `\nSTEP 7: re-reading ${PROMOTE_TAG} on all ${record.packages.length} packages for up to ${lagWindow}s (REGISTRY_WINDOW_SECONDS) while the registry read catches up; do not interrupt.`,
    );
    const check = await verifyTags({
      expected: Object.fromEntries(record.packages.map((entry) => [entry.name, record.version])),
      readTags,
      ...waitOptions,
    });
    for (const line of check.wrong) err(`  ${line}`);
    if (!check.ok) {
      err(
        `The writes returned success but the registry does not serve ${PROMOTE_TAG} = ${record.version} everywhere after ${check.attempts} reads (REGISTRY_WINDOW_SECONDS ${lagWindow}). Nothing was rolled back. This run exited before the launcher integrity check, the GitHub Release and the README read-back. Re-read with npm view <name> dist-tags and npm view ${LAUNCHER}@${record.version} dist.integrity (expect ${final.integrity}); once every ${PROMOTE_TAG} reads ${record.version} and the integrity matches, re-run node scripts/promote-latest.mjs --record ${args.recordPath} --release-run ${args.releaseRun} --promote: the record makes it a resume, which re-reaches STEP 7 and the steps after it without republishing.`,
      );
      return 1;
    }
    // ...and npm serves X as the artifact's bytes.
    out(
      `\nSTEP 7: re-reading ${LAUNCHER}@${record.version}'s dist.integrity for up to ${lagWindow}s (REGISTRY_WINDOW_SECONDS), a second window after the ${PROMOTE_TAG} one; do not interrupt.`,
    );
    const bytes = await verifyFinalLauncher({ version: record.version, final, probe, ...waitOptions });
    if (!bytes.ok) {
      for (const problem of bytes.problems) err(`  ${problem}`);
      if (!bytes.mismatch) {
        err(
          `${PROMOTE_TAG} reads ${record.version} everywhere, but npm never served ${LAUNCHER}@${record.version}'s dist.integrity within the window (REGISTRY_WINDOW_SECONDS ${lagWindow}); that is an unread value, not a different one. Nothing was rolled back. Re-read it with npm view ${LAUNCHER}@${record.version} dist.integrity (expect ${final.integrity}), then re-run --promote on the same record to resume.`,
        );
        return 1;
      }
      err(
        `${PROMOTE_TAG} reads ${record.version} everywhere, but npm does not serve ${final.filename} as ${LAUNCHER}@${record.version}. This run restores nothing by itself: put every ${PROMOTE_TAG} back with node scripts/promote-latest.mjs --rollback ${args.recordPath}. Do NOT run npm unpublish.`,
      );
      return 1;
    }
    out(
      `\nPromoted: ${PROMOTE_TAG} reads ${record.version} on all ${record.packages.length} packages, and npm serves ${LAUNCHER}@${record.version} as ${final.filename} (${final.integrity}).`,
    );
    // Worded so it cannot read as a remedy for anything below (LCLI-616 review F8b).
    out(
      `The record ${args.recordPath} is what --rollback would restore from if the RELEASE itself had to be undone; a README read-back result is never a reason to use it, and neither is an uncut GitHub Release.`,
    );

    // THE GITHUB RELEASE (step 13; LCLI-622). The npm credential is gone before gh runs: every npm
    // write is done, so the private npmrc is removed here rather than left for the finally, which
    // stays as the backstop for every earlier return. (The cut cannot move below the finally, as
    // quest's does: the README read-back after it needs `final.path` inside artifactDir, which the
    // same finally removes.) The npmrc path reaches only
    // npmEnv, never gh. gh does inherit process.env, so an NPM_TOKEN the operator exported is in its
    // environment, as it is for every earlier gh call in this script; gh does not read that variable.
    if (npmrcDir) {
      await rm(npmrcDir, { recursive: true, force: true });
      npmrcDir = undefined;
    }
    const githubRelease = await ensureGitHubRelease({
      version: record.version,
      ...releaseNotes,
      execFile,
      ...(lagOptions.sleep ? { sleep: lagOptions.sleep } : {}),
      ...(lagOptions.delayMs !== undefined ? { delayMs: lagOptions.delayMs } : {}),
    });
    if (githubRelease.ok) out(`\nGitHub Release: ${githubRelease.detail}.`);
    else
      for (const line of [
        "",
        `!!! THE GITHUB RELEASE FOR v${record.version} WAS NOT CUT. THIS PROMOTION IS COMPLETE AND VERIFIED. !!!`,
        `  ${githubRelease.detail}`,
        "latest moved and is verified -- do NOT roll back for this: --rollback cannot cut a release, and it would undo a correct one.",
        "Fix the cause, then cut it by hand (it refuses a draft, a prerelease, or other notes, and never edits one):",
        `    ${REPAIR_COMMAND(record.version)}`,
        "The README read-back still runs below.",
      ])
        err(line);

    // THE README READ-BACK (step 14; LCLI-616). Once, here, and never in a dry run: npm derives the
    // package-level readme from the publish above, and from nothing before it. The runner buffers
    // the script's output, so the wait is announced before it starts rather than streamed.
    const windowSeconds = env.REGISTRY_WINDOW_SECONDS || "1800";
    const reread = readbackRereadCommands(record.version, final.filename);
    out(
      `\nREADME read-back (A4, OPAG-474 AC3): scripts/readme-readback.sh against ${final.filename}'s own package.json and README.md.`,
    );
    out(`  It re-reads for up to ${windowSeconds}s; its output prints when it finishes.`);
    const readback = await runReadmeReadback({ run, final, env, tempRoot: readbackTempRoot });
    const skillsTree = await resolveSkillsTree(peeled.commit, { run });
    const checklist = postLatestChecklist({
      version: record.version,
      releaseRunId: /** @type {string} */ (args.releaseRun),
      recordPath: /** @type {string} */ (args.recordPath),
      tagObject: peeled.chain.find((/** @type {string} */ link) => link.startsWith("tag "))?.slice(4) ?? null,
      commit: peeled.commit,
      skillsTree,
      readback,
      githubRelease,
    });
    /** The one-line reason a complete promotion still exits 3 for the release alone. */
    const releaseNotCut = `Exit ${README_READBACK_EXIT}: the promotion is complete and verified, but the v${record.version} GitHub Release was NOT cut (see above, and checklist item 2). Do NOT roll back.`;
    if (readback.state === READBACK_PASSED) {
      for (const line of readback.output.split("\n")) out(`  ${line}`);
      for (const line of checklist) out(line);
      if (githubRelease.ok) return 0;
      err(`\n${releaseNotCut}`);
      return README_READBACK_EXIT;
    }
    for (const line of readback.output.split("\n")) if (line) err(`  ${line}`);
    const headline =
      readback.state === READBACK_FAILED
        ? "!!! THE README READ-BACK DID NOT PASS. THIS PROMOTION IS COMPLETE AND VERIFIED. !!!"
        : `!!! THE README READ-BACK DID NOT CONFIRM THE README${readback.tooling ? " (A TOOLING FAILURE, NOT A FINDING ABOUT THE PAGE)" : ""}. THIS PROMOTION IS COMPLETE AND VERIFIED. !!!`;
    const meaning =
      readback.state === READBACK_FAILED
        ? "The verdict below is a finding about the page npm serves (OPAG-474 when it names it). The fix is the NEXT release."
        : "Nothing was proven either way. Re-read it by hand once propagation is plainly done; if it is still wrong, that is the defect, and the fix is the NEXT release.";
    for (const line of [
      "",
      headline,
      `  ${readback.verdict}`,
      `latest reads ${record.version} on all ${record.packages.length} packages and npm serves ${LAUNCHER}@${record.version} as the artifact's bytes (step 7 above).`,
      "Do NOT run --rollback, and do NOT unpublish: the readme is on an immutable page, and restoring the",
      "old latest cannot give it one. It would undo a correct release and fix nothing.",
      meaning,
      // Re-running --promote is not the way back to this check (LCLI-616 review F8e): it would redo
      // tag writes to re-reach it. These are the read-back's own commands.
      "Re-read it by hand, and record the result in the release-truth record:",
      `    ${reread.size}`,
      `    ${reread.view}`,
      "Or re-run the whole read-back against the served tarball's own package.json and README.md:",
      `    ${reread.rerun}`,
      "",
    ])
      err(line);
    for (const line of checklist) out(line);
    if (!githubRelease.ok) err(`\n${releaseNotCut}`);
    return README_READBACK_EXIT;
  } finally {
    if (npmrcDir) await rm(npmrcDir, { recursive: true, force: true });
    if (artifactDir) await rm(artifactDir, { recursive: true, force: true });
  }
}

/** The pair-receipt gate's two reads, routed through this script's runner. */
function pairIo(run) {
  const execFile = (command, args, options) => run(command, args, options);
  return {
    fetch: (v) => fetchPairReceipt(v, { execFile }),
    observe: (v, rc) => observeRelease(v, RELEASE_PACKAGES, { execFile, launcherVersion: rc }),
  };
}

if (isMain(import.meta.url)) {
  try {
    process.exitCode = await main(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 2;
  }
}
