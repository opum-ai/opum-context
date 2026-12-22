# Test fixtures (LORE-13)

Committed fixture sets used by the golden-fixture suites.

## `snapshot/` — retained projection history

`v1.json` contains the canonical before/after retained facts shared by snapshot comparison,
provenance, CLI, and offline explorer conformance tests.

## `okf-bundle/` — sample OKF bundle (AC#1)

A real, walkable OKF bundle exercised by `test/okf-fixture.test.ts`:

- One **clean** concept per known type in the built-in profile
  (`Epic`, `Story`, `Spec`, `ADR`, `Runbook`, `Reference`, `Constitution`, `Constants`, `Attested Computation`) — the coverage assertion fails if a
  type is added without a fixture.
- A `broken/` wing of deliberately malformed concepts, each tripping one representative finding of
  the real `lore validate` / `lore check` engines: missing `type`, a mistyped known field, a missing
  required section (validate **errors**); a missing `summary`, an unknown `type` (non-fatal
  **warnings**); a dangling internal link (check **error**); Obsidian-isms (check **portability
  warnings**).

These files live under `test/`, not the `docs/` bundle root, so `lore validate` / `lore check` on
the repo never scan them.

## `backlog-json/` — Backlog.md `--json` goldens (AC#2)

Real `{schemaVersion, kind, data}` envelopes captured from upstream, `--json`-capable Backlog.md
(`MrLesk/Backlog.md`, PR #790, published in the `backlog.md` version recorded in
`docker/e2e/Dockerfile`'s `BACKLOG_VERSION`) — one per kind (`task-view`, `task-list`, `search`).
`test/backlog-json-golden.test.ts` locks them to the schema of record
([`docs/reference/backlog-json-schema.md`](../../docs/reference/backlog-json-schema.md)) and asserts
they stay in canonical form.

**Do not hand-edit.** Regenerate with the recorder (needs a `backlog` binary on PATH at or past the
version pinned in `docker/e2e/Dockerfile`, e.g. `npm install -g backlog.md@1.49.1`):

```sh
bun test/support/record-backlog-goldens.ts
```

No redaction step is needed: unlike the retired fork's shape, upstream's envelope carries no
absolute, host-specific field — `task view`'s `path` is already project-relative. The recorder
canonicalizes to 2-space JSON, so regeneration against the same backlog state is byte-identical.

## `quest-cli/` — quest-cli's own version-parity rule, verbatim (LCLI-613)

`version-parity.mjs` is quest-cli's `scripts/qualification/version-parity.mjs` exactly as it stands
at quest-cli `main` `eb1d9f46` (introduced by commit `481f4654`, opum-ai/quest-cli#308): git blob
`249c28dc19525d17f799cfd0ec9d0481998d62a6`. `test/version-parity.test.ts` re-derives that blob id
from these bytes, so an edit here fails the suite instead of quietly changing the oracle, and then
runs quest's rule and lore's `scripts/version-parity.mjs` side by side over the same inputs:
Article 3 clause 6 says the two publishers enforce ONE rule, and this is what measures it.

**Do not hand-edit.** To refresh after quest-cli changes its rule, fetch the file by ref and update
the blob id in the test in the same commit:

```sh
gh api 'repos/opum-ai/quest-cli/contents/scripts/qualification/version-parity.mjs?ref=main' \
  -H 'Accept: application/vnd.github.raw' > test/fixtures/quest-cli/version-parity.mjs
```

## `lcli639/` — the pre-LCLI-639 `github-release.mjs`, verbatim

`github-release.pre-change.mjs` is `scripts/github-release.mjs` as it stood before LCLI-639 —
`git show fee53bc6:scripts/github-release.mjs`, git blob `6dde69ea5a2ea92ce42c91f4981d00dccab8eeb2`
(dev's tip when the change branched; the same tree as `0305ca90^`). A provenance header sits above
the original first line, and `test/lcli639-release-notes-from-tagged-commit.test.ts` re-derives that
blob id from the bytes below the header, so an edit here fails the suite instead of quietly changing
the oracle.

That module reads the release notes from the checkout it runs in (`changelogPath`), which is the
defect LCLI-639 fixed: the control runs the same end-to-end fixture against it and asserts the
working-tree `CHANGELOG.md` edit DOES become the release body. A control that cannot reproduce the
defect cannot vouch for the test that catches it.

It is vendored rather than re-resolved from git at test time on purpose: this repository's CI
checks out at depth 1, so `git show <old sha>:<path>` fails there, and a control that skipped would
prove nothing.

## `okf-old-bundles/` — bytes old OKF bundles are written with

`golden.json` records the exact `docs/` changes produced by `sync`, `rename`, `supersede`,
`link` and `new` on OKF `0.2`, OKF `0.1` and versionless bundles. It was recorded at commit
`5592a844632fefa60f689b5b1470110006b738cb` with `src/` unchanged, freezing the bytes old bundles
must keep when OKF 0.3 changes how bundles are read and written.

**Do not hand-edit.** Regenerate it with the recorder:

```sh
bun run test/support/record-okf-old-bundles.ts
```

A difference means the behaviour for an old bundle changed, which needs a decision and not a new
recording.

`bundle-table.json` records what `check` and `validate` printed on old bundles with the source of
commit `ce91cda`, before OKF 0.3 reached their page rules: for each command, arrangement and call of
`test/support/okf-bundle-table.ts`, one digest (`digestOf`) for each fault, in the order of `FAULTS`.
`test/okf-bundle-table.test.ts` compares with it. A new row or fault is recorded by passing the
commands of that commit to `runCommand`.
