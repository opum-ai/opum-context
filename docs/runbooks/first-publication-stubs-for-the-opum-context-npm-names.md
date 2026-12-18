---
type: Runbook
title: First-publication stubs for the opum-context npm names
tags:
  - npm
  - release
  - first-publication
  - stubs
summary: Reserve seven opum-context npm names at 0.0.0 so the first 1.0.0 promotion records a plain prior latest (DEC-325 option A).
timestamp: 2026-12-17T22:18:24.000Z
---

# First-publication stubs for the opum-context npm names

## Purpose

Give the first `1.0.0` promotion of `@opum-ai/context` a plain prior `latest` to
record. A package's **first** publish sets `latest` whatever dist-tag is used,
so staging `1.0.0-rc.N` onto a name with no prior release would leave an rc on
`latest`; promotion then refuses it, because a promotion records a plain
`X.Y.Z` prior. Publishing `0.0.0` first leaves `latest` on a plain release, and
the existing promotion path needs no change.

This runbook prepares the operator's sitting (DEC-325 option A, accepted by the
operator). It is executed by the operator first-party on 18 December.
**Publishing is tier 3**: no agent runs these commands, no agent logs in to npm,
and no credential leaves the operator's own session.

`@opum-ai/lore` (the alias) already holds a plain `latest` and is not stubbed.
`@opum-ai/tasks` belongs to opum-tasks and is not in this runbook.

## Prerequisites

- A clean checkout of `origin/dev` containing this runbook and
  `release/first-publication/stubs/` (OCTX-922).
- The operator's own npm login as a member of the `@opum-ai` scope. Do not
  hand an agent a token; the login is the operator's.
- **The package-qualification toolchain, checked before packing.** Node and npm
  must be the package-qualification toolchain pinned by `release.yml:774-788`:
  node 24 (`node-version: 24.21.0` at line 774) and npm 12.2.1 (`npm@12.2.1`
  at lines 786 and 788). This is not the DEC-331 publish job's pin, which is
  node 24.24.0 and npm 12.2.3 (`release.yml:2047`, `:2361`, `:2429-2437`). Run:

  ```
  node --version && npm --version
  ```

  It must read `v24.x` and `12.2.1` before packing. The hashes below were
  measured with **node v24.22.2 and npm 12.2.1**. A different toolchain may
  produce different tarball bytes — npm 10 packs with an older tar format —
  so if the versions differ, **stop and re-measure** rather than publishing a
  hash that does not match this runbook. The pack script checks per-host
  reproducibility itself, but not against this table. The hashes below are
  unaffected by the publish job's different pin: they reproduce identically on
  the publish toolchain too.

## Scope: all seven names confirmed

DEC-325 names the root launcher, and its amendment **(a2)** extends the
reservation to every name in the module's release set that has no plain
`latest`: the launcher and its six platform packages, 7 names for Tasks and 7
for Context, 14 in all. That is exactly the set `RELEASE_PACKAGES` in
`scripts/pair-receipt.mjs` requires a plain prior for, so all seven publish
and deprecate lines below are confirmed by DEC-325 (a2).

## Steps

### 1. Pack and verify the tarballs

First confirm the package-qualification toolchain reads `v24.x` and `12.2.1`
as Prerequisites require: run `node --version && npm --version` and stop and
re-measure if it differs. Then, from the repository root, pack into a directory
outside the repository (tarballs are build artefacts and are never committed):

```
node scripts/pack-first-publication-stubs.mjs --out <tarball-dir>
```

The script packs every stub **twice**, refuses if the two tarballs differ, and
compares its own hash against the integrity npm reports. Before packing it
refuses a stub that declares `dependencies`, `optionalDependencies` or any
`scripts` key, and it refuses a tarball whose file list is not exactly
`package.json`, `README.md` and — for the launcher — `bin/opum-context.cjs`, so
a lifecycle hook or a stray file cannot ride the reservation. It prints each
tarball's path, its `sha512` integrity and the exact commands below.

