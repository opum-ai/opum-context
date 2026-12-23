---
type: Runbook
title: Move a bundle to OKF 0.3
description: How to move an existing Lore bundle to OKF 0.3 explicitly, verify it with check --strict, and go back with git.
tags:
  - runbook
  - okf
  - okf-0.3
  - migration
summary: Steps to move a bundle to OKF 0.3 in Lore 1.0.0, verify it with check --strict, and go back with git.
timestamp: 2026-12-22T00:00:00Z
---

# Move a bundle to OKF 0.3

If `opum-context` is not found, use `lore`, the name of the older package, with the same arguments.

A repository from before 1.0.0 keeps these files in `.lore/` until `opum-context migrate` moves them to `.opum/context/`.

Lore 1.0.0 reads and writes a bundle as OKF 0.3 when the bundle declares it.
New bundles still start on OKF 0.2 (`okf_version: "0.2"`, DEC-317 (a67)), and no
command moves a bundle without asking. Lore has no command that moves a bundle
from 0.1 to 0.2 either, so these steps cover both: every change below is an edit
you make, apart from what `sync` regenerates.
The rules are in [OKF conformance](../reference/okf-conformance.md) and
[OKF 0.3](https://github.com/open-knowledge-format/open-knowledge-format)
§4, §5, §6, §8, §9, and §11.

## Before the first edit

1. Finish and commit all other work, until `git status --porcelain` prints
   nothing.
2. Make a branch for the move with `git switch -c okf-0.3`, and do every step on
   it.
3. Run `opum-context check --strict` and resolve what it reports on the current
   version, so a new warning is visible as a migration effect. Leave the
   `status` and `timestamp` findings: step 4 handles them.

## Steps

1. **Set `okf_version = "0.3"` in the profile.** In `.opum/context/profile.toml`,
   change `[profile] okf_version` from `"0.2"` (or `"0.1"`) to `"0.3"`. If the
   repository has no profile file, the built-in profile follows the bundle's
   declared version, so there is no file to edit. If the repository has
   committed schema files, either edit can make them stale — changing the
   profile's version or declaring `"0.3"` in the root index alone (step 2) does
   too: `opum-context check` then reports `schema-drift` naming
   `schema export`. Run `opum-context schema export` and commit the regenerated
   schema files after either edit.
2. **Set the root index to `"0.3"` and remove its `type`.** In the bundle-root
   `docs/index.md`, quote the version: `okf_version: "0.3"`. Remove `type` from
   that frontmatter: on OKF 0.3 every `index.md` and every `log.md` is a
   reserved file and not a concept (§3.1), and the root index carries
   `okf_version` plus optional `title`, `description`, and `license` (§8.1). Keep
   its other frontmatter and prose. Remove the frontmatter from every index below
   the bundle root (§8). No other file declares `okf_version`.
3. **Change `superseded_by` and internal source paths to `/x.md`.** On OKF 0.3 a
   path field without a leading `/` resolves from the directory of the page that
   holds it, not from the bundle root (§6, §6.2). Rewrite every in-bundle path
   in `resource`, `sources[].resource`, `computation`, `executor.resource`,
   `attester.resource`, and `superseded_by` as a bundle-root path such as
   `/metrics/gross-margin.md`, or as the correct page-relative path. A
   `superseded_by` holds one path (§5.4). Leave Lore's own fields as they are:
   `specs`, `supersedes`, and `relations[].target` stay bare concept ids. Source
   `id`s (the footnote join keys) stay as they are too. External URLs, URNs, and
   scope descriptions are not paths and are not changed. URL-encode spaces and
   other reserved characters (§6); paths are case-sensitive. A path that points
   at a concept is a graph edge (§6.4); `resource`, `computation`,
   `executor.resource`, and `attester.resource` use the existing `sources` edge
   kind.
4. **Move the fields older bundles use differently.**
   - **`status` that holds task progress** (`todo`, `in-progress`, `done`, as
     0.1 wrote it on task-coupled pages). On 0.3 `status` is the lifecycle on
     every type (§5.4): such a value is not `stable`, is kept as written, and
     only warns. If your profile declares its own `status` list and the value is
     not in it, the page fails instead. Remove the line, or write the lifecycle
     you mean (`draft`, `stable`, or `deprecated`). Do not copy the value into
     `lore_task_status` by hand: `sync` in step 6 writes that key from the
     tracker for pages with tasks.
   - **`timestamp`.** On 0.3 it is a legacy key that warns on every page that
     has it, so `check --strict` fails. Replace it with
     `generated: { by: "<who wrote it>", at: "<the same value>" }` (§5.2), or
     delete it. `by` names whoever wrote the page: a person as `human:<id>`, a
     process as `process:<id>`, or a tool or agent as `<name>/<version>` (§7).
     Add `generated` only if the page does not already have one: a second
     `generated` key is a duplicate key, an error in YAML (§4). `at` is a date,
     or a date-time with `Z` or an offset.
5. **Leave other values you do not mean to change alone.** An unquoted `yes`,
   `no`, `on`, or `off` is read as text on OKF 0.3 and warns; it is not converted
   and an edit elsewhere leaves its bytes alone. No value is ever converted and
   written back. In 0.3 a page fails only on a rule the project itself wrote or
   on a rule that the OKF text makes an error; Lore's own rules advise.
6. **Run `opum-context sync` once.** It regenerates the managed index listing
   and `log.md` in the 0.3 form (a dated log with `## YYYY-MM-DD` headings,
   newest first, no frontmatter, §9; index lines carrying each concept's
   `description`, falling back to `summary`; an `index.md` without Lore's
   markers is left alone). If `log.md` contains lines Lore did not write, sync
   leaves the file unchanged and warns, naming the file and the first such line;
   that log is not reported as updated.
   - Frontmatter in any `log.md`, and a `##` heading that is no date, **must**
     go: with them the bundle does not conform (§9, §11.1). Remove those lines
     yourself. Leave the old `## <folder>` headings Lore wrote for sync: do not
     delete a folder heading by hand, because its entries would lose their
     folder. If sync leaves the log unchanged because of other lines, move or
     remove those other lines and run sync again; it converts the folder
     headings to date headings and keeps each entry's folder.
   - Other lines Lore did not write are your choice. Remove or move them if you
     want sync to manage the log.
7. **Run `opum-context check --strict`.** On OKF 0.3 a broken body link is a
   warning naming the page, line, and target; `check` prints the number of
   broken links in its summary, and `--strict` exits 6 on the warning. CI uses
   `opum-context check --strict` for a 0.3 bundle so broken links gate. A link
   that resolves outside the bundle is never read from disk (§6, §11.2) and is
   not reported as broken. A project's own rule that forbids broken links still
   decides. Fix what it reports, then run steps 6 and 7 again. Other warnings you
   may see:
   - `tags` written as text reads as one tag; write a list.
   - A date-time without `Z` or an offset is malformed and is kept as written.
   - A `.md` file without `type` is not a concept and is skipped.
   - Several `superseded_by` values warn; keep one path.
8. **Review and commit.** Only once the check is clean, review the changed files
   and commit them.

Pages created later in a 0.3 bundle use the 0.3 form (`description` as the
summary, `generated` provenance); no later step converts an existing value.

Every command checks what can refuse before its first write: a command that
refuses during those checks has changed nothing. A failure after its writes
begin — a tracker edit or commit failing after the documentation files are
written — leaves those written files in place; fix the cause and run the command
again. If a key edit refuses because the page's YAML has a shape the editor
cannot change safely, fix that page by hand and run the command again.

## Going back

- **Before the move is merged:** commit what is there on the `okf-0.3` branch,
  then `git switch` to the branch you came from. Changed, staged, and new files
  stay on `okf-0.3`, and nothing is lost.
- **After it is merged:** `git revert` the commit that brought the move in.
  If that commit is a merge commit, use `git revert -m 1 <commit>`. Later
  changes to `log.md` may conflict with the revert; resolve them in `log.md`
  and run `opum-context sync`.
