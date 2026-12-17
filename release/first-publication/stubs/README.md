# First-publication reservation stubs

Seven `0.0.0` packages that reserve the opum-context npm names before the first
`1.0.0` release candidate is staged (OCTX-922, DEC-325 option A). A package's
first publish sets `latest` whatever dist-tag is used, so without a prior
release the promotion tool refuses the rc as a prerelease prior, or leaves the
rc on `latest` for a held launch.

| directory | package name |
| --- | --- |
| `context/` | `@opum-ai/context` (launcher; bin prints the reservation notice and exits 1) |
| `context-darwin-arm64/` | `@opum-ai/context-darwin-arm64` |
| `context-darwin-x64/` | `@opum-ai/context-darwin-x64` |
| `context-linux-arm64/` | `@opum-ai/context-linux-arm64` |
| `context-linux-x64/` | `@opum-ai/context-linux-x64` |
| `context-win32-arm64/` | `@opum-ai/context-win32-arm64` |
| `context-win32-x64/` | `@opum-ai/context-win32-x64` |

`@opum-ai/lore` already holds a plain `latest` and is not stubbed here.
`@opum-ai/tasks` belongs to opum-tasks.

Tarballs are build artefacts and are not committed. Pack them, verify their
hashes and print the exact operator commands with:

```
node scripts/pack-first-publication-stubs.mjs
```

The procedure the operator follows on 18 December is
[docs/runbooks/first-publication-stubs-for-the-opum-context-npm-names.md](../../../docs/runbooks/first-publication-stubs-for-the-opum-context-npm-names.md).