Each tarball must match the recorded hash before anything is published:

| package | sha512 integrity |
| --- | --- |
| `@opum-ai/context-darwin-arm64` | `sha512-fGAVI5pmP5orSY25TMcyKLRLv27PCkhmIyWLIUYLWLBYi7BWwqGiQ48i/XKJ8Rw+dr8eWsYoqJKygJCA70QTGA==` |
| `@opum-ai/context-darwin-x64` | `sha512-Jt6gIdKvOFptxxGm1E/rmHZnG52QQ0Q9SNOYfU2gdzWF+iwCCM+xmYtbt0Zy3NTuAtK7NSCYIgrX04pjzf52ZQ==` |
| `@opum-ai/context-linux-arm64` | `sha512-QFmR/5a/MJrfwbPd1yF73IO2LyyiAjOY509SHgfB5Srrh4LuAIWZ3DM3F6DEauctYh2CPJKKjtbvF1rcgtgDvg==` |
| `@opum-ai/context-linux-x64` | `sha512-V/OdWHtnXz8Y/DI1ip50wr/17Zga+fYkR41cOydtJq4d+g/g4TPi20MMxOL8xQZSrO6Fm4xcmNsXd09lzfFmtA==` |
| `@opum-ai/context-win32-arm64` | `sha512-bFDOfFXkliVzRfCMOLbb1VJrx2w9Kxpcbsi1KJGGaUNImIYX7tgfXsn3bLfH8s+n+qz1Grbb+y2xy7V6tbkO6g==` |
| `@opum-ai/context-win32-x64` | `sha512-gbPu30IZcyV11yYOwE3HrsiTfDOM8O2Umtu4fMFGB4yuNFqe/gX3AkHLJ6XEEP3+vVbFy9B6m0g7/GAuDJHb1g==` |
| `@opum-ai/context` | `sha512-cGViT/8iBliHViSxKxeoYar4zfFCoZd9XU9dX4OZaJX1SpjTUnTOS8B3JK1ApTZlDJb8q8AojXHhJ+L+BSrRWQ==` |

A hash that differs from this table means the tarball is not the artefact this
runbook describes: **stop and report, do not publish.**

### 2. Log in

```
npm login
```

This is the operator's own credential step. If the account requires two-factor
authentication, add `--otp <code>` to each publish below.

### 3. Publish, platforms first, launcher last

Each publish is the same shape, with `--access public`, `--tag latest` and the
registry pinned to the one the release tooling reads:

```
npm publish <tarball-dir>/opum-ai-context-darwin-arm64-0.0.0.tgz --access public --tag latest --registry=https://registry.npmjs.org/ --@opum-ai:registry=https://registry.npmjs.org/
npm publish <tarball-dir>/opum-ai-context-darwin-x64-0.0.0.tgz --access public --tag latest --registry=https://registry.npmjs.org/ --@opum-ai:registry=https://registry.npmjs.org/
npm publish <tarball-dir>/opum-ai-context-linux-arm64-0.0.0.tgz --access public --tag latest --registry=https://registry.npmjs.org/ --@opum-ai:registry=https://registry.npmjs.org/
npm publish <tarball-dir>/opum-ai-context-linux-x64-0.0.0.tgz --access public --tag latest --registry=https://registry.npmjs.org/ --@opum-ai:registry=https://registry.npmjs.org/
npm publish <tarball-dir>/opum-ai-context-win32-arm64-0.0.0.tgz --access public --tag latest --registry=https://registry.npmjs.org/ --@opum-ai:registry=https://registry.npmjs.org/
npm publish <tarball-dir>/opum-ai-context-win32-x64-0.0.0.tgz --access public --tag latest --registry=https://registry.npmjs.org/ --@opum-ai:registry=https://registry.npmjs.org/
npm publish <tarball-dir>/opum-ai-context-0.0.0.tgz --access public --tag latest --registry=https://registry.npmjs.org/ --@opum-ai:registry=https://registry.npmjs.org/
```

