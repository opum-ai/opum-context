---
type: Reference
title: Lore CLI release truth
tags:
  - release
  - truth
  - evidence
  - npm
summary: Record the immutable tag, workflow, registry, install, and owner-control evidence for the public Lore CLI release.
timestamp: 2026-08-04T02:50:00Z
---

# Lore CLI release truth

This record distinguishes implemented release mechanics from an actual public
release. The [Release publishing](../runbooks/release-publishing.md) runbook is
a procedure; check this record and its owner evidence before making an
availability claim.

## Details

### Current state

`0.15.1` is **RELEASED**, measured 2026-11-22 (each measurement below carries its own time). It is
paired with `quest` `0.15.1` under the Opum project constitution's Article 3. `0.15.0` was
tagged and staged but never promoted: every prior `latest` the promotion recorded was `0.14.1`, so
`0.15.1` carries `0.15.0`'s scope and the changes landed since (LCLI-804). The full entry list is
`CHANGELOG.md`'s `[0.15.1]` section, which the GitHub Release is cut from.

It was cut from tag `v0.15.1` (annotated tag object
`0316a1c40f195a2280134b56390004fc83ae196e`, peeling to
`9c6b3932b1f0664b859bc7d421d394ffe37119a3`, the squash of opum-ai/lore-cli#763). That commit is
the one `origin/main` named when read on 2026-11-22 (the tracker-only #765 has since landed on
`dev`, ahead of `main`, which does not change the tag). `skills/` at that commit is tree
`a64e795ea6d2b18ba1351b6e6b080d0a245d738b`, which is what the LCLI-469 handshake sent
opum-marketplace.

**Staged, then promoted.**
- **Rehearsals.** Release run `44979100559` (attempt 1, `workflow_dispatch` at `9c6b3932`,
  `publish: false`, `launcher_rc: 1`) concluded `failure`: its only failed jobs are the two
  Windows `release gate probe` arms, both with exactly setup-quest's Windows refusal, because
  `@opum-ai/quest@0.15.1` was not yet installable (`@opum-ai/quest` `release-candidate` still read
  `0.15.0-rc.1`). `promote-latest.mjs` accepted it under DEC-204 (a4), as its own output records.
  That is the run opum-cli-e2e's pass-1 receipt binds and the promotion used. The win32 gate
  evidence comes from a second rehearsal, run `44998253529` (attempt 1, same commit and inputs),
  dispatched after quest staged `0.15.1-rc.1`: it concluded `success` (22 jobs `success`, 3 expected
  skips, 0 failed), both win32 probes included, and its `npm-packages` artifact is byte-identical
  (all eight sha256) to run `44979100559`'s. The first rehearsal of the tag, run `44978281604`,
  failed on version parity (quest `main` was still `0.15.0`) as well as the two win32 probes.
- **Staged.** The operator ran `scripts/publish-release.sh 0.15.1 44979100559` from
  `~/release-work/lore-0.15.1`, authenticating from the Keychain entry `npm-opum-ai-publish`;
  the receipt gate reported QUALIFIED. The real staging began at 07:36:01Z by the script's log
  and published the six platform packages at `0.15.1` and the launcher `0.15.1-rc.1`, all under
  `--tag release-candidate`, without moving `latest`. The registry's own `time` shows
  `@opum-ai/lore@0.15.1-rc.1` published at `2026-11-22T07:50:46.276Z` (read 2026-11-22T08:33Z).
  The script's output was kept: `~/.opum-operator/logs/lore-0151-stage-20261122T073517Z.log`.
- **Promoted.** quest moved first (Article 3 clause 5): `@opum-ai/quest@0.15.1` was published at
  `2026-11-22T08:21:51.815Z` (registry `time`, same read). Then the operator ran
  `scripts/promote-latest.mjs --version 0.15.1 --release-run 44979100559 --promote`, first-party,
  from the same checkout; its output was kept at
  `~/.opum-operator/logs/pair-0151-latest-continue-20261122T082728Z.log`. The promotion wrote its
  rollback record BEFORE moving anything, at
  `~/.opum-operator/release-records/lore-latest-rollback-0.15.1.json`: 805 bytes, sha256
  `3cc8ff3828b23efcfabe7ba784ad5a6a8ce5b71dc0633f3edee18385d7e5ada8` (read 2026-11-22T08:33Z),
  `recordedAt` `2026-11-22T08:29:38.670Z`, naming `0.14.1` as the prior `latest` on all seven
  packages. This session has not archived a copy of the record. `@opum-ai/lore@0.15.1` was published
  onto `latest` at `2026-11-22T08:31:03.778Z`.

**Measured afterwards.** At 2026-11-22T08:33Z (before the clean install below) `npm view` with
`--prefer-online` reported `@opum-ai/lore` `latest` = `0.15.1` and `release-candidate` =
`0.15.1-rc.1`, and the same two tags for `@opum-ai/quest`. The registry's `dist.integrity` for
`@opum-ai/lore@0.15.1` is `sha512-OH4RQCbVQgqMxOTstqXNP14flKWw6DnYYHMEtv1KyIGYkV7B2RMdKgEQy3ma7MknyEQfipBBsCHXSYXE2aGoDg==`,
which equals the sha512 this session computed from the run's carried `opum-ai-lore-0.15.1.tgz`
(sha256 `d489e50d94d775f04cb38dc7865d2a5aee57acf5a0cfc94f34ca2d204898b41b`).

**Clean registry install: PASSED (item 5 of the released-evidence list below).** At
2026-11-22T08:33:58Z, outside any repository, into an empty directory with its own fresh npm
cache: `npm install @opum-ai/lore@0.15.1 --cache <dir>/cache --prefix <dir>/proj --no-audit
--no-fund` finished at 08:33:59Z. `<dir>/proj/node_modules/.bin/lore --version` printed `0.15.1`
and the installed `package.json` reads `"version": "0.15.1"`. The exact version was named, never
the rc, which is what that `package.json` tells apart.

**The GitHub Release exists, and is not a draft.** `v0.15.1` "Lore CLI 0.15.1": `isDraft` false,
`isPrerelease` false, published 2026-11-22T08:31:13Z, read again at 08:33Z. Its `targetCommitish`
reads `dev`, which is the release's own field and says nothing about the tag; the tag is the
object above.

**README read-back, as the promotion printed it.** The A4 line, verbatim from the operator's kept
log: `A4 VERDICT: PASSED the package readme for @opum-ai/lore is byte-equal to 0.15.1's packed README.md (1 read(s))`.
It read npm's package-level `readme` at 2026-11-22T08:31:14Z after one attempt. Its subject is that
field, which is not per-version.

**`0.15.1` carries NO provenance attestation.** It was staged by `scripts/publish-release.sh` and
promoted by `scripts/promote-latest.mjs`, both from the operator's terminal; the Release run's OIDC
publish job and the job that verifies its provenance were `skipped` in both rehearsals. At
2026-11-22T08:33Z, `npm view @opum-ai/lore@0.15.1 dist --json` returned the keys `fileCount`,
`integrity`, `shasum`, `signatures`, `tarball` and `unpackedSize`, and NO `attestations` key: the
read worked, and the field is absent rather than the read having failed. A reader must not infer an
attestation from the trusted-publishing machinery in `release.yml`, which this path did not use.

**Pair-qualified, receipts not restated here.** opum-cli-e2e's `receipts/lore/0.15.1.json` and
`receipts/pair/0.15.1.json` both read `QUALIFIED` at `main`
`4431b1426465bf7e753f555a5835157143b56b6e` (re-read at that ref on 2026-11-22; the lore receipt
binds Release run `44979100559`, and the pair receipt's blob sha is
`2bb17cc0637bf19fa52afd5361295cb4f939c314`). The win32 gate evidence is run `44998253529` above,
not the receipt. This record does not restate the receipts' counts.

### Previous state

`0.14.1` was **RELEASED**, measured 2026-10-20 (the evidence is below, each fresh measurement
with its own time, including the clean registry install the definition below requires). It is paired with
`quest` `0.14.1` under the Opum project constitution's Article 3, and it is the first release of
the `0.14` line: `0.14.0` was tagged and never published, so `0.14.1` carries `0.14.0`'s
changes, the commits landed since that tag, and the repair of the release gate probe (LCLI-714,
DEC-204 (b)). The full entry list is `CHANGELOG.md`'s `[0.14.1]` section, which the GitHub
Release is cut from.

It was cut from tag `v0.14.1` (annotated tag object
`1f084dd5e97a7c57b150f7735d7d6b6ce702cbdc`, peeling to
`85d583c8c4338df6da65b57f9f4230c99ecea10e`, the squash of opum-ai/lore-cli#620). That commit is
an ancestor of `origin/main` (`3aa5f020b668c0ea15be7f3cc86159b7de0fd06b` when read), checked by
`git merge-base --is-ancestor` at 2026-10-20T19:08:49Z.

**Staged, then promoted.**
- **Staged.** Release run `39366418979` (attempt 1, `workflow_dispatch` at `85d583c8`)
  concluded `failure`. Its inputs `publish: false` and `launcher_rc: 1` rest on the 2026-10-20T02:50Z
  handoff's instruction to the successor session that dispatched the run, and on that session's
  09:53Z note calling it a dry run (both on LCLI-714; the 09:53Z note does not state
  `launcher_rc`, which the registry's `0.14.1-rc.1` launcher suffix corroborates). LCLI-742
  records that the run object carries no `inputs` field, so they cannot be read off the run. Re-read at 2026-10-20T18:53Z, its 25 jobs are 20 `success`, 2 `failure` and
  3 `skipped`. The two failures are the Windows `release
  gate probe` arms, win32-x64 (job `118445199876`) and win32-arm64 (job `118445199864`). The
  three skipped jobs are `Ladybug optional 1 GiB observation (ubuntu-24.04 x64)` (job
  `118444260849`), `verify this release's own provenance (LCLI-481)` (job `118446044825`) and
  `publish (npm, OIDC trusted publishing)` (job `118446045540`). The 1 GiB observation needs only
  the version checks and is skipped on its `ladybug_scale_observation` input alone, which was
  false (inferred from the skip; whether left at its default or set is not readable) and has
  nothing to do with publishing. The `publish` job's `needs:` includes `release-gate-probe`, and the provenance job
  needs `publish`, so the two Windows probe failures would have skipped both of them even with
  `publish: true`.
  The two Windows failures were predicted before the run reported (opum-doc, relayed to the
  predecessor session at 2026-10-20T03:51Z, recorded on LCLI-714): `setup-quest` refuses its
  source fallback on Windows while the staged-candidate read still saw `0.13.0-rc.1`. DEC-204
  (a4) accepts that shape for this release, and nothing else.
  **How the packages were staged is NOT recorded in anything readable from this repository.**
  The operator staged them (opum-doc dialog `dec-11le8ss`, option A, as the predecessor's LCLI-714
  note of 2026-10-20T09:53Z records it), but no readable record holds the command, the gates it
  applied, the authentication or the time, and none is inferred here. What the registry itself
  shows, read 2026-10-20T18:53Z: `@opum-ai/lore@0.14.1-rc.1` was published at
  `2026-10-20T05:54:34.728Z` and `@opum-ai/quest@0.14.1-rc.1` at `2026-10-20T04:55:32.866Z`.
  LCLI-742's description (filed 2026-10-20T03:53Z at opum-doc's request, relayed by the leader)
  records that on the dry-run-artifact staging path the probe jobs gate nothing and that
  opum-doc read run `39366418979` by hand; it does not record the staging command. LCLI-742 is
  the filed change that makes `publish-release.sh` read those jobs.
  The launcher is `@opum-ai/lore@0.14.1-rc.1` under `release-candidate` (read 2026-10-20T18:08Z).
  The sha256 both of opum-cli-e2e's receipts record for the `opum-ai-lore-0.14.1-rc.1.tgz`
  launcher tarball is `e347ddad6bacd89ffdd82f686145cbd686788cc813e08a7ed07435c4cdb886b1`: the lore
  receipt's `tarballs` map (`receipts/lore/0.14.1.json`) and the pair receipt's
  `tarballs[...].sha256` beside its registry `distIntegrity` (`receipts/pair/0.14.1.json`), both
  read at opum-cli-e2e `main` `483e6a27e88b4b314eda2f4fb8b6c854f4ecb749` (first read on
  2026-10-20 by this session, the verdicts re-read at that ref at 19:08:50Z). That the staged
  package matches it is the predecessor session's reading, recorded on LCLI-714 at 09:53Z ("rc launcher sha256 e347ddad...
  equals the receipt"), not re-measured here, and that note does not say whether it hashed the
  registry tarball or the run's artifact.
- **Promoted.** quest moved first (Article 3 clause 5), bounded this way. Lore had moved nothing
  at `2026-10-20T13:38:52.365Z`, the time its rollback record was written before any move (below).
  Quest's launcher `0.14.1` was published at `2026-10-20T10:07:03.616Z` (registry read
  2026-10-20T18:53Z; lore's own `0.14.1` launcher at `2026-10-20T13:40:46.016Z`), and quest's
  exact-X launcher is published only at its `latest` promotion (opum-doc's 2026-10-20T01:41:11Z
  review, recorded verbatim on LCLI-714: "The launcher at exact X is published only at the latest
  promotion"). These are publication times, not a read of either `latest` tag at the moment
  lore's moved. Then the operator ran
  `scripts/promote-latest.mjs --promote` against Release run `39366418979`, first-party, in their
  own terminal (opum-doc dialog `dec-1tqccy6`, step 1). The promotion wrote its rollback record
  BEFORE moving anything, at `scripts/release-0.14.1/latest-rollback.json`: 805 bytes, sha256
  `3acd9d2682f5cc8cd436830b0baba04e83caf0b3296cd56bf23ed2a4616ff21d`, recorded at
  `2026-10-20T13:38:52.365Z`, naming `0.13.0` as the prior `latest` on all seven packages. A
  copy is archived by the operator and verified identical by sha256 (opum-ai/lore-cli#628); the
  gitignored working copy was then deleted, so the archive is the only copy.
- **`promote-latest.mjs` output was NOT captured: the operator ran it in their own terminal, and
  no log was kept.** This record therefore carries no `A4 VERDICT:` line from that run, none is
  reconstructed here, and the run's own exit status is unknown. What stands is measured
  separately, below. The process fix is recorded in the opum-agent leader's handoff record,
  opum-ai/opum-agent `.quest/completed/OPAG-1454.json` at
  `acb28c7bcc864c77dc3e440cd3b887ffc58054ee` (read 2026-10-20T19:08Z), which says verbatim:
  "opum-doc says operator scripts now tee to ~/.opum-operator/logs/." That is a handoff note,
  not a ruling, and it carries no decision id and no time; this session received the same
  relay from the leader, and did not read the clock at receipt. If the operator later
  pastes the output, it goes in as an amendment labelled with the paste time.

**Measured afterwards.** opum-doc read `latest` at 2026-10-20T13:41:34Z. This session re-read
it at 2026-10-20T18:08Z: all seven packages (`@opum-ai/lore` and the six platform packages)
report `latest` = `0.14.1`; the wrapper's `release-candidate` remains `0.14.1-rc.1`. The
registry's `dist.integrity` for `@opum-ai/lore@0.14.1` equals the sha512 of the carried
`opum-ai-lore-0.14.1.tgz` (sha256 `c07d3e71865cae1ab12f6185756d2aa2ed533ffecdff13941e82fda229ef6f0b`).

**Clean registry install: PASSED (item 5 of the released-evidence list below).** At
2026-10-20T18:53:18Z, outside any repository, into an empty directory with its own fresh npm
cache: `npm install @opum-ai/lore@0.14.1 --cache <dir>/cache --prefix <dir>/proj --no-audit
--no-fund` printed `added 2 packages in 1s` (the launcher and `@opum-ai/lore-darwin-arm64`).
At 18:53:26Z, `<dir>/proj/node_modules/.bin/lore --version` printed `0.14.1`, and the installed
`<dir>/proj/node_modules/@opum-ai/lore/package.json` reads `"version": "0.14.1"`. The exact
version was named, never the rc, and that `package.json` is what tells the two apart: an rc
launcher would read `0.14.1-rc.1` there, though `--version` prints `0.14.1` either way.

**The GitHub Release exists, and is not a draft.** `v0.14.1` "Lore CLI 0.14.1": `isDraft` false,
`isPrerelease` false, published 2026-10-20T13:41:05Z, read again 2026-10-20T18:08Z. Its
`targetCommitish` reads `dev`, which is the release's own field and says nothing about the tag;
the tag is the object above.

**README, a fresh read and not the promotion's verdict.** At 2026-10-20T18:08:11Z the readme npm
serves for `@opum-ai/lore@latest` hashed (sha256) to
`889e0943659e4ae7c553e4da96f18bdb94eb090327d3138a8c9ee0988775b329`, byte-equal to the
`README.md` packed in the carried `opum-ai-lore-0.14.1.tgz`. This is a new measurement by this
session. It stands in for nothing the promotion printed, and its subject is the package-level
`readme` field, which is not per-version.

**`0.14.1` carries NO provenance attestation (LCLI-482, open).** The Release run's OIDC publish
job and the job that verifies that publish's provenance were `skipped` (above, with the reasons
given there). At 2026-10-20T18:53:21Z, `npm view @opum-ai/lore@0.14.1 dist
--json` returned `integrity` (`sha512-WZvxgQNX...`) and two registry `signatures` and NO
`attestations` key: the read worked, and the field is absent rather than the read having failed.
A reader must not infer an attestation from the trusted-publishing machinery in `release.yml`,
which this path did not use. `0.13.0`, `0.12.0` and `0.11.0` were the same.

**Pair-qualified, receipts not restated here.** opum-cli-e2e's `receipts/lore/0.14.1.json` and
`receipts/pair/0.14.1.json` both read `QUALIFIED` at `main`
`483e6a27e88b4b314eda2f4fb8b6c854f4ecb749` (re-read at that ref at 2026-10-20T19:08:50Z; the lore
receipt binds Release run `39366418979` and `launcherSubstitution` `MATCH`). This record does not
restate their counts.
Separately, `promote-latest.mjs --dry-run` against that run's artifacts, from `dev`, ran twice
on 2026-10-20. The predecessor session's run (recorded on LCLI-714 at 09:53Z and on LCLI-744, not
re-measured here) accepted step 1 under DEC-204 (a4), and the artifact, pass-1 receipt and pair
receipt gates passed; it refused only at Article 3 clause 5, because quest's `latest` was still
`0.13.0`. This session's run exited 0, which its Article 3 clause 5 gate permits only when quest's
`latest` reads `0.14.1`; its output file was last written at 2026-10-20T10:12:48Z (the clock time
was not read when it ran), and the leader read the record file still absent at 10:13Z. Only the
last 10 lines of its output were read, and that output is ephemeral harness output with no
durable path. Both are local dry runs, not CI runs, so there is no run id, and dry runs are
readiness evidence only.

**Tag `v0.14.0` exists and was NEVER published (LCLI-714).** It is an annotated tag object
`9c147a34001e8de9fa06c566165dc50128276cfc` peeling to
`077ee53f7b167acab0fabb745fc74cbb92ab0b1e`, which `origin/main` named when read by the
opum-ai/lore-cli#620 session on 2026-10-20 (not re-read here).
Release run `39347496150` — attempt 1, dispatched at that tag with `publish: false` and
`launcher_rc: 1` — concluded `failure`: its six `release gate probe` jobs failed in their FRESH
arm because the job carried no `quest`, so `lore check` exited 3 with
``the `quest` CLI is not installed or not on PATH``. Nothing was staged, no `@opum-ai/lore*`
package at `0.14.0` exists on the registry, and the run is not re-run. The tag is not moved;
`0.14.1` carries the repair. A reader who finds `v0.14.0` in the tag list must not read it as a
release.

`0.13.0` was **RELEASED**. It is a minor release, paired with `quest` `0.13.0` under the Opum
project constitution's Article 3. It carries the **Lore pane** in the `opum-lore` plugin — a
Claude Code hooks module that browses, reads, searches, creates and edits the repository's
documentation bundle through the `lore` CLI, with an inline body editor, a full-screen toggle and
its own entry point (LCLI-664, LCLI-666, LCLI-667, LCLI-668); the `lore agent context` pack
footer now counting the eligible deck with a zero-score omission carrying its own reason, which
changes that envelope's meaning and bumps `agent.context.export` 2 -> 3 and
`agent.workflow.projection` 1 -> 2 under cli-contract §7.1 (LCLI-680, ODOC-437 slice 1); the
capacity measurement reserving the bundle-wide query section's worst case (LCLI-662, ADR-0025),
shipped as a **warning** for one release before LCLI-646 flips it to an error (DEC-11); and the
pinned Bun moving back to `1.3.14` with `engines.bun` narrowing to `>=1.3.14` (LCLI-686,
DEC-163 (8)). The full entry list is `CHANGELOG.md`'s `[0.13.0]` section, which the GitHub
Release is cut from.

It was cut from tag `v0.13.0` (annotated tag object
`7b6e2f91e716e6d26622d1f2e96a1876686dc4cd`, peeling to
`838ba150fbeeb608266fa801dd533a05ad34a3b6`, which `origin/main` named when read after the
promotion on 2026-10-07, and `git merge-base --is-ancestor` confirms is a descendant of
`0.12.0`'s `739f2b48`).

**Staged, then promoted.**
- **Staged.** `scripts/publish-release.sh 0.13.0 37568141200` ran on the operator's own
  first-party authorisation, given in this repository's session as a question naming the npm
  destination — not on a relayed approval. Its gates, in order: version parity (lore `0.13.0`
  equals quest `0.13.0` on quest-cli `main`); all six platform tarballs matching their
  CI-recorded digests on `838ba150`; and opum-cli-e2e's `receipts/lore/0.13.0.json` on `main`
  QUALIFIED, binding that run with `launcherSubstitution MATCH`. Every package was published
  under `--tag release-candidate` only. The launcher was published last, after the script waited
  for the six platforms to become registry-visible (the last after 324s) plus a 20s propagation
  cushion. Auth: `keychain:npm-opum-ai-publish`. A clean-registry install smoke in a fresh temp
  dir ran `npx lore --version` and printed `0.13.0`.
- **Pair-qualified.** opum-cli-e2e's `receipts/pair/0.13.0.json` (main `c5bdc0f3`) is QUALIFIED,
  **499 pass / 0 fail / 2 blocked**, every tarball sha256 re-derived from the live registry.
- **Promoted.** quest moved first (Article 3 clause 5): `@opum-ai/quest`'s `latest` read `0.13.0`
  before lore's moved. Then `scripts/promote-latest.mjs --record
  scripts/release-0.13.0/latest-rollback.json --version 0.13.0 --release-run 37568141200
  --promote`. It re-verified its gates, **wrote every prior `latest` (`0.12.0` on all seven) to
  the rollback record BEFORE moving anything**, then moved `latest`: the six platforms by
  dist-tag, then `@opum-ai/lore@0.13.0` published onto `latest` from the carried
  `opum-ai-lore-0.13.0.tgz`, last. **It exited 1**, on registry read lag after every write had
  succeeded — the launcher's `latest` still read `0.12.0` after 10 reads. That is LCLI-689, the
  twin of quest-cli's QCLI-465: the post-write read-back fails the run and skips the steps after
  it. Nothing was restored and no `latest` moved back; a registry read minutes later showed
  `latest` = `0.13.0` on all seven.

Read afterwards, all seven packages report `latest` = `0.13.0` (the wrapper's `release-candidate`
remains `0.13.0-rc.1`; the platforms' remains `0.13.0`).

**The GitHub Release needed an out-of-band repair (LCLI-689).** Because the promotion exited
before its release step, `v0.13.0` was not cut by it. A repair attempt then hit GitHub's
2026-10-07 incident — HTTP 500 on `POST /releases` — twice, creating nothing, and succeeded once
the incident resolved: `node scripts/github-release.mjs --version 0.13.0 --create` created "Lore
CLI 0.13.0", non-draft, non-prerelease, marked latest at 2026-10-07T16:29:41Z.

**README read-back: PASSED (OPAG-474 AC3).** The promotion did not reach its own read-back step,
so it was run by hand from the shipped tarball's own `package.json` and `README.md`: the readme
npm serves for `@opum-ai/lore` is byte-equal to `0.13.0`'s packed `README.md`, read
2026-10-07T16:46:04Z after one attempt. Its subject is recorded honestly as the package-level
`readme` field, which is not per-version.

**`0.13.0` carries NO provenance attestation (LCLI-482, open).** It was staged by
`scripts/publish-release.sh` as a tarball-file publish, which carries none — so a reader must not
infer one from the trusted-publishing machinery in `release.yml`, which this path does not use.
`0.12.0` and `0.11.0` were the same, for the same reason.

`0.12.0` was **RELEASED**. It is a minor release, paired with `quest` `0.12.0` under the Opum
project constitution's Article 3 (one version number across lore and quest, and every release a
pair). It carries `lore query --across-refs` (LCLI-652, a read-only read across refs with a
coverage envelope agreed byte-for-byte with quest-cli); three changes marked breaking — the
pinned Bun moving to `1.4.2` with `engines.bun` narrowing to `>=1.4.2` (LCLI-648), `lore`
refusing to drive a `quest` that is not its exact pair version (LCLI-650), and `lore init`
detecting a tracker, offering, and instructing rather than installing (LCLI-656, ADR-0024); the
launcher staging as `X-rc.N` and reaching `latest` by a fresh publish of the qualified `X`, last
(LCLI-621, Article 3 clause 5 as amended by ODOC-302); and the win32-x64 acceptance amendment
below. The full entry list is `CHANGELOG.md`'s `[0.12.0]` section, which the GitHub Release is
cut from.

It was cut from tag `v0.12.0` (annotated tag object
`070085b0e448340cb6f5a2156bc0a3a39399001d`, peeling to
`739f2b48e7f6d52a27c3d1a298ea4545ef2e7bf9`, which `origin/main` named when read on
2026-09-30T15:38Z, and which `git merge-base --is-ancestor` confirms is a fast-forward of
`0.11.0`'s landing commit `57879cc8`). **The tag was re-cut once.** It first named
`2e726167f7ea278312426b78944268db41c84315` peeling to `57879cc8`; it was re-cut onto the
promoted commit so the release would ship the fix below rather than the commit whose
qualification failed, through an authorization dialog in this repository's own session.

**The win32-x64 acceptance was amended for this release (DEC-80, operator choice A).** Under the
pinned Bun `1.4.2` the Ladybug native add-on cannot load on win32-x64 — `LoadLibrary failed: A
dynamic link library (DLL) initialization routine failed` — identically through the
interpreter's `require` and through a direct `process.dlopen`, while byte-identical add-on bytes
on the same runner image load cleanly under `1.3.14` at `0.11.0`. Windows is
`reference-fallback-only` by construction (`package-qualification.ts:392`/`:397`, the validator's
equality at `:262`, published in `architecture.md:386` and `tech-stack.md:361`), so the failing
probe characterised a capability the product does not use there. The acceptance now takes exactly
one added shape: a win32-x64 verdict of `unavailable` whose stderr carries the documented
message as the child's own **first line**, recorded verbatim in the report as
`native.addonLoadFailureMessage`, with every other shape — a different message, a different
platform, a different marker set, a message beside a non-`unavailable` verdict — still refused.
The refusal also gained diagnostics in the same release (LCLI-657): it names the three import
markers and carries a bounded excerpt of the child's stderr, which is what made this failure
diagnosable at all.

**Staged, then promoted.**
- **Staged.** `scripts/publish-release.sh 0.12.0 36739887507` ran on the operator's own
  first-party authorisation, given in this repository's session as a question naming the npm
  destination — not on a relayed approval, which the harness refused. Its gates, in order:
  version parity (lore `0.12.0` equals quest `0.12.0` on quest-cli `main`); all six platform
  tarballs matching their CI-recorded digests; and opum-cli-e2e's `receipts/lore/0.12.0.json` on
  `main` QUALIFIED, binding that run at `739f2b4` with `launcherSubstitution MATCH`. Every
  package was published under `--tag release-candidate` only. The launcher was published last,
  after the script waited for the six platforms to become registry-visible (142s–446s, measured
  this run) plus a 20s propagation cushion measured externally on 2026-09-15. Auth:
  `keychain:npm-opum-ai-publish`.
- **Pair-qualified.** opum-cli-e2e's `receipts/pair/0.12.0.json` (main `852a392`) is QUALIFIED,
  **487 pass / 0 fail / 2 blocked**, both blocked rows being registry-dependent by construction.
- **Promoted.** quest moved first (Article 3 clause 5): `@opum-ai/quest`'s `latest` read
  `0.12.0` before lore's moved. Then `scripts/promote-latest.mjs --record
  scripts/release-0.12.0/latest-rollback.json --version 0.12.0 --release-run 36739887507
  --promote` exited `0` on opum-agent's go. It re-verified its gates — the tag, the artifact's
  eight tarballs, both receipts, and that npm already served 0.12.0 on all seven packages — then
  **wrote every prior `latest` (`0.11.0` on all seven) to the rollback record BEFORE moving
  anything**, then moved `latest`: the six platforms by dist-tag, then `@opum-ai/lore@0.12.0`
  published onto `latest` from the carried `opum-ai-lore-0.12.0.tgz`, last.

Read with `npm view` immediately afterwards, all seven packages report `latest` = `0.12.0` (the
wrapper's `release-candidate` remains `0.12.0-rc.1`; the platforms' remains `0.12.0`). A clean
`npm install @opum-ai/lore` resolves to `0.12.0`. The GitHub Release `v0.12.0` ("Lore CLI
0.12.0", 37,328 bytes of notes from the changelog) was cut automatically by the same script and
marked latest at 2026-09-30T18:11:17Z.

**README read-back: PASSED (OPAG-474 AC3).** `promote-latest.mjs` ran `readme-readback.sh`
automatically after the move: the readme npm serves for `@opum-ai/lore` is byte-equal to
`0.12.0`'s packed `README.md`, read 2026-09-30T18:11:18Z. Its subject is recorded honestly as
the package-level `readme` field, which is not per-version.

**The row that could only pass after the move has passed.** opum-cli-e2e's
`packaging/lore :: the installed lore launcher is byte-identical to the published root package`
blocked by construction while nothing was published at `0.12.0`; after the promotion they re-ran
it and it PASSES — the installed and published launchers both read `b779e360…` — and their bound
post-move run diffs
against the pass-2 run at **1 FIXED / 0 REGRESSED / 0 OTHER / 0 ADDED / 0 REMOVED** — the one
moved row being exactly that launcher row, so nothing else in the pair moved either way. They
also re-downloaded the published launcher with a fresh `npm pack`, which returned its
`50156745…` digest byte-equal to the receipt's recorded final launcher — **the fresh publish
shipped the qualified bytes, not a repack.** Those are their measurements, recorded here as
theirs (TASK-149).

**`0.12.0` carries NO provenance attestation (LCLI-482, open).** It was staged by
`scripts/publish-release.sh` as a tarball-file publish, which carries none — so a reader must not
infer one from the trusted-publishing machinery in `release.yml`, which this path does not use.
`0.11.0` was the same, for the same reason.

`0.11.0` was **RELEASED**. It is a minor release, paired with `quest` `0.11.0` under
the Opum project constitution's Article 3 (opum-ai/opum-agent#988): one version number
across lore and quest, and every release a pair. It carries the built-in Constitution and
Constants document types (LCLI-595/596), the managed-block render and Constitution auto-pin
(LCLI-597/609), `lore check` enforcing `lore validate`'s required sections and fields for
every type (LCLI-606, a behaviour change), the ruling-28 managed plugin scope (LCLI-604/608),
the bidi/format-character sanitiser (LCLI-607), and the TASK-90 race fix in `lore unlink`
(LCLI-614). It was cut from tag `v0.11.0` (annotated tag object
`1734cc960431f2df7d37a63bb6cb33865238ef65`, peeling to
`bb225f1c43d39e896d2ec7094fdc7427072d2e4d`, which `origin/main` named when read on
2026-09-27). `lore` never published `0.10.0`: that number went unused so the pair could share
`0.11.0` (operator's choice, relayed as an opum-agent ruling and confirmed first-party in this
repository's session).

**First release through the Article 3 gates (LCLI-613).** It was staged, then promoted:
- **Staged.** `scripts/publish-release.sh 0.11.0 36291717192` ran manually, 04:07-04:12Z,
  exit 0, on the user's direct approval. Its gates, in order:
  - version parity: lore `0.11.0` equals quest `0.11.0` on quest-cli `main`;
  - all six platform tarballs match their CI-recorded digests;
  - opum-cli-e2e's `receipts/lore/0.11.0.json` on `main` is QUALIFIED, and its run and all
    seven sha256 match.

  Every package was published under `--tag release-candidate` only. The packument `time`
  field records the platforms at 04:09:26Z-04:10:22Z and the root launcher at 04:11:59Z.
- **Pair-qualified.** opum-cli-e2e's `receipts/pair/0.11.0.json` (main `40cb46e`) is
  QUALIFIED, 483 pass / 0 fail / 1 blocked.
- **Promoted.** quest moved first. Then `scripts/promote-latest.mjs --version 0.11.0 --promote`
  ran at 05:00:13-05:00:41Z on opum-agent's go (OPAG-465):
  - it re-verified all four gates;
  - it wrote the rollback record before any move: every prior `latest` was `0.9.3`, kept
    locally at `scripts/release-0.11.0/latest-rollback-0.11.0.json`, gitignored;
  - it moved `latest` to `0.11.0`, platforms first and the launcher last.

  Read with `npm view --prefer-online` at 05:00:49Z, all seven packages show
  `latest` = `release-candidate` = `0.11.0`. A clean `npm install @opum-ai/lore` resolves
  to `0.11.0`.

**Qualified on the exact bytes that shipped.** Release run `36291717192`
(`workflow_dispatch`, `publish: false`, on `bb225f1c`) finished `success`, with all six
matching-host qualifications green. opum-cli-e2e's cross-product suite, run against that run's
built darwin-arm64 binary with quest `0.11.0`, was QUALIFIED 31/31. Its TASK-90
"same-value competing removal" row passed 5/5. The same row failed 5/5 against `c9b9377e`,
which predates LCLI-614, so the green is caused by that fix.

**`0.11.0` carries NO provenance attestation (LCLI-482, open).** `npm view
@opum-ai/<pkg>@0.11.0 dist --json` has no `attestations` key on any of the seven packages
(checked for the key's presence). It was a manual publish with the Keychain granular token
(`keychain:npm-opum-ai-publish`).

**Rollout cost.** Adding two built-in types moves the profile digest, so every committed
`.lore/schemas/` goes stale. `lore check` exits `6` with `schema-drift` until `lore schema
export` is run and committed. Measured by ref, 10 of 10 fleet repositories commit
`.lore/schemas/` (LCLI-599). `lore check` now also fails on `lore validate`'s error-tier
`frontmatter` and `required-section` findings; the fleet was re-measured by ref just before
merge at 0 of 385 documents newly failing (LCLI-606).

**Package README on npm is EMPTY: a known consequence of release-candidate staging.**
Read on 2026-09-27 after the `latest` move, the packument's package-level `readme` is 0 bytes
and `readmeFilename` is empty. `versions["0.11.0"].readmeFilename` is `README.md`, and the
tarball contains `package/README.md`. `@opum-ai/quest` reads the same after the same flow.
npm derives the package README from a publish that lands on `latest`, and a later dist-tag
move does not re-derive it. `scripts/readme-readback.sh` saw no `readme` within its window.
This is not yet fixed; tracked with LCLI-616/LCLI-618.

**GitHub Release and plugin content.** GitHub Release `v0.11.0` reports `published_at`
2026-09-27T05:04:03Z, non-draft and non-prerelease, with the CHANGELOG's `[0.11.0]` section as
its body. **`skills/` at `v0.11.0` is tree `ce580cd17d1da6a61ddb53f649398719b9262f96`,
unchanged from `v0.9.3`.** opum-marketplace pins `v0.9.3` and already records that baseline,
so moving its pin is a content no-op. It was sent the LCLI-469 handshake: tag, tag object,
peeled commit and tree.

**Record gap.** `0.9.3` (released 2026-09-25) was never written into this record, and it is
not reconstructed here from memory. The previous state below is `0.9.2`, the last release
this record actually captured.

`0.9.2` was **RELEASED**. It is a patch whose only shipped change is LCLI-573
(opum-ai/lore-cli#237): agent guidance starts with retrieval (`lore query` then
`lore read`), the plugin skill `skills/lore/SKILL.md` is generated, and the retired
Backlog preflight is dropped. Published 2026-09-24 from tag `v0.9.2` (annotated tag
object `ed4153bee35db7c0ee3b910a97d79d9f0ce7f12e`, tagger date 13:44:08Z, peeling to
`71f2c1e470aac36465871652ddf5347d5b0382c0`, which `origin/main` named when read on
2026-09-24). It was published **manually via
`scripts/publish-release.sh 0.9.2 35961511364`**, against Release run
`35961511364`'s own `npm-packages` artifact, on the user's direct approval
(LCLI-577). The registry's packument `time` field records the six platform packages
at 13:39:37Z–13:40:54Z and the root launcher at 13:43:11Z. Read by
`publish-release.sh --verify-only` and `npm view` on 2026-09-24, all seven packages
are present at `0.9.2`, with `dist-tags.latest` = `0.9.2` on each.

**This is the first release qualified BEFORE publication, on the exact bytes that
shipped** (OPAG-378 ruling; LCLI-578 will make it mechanical). The sequence was:
bump (#242), promote `main` to `71f2c1e4` (#244), dispatch `release.yml` with
`publish: false`, have opum-cli-e2e qualify that run's tarballs, then publish those
same tarballs. opum-cli-e2e's receipt reads QUALIFIED FOR PUBLICATION, paired with
`quest` 0.9.0: 463 rows, 461 PASS / 0 FAIL / 2 BLOCKED. Both BLOCKED rows need the
version on npm by construction. #237 moved zero rows against the
`v0.9.0-lore0.9.1-pair` baseline. After the publish, all seven tarballs were fetched
back from the registry with `npm pack` and hashed, and **all seven equal the receipt's
digests** (root `f45bac6c…`, darwin-arm64 `9ed2f118…`, darwin-x64 `cff7722d…`,
linux-arm64 `981903b1…`, linux-x64 `cd97641f…`, win32-arm64 `a3919688…`, win32-x64
`54a3ee19…`). Registry, CI artifact and e2e's own download are three reads of the
same bytes. That is corroboration of identity, not of provenance.

**The tag was qualified before the publish.** Release run `35961511364` (attempt 1,
`workflow_dispatch` on `main`, head `71f2c1e4…`) finished `success`. All six
matching-host package qualifications were green, and `publish (npm, OIDC trusted
publishing)` was `skipped`. The `main` push CI run on the same commit,
`35961504630`, shows every job green, including `main is fast-forward of dev`. Its
aggregate reads `cancelled` only because `lint · typecheck · test (macos-latest)`,
which is not a required context, was cancelled. That is evidence, not a gate,
because `main` has no required checks configured.

**6 independently verified, 1 locally sealed, and here e2e's receipt independently
matches the seal** (LCLI-489). Before any registry write, the script matched all six
platform tarballs against the `ladybug-package-qualification-<name>-35961511364`
reports. Every report carries `repository.commit = 71f2c1e4…`. The root launcher was
self-sealed (`f45bac6c…`).

**The unexplained root-launcher split repeats for a fourth release** (LCLI-568).
The published root tarball `f45bac6c…` equals `rootTarballSha256` in the
`linux-arm64`, `linux-x64`, `win32-arm64` and `win32-x64` reports. Both `darwin`
reports record `4ce297d2…`.

**`0.9.2` carries NO provenance attestation (LCLI-482, open).** `npm view
@opum-ai/<pkg>@0.9.2 dist --json` has no `attestations` key on any of the seven
packages (checked for the key's presence). A manual publish cannot mint an
attestation. The credential was the Keychain granular token
(`keychain:npm-opum-ai-publish`), with `~/.npmrc` left untouched, per the script's
own output. The per-package visibility-gate timings were not captured this time,
because the operator's terminal read kept only the tail of the script output.

**Rollout cost: bridges need regenerating, and repo-mode skills need `--force`.**
`0.9.2` adds no exit code, type, alias or field, so the profile digest does not move.
Bridges written by `0.9.0`/`0.9.1` report out of date under `lore agents --check`
(exit 6). `lore agents` rewrites the `CLAUDE.md`/`AGENTS.md` block, and a repo-mode
`.claude/skills/lore/SKILL.md` needs `lore agents --force`. Regenerating the
managed block is a routine write under the fleet operating model's carve-out
(opum-doc `b1a3dfb`).

**Shipped README, GitHub Release and plugin content.** npm's package-level `readme`
field was read on 2026-09-24 (15,806 bytes). It passes
`scripts/shipped-readme-version.mjs --check` against `package.json` at `0.9.2`.
GitHub Release `v0.9.2` reports `publishedAt` 2026-09-24T13:44:12Z, non-draft and
non-prerelease, with the CHANGELOG's `[0.9.2]` section as its body. **`skills/` at
`v0.9.2` is tree `ce580cd17d1da6a61ddb53f649398719b9262f96`, which differs from
`v0.9.1`'s `38683e10…`**, because LCLI-573 regenerated the plugin skill. So
opum-marketplace's federated baseline does change when it moves its pin. They were
sent the tag name, tag object, peeled commit and tree on publication (LCLI-469).
opum-cli-e2e and quest-cli were told on publication.

**The README quickstart still does not run unedited** (LCLI-571, open).

`0.9.1` was **RELEASED**. It is a patch whose only change is ODOC-262: `lore new story`
scaffolds into `docs/stories/` again, writing `type: Arc` (LCLI-570). Published
2026-09-24 from tag `v0.9.1` (annotated tag object
`a14f0c54deb91291e7bf5e55f5f26e2c4266f7a9`, tagger date 04:00:30Z, peeling to
`1ef146b4c7a5b9f113c5dac962bb0bf765c8cbfb`, which `origin/main` named when read
on 2026-09-24). It was published **manually via
`scripts/publish-release.sh 0.9.1 35953824422`**, against Release run
`35953824422`'s own `npm-packages` artifact, on the user's direct approval.
The registry's packument `time` field records the six platform packages at
04:11:13Z–04:16:05Z and the root launcher at 04:18:29Z. Read package by package
with `npm view` on 2026-09-24, all seven packages are present at `0.9.1`, with
`dist-tags.latest` = `0.9.1` on each. The script's clean-registry `npx` smoke
returned `0.9.1`.

**The first publish attempt stopped before any registry write, and that is why
there were two attempts.** Its download of the qualification reports failed, and
the script discards that command's stderr, so the cause is not recorded. The same
`gh run download` run by hand moments later exited 0 with 18 files, and the retry
published cleanly. It is recorded here so that "attempt 2" in any log is not read
as a partial publish.

**`0.9.1` claims NO pairing with any `quest` release.** Its tag message says so
in the same words as `0.9.0`'s. opum-cli-e2e was told on publication so it could
re-qualify `consumer-condorcet` (TASK-103). That re-qualification, not this
record, is what decides whether the ODOC-262 regression is closed for that
consumer.

**The tag was qualified before the publish.** Release run `35953824422`
(attempt 1, `workflow_dispatch` on ref `v0.9.1`, head `1ef146b4…`) finished
`success`. All six matching-host package qualifications were green, and
`publish (npm, OIDC trusted publishing)` was `skipped`, as a `publish: false`
dispatch produces. The `main` push CI run on the same commit, `35919409441`,
finished `success`: 14 jobs green, including `main is fast-forward of dev` and
`lint · typecheck · test (macos-latest)`, with `promotion is manual` skipped.
That is evidence, not a gate, because `main` has no required checks configured.

**6 independently verified, 1 locally sealed — do not round this up to seven**
(LCLI-489). Before any registry write, the script matched all six platform
tarballs against `package.platformTarballSha256` in each
`ladybug-package-qualification-<name>-35953824422` report. Every report carries
`repository.commit = 1ef146b4…`. The root launcher was self-sealed only
(`45f7c5f3…`). **After** the publish, on 2026-09-24, the six platform tarballs
the registry serves were downloaded by their `dist.tarball` URLs and hashed, and
all six equal those report digests.

**The unexplained root-launcher split repeats for a third release** (LCLI-568).
The registry's `@opum-ai/lore@0.9.1` tarball hashes to the `rootTarballSha256` in
the `linux-arm64`, `linux-x64`, `win32-arm64` and `win32-x64` reports
(`45f7c5f3…`, the same value the script self-sealed). Both `darwin` reports record
`b1361383…`. The root launcher stays locally sealed until the mechanism is
established.

**`0.9.1` carries NO provenance attestation (LCLI-482, open).**
`npm view @opum-ai/lore@0.9.1 dist --json` has no `attestations` key; its keys
are `fileCount`, `integrity`, `shasum`, `signatures`, `tarball` and
`unpackedSize`. That is a check for the key's presence. A manual publish cannot
mint an attestation. The credential was the Keychain granular token
(`keychain:npm-opum-ai-publish`), with `~/.npmrc` left untouched, per the
script's own output.

**npm propagation was per-package again, and the LCLI-502 gate held.** The
script's visibility gate saw `darwin-arm64` at 80s, `darwin-x64` at 81s,
`win32-x64` at 142s, `linux-arm64` at 203s, `win32-arm64` at 325s and `linux-x64`
at 385s. It waited its 20s cushion before publishing the root launcher, and the
root then became visible to the script after 138s.

**No rollout cost.** `0.9.1` adds no exit code, type, alias or field, so the
profile digest does not move and schemas committed under `0.9.0` stay current.
Documents `0.9.0` wrote under `docs/arcs/` are not migrated and keep working.

**Shipped README, GitHub Release and plugin content.** npm's package-level
`readme` field was read on 2026-09-24 (15,806 bytes). It passes
`scripts/shipped-readme-version.mjs --check` against `package.json` at `0.9.1`
(exit 0). GitHub Release `v0.9.1` reports `publishedAt` 2026-09-24T04:21:05Z,
non-draft and non-prerelease, with the CHANGELOG's `[0.9.1]` section as its body.
`skills/` at `v0.9.1` is tree `38683e1075994603b7f000517b9e8fc700b7ac21`, the
same tree as `v0.9.0`, so opum-marketplace's federated baseline does not change
when it moves its pin to this tag. They were sent the values at tag time and
again on publication.

**The README quickstart does not run unedited on `0.9.1`**, and it did not on
`0.9.0` either. `lore new spec --story` has never existed, and `lore init`
defaults to a Quest tracker while the quickstart links Backlog tasks. Both are
tracked as LCLI-571. What `0.9.1` restores is narrower: every quickstart command
that addresses `stories/bulk-archive-completed-orders` resolves.

`0.9.0` was **RELEASED**. Published 2026-09-22 from tag `v0.9.0` (annotated tag
object `48840cb3bc4dd9c6ea16651f8851d56b6a6a6030`, tagger date 22:48:39Z,
peeling to `fd712748176b59175eaf40ec10eceb5ba6ac3bdd`, the commit `origin/main`
named when read on 2026-09-22), **manually via
`scripts/publish-release.sh 0.9.0 35794336818`** against Release run
`35794336818`'s own `npm-packages` artifact. The registry's packument `time`
field records the six platform packages at 22:57:55Z–22:59:41Z and the root
launcher at 23:01:53Z. Read package by package with `npm view` on 2026-09-22,
all seven packages are present at `0.9.0` with `dist-tags.latest` = `0.9.0` on
each. The script's clean-registry `npx` smoke returned `0.9.0`. A separate clean
install into an empty directory, with its own npm cache, on 2026-09-22
(darwin-arm64) also returned `0.9.0`. That installed binary's `lore --json help`
reports `exitCodes.indeterminate: 7`, and `lore check` on a fresh bundle holding
one unstamped orphan schema exits `7` with rule `schema-unattributable`. That is
the LCLI-565 behaviour this release exists to ship, measured on the published
bytes rather than on source.

**`0.9.0` claims NO pairing with any `quest` release.** Its tag message says so
in those words: "Claims no pairing with any quest release; that is
opum-cli-e2e's to qualify." Do not infer a pair from `0.8.0`'s (below), from
version numbers, or from timing. Whether a lore version and a quest version form
a qualified pair is measured by opum-cli-e2e, not asserted by this record.

**The tag was qualified before the publish.** Release run `35794336818`
(attempt 1, `workflow_dispatch` on ref `v0.9.0`, head `fd712748…`) finished
`success`, with all six matching-host package qualifications green —
`linux-x64`, `linux-arm64`, `darwin-x64`, `darwin-arm64`, `win32-x64`,
`win32-arm64` — and `publish (npm, OIDC trusted publishing)` `skipped`, which
is what the operator's `publish: false` dispatch produces. Read from
`.../actions/runs/35794336818/attempts/1/jobs`, which a later re-run cannot
change (see the LCLI-531 addendum under `0.7.0` below for why the bare run id
is not enough). The `main` push CI run on the same commit, `35793992928`,
finished `success`: 14 jobs green and `promotion is manual` skipped. That is
evidence, not a gate, because `main` has no required checks configured. It is
also not evidence about the platform packages; only the Release run is.

**6 independently verified, 1 locally sealed — do not round this up to seven**
(LCLI-489). Before any registry write, the script matched all six platform
tarballs against `package.platformTarballSha256` in each
`ladybug-package-qualification-<name>-35794336818` report, every report carrying
`repository.commit = fd712748…`, the commit the tag peels to. The root launcher
was self-sealed only (`532839c1…`). **After** the publish, on 2026-09-22, the six
platform tarballs the registry serves were downloaded by their `dist.tarball`
URLs and hashed. All six equal those same report digests, so the registry serves
the bytes that were qualified, not merely the bytes that were downloaded.

**One observation about the root launcher is recorded here and is not yet
explained.** Each qualification report also carries a
`package.rootTarballSha256`. The registry's `@opum-ai/lore@0.9.0` tarball hashes
to the value in the `linux-arm64`, `linux-x64`, `win32-arm64` and `win32-x64`
reports (`532839c1…`, the same digest the script self-sealed). Both `darwin`
reports record a different one (`d0eaa3d3…`). `0.8.0` shows the identical 4/2
split (below). What that field measures on each host has not been established,
so this record does **not** reclassify the root launcher as independently
verified. It stays locally sealed until someone reads the producing code.

**`0.9.0` carries NO provenance attestation (LCLI-482, open).**
`npm view @opum-ai/lore@0.9.0 dist --json` has no `attestations` key at all.
That is a check for the key's presence, not for a null value. `0.6.0`'s `dist`
carries one, a SLSA provenance link, and `0.6.1`, `0.6.2`, `0.7.0` and `0.8.0`
have none (all read 2026-09-22). This is not tampering: OIDC trusted publishing
still cannot authenticate for this repository, and a manual publish cannot mint
an attestation. The credential was the Keychain granular token
(`keychain:npm-opum-ai-publish`), with `~/.npmrc` left untouched, per the
script's own output.

**npm propagation was per-package and bimodal again, and the LCLI-502 gate
held.** After the last platform publish, the script's visibility gate saw
`darwin-arm64` and `darwin-x64` at 81s, `linux-x64` at 143s, `linux-arm64` and
`win32-arm64` at 204s, and `win32-x64` at 205s. It then waited its 20s cushion,
and only then published the root launcher. So the launcher could not resolve
before any binary it execs. The root itself then read ABSENT for 138s after its
own successful publish. The rule in `0.7.0`'s entry below still applies: never
re-publish or unpublish on a transient 404.

**Rollout cost, from the CHANGELOG's `[0.9.0]` entry:** the first stamping
release makes every committed schema stale (exit 6). Move a repository's lore
pin to `0.9.0` and run `lore schema export` in the **same** pull request.

**Shipped README, GitHub Release and plugin content.** npm's package-level
`readme` field was read at 2026-09-22T23:09Z (15,810 bytes). It passes
`scripts/shipped-readme-version.mjs --check` against `v0.9.0:package.json`
(exit 0). GitHub Release `v0.9.0` was published 2026-09-22T23:03:38Z,
non-draft and non-prerelease. `v0.8.0` has none. `skills/` at `v0.9.0` is tree
`38683e1075994603b7f000517b9e8fc700b7ac21`, which differs from the
`2998f74d077845f8ad73f83aa296e37e034378a4` that `v0.7.0` and `v0.8.0` both
shipped. So opum-marketplace's federated baseline changes when it moves its pin
to this tag, unlike its move to `v0.8.0`.

`0.8.0` was **RELEASED**, and **this entry was written after the fact, on
2026-09-22, from what could still be read then**. No release-truth update was
made at `0.8.0`'s own publish, so there is no contemporaneous record in this
file. Every clause below names its source, and where no source survives the
entry says so rather than filling the gap.

- **Tag.** `v0.8.0` is annotated tag object
  `cfd84892a21d4ccebdeb347dc533bc208a82e818`, tagger date
  2026-09-19T00:26:31Z, peeling to `4d4a1bfba1a1e46d362f0ab2370e250e47c8253c`
  (`git cat-file -p v0.8.0`).
- **Registry.** Read on 2026-09-22, all seven packages are present at `0.8.0`
  (`latest` has since moved to `0.9.0`). The packument `time` field records five
  platform packages at 00:35:39Z–00:36:38Z on 2026-09-19, `linux-x64` at
  00:59:57Z and the root launcher at 01:02:44Z. The late `linux-x64` matches
  LCLI-543's record that its publish needed a retry after an E409, which read
  like a 2FA hold and was npm's validation holding area. LCLI-543 records
  `latest` moving to `0.8.0` on all seven at release time. Its closing summary
  says that was confirmed by `npm view` reads, not by the publisher's exit code.
- **Qualification.** Release run `35409381009` (attempt 1, `workflow_dispatch`,
  created 2026-09-19T00:26:50Z) finished `success`, with all six matching-host
  package qualifications green and `publish (npm, OIDC trusted publishing)`
  `skipped` (read from `.../attempts/1/jobs`). **Unlike `0.9.0`'s run, it was
  dispatched on ref `main`, not on the tag.** Its head SHA is `4d4a1bfb…`, the
  commit the tag peels to, so the qualified source is the tagged source. But
  the run is not bound to the tag ref.
- **Publish path and digests.** Published manually with
  `scripts/publish-release.sh` (LCLI-543; the CHANGELOG's `[0.8.0]` entry). The
  script's output is **not** on record, so neither its pre-publish digest check
  nor the exact invocation can be quoted. Measured instead, on 2026-09-22: the
  six platform tarballs the registry serves for `0.8.0` hash to
  `package.platformTarballSha256` in the six
  `ladybug-package-qualification-<name>-35409381009` reports, 6/6, every report
  carrying `repository.commit = 4d4a1bfb…`. That proves the published bytes are
  the qualified bytes. It does not reconstruct what the operator checked before
  publishing. The root launcher tarball (`596237e3…`) equals
  `rootTarballSha256` in the four `linux`/`win32` reports and not in the two
  `darwin` reports (`56c45af9…`), the same unexplained split `0.9.0` shows.
- **Clean install.** An install into an empty directory, with its own npm
  cache, on 2026-09-22 (darwin-arm64) returned `0.8.0` from `lore --version`.
  That is a present-day read of an immutable version, not the release-time
  smoke, which is not on record.
- **Provenance.** NO attestation. `0.8.0`'s `dist` has no `attestations` key
  (read 2026-09-22), and the tag message says so too. The cause is the same
  LCLI-482 one.
- **Pairing.** The tag message: "Released as a pair with quest 0.9.0 —
  deliberately not the same number." This was the first release after
  exact-version lockstep was retired. LCLI-543 records opum-cli-e2e's pair
  qualification (460 rows, 459 PASS, 0 FAIL, 1 BLOCKED;
  `baselines/v0.9.0-lore0.8.0-pair`). That number is relayed through LCLI-543
  and was not re-resolved against opum-cli-e2e for this entry.
- **Known incompatibility, found after release.** An older `lore` rejects the
  retained snapshots `0.8.0` writes, across the whole scope (LCLI-561). See
  [Upgrade note: retained snapshots written by lore 0.8.0](upgrade-note-0-8-0-retained-snapshots.md).
- **Where the record is thin.** There is no publish log and no per-package
  propagation timings, so the late `linux-x64` is explained only by LCLI-543's
  prose. The run was dispatched on `main` rather than the tag. There is no
  GitHub Release for `v0.8.0` (`gh release view v0.8.0`: not found). And no
  release-truth update was made at the time. A reader needing more than the
  above should read LCLI-543's notes, which were written during the publish.
  They should not expect this file to hold it.

**Addendum 2026-09-17 (LCLI-531): read every bare `34968280818` citation below
as attempt 1, not as a live link.** Release run `34968280818` was dispatched a
second time on 2026-09-16T23:42Z (`jeremy-newhouse`, confirmed via
`triggering_actor`), attempt 2, which was cancelled — `win32-x64` and
`win32-arm64` mid-matrix. `gh run view`/`gh api .../actions/runs/34968280818`
and `gh run download` all resolve a run id to its LATEST attempt, so the same
bare command that returned `success` on 2026-09-15 now returns `cancelled`,
and the six `ladybug-package-qualification-*` artifacts this record's digest
check cites were silently replaced by attempt 2's uploads — GitHub exposes no
`/attempts/1/artifacts` endpoint, so the originals are gone from the API.
opum-cli-e2e's independent comparison (relayed via opum-agent, OPAG-165) found
five of six reports byte-identical across both attempts; the sixth,
`win32-x64`, differs (`stderrSha256`) and its attempt-2 producer is the
cancelled job — so `gh run download 34968280818` today serves, for that one
platform, output from a job that never completed, under the same filename as
the original. **Nothing below is false**: every claim was verified against
attempt 1's real data on 2026-09-15, before the re-run existed. It is only the
bare run-id citation that stopped resolving to what it meant when written.
**Staleness is detectable; recovery is not — the two halves of a run id do not
degrade the same way.** Run METADATA is attempt-scoped and answers correctly
forever: `.../actions/runs/34968280818/attempts/1` will keep saying `success`
with its real job list no matter how many later attempts run. Run ARTIFACTS
are not attempt-scoped at all — `.../attempts/1/artifacts` is a hard 404 — so
`attempts/1` tells a reader that attempt 1 succeeded, but cannot hand back the
bytes it produced. The only thing that can is a copy taken at citation time
(this is why opum-cli-e2e could catch the `win32-x64` divergence at all: five
of its six re-fetched reports matched an earlier retained copy byte-for-byte,
and the sixth didn't). So: cite `.../attempts/1` to make a claim VERIFIABLE,
but don't read it as a recovery route — this record's own six-tarball digest
match is not independently reproducible from GitHub anymore, only trustable
because it was performed and recorded before the re-run. Same rule this repo
already set in [Release publishing](../runbooks/release-publishing.md) for
`0.6.0`'s run `34393976910` (there, a 404 from a history rewrite; here, a
wrong-but-live answer from a re-run — different mechanism, same conclusion:
trust the digests in this record, not the CI link).

`0.7.0` was **RELEASED**. Published 2026-09-15 from tag `v0.7.0` (annotated tag
object `9208d9c51dfcb2e0e75b086ac9a3b5fc9ca7618c`, peeling to
`5c437eb5137c19f4fd87c445ba88068671b993cc`), **manually via
`scripts/publish-release.sh 0.7.0 34968280818`** against Release run
`34968280818`'s own `npm-packages` artifact, every tarball sha256-verified
before any registry write. All seven packages are present at `0.7.0` with
`latest` moved on each, checked package by package against the registry. A
clean-registry install — a fresh temp dir, nothing from local caches — returned
`0.7.0` from the launcher's own `--version`.

`0.7.0` was a **pair release with `quest` 0.7.0**; under the exact-version
lockstep convention then in force (retired at `0.8.0`, above) the two version
numbers moved together and matched before either repository tagged. Cross-read the pair by
**version**, never by tip SHA — both repositories routinely carry a `dev` ahead
of `main` by tracker-only commits, so a SHA comparison shows mismatches that are
not real.

**The tag was qualified before the publish, and the publish was conditional on
it.** Release run `34968280818` was dispatched on the tag with `publish: false`
and finished `success`, with all six matching-host package qualifications green —
`linux-x64`, `linux-arm64`, `darwin-x64`, `darwin-arm64`, `win32-x64`,
`win32-arm64`. This matters because `release.yml` is `workflow_dispatch`-only:
the six-host native execution matrix runs **on** the tag, not before it, so
`main` being green is not evidence about the platform packages and must never be
reported as if it were.

**The digest check was independent for this release, not merely self-consistent.**
The six PLATFORM tarballs were recomputed and matched against
`package.platformTarballSha256` in each
`ladybug-package-qualification-<name>-34968280818` report — the value
`.github/workflows/release.yml`'s `package` job asserts — 6/6, every report
carrying `repository.commit = 5c437eb5…`, the same commit the tag peels to. The
ROOT LAUNCHER has no CI-recorded digest, because it is `npm pack`'d inside that
same job, so for that one tarball `SHA256SUMS.txt` remains a local seal
generated by the operator from the same bytes it then verifies. **6 independently
verified and 1 locally sealed — do not round this up to "all seven
independently verified"** (LCLI-489).

**`0.7.0` carries NO provenance attestation, and neither did `0.6.2` or `0.6.1`.**
Verified directly rather than inferred: `npm view @opum-ai/lore@0.7.0
dist.attestations` returns empty, where `0.6.0`'s returns a SLSA provenance
link. This is not an oversight and not tampering — provenance is produced by the
CI OIDC path, that path is broken (below), and **a manual publish cannot mint an
attestation**. `release.yml`'s `publish (npm, OIDC trusted publishing)` job shows
`skipped` on run `34968280818` for exactly this reason. State this plainly
rather than letting a reader infer provenance from `0.6.0`'s presence.

**npm propagation lagged the writes badly, and the intermediate state looked
exactly like a partial failure.** Four of the seven packages read as ABSENT from
the registry immediately after their own publishes had already succeeded.
Visibility landed at 0s, 0s, 1s, 79s, 79s, 140s and 200s across the set — so the
lag is **per-package and bimodal**, not a single delay a fixed sleep would cover.
**Publish order is not propagation order.** Poll each package by name, and never
re-publish or unpublish on a transient 404: an unpublish cannot be taken back
inside 72 hours, which makes misreading this state the one genuinely destructive
move available at this step. Use `scripts/publish-release.sh <version> <run-id>
--verify-only`, which reads the registry and nothing else.

**The 0.7.0 visibility numbers above ALSO mean the root launcher resolved 121
SECONDS BEFORE the last platform package, and the script's own "publish order
protects installers" claim was false (LCLI-502).** Publish order was
platform-packages-then-root, exactly as documented, and visibility order was
NOT: the root launcher (`lore`) became resolvable at 79s while
`lore-linux-arm64` did not resolve until 200s. Because the platform packages
are `optionalDependencies` with no hard-dependency fallback, an install inside
that 121-second window **succeeded with the binary silently missing** rather
than failing loudly — the worse of the two failure shapes. `0.6.2` measured the
same shape (three packages absent, ~120s) and was wrongly filed as "propagation
noise, release sound" at the time; the property that actually matters — the
launcher never resolving before the binary it execs — had already failed
there too. Ordering the writes cannot produce that guarantee, because
propagation is a per-package registry-read property, not a publish-time one;
only gating on reads can. `scripts/publish-release.sh` now does exactly that:
it polls all six platform packages' registry visibility, waits a further fixed
cushion (20s, for 0-20s of additional consumer-side lag measured externally by
opum-cli-e2e), and only then publishes the root launcher — see the "REGISTRY
GATE BEFORE THE ROOT LAUNCHER" section of the script itself for the exact
mechanism and its citations.

**A sibling session reading these same per-package registry timestamps once
inferred publish ORDER from them; that inference is wrong, and the mistake is
easy to repeat.** npm's packument `time[<version>]` field records when the
registry finished PROCESSING a version, not when the publisher's `PUT` was
issued — for `0.7.0` the two orders happened to agree on six of seven
positions (the exception being two packages resolved in the same polling
interval), which made the timestamps LOOK like publish order while actually
recording propagation/visibility order instead. Do not re-derive publish
sequencing from `time[<version>]`; read it only as when each version became
visible to a registry read, which is a different fact.

**"npm publish reported success" does not rule out a non-public STAGED
outcome, and this script's own credential paths were checked (not merely
assumed) rather than able to reproduce it live.** npm 12 can park a version in
a non-public state pending a maintainer's 2FA approval (`npm stage publish`);
a staged version occupies the same semver slot as a published one but is
invisible to a registry read under ANY token, including the one that staged
it. Reading npm@12's own shipped source (`lib/commands/publish.js`,
`lib/commands/stage/*.js`, `node_modules/libnpmpublish/lib/publish.js`) and
its own docs (`npm-stage`) on 2026-09-16: staging is reachable only via the
distinct `npm stage publish` verb, or a trust-relationship/OIDC credential —
this script uses neither (a Keychain/`NPM_TOKEN` granular-access-token with
2FA bypass, or a `~/.npmrc` session-token fallback), so the specific silent-
success-while-staged shape could not be reproduced against this script's own
publish path. The gate added for LCLI-502 is defense-in-depth for that
possibility regardless: it scans each `npm publish` call's own captured
output for the OTP/staging signal strings npm's source actually uses, and its
registry-visibility timeout message tells an operator to check `npm stage
list <package>` (which can itself report nothing under a restricted-token
type — also verified against npm's docs, not assumed) and npmjs.com directly,
rather than presenting a stall as ordinary propagation lag.

**The npm token used for this publish was exposed in a transcript on 2026-09-14
and had NOT been rotated at publish time.** (It has been since: LCLI-500 is
Done.) The owner was asked directly before
the publish, with rotate-first offered as the recommended option, and chose to
publish on the existing credential and rotate after. That is a recorded decision
rather than an oversight, and the rotation is tracked as **LCLI-500** — which
also notes that the same credential path publishes `@opum-ai/quest`, so a
rotation proving only lore's old token is dead may leave quest's path untested.

`0.6.2` was **RELEASED**. Published 2026-09-14 from tag `v0.6.2` at
`ea3813ae39fd9c9bba1e5e24e32a4c73e1611480`, **manually via
`scripts/publish-release.sh 0.6.2 34801853367`** against Release run
`34801853367`'s own `npm-packages` artifact (attempt 3), every tarball
sha256-verified before any registry write. All seven packages reached `0.6.2`
with `latest` moved on each, and a clean-room install pinned all six platform
packages at `0.6.2`. Its six platform tarballs were likewise verified against
`package.platformTarballSha256` in the `-34801853367-3` reports, 6/6, every
report carrying `repository.commit = ea3813ae…`; the root launcher was a local
seal, as it is for every manual publish. It carries no provenance attestation,
for the same reason `0.7.0` does not.

`0.6.1` was **RELEASED**. Published 2026-09-13 from tag `v0.6.1` at
`20a1d24beb11f50df9f3b4ad8cb0a6ecefb92878`, **manually via
`scripts/publish-release.sh 0.6.1 34783940117`** against Release run
`34783940117`'s own `npm-packages` artifact, every tarball sha256-verified
against `SHA256SUMS.txt` before any registry write. All seven packages reached
`0.6.1` with `latest` moved on each, and the script's clean-room `npx` install
returned `0.6.1`. It carries no provenance attestation, for the same reason
`0.6.2` does not. **`0.6.1` was a unilateral patch and an undeclared one**:
quest stayed at 0.6.0, and the `[0.6.1]` CHANGELOG entry carries no pairing
sentence — neither "Quest ships alongside" nor a declared break. Under the
exact-version binding adopted in LCLI-511 that is the defect, and the
0.6.0/0.6.1 version gap merely its symptom; quest's later 0.7.1 patch is the
declared form of the same move. The CHANGELOG entry is history and is left as
written; this annotation is the record.

`0.6.0` was **RELEASED**. Published 2026-09-09 from tag `v0.6.0` at
`59ba30e497f8e98aa6c6be022d9363fd718fb4ee`, by Release run `34393976910` via
npm **OIDC trusted publishing** — no credential was involved at any point,
dispatched directly with `publish: true` (its own job list — `assert release
package versions + metadata are consistent`, every Ladybug qualification, all
six matching-host package qualifications, `package + install-sanity (dry-run,
never publishes)`, and `publish (npm, OIDC trusted publishing)` — ran and
passed in the one dispatch). Promoted `dev` to `main` with a local
fast-forward push (`git push origin dev:main`, not the merge button):
`5734195..59ba30e`. Unlike `0.5.0`'s promotion (which opened a PR into `main`
to collect pre-push CI evidence), this promotion did not open one — `main`
carries zero branch rules (`gh api repos/opum-ai/lore-cli/rules/branches/main`
returns `[]`, confirmed fresh) and the content was already gated at PR time
into `dev` (#646), so the evidence used was the manual ancestor check
(`git merge-base --is-ancestor origin/main origin/dev`, confirmed before
pushing) plus `main...dev` reading ahead 2 / behind 0. `ci.yml`'s `push`
trigger (`branches: [main]`) still fired its own run automatically after the
push (`34393475497`) — 12 real jobs passed including `main is fast-forward of
dev`, `promotion is manual` skipped (only fires on `pull_request`, not
`push`) — but this ran after the promotion, not as its gate. **Report this as
"no checks configured on main," not "checks passed"**: the safety property is
that `main` only ever receives a fast-forward of a `dev` that was itself
gated, not any rule attached to `main` itself.

Tag `v0.6.0` was created directly from a freshly-fetched `origin/main`
(`git tag -a v0.6.0 ... origin/main`, confirmed `59ba30e` immediately before
tagging), not a local `main` ref — the exact category of mistake `0.5.0`'s
entry below records and this repository has not repeated since.

Registry evidence, all seven package names at `0.6.0` with `latest` moved,
verified directly against `registry.npmjs.org` (not the local npm CLI cache):
`@opum-ai/lore` and all six
`@opum-ai/lore-{darwin,linux,win32}-{arm64,x64}` packages, no propagation lag
observed on any package at the time checked (unlike the multi-release
`linux-arm64` pattern `0.4.0`–`0.5.0` recorded — this check happened after
the workflow run had already completed, so an early transient lag before
that point cannot be ruled out from this evidence alone). `@opum-ai/lore@0.6.0`
carries an SLSA provenance attestation
(`npm view @opum-ai/lore@0.6.0 dist.attestations`), confirming OIDC trusted
publishing produced it rather than a fallback token. Clean-install smoke from
a fresh temporary directory against the real registry (`npm install
@opum-ai/lore@0.6.0` followed by `lore --version`) returns `0.6.0`.

**`.claude-plugin/plugin.json`'s `version` matches at the tag: `0.6.0`**,
verified with `git show v0.6.0:.claude-plugin/plugin.json`.

Why the release exists: three shipped changes, no BREAKING changes — a
genuine minor bump. `lore init --migrate-backlog` no longer fails with an
unrecoverable `Alias collision` (exit 5) on a Backlog.md project with a
dotted subtask alongside an unrelated task whose id Quest's positional
renumbering happens to land on; Quest's own escape hatch
(`--preserve-source-ids --source-family <PREFIX>`) is now threaded through
`lore init`'s flag path (LCLI-465, reproduced end-to-end against real
`backlog`/`quest` binaries before fixing, not assumed from quest-cli's
superficially similar but mechanistically different report). The
interactive wizard's sequential yes/no agent-bridge questions are replaced
by one multi-select, nothing pre-checked, coordinated with quest-cli so both
CLIs answer the same UX question the same way; the non-interactive flag path
is unchanged (LCLI-462). A new `--antigravity` bridge writes `GEMINI.md` for
Google Antigravity/Gemini CLI, and the `AGENTS.md` option's label now names
pi and OpenCode as readers of that same file (LCLI-464). See CHANGELOG.md's
`[0.6.0]` entry for the full list. Quest published `0.6.0` independently and
in parallel, continuing the lockstep pairing `0.5.0` started.

**Publish authorization note.** LCLI-278 (no required-reviewer protection on
the `release` GitHub Environment) remains `To Do`, unchanged since `0.5.0`.
This release proceeded on the repository owner's direct, explicit
authorization — asked fresh in this session via `AskUserQuestion` once
`dev`→`main` promotion and tagging were already done and independently
verified, not on any peer's relay of approval: "Authorize dispatching the npm
publish now?" — the owner chose "Yes, dispatch now."

**Qualification evidence went through an honest interim stage before being
bound — recorded precisely rather than glossed, the same
LCLI-333/`baselines/v0.5.0-pair` lesson applied going forward instead of
re-learned.** opum-cli-e2e ran three distinct interim passes before any of
them were promoted to a committed baseline:
1. A 16-suite release-candidate matrix at lore `771edfa` (the
   *0.5.0-labeled* dev tip — `package.json` had not yet bumped there) paired
   with quest `ce551cf`: 426 rows, 414 PASS / 8 FAIL / 4 BLOCKED, the expected
   pre-publish shape.
2. A 2-suite re-check (`00-identity`, `51-lore-packaging`) at lore's actual
   *0.6.0-labeled* tip `59ba30e`, diffed row-by-row against the run above
   rather than compared by summary count: same counts, every difference
   explained by the version string moving or the registry not yet carrying
   `0.6.0` — confirmed from PR #646's own diff that no source file and no
   third-party dependency moved between the two tips, only release metadata.
3. A post-publish smoke pass against the genuinely registry-installed pair:
   `00-identity` now 18/18 PASS, exit 0 — the install-shape and
   launcher-shim-resolution checks pre-publish testing is structurally blind
   to, both clean against the real install.

**Superseded by the bound baseline, cut but not yet merged as of this
writing** (recorded here rather than left implicit, matching how `0.5.0`'s
own entry handles the same shape): opum-cli-e2e's `baselines/v0.6.0-pair`
(TASK-46, opum-cli-e2e PR #75, **OPEN**) binds quest's candidate bundle plus
its native-execution receipt (run `34393839378`, `source.commit ce551cf`)
against lore's six per-platform qualification reports from this release's own
CI run (`34393976910`). Result: **422 rows, 421 PASS / 0 FAIL / 1 BLOCKED**
(the routine out-of-band scale job every non-`v0.2.9`-descended baseline
carries) — confirmed directly against PR #75's own diff
(`baselines/v0.6.0-pair/matrix.md`'s literal `Rows: 422 — PASS 421 / FAIL 0 /
BLOCKED 1` line and its per-row evidence, including real sha256 artifact
digests and invocation receipts), not re-derived from opum-cli-e2e's summary
alone. Once PR #75 merges, this is the citation `LCLI-333`'s AC#2 requires for
`0.6.0` — the three interim passes above are process history, not
qualification evidence in their own right, whether or not the PR has landed
yet.

Pre-publish gate: `lore check` on this repository's own bundle, built from
the release commit, was clean — 77 files, 0 errors, 0 warnings. Full test
suite 2901 pass, 1 skip (pre-existing), 0 fail; typecheck exit 0; lint exit 0
(one pre-existing warning in `src/commands/agents.ts`, unrelated to this
release and present before it). Verified against `59ba30e` itself, not
inferred from the pre-squash branch commit: `git diff 9154002 59ba30e --stat`
is empty, and `9154002` was the sole commit squashed into `59ba30e`, so the
tree the tests ran against is byte-identical to what shipped.

`0.5.0` is **RELEASED**. Published 2026-09-08 from tag `v0.5.0` at
`66aef640089cee2b45f4624536194723c7396487`, by Release run `34238810885` via
npm **OIDC trusted publishing** — no credential was involved at any point,
dispatched directly with `publish: true` (no separate `publish: false`
dry-run; its own job list — `assert release package versions + metadata are
consistent`, every Ladybug qualification, all six matching-host package
qualifications, and `publish (npm, OIDC trusted publishing)` — ran and passed
in the one dispatch). Promoted `dev` to `main` with a local fast-forward push
(`git push origin dev:main`, not the merge button), confirmed by
`git merge-base --is-ancestor origin/main origin/dev` before tagging; a
promotion PR (#622, `dev` into `main`) ran the full `main`-triggered CI matrix
against `66aef64` — 10 real checks passed, `promotion is manual` failed on
purpose (by design, per its own job name), `main is fast-forward of dev`
skipped on the PR (push-only trigger) and separately passed on the actual push
to `main` (run `34237375574`, 11 jobs succeeded including the macOS leg).

**Tag mistake, caught before any real publish happened.** The first tagging
attempt ran `git tag -a v0.5.0 ... main` against a **stale local `main` branch
ref** — this repository had never checked out `main` locally before this
release, so the local ref still pointed at the `0.4.3` commit, 35 commits
behind `origin/main`, rather than the `origin/main` this session had just
fast-forwarded to `66aef64`. The tag was pushed in that state and dispatched
(Release run `34237851380`): its job log shows `publishing version 0.4.3`, and
every one of the seven packages logged `already published — skipping
(resuming a partially-failed publish)` — the workflow's own resumable-publish
guard, designed to make a re-dispatch after a partial failure safe, correctly
recognized `0.4.3` as already live and skipped every package rather than
publishing anything. **The registry was never touched by this**, confirmed
directly: `registry.npmjs.org` still reported `0.4.6` on every package
immediately after that run reported "success," and `git show
v0.5.0:package.json` showed `"version": "0.4.3"` at the tag — the smoking
gun. Fixed by deleting the tag locally and on `origin`, resetting the local
`main` ref to `origin/main` (`git branch -f main origin/main`), retagging at
the correct commit, re-pushing, and re-dispatching (`34238810885`, the run
this entry's release facts describe) — its log shows `publishing version
0.5.0` and a genuine `npm notice Publishing...`/`+ @opum-ai/<pkg>@0.5.0` line
for all seven packages. Recorded here rather than smoothed over: the mechanism
that made this catchable is the same resumable-publish design LORE-278's own
history already relies on, and the moment of doubt was verifying the tag's
own tree content directly rather than trusting the workflow's "success."

Registry evidence, all seven package names at `0.5.0` with `latest` moved,
verified directly against `registry.npmjs.org` (not the local npm CLI cache):
`@opum-ai/lore`, and
`@opum-ai/lore-{darwin-arm64,darwin-x64,linux-x64,win32-arm64,win32-x64}`
resolved within seconds of publish; `@opum-ai/lore-linux-arm64` again ran the
familiar benign propagation lag recorded for every release `0.4.0` through
`0.4.6` — this time markedly longer than any prior instance (~25 minutes,
resolved 2026-09-08T14:49:18Z, versus a previous worst case of ~35 seconds),
long enough that opum-cli-e2e independently flagged it as a possible install-
breaking defect before it resolved. It was not: the registry API's `versions`
map genuinely lacked the `0.5.0` key on every poll (not a stale CDN cache —
checked via response headers directly, `cf-cache-status`/`age` showed a fresh
origin fetch that still lacked the version), then it appeared, matching every
prior instance's shape exactly. Clean-install smoke from a fresh temporary
directory against the real registry (`npm install @opum-ai/lore@0.5.0`
followed by `lore --version`) returns `0.5.0`.

The pattern is now three-releases-long and strictly worsening (0.4.5's
~15s, 0.4.6's ~35s, 0.5.0's ~25min) rather than random jitter — LCLI-457's
closing note files a deferred chore to give the release workflow's own
registry-verification step a longer window with backoff, distinguishing
"not yet visible" from "wrong content," rather than continuing to treat each
instance as a one-off worth re-diagnosing from scratch.

**`.claude-plugin/plugin.json`'s `version` matches at the tag: `0.5.0`**,
verified with `git show v0.5.0:.claude-plugin/plugin.json`.

Why the release exists: wave 3 of the OPAG-64/OPAG-65 fleet backlog campaign's
stacked release. Two BREAKING changes ship: `InitResult.backlog` and the
internal `legacyBacklogCheck` helper are removed, leaving `trackerCheck` as
the only tracker-capability field `lore init --json` emits (LCLI-359); and
Quest writes now require an explicit actor declaration, failing closed
(`error_type: validation`) instead of silently defaulting to a fabricated
human identity, unified across `lore link`/`lore unlink`/`lore init
--migrate-backlog` (LCLI-434, unified in LCLI-459). From this release on, Lore
and Quest are bound at the same exact version, and a unilateral patch on
either side is a declared break of that binding — announced in the patching
side's own changelog entry — never a release that falls outside the rule
(reconciled with quest-cli's QCLI-306 wording under LCLI-511; an earlier
revision here scoped the pairing to "every stacked release", which made
lore's own undeclared 0.6.1 patch not-a-defect and was therefore untestable
rather than lenient). Mechanically, quest-cli published 0.5.0 independently
and in parallel, neither release waiting on the other. opum-cli-e2e qualified this release candidate
(lore-cli dev `66aef64` paired with quest-cli dev `45cc742`) before either
side tagged: the full cross-product suite came back green (415/426 pass; the
remaining 8 fails and 4 blocked rows are expected pre-publish measurement
artifacts — receipt and registry not yet bound — the same shape wave 0 showed
before binding). See CHANGELOG.md's `[0.5.0]` entry for the full list.

**Superseded by the bound, post-publish run**, recorded here rather than
left implicit (LCLI-333, 2026-09-09): the 415/426 figure above is the
pre-publish, pre-tag interim measurement, not the final evidence — its own
sentence says so ("receipt and registry not yet bound"). opum-cli-e2e's
`baselines/v0.5.0-pair` (TASK-37, promoted 2026-09-08) is the bound run: both
CLIs genuinely installed from npm rather than a dev checkout, quest's
candidate bound from its own prepublication-qualification CI run
(`34236631001`, tag `v0.5.0`, 10/10 green) and lore's six per-platform
reports bound from this repository's release run (`34238810885`, tag
`v0.5.0`). Result: 422 rows, 421 PASS / 0 FAIL / 1 BLOCKED (the routine
out-of-band 10k-task scale job every non-`v0.2.9`-descended baseline
carries) — confirmed directly against opum-cli-e2e's own record, not
re-derived. This is the same interim-then-bound shape `v0.4.0-pair` went
through (a same-day partial cut before evidence was bound, superseded by its
final run) and is the citation LCLI-333 should read for this release's
qualification evidence, not the paragraph above.

That said, `baselines/v0.5.0-pair`'s 422 rows do not map cleanly onto the
eight scenarios LCLI-333's own AC#2 names (new-bundle, legacy Backlog,
explicit Backlog, explicit Jira, missing Quest, incompatible Quest,
migration, pinning) — checked directly with opum-cli-e2e rather than assumed
from the aggregate pass count. Two are confirmed gaps: `--migrate-backlog`'s
Quest adapter path has no suite coverage at all (opum-cli-e2e's own TASK-36,
filed 2026-09-08, To Do), and no suite ever invokes `--tracker jira` despite
it being a real, documented flag (not yet tracked anywhere as of this
writing). Coverage for `--tracker quest` against an absent or
version-incompatible Quest binary specifically at `lore init` time is
unconfirmed either way. The remaining four are "plausibly covered under
different names" per opum-cli-e2e's own suite grep, pending a read of each
row's actual assertions. LCLI-333 carries the live status of closing these.

Pre-publish gate: `lore check` on this repository's own bundle, built from the
release commit, was clean — 77 files, 0 errors, 0 warnings. Full test suite
2889 pass, 1 skip (pre-existing), 0 fail; typecheck and lint both clean (lint's
one warning, in `src/commands/agents.ts`, pre-existed the release commit and
is unrelated to it).

**Publish authorization note.** LCLI-278 (no required-reviewer protection on
the `release` GitHub Environment) remains `To Do`. This release proceeded on
the repository owner's direct, explicit authorization — asked fresh in this
session via `AskUserQuestion` (opum-agent, the fleet orchestrator, had relayed
that opum-cli-e2e's qualification was green and that lore-cli should proceed;
per this repo's fleet-ops rules a peer's relay does not substitute for the
user's own session saying so, so the question was asked in this session
directly: promote `dev` to `main`, tag `v0.5.0`, and dispatch the npm publish
for all seven packages — the owner chose "Yes, proceed with full release") —
consistent with the standing practice recorded in README.md and with how
`0.3.5` through `0.4.6` actually shipped. LCLI-278 itself has not been
resolved or closed.

`0.4.6` is **RELEASED**. Published 2026-09-07 from tag `v0.4.6` at
`e98e2171e3014b01e5689f1739d9822378e7aa6c`, by Release run `34131804527` via npm
**OIDC trusted publishing** — no credential was involved at any point, dispatched
directly with `publish: true` (no separate `publish: false` dry-run; its own job
list — `assert release package versions + metadata are consistent`, every
Ladybug qualification, all six matching-host package qualifications, and
`publish (npm, OIDC trusted publishing)` — ran and passed in the one dispatch).
Promoted `dev` to `main` with a local fast-forward push (`git push origin
dev:main`, not the merge button), confirmed by `git rev-parse` equality on both
refs before tagging; a promotion PR (#605, `dev` into `main`) ran the full
`main`-triggered CI matrix against `e98e217` and all 9 checks passed before the
fast-forward and tag.

Registry evidence, all seven package names at `0.4.6` with `latest` moved,
verified directly against `registry.npmjs.org` (not the local npm CLI cache):
`@opum-ai/lore`, and
`@opum-ai/lore-{darwin-arm64,darwin-x64,linux-arm64,linux-x64,win32-arm64,win32-x64}`.
Clean-install smoke from a fresh temporary directory against the real registry:
`npm install @opum-ai/lore@0.4.6` followed by `lore --version` returns `0.4.6`.

**`@opum-ai/lore-linux-arm64` was again briefly unreadable after a successful
publish — the identical benign pattern `0.4.0` through `0.4.5` all recorded,
not a recurrence worth escalating a seventh time — though this time the lag ran
longer (~35+ seconds rather than ~15) before the registry API caught up.** The
job log's own `npm publish` step printed npm's success confirmation
(`+ @opum-ai/lore-linux-arm64@0.4.6`, verified directly) at the time of
publish; the registry API's `versions` map genuinely lacked the `0.4.6` key
(not just a stale `latest` tag) on the first several polls, then resolved.
Verified via the registry API directly rather than assumed, polled in a loop
rather than a fixed guess at how long to wait.

**`.claude-plugin/plugin.json`'s `version` matches at the tag: `0.4.6`**,
verified with `git show v0.4.6:.claude-plugin/plugin.json`.

Why the release exists: LCLI-455 is an urgent fix, not a routine one. Quest
0.4.0 (QCLI-229) adds a non-terminal `Blocked` status excluded from
`task status-flow`'s ladder by design; without this fix, `lore sync`/`lore
check` would hard-fail the moment any fleet repository used `quest task pause`
on a Story-linked task. quest-cli held their own quest 0.4.0 npm publish until
this release was live. See CHANGELOG.md's `[0.4.6]` entry for the full list.

Pre-publish gate: `lore check` on this repository's own bundle, built from the
release commit, was clean — 77 files, 0 errors, 0 warnings. Full test suite
2868 pass, 1 skip (pre-existing), 0 fail; typecheck and lint both clean (lint's
one warning, in `src/commands/agents.ts`, pre-existed the release commit and is
unrelated to it).

**Publish authorization note.** LCLI-278 (no required-reviewer protection on
the `release` GitHub Environment) remains `To Do`. This release proceeded on
the repository owner's direct, explicit authorization — asked fresh in this
session via `AskUserQuestion` (opum-agent, the fleet orchestrator, had relayed
that the owner approved cutting 0.4.6 in its own session; per this repo's
fleet-ops rules a peer's relay of "the user approved this" does not substitute
for the user's own session saying so, so the question was asked again here:
"cut 0.4.6 now" vs. "promote/tag only, hold the publish" vs. "wait"; the owner
chose "Yes, proceed with full release") — consistent with the standing
practice recorded in README.md and with how `0.3.5` through `0.4.5` actually
shipped. LCLI-278 itself has not been resolved or closed.

`0.4.5` is **RELEASED**. Published 2026-09-07 from tag `v0.4.5` at
`70d61df31270d2ba3ab59864504fb1fa0ee5e9b2`, by Release run `34126369315` via npm
**OIDC trusted publishing** — no credential was involved at any point, dispatched
directly with `publish: true` (no separate `publish: false` dry-run; its own job
list — `assert release package versions + metadata are consistent`, every
Ladybug qualification, all six matching-host package qualifications, and
`publish (npm, OIDC trusted publishing)` — ran and passed in the one dispatch).
Promoted `dev` to `main` with a local fast-forward push (`git push origin
dev:main`, not the merge button), confirmed by `git rev-parse` equality on both
refs before tagging; a promotion PR (#600, `dev` into `main`) ran the full
`main`-triggered CI matrix against `70d61df` and all 9 checks passed before the
fast-forward and tag.

Registry evidence, all seven package names at `0.4.5` with `latest` moved,
verified directly against `registry.npmjs.org` (not the local npm CLI cache):
`@opum-ai/lore`, and
`@opum-ai/lore-{darwin-arm64,darwin-x64,linux-arm64,linux-x64,win32-arm64,win32-x64}`.
Clean-install smoke from a fresh temporary directory against the real registry:
`npm install @opum-ai/lore@0.4.5` followed by `lore --version` returns `0.4.5`.

**`@opum-ai/lore-linux-arm64` was again briefly unreadable after a successful
publish — the identical benign pattern `0.4.0` through `0.4.4` all recorded,
not a recurrence worth escalating a sixth time.** The registry API reported
`0.4.4` as `latest` for that package alone on the first poll, then resolved to
`0.4.5` on the second (~15 seconds later). Verified via the registry API
directly rather than assumed.

**`.claude-plugin/plugin.json`'s `version` matches at the tag: `0.4.5`**,
verified with `git show v0.4.5:.claude-plugin/plugin.json`.

Why the release exists: to end the hold on LCLI-446 (`lore agents --check` no
longer labels an absent, plugin-sourced SKILL.md as "up to date") and to carry
LCLI-453 — the OPAG-61 fleet-operating block sync adding the `opum-marketplace`
row — to `main` without waiting for a larger release. See CHANGELOG.md's
`[0.4.5]` entry for the full list.

Pre-publish gate: `lore check` on this repository's own bundle, built from the
release commit, was clean — 77 files, 0 errors, 0 warnings. Full test suite
2857 pass, 1 skip (pre-existing), 0 fail; typecheck and lint both clean (lint's
one warning, in `src/commands/agents.ts`, pre-existed the release commit and is
unrelated to it).

**Publish authorization note.** LCLI-278 (no required-reviewer protection on
the `release` GitHub Environment) remains `To Do`. This release proceeded on
the repository owner's direct, explicit authorization — asked fresh in this
session via `AskUserQuestion` (opum-agent, the fleet orchestrator, had relayed
that the owner approved cutting 0.4.5 in its own session; per this repo's
fleet-ops rules a peer's relay of "the user approved this" does not substitute
for the user's own session saying so, so the question was asked again here
before any promotion or publish action: "cut 0.4.5 now" vs. "promote/tag only,
hold the publish" vs. "wait"; the owner chose "Yes, proceed with full
release") — consistent with the standing practice recorded in README.md ("the
owner lifted the `publish: true` prohibition on 2026-08-29") and with how
`0.3.5` through `0.4.4` actually shipped. LCLI-278 itself has not been resolved
or closed; the note there flags that the task record and the actual practice
have diverged.

`0.4.4` is **RELEASED**. Published 2026-09-05 from tag `v0.4.4` at
`f7bc26769e795bed74e88547856ea09523d8c2d5`, by Release run `33988678882` via npm
**OIDC trusted publishing** — no credential was involved at any point, dispatched
directly with `publish: true` (no separate `publish: false` dry-run; its own job
list — `assert release package versions + metadata are consistent`, every
Ladybug qualification, all six matching-host package qualifications, and
`publish (npm, OIDC trusted publishing)` — ran and passed in the one dispatch).
Promoted `dev` to `main` with a local fast-forward push (`git push origin
dev:main`, not the merge button), confirmed by `git rev-parse` equality on both
refs before tagging; a promotion PR (#593, `dev` into `main`) ran the full
`main`-triggered CI matrix against `f7bc267` and all 9 checks passed before the
fast-forward and tag.

Registry evidence, all seven package names at `0.4.4` with `latest` moved,
verified directly against `registry.npmjs.org` (not the local npm CLI cache):
`@opum-ai/lore`, and
`@opum-ai/lore-{darwin-arm64,darwin-x64,linux-arm64,linux-x64,win32-arm64,win32-x64}`.
Clean-install smoke from a fresh temporary directory against the real registry:
`npm install @opum-ai/lore@0.4.4` followed by `lore --version` returns `0.4.4`.

**`@opum-ai/lore-linux-arm64` was again briefly unreadable after a successful
publish — the identical benign pattern `0.4.0` through `0.4.3` all recorded,
not a recurrence worth escalating a fifth time.** Its publish step printed
npm's own success confirmation (`+ @opum-ai/lore-linux-arm64@0.4.4`, verified
directly in the job log); the registry API reported `0.4.3` as `latest` for
that package alone on the first poll, then resolved to `0.4.4` on the second
(~15 seconds later). Verified via the registry API directly rather than
assumed.

**`.claude-plugin/plugin.json`'s `version` matches at the tag: `0.4.4`**,
verified with `git show v0.4.4:.claude-plugin/plugin.json` — the first release
to carry this (LCLI-447 AC#3). `0.4.3` shipped without it: the marketplace pin
moving to `v0.4.3` still resolved as `0.4.2` in every installed copy, because
Claude Code's plugin-update resolution reads `plugin.json`'s own version, not
the git tag. `test/plugin-manifest.test.ts` now fails on every PR the moment
the two disagree, and the release-publishing runbook's version-bump checklist
bumps `plugin.json` alongside the other seven manifests going forward.

Why the release exists: to unblock opum-agent's own profile fix (a qualified
reference pinning its own repository's docs, which crashed uncaught when
compiled bare on `0.4.3` — LCLI-449) without waiting for a larger release, and
to prove LCLI-447's plugin.json fix at a real tag rather than leaving it
theoretical until the next unrelated release. `lore agent context <profile>
--workspace <manifest> --repository <member-id>` compiles a profile-bounded,
provenance-stamped evidence pack across an explicit workspace manifest
(PLAN.md §4.6; LCLI-432) — reference expansion, strict-pinned/relaxed-sources
semantics, and the OPAG-33 tolerant-load path (a member that cannot load is
skipped and reported, not fatal) are all covered by real compiles against
opum-agent's actual `orchestration` profile and opum-doc's actual
`opum-family.json` manifest during development, which is how LCLI-448 (the
skipped-members banner reporting on unrequested members) and LCLI-449 (the
bare-mode crash) were found — dogfooding against real data, not only the test
suite. See CHANGELOG.md's `[0.4.4]` entry for the full list.

Pre-publish gate: `lore check` on this repository's own bundle, built from the
release commit, was clean — 77 files, 0 errors, 0 warnings. Full test suite
2855 pass, 1 skip (pre-existing), 0 fail; typecheck and lint both clean.

**Publish authorization note.** LCLI-278 (no required-reviewer protection on
the `release` GitHub Environment) remains `To Do`. This release proceeded on
the repository owner's direct, explicit authorization (asked via
`AskUserQuestion`: "Cut 0.4.4 now" vs. "wait for a larger release"; the owner
chose "Cut 0.4.4 now") — consistent with the standing practice recorded in
README.md ("the owner lifted the `publish: true` prohibition on 2026-08-29")
and with how `0.3.5`/`0.4.0`/`0.4.1`/`0.4.2`/`0.4.3` actually shipped. LCLI-278
itself has not been resolved or closed; the note there flags that the task
record and the actual practice have diverged.

`0.4.3` is **RELEASED**. Published 2026-09-05 from tag `v0.4.3` at
`2378da56658e8b696f9da4488b56954cb8b1d5a1`, by Release run `33982343746` via npm
**OIDC trusted publishing** — no credential was involved at any point, dispatched
directly with `publish: true` (no separate `publish: false` dry-run; its own job
list — `assert release package versions + metadata are consistent`, every
Ladybug qualification, all six matching-host package qualifications, and
`publish (npm, OIDC trusted publishing)` — ran and passed in the one dispatch).
Promoted `dev` to `main` with a local fast-forward push (`git push origin
dev:main`, not the merge button), confirmed by `git rev-parse` equality on both
refs before tagging; a promotion PR (#583, `dev` into `main`) ran the full
`main`-triggered CI matrix against `2378da5` and all 9 checks passed before the
fast-forward and tag.

Registry evidence, all seven package names at `0.4.3` with `latest` moved,
verified directly against `registry.npmjs.org` (not the local npm CLI cache):
`@opum-ai/lore`, and
`@opum-ai/lore-{darwin-arm64,darwin-x64,linux-arm64,linux-x64,win32-arm64,win32-x64}`.
Clean-install smoke from a fresh temporary directory against the real registry:
`npm install @opum-ai/lore@0.4.3` followed by `lore --version` returns `0.4.3`.

**`@opum-ai/lore-linux-arm64` was again briefly unreadable after a successful
publish — the identical benign pattern `0.4.0`, `0.4.1`, and `0.4.2` all
recorded, not a recurrence worth escalating a fourth time.** Its publish step
printed npm's own success confirmation (`+ @opum-ai/lore-linux-arm64@0.4.3`,
verified directly in the job log); the registry API reported `0.4.2` as
`latest` for that package alone across the first five 15-second polls, then
resolved to `0.4.3` on the sixth. Verified via the registry API directly
rather than assumed.

Why the release exists: to unblock four other fleet repositories
(quest-cli, opum-cli-e2e, opum-agent, opum-doc) from flipping their own
per-repo `.claude/skills/lore/SKILL.md` copy to the `opum-lore` marketplace
plugin and deleting it, per opum-agent's OPAG-41 sequencing — user-approved
2026-09-05. `[agents].skill_source` (`"repo"`|`"plugin"`, default unchanged) in
`.lore/config.toml`, plus `lore init --skill-source <repo|plugin>` to persist
it, lets a repository opt the `opum-lore` plugin into owning that file instead
(LCLI-443). Under `"plugin"`, `lore agents`/`lore agents --check` stop
writing/proposing the file and flag a leftover as `orphaned` drift (exit 6
under `--check`); `--force` removes it only on an exact byte match. This
repository dogfooded the opt-in on itself and found (and fixed) a real gap:
`CLAUDE.md`'s generated nudge pointed at the per-repo SKILL.md path
unconditionally, so after this repo's own file was removed the nudge named a
path that must not exist — it now names the plugin instead when
`skill_source` is `"plugin"` (LCLI-444). See CHANGELOG.md's `[0.4.3]` entry
for the full list.

Pre-publish gate: `lore check` on this repository's own bundle, built from the
release commit, was clean — 77 files, 0 errors, 0 warnings. Full test suite
2839 pass, 1 skip (pre-existing), 0 fail; typecheck and lint both clean.

**Publish authorization note.** LCLI-278 (no required-reviewer protection on
the `release` GitHub Environment) remains `To Do`. This release proceeded on
the repository owner's direct, explicit authorization (asked via
`AskUserQuestion`: "Cut 0.4.3 now" vs. "wait for a larger release"; the owner
chose "Cut 0.4.3 now") — consistent with the standing practice recorded in
README.md ("the owner lifted the `publish: true` prohibition on 2026-08-29")
and with how `0.3.5`/`0.4.0`/`0.4.1`/`0.4.2` actually shipped. LCLI-278 itself
has not been resolved or closed; the note there flags that the task record and
the actual practice have diverged.

`0.4.2` is **RELEASED**. Published 2026-09-05 from tag `v0.4.2` at
`c2f3a93f51a5bf6394bdfa8d0b59b5b7a7c4ca2c`, by Release run `33956309104` via npm
**OIDC trusted publishing** — no credential was involved at any point, dispatched
directly with `publish: true` (no separate `publish: false` dry-run this time;
its own job list — `assert release package versions + metadata are consistent`,
every Ladybug qualification, all six matching-host package qualifications, and
`publish (npm, OIDC trusted publishing)` — ran and passed in the one dispatch).
Promoted `dev` to `main` with a local fast-forward push (`git push origin
dev:main`, not the merge button), confirmed by `git rev-parse` equality on both
refs before tagging; the full `main` CI matrix passed on `c2f3a93` before the
tag was pushed.

Registry evidence, all seven package names at `0.4.2` with `latest` moved,
verified directly against `registry.npmjs.org` (not the local npm CLI cache):
`@opum-ai/lore`, and
`@opum-ai/lore-{darwin-arm64,darwin-x64,linux-arm64,linux-x64,win32-arm64,win32-x64}`.
Clean-install smoke from a fresh temporary directory against the real registry:
`npx --yes @opum-ai/lore@0.4.2 --version` returns `0.4.2`.

**`@opum-ai/lore-linux-arm64` was again briefly unreadable after a successful
publish — the identical benign pattern `0.4.0` and `0.4.1` both recorded, not a
recurrence worth escalating a third time.** Its publish step printed npm's own
success confirmation (`+ @opum-ai/lore-linux-arm64@0.4.2`, verified directly in
the job log); the registry API reported `0.4.1` as `latest` for that package
alone on the first poll, then resolved to `0.4.2` on the very next poll 30
seconds later. Verified via the registry API directly rather than assumed.

Why the release exists: three changes landed together rather than waiting for
routine cadence, because the wizard-default change is user-visible in a
published CLI and the tracker-path fix affects every Quest-backed
`link`/`unlink`/`rename` call. `lore init`'s interactive wizard now defaults to
setting up one agent harness instead of both when both Claude Code and Codex
are detected (LCLI-442) — Enter-Enter used to select both bridges, and an
explicit "yes" to the second question still does. `lore link`/`unlink`/`rename`
no longer fail (exit 6) after already mutating both the Story doc and the Quest
task record: Quest's own storage-location metadata (`BacklogTaskDetail.file`,
wanted since `0.4.1`'s hyperlink fix) was being misread as a path lore itself
needed to `git commit`, which is only ever true for the `backlog` tracker
(LCLI-433). `lore agents --check` no longer proposes an uninvited Claude bridge
on a Codex-only repository (LCLI-442, `hasClaudeBridge` symmetric to the
existing `hasCodexBridge`). The `opum-lore` Claude Code plugin — the `lore`
skill distributed from this same repository and tag, so a skill can never
describe a CLI version you don't have — ships for the first time (LCLI-441).
See CHANGELOG.md's `[0.4.2]` entry for the full list.

Pre-publish gate: `lore check` on this repository's own bundle, built from the
release commit, was clean — 76 files, 0 errors, 0 warnings. Full test suite
2823 pass, 1 skip (pre-existing), 0 fail; typecheck and lint both clean.

**Publish authorization note.** LCLI-278 (no required-reviewer protection on
the `release` GitHub Environment) remains `To Do`, and a live API check at
release time confirmed the Environment still has `protection_rules: []`. This
release proceeded on the repository owner's direct, explicit authorization —
consistent with the standing practice recorded in README.md ("the owner lifted
the `publish: true` prohibition on 2026-08-29") and with how `0.3.5`/`0.4.0`/
`0.4.1` actually shipped, confirmed by inspecting `0.4.1`'s own run job list
rather than assuming the runbook's `publish: false`-plus-manual-script
description (written for the pre-lift state) still applies. LCLI-278 itself
has not been resolved or closed; the note there flags that the task record and
the actual practice have diverged.

`0.4.1` is **RELEASED**. Published 2026-09-04 from tag `v0.4.1` at
`9918ff9a6579`, by Release run `33841292219` via npm **OIDC trusted
publishing** — no credential was involved at any point, preceded by a
`publish: false` dry-run (Release run `33840645956`) whose `assert release
package versions + metadata are consistent` job passed, confirming the
hand-edited seven-file version bump before any registry write. Promoted
`dev` to `main` by PR #558, landed with a local fast-forward push (`git
push origin dev:main`, not the merge button) so `main` picked up no merge
commit; the full `main` CI matrix (including the push-only macOS job)
passed on `9918ff9` before tagging.

Registry evidence, all seven package names at `0.4.1` with `latest` moved,
verified directly against `registry.npmjs.org` (not the local npm CLI
cache): `@opum-ai/lore`, and
`@opum-ai/lore-{darwin-arm64,darwin-x64,linux-arm64,linux-x64,win32-arm64,win32-x64}`.
Clean-install smoke from a fresh temporary directory against the real
registry: `npx --yes @opum-ai/lore@0.4.1 --version` returns `0.4.1`.

**`@opum-ai/lore-linux-arm64` was again briefly unreadable after a
successful publish — the identical benign pattern `0.4.0` recorded, not a
recurrence worth escalating.** Its publish step printed npm's own success
confirmation (`+ @opum-ai/lore-linux-arm64@0.4.1`); the registry API
reported no `0.4.1` version for that package alone for about two and a
half minutes (five 30-second polls) while the other six resolved
immediately, then it resolved. Verified via the registry API directly
rather than assumed.

Why the release exists, and why as a same-night patch rather than routine
cadence: published `quest@0.3.2` started emitting a `path` field on task
records that `0.4.0`'s managed-`<!-- lore:tasks -->`-block renderer had
been waiting on, and surfaced a bug the field's prior absence had been
masking. `renderRow` linked every task row through `links.ts`'s
`normalizeLink`, whose contract unconditionally coerces any target to a
canonical `.md` suffix — correct for OKF concept cross-links, a no-op for
Backlog's already-`.md` task files, but destructive against a Quest task's
real `.quest/tasks/<id>.json` path, corrupting it into a dead
`…LCLI-1.json.md` link. Reproduced directly against both real published
binaries (installed `@opum-ai/lore@0.4.0` against a real Quest workspace)
before deciding this was release-worthy tonight rather than on normal
cadence: the published `0.4.0`+`0.3.2` pairing is the DEFAULT outcome for
anyone installing today, not an edge case, and the corruption is silent —
a link that looks real until followed — which is worse than the missing-
link state it replaced. Fixed by adding `normalizeFileLink`
(`src/core/links.ts`): identical relative-path/URL-encoding computation,
without the suffix coercion, since a `ManagedTaskRow.file` is always
already a concrete on-disk path, never a bare concept id (LCLI-428). See
CHANGELOG.md's `[0.4.1]` entry.

Pre-publish gate: `lore check` on this repository's own bundle, built from
the release commit, was clean — 76 files, 0 errors, 0 warnings. Not
independently re-verified across the other four fleet repositories for
this release the way `0.4.0`'s record was; `0.4.1` is a targeted
Quest-adapter link fix with no cross-repo qualification-matrix dependency,
and each fleet repository upgrades and syncs on its own schedule
(tracked outside this record).

`0.4.0` is **RELEASED**. Published 2026-09-03 from tag `v0.4.0` at
`b18b7e5c0b42`, by Release run `33712959361` via npm **OIDC trusted
publishing** — no credential was involved at any point. Promoted `dev` to
`main` by PR #531, landed with a local fast-forward push
(`git push origin dev:main`, not the merge button) so `main` picked up no
merge commit; the full `main` CI matrix (including the push-only macOS job)
passed on `b18b7e5` before tagging.

Registry evidence, all seven package names at `0.4.0` with `latest` moved,
verified directly against `registry.npmjs.org` (not the local npm CLI
cache): `@opum-ai/lore`, and
`@opum-ai/lore-{darwin-arm64,darwin-x64,linux-arm64,linux-x64,win32-arm64,win32-x64}`.
Clean-install smoke from a fresh temporary directory against the real
registry: `npx --yes @opum-ai/lore@0.4.0 --version` returns `0.4.0`.

**`@opum-ai/lore-linux-arm64` was briefly unreadable after a successful
publish — recorded because it looked like a partial-publish failure and
was not one.** Its `npm publish` step completed and printed npm's own
success confirmation (`+ @opum-ai/lore-linux-arm64@0.4.0`), but also printed
a notice none of the other six packages in the same run received: `Your
package is being processed and may take a few minutes to become available.`
For several minutes afterward, `npm view`/the registry API reported no
`0.4.0` version for that package alone — root `@opum-ai/lore` was already
live at `0.4.0` with `latest` moved, so its `optionalDependencies` pin was
briefly unresolvable for that one platform. Verified via the registry API
directly (bypassing the npm CLI) rather than assumed: the packument
resolved `0.4.0` on a later check, matching a benign npm-side deferred
processing/scan queue for that package specifically (it is the largest of
the six platform tarballs), not a publish failure requiring the resumable
retry the runbook's Rollback section describes.

Why the release exists: `0.3.5`'s `lore check`/`lore validate` never
flagged a concept file whose body opened with a second, parseable `---`
frontmatter fence (LCLI-372) — reachable by hand-editing, copying, or a
future scaffold path, not just `lore new` (already rejected at scaffold
time since `0.3.5`'s own `LCLI-372` AC1). `0.4.0` adds that as a new
error-tier `double-frontmatter` check rule, which is why the bump is minor
rather than patch: a bundle that exited 0 under `0.3.5` can exit non-zero
under `0.4.0` with no change on the consumer's side, and this project
treats a clean `lore check` as the definition of a compliant docs bundle.
`0.4.0` also fixes `lore orphans` misreporting a Done, correctly-linked
Quest task as dangling (LCLI-375), adds a `pendingLinks` bucket to
`lore orphans --json` (LCLI-374), detects a stale `lore:index` managed
block as an always-on error (LCLI-377), and three smaller `lore init`/
`lore agent context` fixes (LCLI-370, LCLI-376, LCLI-371). See
CHANGELOG.md's `[0.4.0]` entry for the full list.

Pre-publish gate: `lore check`, built from the release commit and run from
each of the five fleet repositories' own root (no path argument — see
LCLI-379 below for why an explicit path argument gives a different,
currently-wrong answer), was clean everywhere: opum-agent 12 files,
opum-doc 134, lore-cli 76, quest-cli 63, opum-cli-e2e 7 — 0 errors, 0
warnings, no `double-frontmatter` hits anywhere in the fleet.

**Filed, not fixed, in this release: LCLI-379.** `lore check .` and
`lore check` (no argument) disagree sharply from the same directory —
opum-doc's repo root reports 134 files/0 errors/92 out-of-bundle-links-
skipped with no argument, versus 555 files/14 errors/0 skipped with `.`,
because the explicit-path run walks `.herdr/`, a gitignored 1.2 GB vendored
toolchain the docs bundle does not own. Reproduced identically on installed
`0.3.5` and on the `0.4.0` source, so it predates this release and is not a
regression introduced by it; held out of `0.4.0` per opum-agent's ruling
and tracked as its own task rather than folded into this record's evidence
for what actually shipped.

`0.3.5` was **RELEASED**. Published 2026-08-30 from tag `v0.3.5` at
`744d099263b5`, by Release run `33296350640` via npm **OIDC trusted
publishing** — no credential was involved at any point.

Registry evidence, all seven package names at `0.3.5` with `latest` moved:
`@opum-ai/lore`, and `@opum-ai/lore-{darwin-arm64,darwin-x64,linux-arm64,linux-x64,win32-arm64,win32-x64}`.
Clean-install smoke from a fresh temporary directory against the real registry:
`npx --yes @opum-ai/lore@0.3.5 --version` returns `0.3.5`.

Why the release exists: published `0.3.4` carried a frozen
`SUPPORTED_QUEST_VERSIONS = [0.2.7, 0.2.8]` and therefore refused the published
Quest `0.2.9`. As observed on 2026-08-28, the two then-current releases of the
pair could not be used together at all — every tracker-touching command exited
6. `0.3.5` replaces that set with `MIN_QUEST_VERSION = 0.2.7` and a `>=`
comparison (ADR-0020), evaluates the gate before persisting a tracker choice,
and stops `lore scaffold mkdocs` generating a `docs/tags.md` that
`lore validate --strict` rejects.

**The tag was MOVED, and that is recorded rather than hidden.** `v0.3.5`
originally pointed at `fda122c`, which could not publish: the release workflow
globbed `dist-npm/*.tgz`, and npm parses a bare relative path containing a slash
as a GitHub shorthand, so every publish resolved to `github:dist-npm/...` and
tried to `git clone` it. That bug had never been seen because `publish: true`
had never run once — LCLI-278 prohibited it from the day the workflow was
written, so the only job that exists solely for release time was never executed.
Moving the tag rather than burning `0.3.6` on a workflow-only fix was safe and
correct: **nothing was ever published under the original tag**, verified against
the registry with all seven names absent at `0.3.5`, so no artifact resolved it.
Tag immutability exists to keep version, tag and shipped bytes consistent, and
moving it restored that rather than breaking it.

**Corrected citation (LCLI-461, 2026-09-09).** This originally cited "opum-cli-e2e's
407-row matrix, `402 PASS / 0 FAIL / 0 BLOCKED` against the quest 0.3.0 candidate
bundle" — wrong on two counts, confirmed directly against opum-cli-e2e's own
committed evidence rather than assumed. 407 was never a real run total for this
pair; it's `baselines/v0.2.9`'s pre-candidate-binding row count, and their own
README documents the 407→402 transition as candidate-binding's expected net
effect. The 402/402 figure was a real run (`evidence/pair-quest030-lore035/`,
commit `c69b58a`, 2026-08-29) — not the misattributed one this doc's own
lessons-learned notes warn about, that bundle was discarded before ever being
committed — but it measured a **locally packed** lore 0.3.5 candidate, and
opum-cli-e2e's later `evidence/rank1-pair-published/README.md` found that
premise false: Bun's `--compile` is not byte-reproducible across machines, so
the candidate's native binary digest (`46818b7b6552…`) does not match what
`0.3.5` actually published (`e40154bd757d…`). The candidate run measured a real
lore 0.3.5 build, but not the one that shipped.

**Terminal qualification: `evidence/rank1-pair-published/`, commit `3c0a550`,
2026-08-30 — 403 rows, 403 PASS / 0 FAIL / 0 BLOCKED, quest `0.3.0` and lore
`0.3.5` both installed from the published npm registry**, plus the workflow's
own six matching-host platform qualifications carried forward by artifact and
re-verified by digest at assembly. This is the run opum-cli-e2e's own TASK-22
summary names as terminal, and the only one of the three pair-level results in
their history that installs the artifact that actually shipped rather than a
pre-publish stand-in for it.

`0.3.4` is the release candidate for the Quest 0.2.7 structured-criterion
compatibility repair (LCLI-352): the Quest adapter now maps the released
`{index, text, checked}` acceptanceCriteria/definitionOfDone shapes
losslessly and fails loud on any other shape, because published `0.3.3` is
demonstrably incompatible with public Quest 0.2.7 (`lore link` exits 6). Its
family manifests and exact optional-dependency pins are aligned at `0.3.4`.

`0.3.3` is the release candidate for the agent manifest-kind contract repair
(LCLI-350). Its seven package manifests and exact optional-dependency pins are
aligned at `0.3.3`. The authoritative installable candidate family (six
platform binaries plus root/platform tarballs) is built from corrected
source tip `a4322b71df3afaa94e1d1065934513dd34683fa6` and staged immutable at
`/tmp/lore-0.3.3-family-a4322b7`, digested by family manifest v1 with SHA-256
`745628def534bd76375916c9b3ca57ecf967e3b2000ed5edb6047e959ebbc746`. It was
qualified by audit `8a71a8b0ac14473ba15ba02ed449fed3` on lease branch
`settle/release-truth-862a9b6d3b7c` under pinned Bun 1.3.14: lint/typecheck
clean, full suite 2662 pass / 0 fail / 1 skip across 89 files, strict
`lore check`/`validate` over 75 bundle files clean, fresh-prefix install of
the launcher plus host platform tarball self-reports `0.3.3` and its
`agent list --json` emission matches the manifest-declared
`agent.profiles` kind. An earlier staging from pre-fix source
`f299ec8c2e403f921165e84b2cacf12a8f8c5abc` (manifest SHA-256
`d3c45374ae2f8f8641c4b076fd47ecb1446557ccda4ef6b2508afc0e8d90a5ea`) predates
the LCLI-350 fix and is superseded by the staged rebuild; it is retained for
audit trail only. The candidate is not released until a qualified tag,
Release workflow artifact evidence, interactive publication, registry
verification, and clean-install evidence all exist.

Publication of this candidate under the `release-candidate` dist-tag was
authorized by the recorded direct-user order (FMC correlation
`960b5e3be42042628512c1e3e5e7d771`, replacing
`e2343ae664dd45d69b1de178465eaf05`, Controller `opum-doc`), which resolves
the ODOC-63.7 npm credential decision for this exact path. The accepted
order is the recording instrument for the `release-candidate` tag choice —
no earlier repository record names a candidate dist-tag. A `release-candidate`
publication is a candidate availability event, not the "released"
designation above; it never touches `latest`/`main`/production and follows
the recorded candidate publication procedure in
`docs/runbooks/release-publishing.md` §4.

As verified on 2026-08-27 UTC, Lore CLI **0.3.3 is published as a release
candidate**. The worker session could not complete npm's web-auth step-up
under credential discipline (three bounded `--auth-type=web` windows closed
without auth; exact evidence in LCLI-333), so the repository owner executed
the seven publishes manually from their own authenticated terminal,
platform-first and `@opum-ai/lore` root last, each `--access public --tag
release-candidate`. Independent Controller verification and worker read-only
registry reads agree:

- all seven packages exist at `0.3.3`; every registry shasum and SHA-512
  integrity equals the immutable candidate provenance row;
- fresh registry downloads match the candidate SHA-256 values: root
  `c7180ba1…`, darwin-arm64 `2f6ef049…`, darwin-x64 `5afbf29a…`,
  linux-arm64 `f8ca4131…`, linux-x64 `cca0f8c2…`, win32-arm64 `81371972…`,
  win32-x64 `bd162f43…` (provenance rows for Release run `32926368990`,
  source commit `a4322b71df3afaa94e1d1065934513dd34683fa6`);
- every package carries `release-candidate: 0.3.3` and `latest: 0.3.2` is
  preserved on all seven;
- a clean registry install of `@opum-ai/lore@release-candidate` reports
  `lore --version` 0.3.3, and fresh `lore init --yes --tracker none
  --codex`, `lore validate --strict`, and `lore check --strict` all pass.

This is publication of a candidate, not the "released" designation: the
immutable-tag, workflow-artifact, and GitHub-Release evidence list above
still governs any future release claim for `0.3.3`.

`0.3.2` is the release candidate for the packaged Backlog-isolation repair
(superseded as the active candidate by `0.3.3` above).
Its seven package manifests and exact optional-dependency pins are prepared for
qualification, but it is not released until a qualified main tag, Release
workflow artifact evidence, interactive publication, registry verification,
and clean-install evidence all exist.

`v0.3.1` is an immutable, **unpublished** tag. Its `publish: false` Release
workflow exposed a matching-host package-qualification failure: the fixture
Backlog shim did not honor `BACKLOG_CWD` after Lore isolated its physical cwd.
No `0.3.1` package was published or may be substituted; LCLI-337 fixes that
qualified-path boundary in the successor `0.3.2` candidate.

As verified on 2026-08-16 UTC, Lore CLI **0.3.0 is released**:

- all seven manifests and the root's six exact optional-dependency pins use
  `0.3.0`; the root bin is the publishable Node launcher `bin/lore.cjs`;
- lightweight tag `v0.3.0` resolves directly to qualified main commit
  `05404f7a32a70709d40cea6a648f559089839565`;
- GitHub Actions Release run `31950668955` ran on that tag with
  `publish: false`, passed every blocking release and matching-host gate, and
  retained exactly seven tarballs in artifact `9264624493`;
- the six platform packages were published interactively first and
  `@opum-ai/lore` was published last, using only those untouched workflow
  tarballs; no local rebuild or repack was used;
- anonymous npm metadata reports `@opum-ai/lore@0.3.0` and all six platform
  packages as public; every registry shasum matched the successful publish
  result and every registry record carries SHA-512 integrity metadata;
- a clean anonymous registry install selected
  `@opum-ai/lore-darwin-arm64@0.3.0`, and the installed `lore --version`
  returned `0.3.0`; and
- the private `opum-ai/lore-cli` repository has a non-draft, non-prerelease
  GitHub Release for `v0.3.0`; keeping the repository private does not affect
  the seven public npm packages.

The exact workflow artifact SHA-256 values were:

| Package | SHA-256 |
|---|---|
| `@opum-ai/lore` | `45d718c79721d716a96f3a21f88f822a774211b76ac401acad44424b63bac3ae` |
| `@opum-ai/lore-darwin-arm64` | `92e2a44fd4689323d79e3a711d6d1fd2e952481d8d11d649f31afc4ee7aacb31` |
| `@opum-ai/lore-darwin-x64` | `999eeadea9921528e015ec700b2011af3d412002adb93862f61a12b6062ff1cd` |
| `@opum-ai/lore-linux-arm64` | `2b4f9d867c31afb3e871793eaf392ce0b0851776e2ce3650d79476344110416b` |
| `@opum-ai/lore-linux-x64` | `34977a9b71d6d8a01a4712924606646f64bffb1f31fbdc8bcd7f1bf1dc36177a` |
| `@opum-ai/lore-win32-arm64` | `6270f62178d657a5b48ea34bc194f745b742d888625b335e7fce0be66711eabb` |
| `@opum-ai/lore-win32-x64` | `e9337b94b4c55bcbe12af2bbd25f72a5eaa4602b114b0377085ab5939528be14` |

The repository owner explicitly authorized interactive publication of `0.3.0`
while the repository remains private. LCLI-278 remains `To Do`: future
automated `publish: true` dispatches are still prohibited because the
`release` Environment has no effective required-reviewer protection rule.

LCLI-253 is `Done`: Lore now requires the published JSON-capable Backlog.md
release at or past `1.49.0`. That closes the upstream dependency gate but does
not publish Lore itself.

### Evidence required to call Lore released

Treat a Lore version as released only when all of these observations agree:

1. every package manifest and launcher pin uses the same non-placeholder
   version;
2. an immutable Git tag identifies the exact source commit;
3. release workflow evidence identifies the exact artifacts built from that
   commit;
4. all seven expected npm packages exist at that version;
5. a clean registry install executes and reports that exact version; and
6. the owner gate for that publication path is satisfied. For `0.1.0`, that is
   the recorded authorization for interactive publication; automated releases
   additionally require LCLI-278 to be resolved.

Planned commands, passing dry runs, package tarballs, an open pull request, or
a release checklist are readiness evidence only. None independently proves
public availability.

### Owner records

- [ADR-0001](../adr/0001-runtime-build-distribution.md) owns the distribution
  architecture.
- [Lore design](../specs/lore-design.md) owns the end-to-end CLI design.
- [Release publishing](../runbooks/release-publishing.md) owns the operating
  procedure.
- LCLI-253 owns the published Backlog.md dependency migration evidence.
- LCLI-278 owns the unresolved repository-administration control.
- LCLI-296 owns the historical `0.1.0` workflow, registry, Trusted Publisher,
  install, and GitHub Release evidence.
- LCLI-313 owns the `0.1.1` workflow, seven-package registry, install, and
  GitHub Release evidence.
- LCLI-321 owns the historical `0.2.0` workflow, seven-package registry,
  install, and GitHub Release evidence.
- LCLI-332 owns the `0.3.0` knowledge-adoption workflow, seven-package
  registry, install, and GitHub Release evidence.
- LCLI-543 owns the `0.8.0` release record, including the handoff notes
  written while its publish was in flight.
- LCLI-567 owns the `0.9.0` post-publish record.
- The [Lore CLI handover](https://github.com/opum-ai/lore-cli/blob/daab2eb45febe9dec511c9161ff3cccdd8e89b21/docs/runbooks/lore-cli-handover.md) routes a fresh
  session to these live sources without copying a task cursor.
