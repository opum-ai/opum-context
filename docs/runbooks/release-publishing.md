---
type: Runbook
title: Release publishing
tags:
  - release
  - npm
  - ci
summary: How to stage a DEC-331 release, have it approved, verify it, and promote it from CI.
timestamp: 2026-12-09T23:41:32.000Z
---

# Release publishing

## Purpose

This procedure describes how this repository ships the `@opum-ai/context`
module, its six per-platform binary packages, and the `@opum-ai/lore` alias. It
is not evidence that any package has been published; read
[Lore CLI release truth](../reference/lore-cli-release-truth.md) before acting
or making an availability claim.

Under **DEC-331** nothing in the release path publishes a new version directly.
A CI run **stages** the packages on npm; the operator approves them on
npmjs.com with 2FA; a separate, post-approval run **verifies** what the registry
serves and reads the attestations. Promotion to `latest` is ruled to move into
CI as well (DEC-331 (a2), OCTX-838) and is built as `release-promote.yml`
(OCTX-865 promote/alias, OCTX-867 finalize) — see [Promotion](#promotion).

The packages, in the order a release handles them:

| # | Package | Role | Handled by |
|---|---|---|---|
| 1-6 | `@opum-ai/context-<platform>` | six native platform packages | `release.yml`, staged at X |
| 7 | `@opum-ai/context` | the launcher, staged at **X-rc.N** | `release.yml` |
| 8 | `@opum-ai/lore` | the alias, staged at **X-rc.N** | `release-verify.yml`'s `stage-alias` (OCTX-837) |

The first seven are staged by the release run. The eighth is staged by the
post-approval verify workflow, after the module's bytes have been verified. The
**X** launcher and the **X** alias are carried in the build artifact and are
never staged by either run: they are what promotion publishes.

## Operator setup (once per repository, ordered)

The order is opum-doc's, recorded on ODOC-664 at 2026-12-09T23:04Z, and worth
following exactly: a later item depends on the earlier ones.

0. **The 0.0.0 stubs, first.** Publish a `0.0.0` stub, interactively with 2FA,
   for all seven `@opum-ai/context` names (the module and its six platforms).
   This is first because both re-stage checks refuse a name whose packument
   returns E404, so without the stubs every release attempt fails by design.
   Measured 2026-12-09: `@opum-ai/context` and `@opum-ai/context-darwin-arm64`
   both answered E404, with `@opum-ai/lore` (0.15.1) resolving as the control.
1. **The rulesets**, per `dec-1hqkxsq`. This repository has no ruleset today;
   the proposal would require the CI contexts on both `dev` and `main`, with no
   bypass actors. The **`main` ruleset is load-bearing for this procedure**: the
   verify workflow's which-run proof accepts a release run only when its head
   commit is on `main`, and "on `main`" is exactly as strong as who can push to
   `main`.
2. **The `npm-release` environment**, with a deployment policy that restricts it
   to the branch **`main`**; a required reviewer is optional. GitHub
   **auto-creates** a referenced environment with no protection on first use,
   so configure it here rather than letting the first dispatch create it.
   Measured 2026-12-09: this repository has **zero** environments. A preflight
   that refuses a credentialed job against an unprotected environment is filed
   as OCTX-853.
3. **The stage-only token.** Create a granular npm token with the permission
   "Read and write (stage only)" and Bypass 2FA **on** (DEC-331 (a10)). The
   stage-only permission is what refuses a direct publish, bypass or not; every
   staged version still needs the operator's approval. The bypass lets CI move
   dist-tags: without it npm answers EOTP. So the token can point `latest` at a
   version that exists. Store it as **`NPM_STAGE_TOKEN`, an
   environment secret on `npm-release`** — never a repository or organisation
   secret, or every workflow in the repository could read it.
4. **G1**, the first real stage, and its measurements (below).
5. **Release runs.**
6. **Only after G1 passes**, remove the old npm tokens.

### G1 measurements, recorded on the first real stage

1. `npm stage list "<name>" --json` for one stubbed name, before its first stage
   (expected: a readable answer with no entry for the release's version) and
   after it (expected: an entry whose `version` is the staged version).
2. `latest` on one stubbed name before approval (expected: `0.0.0`, the stub)
   and after approval (expected: still `0.0.0` — approval publishes the staged
   version and does not move `latest`).
3. **The token's negative control**: a real `npm publish` of a throwaway
   prerelease, authenticated with `NPM_STAGE_TOKEN`, is refused by npm. A
   `--dry-run` does not prove it. The operator runs this; no workflow does.

## The operator path until G1 (held)

Until the DEC-331 (a2) CI promotion is enabled for G1, the operator-machine
scripts remain the promotion tools, and this section is what they cite:
`scripts/publish-release.sh`'s printed closing checklist cites "runbook section 3,
items 7 and 8" and `scripts/promote-latest.mjs` cites "section 3, item 8", which is
why the heading below keeps the runbook's pre-rewrite section number. The section
goes when those scripts are retired after G1.

### 3. Cut a release

7. **Move `latest`, after the pair receipt and after quest (LCLI-613, LCLI-621).**
   Wait for opum-cli-e2e to land `receipts/pair/<version>.json` on its `main`,
   and for opum-agent's go, which comes after quest-cli has moved `latest`
   (quest first, then lore). Then, naming the Release run whose `npm-packages`
   artifact was staged:

   ```
   node scripts/promote-latest.mjs --record <file> --version <version> --release-run <run-id> --without-alias --dry-run
   node scripts/promote-latest.mjs --record <file> --version <version> --release-run <run-id> --without-alias --promote
   ```

   **`--without-alias` is required while `release-promote.yml` (P8c, OCTX-838)
   is not yet the enabled promotion path for G1 (DEC-317 (a21)).**
   `scripts/promote-latest.mjs` does not promote the `@opum-ai/lore` alias, so
   without the flag it refuses; a run with it records the split in its run
   summary (the alias is not promoted and the six platforms plus the launcher
   are promoted without it).

   **The six platform packages move by dist-tag. The launcher is published
   (constitution Article 3 clause 5 as amended by ODOC-302).** `@opum-ai/lore`
   reaches `latest` by a fresh `npm publish <X tarball> --tag latest` of the
   `X` launcher carried in that run's artifact, never by a dist-tag move,
   because only a publish onto `latest` makes npm fill the package-level
   `readme` (OPAG-474). That publish is the only `npm publish` in this
   repository without `--tag release-candidate`, and
   `test/release-workflow.test.ts` holds it to that one site. It is
   quest-cli's promote clause (QCLI-399, `scripts/promote-release.mjs` at
   `e3c59d7b`), adopted. Steps 5 to 7 are opum-cli-e2e's `receipts/README.md`
   "What a reader must do" (at `4f078e6b`, TASK-126).

   **An OIDC `publish: true` Release run can be promoted (LCLI-616).** Step 1
   below requires the run to have concluded `success`. Until LCLI-616 every
   `publish: true` run concluded `failure`: the `publish` job's last step ran
   `bash scripts/readme-readback.sh`, which its sparse checkout did not carry.
   That step is gone, because a staged `X-rc.N` never sets the package-level
   `readme`, and the read-back now runs here, after the final publish.
   `test/release-workflow.test.ts` pins that every `scripts/` file a
   `release.yml` job runs is in that job's own checkout.

   **One exception: a failed run whose only failures are the Windows probe arms
   (DEC-204 (a4), LCLI-744).** When quest `X` is not on npm, setup-quest on Windows
   now first substitutes the newest PUBLISHED quest and logs it (DEC-317 (a36)(3),
   narrowed to Windows by DEC-317 (a43)); both Windows `release gate probe` arms
   therefore fail only when that substitution itself fails and the source fallback
   refuses the extensionless shim. Step 1 accepts such a `failure` only when every
   failed job is a Windows probe arm, each arm's `##[error]` lines are exactly that
   refusal and then at most one generic `Process completed with exit code N.`
   line, `@opum-ai/quest@X` had no npm publish time at or before the run's
   `created_at` (an absent `time` key counts), and every other job succeeded. The
   only skips allowed are the jobs a `publish: false` dry run skips by
   construction, matched by their full exact names (`publish (npm stage,
   DEC-331)` and `Ladybug optional 1 GiB observation (ubuntu-24.04 x64)`;
   `verify this release's own provenance (LCLI-481)` is no longer among them,
   because provenance is checked in `release-verify.yml` after approval), and
   only when exactly one
   job is the `publish` job and it is skipped, which shows the run published
   nothing. Anything else
   refuses and names the condition that failed. This exception now covers only the
   residual substitution failure; the Windows substitution itself is the normal
   path.

   Before anything moves, dry run included, it checks each of these in order
   and refuses on the first that fails:

   1. **The tag and the run.** `v<version>` peels to a commit, and
      `--release-run` is a successful `workflow_dispatch` run of `release.yml`,
      built from `opum-ai/opum-context` at exactly that commit. The one exception
      is the Windows-probe exception above (DEC-204 (a4)).
   2. **The artifact.** It downloads `npm-packages` afresh into a private
      directory. It must hold exactly ten tarballs: six platforms at `X`,
      one launcher at `X-rc.N` (`N` is read from its name), the launcher at
      `X`, and the two `@opum-ai/lore` aliases at `X-rc.N` and at `X` (the
      eight it promotes plus the two aliases it admits and does not promote;
      `alias-sha512.txt` may sit beside them). The two launchers must pass
      `scripts/launcher-equivalence.mjs`.
   3. **The pass-1 receipt.** `receipts/lore/<version>.json` is read again,
      with the staging gate's rules, so its `tarballs` hold exactly the seven
      staged packages and never the `X` launcher. It adds three more checks.
      Its `commit` must be what the tag peels to. Its `launcherVersion` must be the artifact's `X-rc.N`,
      in the form `^<X>-rc\.[1-9][0-9]*$`. Its `launcherSubstitution` must be
      `MATCH` with no mismatches, and no override waives that. Its
      `finalTarball` must name the basename `opum-ai-lore-<X>.tgz` at the
      artifact `X` launcher's sha256. A receipt without `launcherVersion`
      predates the amendment and refuses, as quest-cli's reader refuses it.
   4. **Staging.** `release-candidate` reads `X` on the six platforms and
      `X-rc.N` on the launcher. Every package's prior `latest`, the
      launcher's included, goes into the record. On a fresh run (no record
      yet) it refuses if any package's current `latest` is newer than `X`,
      compared numerically, or is not a plain `X.Y.Z`, naming the package
      (LCLI-631). A backport is not a promote use case. A non-plain `X` never
      gets this far, because item 2's equivalence check refuses it. A resumed
      run compares each package's current `latest` with `X` too, and refuses
      when one is strictly newer, naming the package and both versions
      (LCLI-638): the record carries the FIRST run's prior values, so a
      registry that moved ahead in between would otherwise make the resume
      move `latest` backwards. The comparison is by the release a live value
      leads with, so `5.7.0-rc.1` is newer than `5.6.7` and refuses, while
      `5.6.7-rc.1` or `5.6.7+build.7` is not newer than `5.6.7` and still
      resumes. A package already at `X`, or below it, still resumes.
   5. **The pair receipt.** It must pass every step of "What a reader must
      do":
      - `kind` is `opum.pair-qualification-receipt.v1`.
      - `verdict` is `QUALIFIED`, or a complete override is present (`by`,
        `reason`, `task`, `adr`), which is printed verbatim.
      - `pair.lore.version` and `pair.quest.version` are both `<version>`, and
        `pair.lore.commit` is the commit `v<version>` peels to on lore-cli.
      - `pair.lore.tarballs` names exactly the seven staged archives, and each
        `distIntegrity` is what npm serves for that package now.
      - `pair.lore.launcherVersion` is the artifact's `X-rc.N`, and the
        launcher entry is keyed and read at it, not at `X`.
   6. **Quest first.** `@opum-ai/quest`'s `latest` already reads `<version>`.
   7. **Step 6.** `npm pack @opum-ai/lore@<X-rc.N>` from the registry must be
      sha256-identical to the artifact's rc. The `X` launcher must be
      equivalent to that served rc, and must still hash to the pass-1
      receipt's `finalTarball.sha256`.
   8. **`X` not already taken.** If `@opum-ai/lore@<version>` is already on
      npm, its `dist.integrity` must be the artifact `X` launcher's. That is a
      resume, and the launcher's tag moves instead of republishing. Other
      bytes refuse: npm versions are immutable, so that needs a new version.
      A registry read that fails with anything but npm's not-found also
      refuses.
   9. **The GitHub Release can be cut (LCLI-622, LCLI-639).** `CHANGELOG.md`
      **at the commit `v<version>` peels to** -- step 1 already resolved that
      commit -- must have a non-empty `## [<version>]` section: the release's
      notes are that section, trimmed, heading excluded, and they are read
      from that commit, never from this checkout, with
      `gh api --hostname github.com -H "Accept: application/vnd.github.raw" repos/opum-ai/opum-context/contents/CHANGELOG.md?ref=<that commit>`.
      So an uncommitted edit, or a section edited after the tag, cannot become
      the body of a new release, and the read is addressed by the commit
      rather than by the tag ref, because a tag ref can be re-pointed. A
      commit whose `CHANGELOG.md` cannot be read, or carries no such section,
      refuses: the tag is immutable, so neither is fixable in this checkout --
      re-point `v<version>` at a commit whose `CHANGELOG.md` carries the
      section, or cut that release by hand with notes you choose. Then
      `scripts/github-release.mjs` reads `v<version>` with
      `gh release view v<version> -R github.com/opum-ai/opum-context --json tagName,body,isDraft,isPrerelease`,
      writing nothing. It refuses when gh cannot read the repository (not
      installed, logged out, offline, no access). It also refuses when
      `v<version>` already exists as a draft or a prerelease, or with notes
      that differ from the section. Notes are compared after CRLF becomes LF
      and outer whitespace is trimmed, on both sides. An existing release is
      never edited: publishing a draft or rewriting published notes is a
      decision for a person, so reconcile it by hand and re-run. This check
      reads, so it proves gh can see the repository, not that its token may
      create a release. A token that cannot is found only at the cut, after
      `latest` has moved, and is reported there.

   The receipts are read with the host, repository and ref pinned. A 403 or
   404 means no receipt, and it refuses. `--version` must be strict semver.

   `--promote` then writes every prior `latest` to `<file>` **before** anything
   moves. It moves the six platforms with `npm dist-tag add`. It runs step 6
   again, and then publishes the `X` launcher with `--tag latest`, last. If a
   platform move or the launcher publish fails, it restores every tag that run
   moved, the launcher's `latest` included, by dist-tag. After a successful
   run it runs step 7. It re-reads `latest` on all seven packages until each
   reads `<version>`. It also checks that npm serves `@opum-ai/lore@<version>`
   with the artifact `X` launcher's `dist.integrity`.
   Both reads wait out npm read lag for `REGISTRY_WINDOW_SECONDS` (default 1800,
   one read per 15 seconds), each for its own window, and the run prints a line
   saying so before it starts (LCLI-689). If a window runs out, it exits `1`
   having rolled nothing back, and before the GitHub Release and the README
   read-back. Re-read with `npm view`, then re-run the same `--promote` command:
   the record makes it a resume that re-reaches step 7 without republishing. Use
   `--rollback` only for an integrity npm served that differs from the artifact's.
   `--rollback`'s own restore check waits out the same window; a value that is
   not a bounded whole number falls back to 1800 there and is reported, where
   `--promote` refuses it.

   **A resume checks for an unread launcher before anything moves (LCLI-748,
   DEC-225).** When a record already exists and the launcher reads absent while a
   platform's `latest` already reads the version, or reads present with no
   `dist.integrity`, step 8 re-reads for `REGISTRY_WINDOW_SECONDS` before deciding
   publish or tag-move, because a publish over a version npm has applied but not
   yet served fails and rolls back a correct release. Converging to the artifact's
   integrity takes the tag-move path; never converging exits `1` with "Nothing has
   moved"; a different integrity is still refused as "needs a new version". A crash
   between the platform moves and the publish leaves the same state with the
   launcher genuinely unpublished: confirm that with `npm view
   @opum-ai/lore@<version> dist.integrity`, then re-run with
   `REGISTRY_WINDOW_SECONDS=0`, which decides on one read and publishes it
   (DEC-225 a1).

   **Then it cuts the GitHub Release (LCLI-622, paired with quest-cli QCLI-398
   and QCLI-401).** It first deletes the private npmrc that held the npm token,
   so gh never runs while the token is on disk. If `v<version>` does not exist,
   it creates it with `gh release create v<version> -R github.com/opum-ai/opum-context
   --verify-tag --title "Lore CLI <version>" --notes-file <the section> --latest=true`.
   The result is a non-draft, non-prerelease release marked latest, and
   `--verify-tag` means it never creates a tag. If `v<version>` already
   exists, published and with the same notes, it only marks it latest
   (`gh release edit v<version> -R github.com/opum-ai/opum-context --latest`), and never recreates or re-notes it.
   A failure here does not undo anything. Promote prints `!!! THE GITHUB
   RELEASE FOR v<version> WAS NOT CUT ... !!!` with gh's reason, still runs
   the README read-back, and exits `3`. Fix the cause, then cut it by hand
   with the same code path:

   ```
   node scripts/github-release.mjs --version <version>            # read and report only
   node scripts/github-release.mjs --version <version> --create   # cut it, marked latest
   ```

   That command resolves the tag first and reads the same bytes the preflight
   did -- `CHANGELOG.md` at the commit `v<version>` peels to -- so a promotion
   that refused at step 9 for want of that section refuses here too, and with
   the same reason. It exits `0` when done, `1` when it refuses or fails, and
   `2` on bad arguments. `--not-latest` cuts a backfill without marking it
   latest.

   **Then it reads the README back, and asserts it (OPAG-474 AC3, LCLI-616).**
   It runs `scripts/readme-readback.sh` with its working directory set to a
   private directory holding the `X` tarball's own `package/package.json` and
   `package/README.md`, so "byte-equal" means equal to the bytes that shipped.
   The npm registry pins travel in its environment, and every npm config
   variable the caller had, in either case, is dropped first. `REGISTRY_WINDOW_SECONDS`
   passes through, and promote validates it before step 1 (and in a `--dry-run`):
   anything other than a whole number of seconds (`0`, or up to nine digits with
   no leading zero; unset or empty means 1800) exits `2` before anything is read,
   moved or published (LCLI-626). Its output prints when it finishes. A `--dry-run` never runs
   it. Promote classifies the result by the script's `A4 VERDICT:` line, never
   by its last line of output, as one of three states:

   - **PASSED**: the verdict line says `PASSED` and the script exited `0`.
     Promote exits `0`.
   - **NOT CONFIRMED**: nothing was proven either way. That covers the
     previous release's README still served, an empty `readme` on a packument
     that does not list `<version>` yet, and a checker that could not read its
     input. It also covers a tooling failure: no verdict line at all, because
     the temp directory, the extraction or the script itself failed. A tooling
     failure is labelled as one, never as OPAG-474. Promote exits `3`.
   - **DID NOT PASS**: a finding about the page. Either an empty `readme` on a
     packument that already lists `<version>` (OPAG-474), or a page that
     matches no release. Promote exits `3`.

   **Exit `3` means the promotion is complete, and a post-latest step did not
   complete:** the readme is not established, or the GitHub Release was not
   cut (LCLI-622), or both. The messages and checklist item 2 say which. Exit
   `3` is used for nothing else. By then `latest` reads
   `<version>` on all seven packages and step 7 has verified npm's `X` bytes,
   so nothing is rolled back and nothing more is written. **Do not run
   `--rollback`**: the page is immutable, and restoring the old `latest` undoes
   a correct release without giving the page a readme. For DID NOT PASS the fix
   is the next release. For NOT CONFIRMED, re-read once propagation is plainly
   done. Either way, re-read it by hand (`npm view @opum-ai/lore readme | wc -c`)
   and record the result in the release-truth record. The message also prints
   the command that re-runs the whole read-back against the served tarball.
   NOT CONFIRMED exits `3` rather than `0` because both states leave the readme
   unproven, and the operator's remedy is the same; the printed label says
   which it was. A non-zero exit here replaces LCLI-621's warn-only read-back.
   That design warned rather than failed because a failure "invites the wrong
   remedy". The distinct code and the explicit do-not-roll-back message answer
   that concern without letting a pipeline exit `0` over an unproven readme.

   **The commit comes from the tag, not from npm, and that is the one
   place this cannot mirror quest.** quest checks npm's recorded `gitHead`.
   npm records **no** `gitHead` for any `@opum-ai/lore` package, because a
   tarball-file publish carries none. Measured 2026-09-26 on 0.9.3 and 0.9.2,
   root and platform. The `v<version>` tag is the derivation opum-cli-e2e's own
   receipt contract uses for a lore commit. If npm ever does record a `gitHead`,
   it must agree as well.

   **The tag is peeled all the way, explicitly.** opum-agent accepted this design
   on 2026-09-27 with that condition. lore's release tags are annotated:
   `refs/tags/v0.9.3` names a tag object (`c07b0ea4`), and that tag object names
   the commit (`819a682c`). A receipt compared with the ref's own sha would never
   match. So the script reads the exact ref, follows each tag object until it
   reaches a commit (nested tags included, up to eight deep), and compares that
   commit. It refuses when the tag is missing, when the chain ends on a tree or
   a blob, when the API answers for a different ref, and when the chain is too
   deep or cycles. It never falls back to a branch head.

   `--rollback <file>` restores all seven later, the launcher's `latest`
   included, for instance if quest's side must be undone. It needs no Release
   run, and it is deliberately not gated on either receipt. Keep `<file>`: a
   rerun reuses it rather than re-reading `latest`, because after a partial
   move the registry's `latest` is the new version. Registry publication is
   irreversible, so what rolls back is the dist-tags. A published `X` stays
   published and a rerun at the same version finds it. Never unpublish, and
   never skip a failed side to a different number (clause 5). `--dry-run`
   reads everything, runs step 6 once, prints the record it would write, each
   move and the GitHub Release it would cut, and changes nothing.