All seven lines are confirmed by DEC-325 (a2).

**After each publish, before running the next one**, compare the `integrity:`
line npm prints with the hash for that tarball in the table above. A mismatch
means the registry did not receive the bytes this runbook describes: stop,
publish nothing further, and report.

### 4. Deprecate each reserved version

The deprecation text is the notice the launcher prints:

```
npm deprecate @opum-ai/context@0.0.0 'not released yet; install @opum-ai/lore' --registry=https://registry.npmjs.org/ --@opum-ai:registry=https://registry.npmjs.org/
```

and, for each platform name:

```
npm deprecate @opum-ai/context-darwin-arm64@0.0.0 'not released yet; not installable on its own - install @opum-ai/lore' --registry=https://registry.npmjs.org/ --@opum-ai:registry=https://registry.npmjs.org/
npm deprecate @opum-ai/context-darwin-x64@0.0.0 'not released yet; not installable on its own - install @opum-ai/lore' --registry=https://registry.npmjs.org/ --@opum-ai:registry=https://registry.npmjs.org/
npm deprecate @opum-ai/context-linux-arm64@0.0.0 'not released yet; not installable on its own - install @opum-ai/lore' --registry=https://registry.npmjs.org/ --@opum-ai:registry=https://registry.npmjs.org/
npm deprecate @opum-ai/context-linux-x64@0.0.0 'not released yet; not installable on its own - install @opum-ai/lore' --registry=https://registry.npmjs.org/ --@opum-ai:registry=https://registry.npmjs.org/
npm deprecate @opum-ai/context-win32-arm64@0.0.0 'not released yet; not installable on its own - install @opum-ai/lore' --registry=https://registry.npmjs.org/ --@opum-ai:registry=https://registry.npmjs.org/
npm deprecate @opum-ai/context-win32-x64@0.0.0 'not released yet; not installable on its own - install @opum-ai/lore' --registry=https://registry.npmjs.org/ --@opum-ai:registry=https://registry.npmjs.org/
```

### 5. Verify anonymously that the published bytes are the reviewed bytes

Every name must read `latest` on `0.0.0`:

```
curl -fsS 'https://registry.npmjs.org/-/package/@opum-ai%2fcontext/dist-tags'
```

Expected: `{"latest":"0.0.0"}`. Repeat for each platform name, for example:

```
curl -fsS 'https://registry.npmjs.org/-/package/@opum-ai%2fcontext-darwin-arm64/dist-tags'
```

Then read back the published integrity of each reserved version and compare it
with the recorded hash:

```
npm view @opum-ai/context@0.0.0 dist.integrity --registry=https://registry.npmjs.org/ --@opum-ai:registry=https://registry.npmjs.org/
```

Run it for all seven names. Each output must equal the `sha512` in the table
above. Then confirm the deprecation text is visible:

```
npm view @opum-ai/context@0.0.0 deprecated
```

Record, on OCTX-922, each name's `dist-tags` read, its `dist.integrity` match
and its `deprecated` text. Only then is the reservation complete.

## What this does not do

- It does not change promotion code. `scripts/promote-latest.mjs` records the
  `0.0.0` prior exactly as DEC-325 says; the first `1.0.0` promotion is the
  verification that it succeeds with that prior.
- It does not unpublish anything. A registry name, once reserved, stays
  reserved; withdrawing a reservation is a new decision, not a rollback step.

## Rollback

There is none at this layer, by design. The stubs are cheap and permanent
history entries; the irreversible action is the publish itself, which is why it
sits in the operator's sitting. If a name was reserved with the wrong bytes,
report it rather than unpublishing: npm's unpublish window and the scope's
history make removal a new decision (tier 3), not a runbook step.
