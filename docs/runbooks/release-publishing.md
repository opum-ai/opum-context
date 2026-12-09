---
type: Runbook
title: Release publishing
tags:
  - release
  - npm
  - ci
summary: How to stage a DEC-331 release, have it approved, verify it, and (once it lands) promote it from CI.
timestamp: 2026-12-09T23:40:00.000Z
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
CI as well (DEC-331 (a2), OCTX-838) and is **not available yet** — see
[Promotion](#promotion-ruled-not-yet-available).

The packages, in the order a release handles them:

| # | Package | Role | Handled by |
|---|---|---|---|
| 1-6 | `@opum-ai/context-<platform>` | six native platform packages | `release.yml`, staged at X |
| 7 | `@opum-ai/context` | the launcher, staged at **X-rc.N** | `release.yml` |
| 8 | `@opum-ai/lore` | the alias, staged at **X-rc.N** | `release-verify.yml`'s `stage-alias` (OCTX-837) |

The first seven are staged by the release run. The eighth is staged by the
post-approval verify workflow, after the module's bytes have been verified. The
**X** launcher and the **X** alias are carried in the build artifact and are
never staged by either run: they are what a promotion will publish.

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
3. **The stage-only token.** Create an npm token that can stage but not publish
   plainly (Bypass 2FA off), and store it as **`NPM_STAGE_TOKEN`, an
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

## The release path

### 1. Prepare the version

Bump the version in the manifests the release touches (`package.json`, the six
`npm/<platform>/package.json`, and `npm/lore-alias/package.json`) in one PR.
The release run's parity and version gates refuse a mismatch; the alias manifest
must pin `@opum-ai/context` at exactly its own version.

### 2. Dispatch the staging run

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

### 3. Approve the staged versions

On npmjs.com, open the stage for this release and **approve** the seven staged
versions with 2FA. Approval is what makes them live at their versions; it does
not move `latest`.

- **Reject** instead if the build is wrong. A rejected launcher version is
  re-staged by dispatching `release.yml` again with the next `launcher_rc`
  (X-rc.N+1); a rejected platform package needs a new X, because every rc pins
  its platforms at X.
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
- confirms the publish job under its exact rendered name concluded `success`;
- waits, within one shared window (`REGISTRY_WINDOW_SECONDS`, default 1800),
  for the staged versions to become visible on the registry read API, and
  compares each visible package's `dist.shasum` against the tarball this release
  staged — bytes, not just version strings. A visible mismatch fails; a package
  still propagating only warns, because the publish is already done;
- reads the **attestations** (G3) with `--require-attestations` and the
  positive control `@opum-ai/lore@0.6.0`; an absent attestation is a failure,
  not the old warning.

### 5. Stage the alias

`release-verify.yml` has a sibling job, `stage-alias` (OCTX-837), which runs
after `verify` and stages the **eighth** package, the `@opum-ai/lore` alias at
X-rc.N, with `--tag release-candidate`.

It refuses, in this order: any ref but `main`; a missing or placeholder token;
an artifact it cannot download; an alias tarball that is not `@opum-ai/lore` at
exactly the launcher version verify confirmed, or that does not pin
`@opum-ai/context` at exactly that version; a version already staged or already
on the registry. It checks out no code — it reads the tarball — and it is the
only job in that workflow holding a credential, which is why its gate is
`needs: verify`. The operator approves the staged alias on npmjs.com with 2FA,
the same way as the module's packages.

### Promotion (ruled, not yet available)

Promotion to `latest` is ruled by **DEC-331 (a2)** to move into CI as a
`release-promote.yml`: a credential-free gate job, the six platforms moved by
`npm dist-tag add`, the launcher X staged with `--tag latest`, and the alias X
staged with `--tag latest` only after a consumer-side read confirms
`@opum-ai/context@X` resolves; a `finalize` job with `contents: write` and no
npm credential; and **no automatic rollback**. The gate carries the
`aliasSubstitution` comparison from the opum-cli-e2e receipt.

It is **not built yet**: OCTX-838 carries the re-scoped plan, and it cannot land
until opum-cli-e2e ships `aliasSubstitution` in a real receipt (producer first).
Until it lands, `scripts/promote-latest.mjs` is untouched and the only promotion
path is the one G1 permits; do not invent a manual promotion procedure here.

## Failure and recovery

- **A staging run failed partway.** Prefer **Re-run failed jobs**, not
  **Re-run all jobs**, on the same run: the failed-jobs re-run reuses that run's
  `npm-packages` artifact, so the packages already staged are this run's bytes.
  "Re-run all jobs" re-runs `package` and overwrites the artifact with a
  rebuild. A fresh dispatch is also possible at the same version; the stage
  checks refuse anything already staged or published, so nothing is stitched
  together from two builds.
- **The verify run finds a missing artifact.** `release.yml` uploads
  `npm-packages` with `retention-days: 30`. Past that the artifact is gone, and
  no re-run recovers it: reject the staged versions and re-dispatch the release
  with the next `launcher_rc`.
- **A version is already staged.** Staging it again is not a resume. Approve or
  reject it on npmjs.com; if it was rejected, use the next `launcher_rc`.
- **A version is already on the registry with the same bytes.** That is a
  resume only as those bytes; the staging checks compare `dist.integrity` and
  skip only an exact match.
- **Never unpublish.** A published version is immutable for the purpose of this
  procedure; a bad one is superseded by a new X (platform) or deprecated.

## Provenance and attestations

Every staged package is staged with `--provenance`, so approval publishes an
attestation tied to the release run's commit. The verify run's G3 gate reads
them from the registry and **fails** when one is absent, with a positive control
in the same run proving the reader works.

Known history, recorded here so it is not mistaken for tampering:

- releases before `0.6.1` carry provenance links to commits destroyed by the
  2026-09-10 history rewrite — the links are expected to dangle;
- `0.6.1` and `0.6.2` carry **no** attestation at all;
- a check of a destroyed SHA in a **local clone** can wrongly pass, because the
  local object store may still hold it; verify against the registry, not a
  clone.

Under DEC-331 the **X** launcher is not published by the release path at all;
the promotion ruled by DEC-331 (a2) is what will stage it with `--provenance`
when it lands. Until then there is no X launcher from this path to attest.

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
- **Promotion rollback** (for when DEC-331 (a2) lands): dist-tags only, never
  unpublish, and **never automatic**. The promotion run records and prints the
  restore lines for a human; nothing in CI reverses a move by itself. The
  operator-machine script that performs this today, `scripts/promote-latest.mjs`
  `--rollback`, refuses unsafe records and is idempotent; it is untouched until
  G1 passes, then retired.
- **A GitHub Release that a promotion cut**: rolling `latest` back does not
  touch the GitHub Release. Delete nothing; mark the prior release latest again
  by hand (`gh release edit v<prior> -R opum-ai/opum-context --latest`), and the
  same-version promotion will re-mark `v<version>` when it succeeds.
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
publishing plus a post-approval verify run.

The step-by-step OIDC walkthrough is deliberately **not** reproduced here: a
procedure a reader could follow today would publish outside DEC-331. The full
pre-rewrite text is preserved in git at commit
`baed73763273f5886afbc8d98159d4715e89c0bd`
(`git show baed737:docs/runbooks/release-publishing.md`), the last revision that
carried it.