8. **After `latest` moves: the post-latest checklist (LCLI-618).**
   `scripts/promote-latest.mjs --promote` prints this list when it finishes,
   whether or not the README read-back passed, because the promotion is
   complete either way. It cites this item, and `test/promote-latest.test.ts`
   holds the two to the same five steps. `scripts/publish-release.sh` used to
   print these after staging. By then npm had not written the package-level
   `readme` and `latest` had not moved, so its closing checklist now stops at
   the promotion.

   1. **README read-back.** It has already run (item 7). The checklist labels
      it PASSED, NOT CONFIRMED or DID NOT PASS, and repeats the script's
      `A4 VERDICT:` line. Record that line in the release-truth record. If it
      is not PASSED, re-read it by hand, and do not roll back.
   2. **GitHub Release.** It has already run (item 7, LCLI-622): promote cut
      `v<version>` from `CHANGELOG.md`'s `[<version>]` section at the commit
      `v<version>` peels to, or marked an existing identical one latest. The
      checklist says DONE or NOT CUT and repeats the outcome. Nothing is asked
      of you when it is DONE. If it is NOT CUT, do not roll back. Fix the
      cause, then cut it by hand with
      `node scripts/github-release.mjs --version <version> --create`, and
      record in the release-truth record that you did. If the cause is the
      tagged commit's own `CHANGELOG.md` -- a missing or empty section there --
      that command refuses too, and rightly: both read the same bytes. Re-point
      `v<version>` at a commit whose `CHANGELOG.md` carries the section, or cut
      the release by hand with `gh release create` and notes you choose;
      neither is something this tooling does for you.
   3. **Tell quest-cli that lore is live on `latest`.** Tell opum-e2e the
      same, for information, and opum-agent, whose go it was. Resolve each
      session with `ListAgents` and match on repository.
   4. **The LCLI-469 marketplace handshake, second message.**
      `opum-marketplace` holds its `opum-lore` pin until `dist-tags.latest`
      moves, and clause 4 has it bump `opum-lore` and `opum-quest` together.
      Tell it `latest` has moved. Send the tag name, tag object SHA, peeled
      commit and `skills/` tree SHA from item 4 again, to be re-resolved rather
      than trusted. The checklist prints all four, resolved: the tag chain the
      promotion peeled, and the `skills/` tree read through the same `gh api`
      chain (the commit, its root tree, the tree's `skills` entry). If that
      read fails it says NOT RESOLVED and gives the command to resolve it by
      hand. And the pin bump is not baseline-only: the same change must also
      regenerate `opum-marketplace`'s committed OKF schemas, with
      `lore schema export` run under the new lore version (for example,
      `npx --yes @opum-ai/lore@<version> schema export`), or its `lore check`
      goes red with exit 6.
   5. **The release-truth record.** Update
      `docs/reference/lore-cli-release-truth.md`: replace its current-state
      claim so it says `<version>` is released. Record the Release run, the
      promotion record, the read-back verdict, and how the release was staged.
      A staging by `scripts/publish-release.sh` carries no provenance
      attestation; say so rather than let a reader infer it from an earlier
      version.

## The release path

### 1. Prepare the version

Bump the version in the manifests the release touches (`package.json`, the six
`npm/<platform>/package.json`, and `npm/lore-alias/package.json`) in one PR.
The release run's parity and version gates refuse a mismatch; the alias manifest
must pin `@opum-ai/context` at exactly its own version.

### 2. Dispatch the staging run

Before the release, run `OPUM_CONTEXT_TEST_TASKS_BIN=<absolute path> bun test test/link-quest-race.test.ts`, with the packed `opum-tasks` of the same version at that path: all three tests must pass.

Run **Release** (`release.yml`) from `main` with:

- `publish: true` — stage rather than only build;
- `launcher_rc: N` — the N in the launcher's staged **X-rc.N**. Use `1` for the
  first staging of X; a re-stage of the same X takes the next N;
- `ladybug_scale_observation` and `acknowledge_dangling_provenance` only when
  their own descriptions say so.

The run builds and qualifies the binaries, assembles **ten** tarballs (six
platforms at X, the launcher at X-rc.N and at X, the alias at X-rc.N and at X),
asserts that every tarball is one of those ten, and stages **seven**: the six
platforms and the **X-rc.N launcher**. Every stage is
`npm stage publish <tarball> --provenance --access public --ignore-scripts --tag
release-candidate`. The npm used is pinned exactly (`npm@12.2.3`) and is proved
to carry `npm stage` by presence, never by comparing versions.

Nothing is live when the run ends. Before its first write it refuses a package
that is already staged at that version, or already on the registry (a held
version carries old bytes and is never a resume), and it fails closed on an
answer it cannot read.

At the end it prints the exact dispatch for the verify run, including its own
`run_id`.

### 2a. Stage a stored candidate (DEC-317 (a17), OCTX-901)

A candidate is produced first: dispatch **Release** with `mode: candidate` from
the **named branch** to qualify. It packs the eight tarballs at the exact
release version X (six platforms, the `@opum-ai/context` launcher and the
`@opum-ai/lore` alias), attests the packed bytes, writes
`candidate-receipt.json` (each tarball's sha512 and the attestation id) and
uploads `candidate-tarballs` and `candidate-receipt`, retained 45 days.

To stage that candidate, dispatch **Release** from `main` with `publish: true`,
`candidate_run_id: <the candidate run id>` and `launcher_rc: N`. Under DEC-317
(a47), the staging run's head M **MUST EQUAL** the candidate commit S (S != M
is refused by name), the order is: candidate at S, promote `main` to exactly S,
then dispatch the stage from `main` with M = S, and nothing else lands on
`main` in between; any change that must ship means a new candidate. To promote
`main` to **exactly S**, push that commit: `git push origin <S>:main`, with
`<S>` the full 40-hex candidate commit. That push is a fast-forward only while
`origin/main` is an **ancestor** of S — S being contained in `dev` is not the
condition — and if `main` is already past S git rejects it: **never force**;
cut a new candidate from `dev` head instead. Do **NOT** use `git push origin
origin/dev:main` once `dev` has moved past S: that overshoots S, so the stage
then refuses the mismatch and the qualified candidate is lost. Confirm
`origin/main` equals S before dispatching the stage (`release.yml` with
`candidate_run_id`, M = S): `git fetch origin` first, then read it back with
`git rev-parse origin/main` or
`gh api repos/opum-ai/opum-context/commits/main --jq .sha` — the read must
print the full 40-hex S. The run takes the **verify path** instead of packing:

- it downloads the candidate's stored tarballs and receipt, binds the run
  record (this repository's `release.yml`, `workflow_dispatch`, completed and
  successful, head SHA S, the receipt's ref and attempt), recomputes every
  sha512 against the receipt, and proves the receipt's sha S equals this run's
  head M (DEC-317 (a47): M MUST EQUAL S; S != M is refused by name) and that M
  is reachable from a fresh `origin/main`;
- it verifies every stored tarball against the candidate's signed build
  attestation (`gh attestation verify`, signer this repository's `release.yml`,
  source ref and SHA from the receipt, and the certificate's
  `runInvocationURI` naming the candidate run and attempt);
- it refuses unless every one of the seven `@opum-ai/context` names (the six
  platforms and the launcher) already has a plain `latest` — the DEC-325 (a1)
  `0.0.0` reservation stubs — so a first publish cannot set `latest` to the
  candidate;
- it refuses an already-published X per platform: **publishing X under
  release-candidate consumes X**. A failed re-qualification takes a new version
  under a new receipt, never a re-stage of X.

It stages **the six platform packages at X**, exactly the bytes the candidate
recorded, under `release-candidate`; nothing is re-packed or re-versioned. The
launcher X and alias X are left in the artifact, exactly as packed, for
release-promote's promote/alias jobs to publish at `latest` (OCTX-865), after
which its `finalize` job verifies latest and attestations, creates the tag at S
and cuts the GitHub Release (OCTX-867; P8c). The run summary names the
candidate run id and every staged integrity.

After the operator approves the six staged versions, `release-verify.yml` (with
the same `candidate_run_id`) checks the registry serves each platform at the
receipt's `dist.integrity`, not just the same sha1; a mismatch or an
unpropagated platform fails the verify run, which holds the launch. It also
skips the alias stage (P8c owns the alias X), reads the retained candidate
receipt and exposes `tag_sha=S`, the candidate's own commit. It refuses a
receipt whose S does not equal the staging run's head M by name (`S != M`,
DEC-317 (a47)): a verify run whose staging run was dispatched at any head other
than S stops at the receipt step. **The tag itself is created by
release-promote's finalize (OCTX-867) at the candidate's own S and asserted to
peel to S; this path never tags M.**

A staging run whose head predates the commit that added
`scripts/check-candidate-declaration.mjs` carries no declaration check;
`release-verify.yml` refuses it rather than verifying a release it cannot
cross-check. Re-dispatch the Release run from a `main` head that carries the
script.

### 3. Approve the staged versions

On npmjs.com, open the stage for this release and **approve** the seven staged
versions with 2FA. Approval is what makes them live at their versions; it does
not move `latest`.

- **Reject** instead if the build is wrong. A rejected launcher version is
  re-staged by dispatching `release.yml` again with the next `launcher_rc`
  (X-rc.N+1). A rejected platform package can be staged again at the same X,
  says npm's documentation; we have not measured it yet.
- If the upload stopped before all packages were staged, approve **none** of
  them: an approved package uses up X for its name. Reject every staged package
  of this version, then start the workflow again.
- A staged, unapproved version is **not** live and is not visible to
  `npm view`.

### 4. Verify the approved release

Dispatch **Release verify** (`release-verify.yml`) **from `main`**, with the
`run_id` and `launcher_rc` the staging run printed.

The verify run:

- refuses any ref but `main`;
- proves **which run** it is verifying, through the Actions API: the run must
  be this repository's `release.yml`, event `workflow_dispatch`, `head_branch
  main`, head repository this repository, and its head commit must be on
  `main` (`compare/<sha>...main` is `identical` or `ahead`). A run id is not an
  identity; this repository is public, so a fork's run would otherwise pass;
- on the stored-candidate route, refuses a candidate receipt whose S does not
  equal the staging run's head M by name (`S != M`, DEC-317 (a47)); the tag
  commit is only ever the candidate's own S;
- confirms the publish job under its exact rendered name concluded `success`;
- waits, within one shared window (`REGISTRY_WINDOW_SECONDS`, default 1800),
  for the staged versions to become visible on the registry read API, and
  compares each visible package's `dist.shasum` against the tarball this release
  staged — bytes, not just version strings. A visible mismatch fails; a package
  still propagating only warns, because the publish is already done;
- reads the **attestations** (G3) with `--require-attestations`, binding every
  release package's SLSA statement to the source this run proved —
  `--expect-repo` (`github.repository`) and `--expect-commit` (the staging
  run's own `head_sha`). It fails on an absent attestation; a registry-entry or
  **decoded statement** predicateType other than
  `https://slsa.dev/provenance/v1`, or a decoded statement `_type` other than
  `https://in-toto.io/Statement/v1`; a source repository other than the
  releasing one; a source commit other than the proven SHA; **more than one
  SLSA attestation** or **more than one distinct gitCommit**; or an unreadable
  sibling entry. The positive control `@opum-ai/lore@0.6.0` is judged against
  its own pinned source, and a mismatched-commit and a mismatched-repository
  negative control run in the same invocation. Because the source-binding read
  is final — pass 2 retries only an **absent** attestation — an attestation
  document that is still propagating fails the G3 run immediately; the cure is
  to re-dispatch verify once it is readable, not to wait inside the run.

### 5. Stage the alias

`release-verify.yml` has a sibling job, `stage-alias` (OCTX-837), which needs
`verify` and stages the **eighth** package, the `@opum-ai/lore` alias at X-rc.N,
with `npm stage publish … --provenance --access public --ignore-scripts --tag
release-candidate`.

It refuses, before it writes anything: any ref but `main`; a missing or
placeholder `NPM_STAGE_TOKEN`; an `npm@12.2.3` pin that does not carry
`npm stage` (proved by presence, never by comparing versions); an artifact it
cannot download, including one past `release.yml`'s 30-day retention, which no
re-run recovers — reject the staged versions and re-dispatch with the next
`launcher_rc`; an alias tarball that is not `@opum-ai/lore` at exactly the
launcher version verify confirmed, or that does not pin `@opum-ai/context` at
exactly that version; a version already staged; and a version already on the
registry. An `npm stage list` or `npm view` answer it cannot read refuses rather
than being read as licence to write.

It checks out no code — it reads the tarball — and it is the only job in that
workflow holding a credential, which is why its gate is `needs: verify`. The
operator approves the staged alias on npmjs.com with 2FA, the same way as the
module's packages.

### Promotion

Promotion to `latest` is ruled by **DEC-331 (a2)** to move into CI as
`release-promote.yml`. DEC-317 (a56, 2026-12-20) places OCTX-865 (promote +
alias) and OCTX-867 in 1.0.0 scope as an explicit exception to (a52) for those
tasks only.

The workflow has three approval windows, each dispatched by hand from `main`
with `phase`, `version`, `run_id` (the Release run id) and `launcher_rc`:

- **`promote`** (OCTX-865): moves the six platform dist-tags to X and stages the
  launcher X at `latest` with `npm stage publish --provenance --access public
  --ignore-scripts --tag latest`.
- **`alias`** (OCTX-865): stages `@opum-ai/lore@X` at `latest` the same way only
  after a consumer-side read confirms `@opum-ai/context@X` resolves (version X,
  the candidate receipt's `dist.integrity`, `latest == X`), and refuses unless
  the tarball it stages hashes (sha512) to `needs.gate.outputs.alias_integrity`
  — the candidate receipt's `@opum-ai/lore` row; the AC's `alias_sha256`
  predates the stored-candidate route (DEC-317 (a49)).
- **`finalize`** (OCTX-867): runs after the operator approves the staged
  launcher and alias on npmjs.com with a second 2FA. Dispatch it with:

  ```
  gh workflow run release-promote.yml --repo opum-ai/opum-context --ref main -f phase=finalize -f version=<version> -f run_id=<release-run-id> -f launcher_rc=<N>
  ```

**Staged packages (OCTX-1000).** Before their first write, `promote` reads
`npm stage list "@opum-ai/context"` and `alias` reads
`npm stage list "@opum-ai/lore"`, and each refuses when X is staged and not yet
approved, or when the list cannot be read. npm documents staging the same
version again after a rejection; we have not measured it.

- **`promote` refuses a staged launcher:** reject it on npmjs.com, then dispatch
  `promote` again. Approving it now leaves the six platform tags behind (see
  below).
- **`alias` refuses a staged alias:** either approve it on npmjs.com and continue
  with `finalize`, or reject it and dispatch `alias` again.

If an approved launcher X makes `promote` refuse with "already on the registry",
do not dispatch `promote` again. When the six platform packages' `latest`
already reads X, continue with `alias`. When it does not, **no workflow phase
can move those six tags**, and there is no tested way: by hand, the operator
would check each platform's `dist.integrity` against the candidate receipt, run
`npm dist-tag add "@opum-ai/context-<platform>@X" latest` for it under their own
npm login, and then continue with `alias` and `finalize`, which verifies all
eight packages.

The credential-free `gate` job is built (OCTX-864) and rebound by OCTX-931 to
the stored-candidate route (DEC-317 (a38); (a47) supersedes (a44)'s
proper-ancestor allowance): the gate requires the release run to have staged a
stored candidate, binds the opum-e2e receipt's `commit` to the candidate run
head S and its `releaseRunId` to the candidate run, requires M == S (DEC-317
(a47), S != M refused by name) with M on main, proves the version X at S with
`launcherVersion` X, and matches the receipt's `aliasIntegrity`
(`{filename, integrity}`, npm sha512) to the candidate receipt's
`@opum-ai/lore` tarball, refusing any receipt carrying `aliasSubstitution` or
any `aliasIntegrity` key beyond `filename` and `integrity` by name (DEC-317
(a45), (a49)). OCTX-865 adds two additive gate outputs the plan job binds to:
`candidate_run_id` and `launcher_integrity`.

`promote` and `alias` open with a **re-check guard at step 0** that re-checks
`inputs.phase` and every gate output (grammar and M == S) before any checkout,
download or setup; nothing precedes it. OCTX-867 removed OCTX-865 AC0's blanket
closure refusal in the same change that added `finalize`'s G3 read and tag peel
assertion, so no commit on `dev` carries a credential route without them.

The credential-free `plan` job holds no environment, no id-token and no npm
token (`contents: read`, `actions: read`), checks out the gate's S with
`persist-credentials: false`, proves `HEAD == S` and `M == S`, downloads the
release run's `npm-packages` and `release-candidate-receipt` artifacts,
re-verifies the stored candidate and dispatch identity against the candidate
receipt, performs every registry read, records every package's prior `latest`
(the six platforms, the launcher and the alias) BEFORE the first move into the
`promotion-record` artifact (promote phase only, 30-day retention), decides
whether a stage is needed, and uploads ONLY the one verified tarball
`promotion-tarball` (artifact id and digest).

`promote` and `alias` hold `environment: npm-release`, `id-token: write` and
`secrets.NPM_STAGE_TOKEN` (in the token steps only; step env exactly
`{NODE_AUTH_TOKEN}`), run no checkout and no repository code, receive the
tarball by artifact id, re-hash it against the plan digest and the gate
integrity, and run inline pinned npm with both
`--registry=https://registry.npmjs.org/` and
`--@opum-ai:registry=https://registry.npmjs.org/`. `promote` re-checks each
platform's registry `dist.integrity` against the candidate receipt before any
`npm dist-tag add`, moves the six platform dist-tags to X, and stages the
launcher X at `latest` (no X-rc.N exists on this route). `alias` stages
`@opum-ai/lore@X` the same way only after the consumer-side read passes. A
failure in either job prints the exact
`npm dist-tag add "<name>@<priorLatest>" latest --registry=https://registry.npmjs.org/
--@opum-ai:registry=https://registry.npmjs.org/` restore lines for a human: no
automatic rollback runs and nothing is ever unpublished.

`finalize` holds `github.token` with `contents: write` and `actions: read`
only: no `environment`, no `id-token`, no npm token and no `secrets.*`. It
sparse-checks-out the gate's S with `persist-credentials: false` and setup-node
24 with no `registry-url`, downloads the release run's
`release-candidate-receipt` artifact (45-day retention), and then:

1. verifies `dist-tags.latest == X` and the served `dist.integrity` against the
   candidate receipt on **all eight** packages (`@opum-ai/context`, the six
   `@opum-ai/context-<platform>` packages, and `@opum-ai/lore`) with
   `scripts/verify-promoted-latest.mjs`, using anonymous `npm view` reads
   (`--userconfig=/dev/null` and both public registry pins) with a bounded
   retry window (`vars.PROVENANCE_WAIT_SECONDS`, default 180);
2. runs the G3 attestation read over all eight at X with
   `scripts/release-provenance.mjs --post --promoted --require-attestations
   --control "$CONTROL" --expect-repo "$EXPECT_REPO" --expect-commit
   "$PROVEN_SHA"`, where `EXPECT_REPO` is `github.repository` and `PROVEN_SHA`
   is `needs.gate.outputs.sha` (never `github.sha` or `HEAD`). `--promoted`
   requires `--require-attestations`, so `--control @opum-ai/lore@0.6.0` and
   both source expectations are mandatory and `--package`/`--acknowledge` are
   refused; the four refusals are no attestation, a predicateType other than
   `https://slsa.dev/provenance/v1`, a source repository other than the
   releasing one, and a source commit other than S;
3. creates the annotated tag `v<version>` at S idempotently through the GitHub
   API (an existing tag peeling to S is accepted; a tag peeling elsewhere is
   refused, never forced), then re-reads the ref and independently asserts the
   peel ends on commit S as a second gate;
4. cuts the GitHub Release with
   `node scripts/github-release.mjs --version <version> --create`, which never
   creates a tag and reads `CHANGELOG.md` at the commit the tag peels to;
5. on any failure, prints the restore instructions pointing at the `promote`
   dispatch's `promotion-record` artifact (`promotion-record.json`,
   `packages[].restore`, 30-day retention; find it with `gh run list --workflow
   release-promote.yml`, then `gh run download <promote-run-id> --name
   promotion-record`). Finalize itself moves no npm dist-tag, restores nothing
   automatically, and nothing is ever unpublished.

`scripts/promote-latest.mjs` is still present and untouched: it is the
operator-machine promotion path G1 permits until the CI route is enabled, and
only with `--without-alias` (DEC-317 (a21)) because it does not promote the
alias `@opum-ai/lore`; a run with the flag records the split in its run
summary. It reads the real ten names of the release artifact (the eight it
promotes and the two aliases it admits but does not promote); do not invent a
manual promotion procedure here.

## Failure and recovery

- **A staging run failed partway.** Approve nothing: an approved package uses
  up its version. First reject every package that this run already staged
  (`npm stage reject`), or the next start stops at the first of them. Then
  prefer **Re-run failed jobs**, not
  **Re-run all jobs**, on the same run: the failed-jobs re-run reuses that run's
  `npm-packages` artifact, so it stages the same bytes.
  "Re-run all jobs" re-runs `package` and overwrites the artifact with a
  rebuild. A fresh dispatch is also possible at the same version; the stage
  checks refuse anything already staged or published, so nothing is stitched
  together from two builds.
- **The verify run finds a missing artifact.** `release.yml` uploads
  `npm-packages` with `retention-days: 30`. Past that the artifact is gone, and
  no re-run recovers it: reject the staged versions and re-dispatch the release
  with the next `launcher_rc`.
- **A version is already staged.** Staging it again is not a resume. Approve it
  on npmjs.com only when every package of the release is staged and checked;
  otherwise reject every staged package of this version and start again. The
  launcher then takes the next `launcher_rc`; a platform package keeps X.
- **A version is already on the registry with the same bytes.** That is a
  resume only as those bytes; the staging checks compare `dist.integrity` and
  skip only an exact match.
- **Never unpublish.** A published version is immutable for the purpose of this
  procedure; a bad one is superseded by a new X (platform) or deprecated.

## Provenance and attestations

Every staged package is staged with `--provenance`, so approval publishes an
attestation tied to the release run's commit. The verify run's G3 gate reads
them from the registry and **fails** when one is absent, when the decoded SLSA
statement does not name the repository and proven commit this run staged, or
when a package carries more than one SLSA attestation or more than one distinct
gitCommit. A positive control in the same run is judged against its own pinned
source, with mismatched-commit and mismatched-repository negative controls, so
the gate proves the reader and the binding work before certifying the release.

Known history, recorded here so it is not mistaken for tampering:

- releases before `0.6.1` carry provenance links to commits destroyed by the
  2026-09-10 history rewrite — the links are expected to dangle;
- `0.6.1` and `0.6.2` carry **no** attestation at all;
- a check of a destroyed SHA in a **local clone** can wrongly pass, because the
  local object store may still hold it; verify against the registry, not a
  clone.

Under DEC-331 the **X** launcher and the **X** alias are not published by
release.yml's release path at all: release.yml stages only the X platforms and
the X-rc.N launcher, and release-verify.yml stages the X-rc.N alias.
`release-promote.yml`'s promote and alias jobs (OCTX-865) stage the X launcher
and X alias with `--provenance` at the candidate commit, and finalize's G3 read
with `--promoted` (OCTX-867) reads all eight attestations at X.

## Dry-run rehearsal (historical, verified)

The pipeline was rehearsed end-to-end at `version: "0.0.0"` (LCLI-255) before
the first release: all platform binaries compiled locally and executed, every
package packed and installed together into a scratch project, and the launcher
resolved through `bin/` to `--version`. The rehearsal predates DEC-331 and uses
`npm publish --dry-run`; it is kept as evidence that the build and install
surface works without a registry write, not as the current procedure. The
platform count in that rehearsal was five; the repository now ships six.

## Held release steps

A contract change that lands in two releases — advisory first, enforced after
every consumer has had one release of notice — is held by a **record**, not by
intent. Read this list when cutting a release.

- **`agent-profile-capacity` flips from warning to error** (LCLI-642,
  LCLI-662; DEC-11, DEC-98 B). The boundary ships as the **warning** in the
  release that first carries the measurement, and as the error in the release
  **after** it. Resolve "first carries" off the tag, never off the severity
  constant (`git tag --contains <sha>`). The flip is one line:
  `AGENT_PROFILE_CAPACITY_SEVERITY` in `src/core/check.ts`, from `"warning"` to
  `"error"`. LCLI-646 holds it.
- **`agent-profile-pin-capacity` ships at error from its first release**
  (LCLI-702, DEC-172 (4at)). It is deliberately not a flip and needs no
  warning release.

## Rollback

- **Before approval**: reject the staged versions on npmjs.com. Nothing was
  live, so nothing needs undoing.
- **After approval**: the versions are published and immutable to this
  procedure. Do **not** unpublish. A bad platform package is superseded by a
  new X; a bad launcher version is superseded by a new X (a new rc cannot help,
  because every rc pins X). Deprecate rather than unpublish when a version must
  be retired loudly.
- **Promotion rollback**: dist-tags only, never unpublish, and **never
  automatic**. `promote` and `alias` record every package's prior `latest` in
  the `promotion-record` artifact of the promote-phase dispatch (30-day
  retention; `promotion-record.json`, `packages[].restore`) and print the
  restore lines on failure; `finalize` moves no dist-tag and on failure points
  at that artifact. Nothing in CI reverses a move by itself: run the recorded
  `npm dist-tag add "<name>@<priorLatest>" latest --registry=https://registry.npmjs.org/
  --@opum-ai:registry=https://registry.npmjs.org/` lines by hand. The
  operator-machine script that performs this on the `--without-alias` path,
  `scripts/promote-latest.mjs --rollback`, refuses unsafe records and is
  idempotent; it is untouched until G1 passes, then retired.
- **A GitHub Release that a promotion cut**: rolling `latest` back does not
  touch the GitHub Release. Delete nothing; mark the prior release latest again
  by hand (`gh release edit v<prior> -R opum-ai/opum-context --latest`), and a
  re-run of finalize re-marks `v<version>` when it succeeds.
- **The pair**: this repository's release pairs with quest-cli at one version.
  If a later step fails after the peer's `latest` moved, retry this repository
  at the same version rather than moving both back.

## History: the OIDC Trusted Publishing path (superseded)

Before DEC-331 (accepted 2026-12-09), this runbook told a maintainer to
configure npm Trusted Publishing and dispatch `release.yml` with `publish:
true`, where an OIDC job published all seven packages directly. It used an
environment named **`release`** (LCLI-268), gated by a fork-dispatch safeguard.
Trusted Publishing broke for this repository (LCLI-482), and releases went out
through a long-lived token instead; DEC-331 replaced the whole path with staged
publishing plus a post-approval verify run. This repository was then named
`opum-ai/lore-cli`, its former name.

The step-by-step OIDC walkthrough is deliberately **not** reproduced here: a
procedure a reader could follow today would publish outside DEC-331. The full
pre-rewrite text is preserved in git at commit
`baed73763273f5886afbc8d98159d4715e89c0bd`
(`git show baed737:docs/runbooks/release-publishing.md`), the last revision that
carried it.
