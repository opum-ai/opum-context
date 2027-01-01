# Changelog

All notable changes to this project are documented here.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [1.0.3] - 2027-01-01

### Changed

- **Jira still works in this version, and `init` no longer offers it.** Jira support ends with Opum Context 1.1.0. Opum Tasks is the tracker from then on. `--tracker jira`, `--jira-profile` and `--jira-project` still work, a repository configured for Jira still shows it in the wizard, and a run that uses the Jira backend prints "Jira support ends with Opum Context 1.1.0. Opum Tasks is the tracker from then on." once on stderr. In the JSON answer of `init`, `package` is empty for Jira, because no package is recommended anymore; an empty value means there is nothing to install.
- Context asks Git with fixed settings: monitors, hooks, signature checks and content filters stay off while it reads. `migrate`, `sync` when it commits `backlog/`, and `init --migrate-backlog --remove-backlog` when it checks that `backlog/` is clean keep the filters and attributes in effect, so their answers match what Git stores and reports. A clean `backlog/` under a content filter or an `eol=crlf` rule is therefore still clean and is archived and removed, also in a fresh clone; an edited, staged or untracked file is still refused with exit `4`, with the migration left applied and `backlog/` kept — commit the change and run the command again to complete the removal. `query --across-refs` reads files as Git stores them, so a ref with documents under a filter such as Git LFS is reported as unread; pages marked `export-ignore` are not archived or searched, and `coverage` omits them while still reporting the ref as read, so remove the attribute from a page that should be searched. In a clone without older folders (`--filter=tree:0`), `sync` names the command that fetches them. `opum-context help --json` names this as `git: {"settings": "fixed"}`.

### Fixed

- **`migrate` leaves linked instruction files alone and refuses a linked `docs/` folder.** An instruction file that is itself a symbolic link (`CLAUDE.md`, `AGENTS.md` and the others) is left as a link. If it points at another regular instruction file inside the project, as in the common `CLAUDE.md -> AGENTS.md` layout, or at a page inside `docs/`, that file is rewritten there and the run stages the move and the rewrite; a link to a file outside the project never changes the outside file. When `docs/` is a symbolic link, `migrate` refuses before writing anything, exits `5` (`conflict`), names `docs`, and gives `cp -R docs/. docs.new && rm docs && mv docs.new docs` (or another free name) to replace the link with a copy of the directory it points at, and says to look at the copy and commit it (`git add docs && git commit -- docs/.`, which leaves other staged changes alone), then run `migrate` again; outside a Git worktree there is no commit step, and it says to look at the copy, then run `migrate` again; a link that points to nothing is named without a copy command.
- **`migrate` stops before a content filter would drop out.** If a tracked file under `.lore/` has a Git content filter that would not apply at the same file's new path under `.opum/context/`, `migrate` refuses before writing or moving anything, exits `5` (`conflict`), and names the file, the filter and the line to add to the `.gitattributes` beside the data folder, by its path from the repository top (`packages/x/.gitattributes`; at the top `.gitattributes`), such as `.opum/context/** filter=<name> diff=<name>`. It prints each line on a line of its own, for one affected file and the wildcard too: it prints that wildcard line only when every tracked file under `.lore/` has that one filter; otherwise it lists all of them, one exact line per affected file with its new path, quoted as needed, each on a line of its own, however many there are. A move by hand or a run cut off after the rename asks the same question before printing its `git add -A -- .lore .opum/context` command, and refuses the same way when a line is missing. Add the line or lines, commit them, and run `migrate` again; the migration then goes through and the index holds the filtered content. A `.gitattributes` file inside `.lore/` moves with the folder; files with no filter, or with `unset` or `unspecified` at both paths, are unchanged.
- **`sync`, `link`, `unlink` and `rename` do not overwrite a page that changed while they were running.** Before writing, each compares every page it will write with the raw bytes it was computed from (and `rename` checks the target is still free), also when a waiting `sync` run replays a stored write plan. If a page was edited, deleted or created in the meantime, the change is not overwritten: nothing is written, no task changes, the run exits `5` (`conflict`) and names the page, saying to run the command again; a waiting `sync` run whose stored plan no longer matches computes again instead. Raw bytes are compared, so a change that decodes to the same text is still seen; the next run keeps both the edit and the generated content. `sync` records the bytes it read for each page, then compares every page and its rollback copy with those bytes directly before writing; a waiting run compares again after collecting its rollback copies and computes again if anything differs. A difference writes nothing and records no plan for a waiting run.
- **`sync`, `link`, `unlink` and `rename` refuse to rewrite a page that isn't UTF-8 text.** Before writing anything, a page that would be rewritten whose bytes aren't valid UTF-8 is named; the run exits `6` (`validation`), says it isn't UTF-8 text and nothing was written, and says to save it as UTF-8 in your editor, then run the command again. Pages that are only read are not refused; `rename` writes page text, so it refuses such a page even when only its path changes.
- **`check` and `sync` name a lock file they cannot read and stop waiting at the usual limit.** A regular file at `<git-common-dir>/lore/advisory/check-sync.lock` that exists but cannot be read counts as held by an unknown run: it is never judged stale or deleted, the waiting line names its path and says to delete it when no other run is active, and at the 11-minute limit the run continues unlocked with one notice. A folder or symbolic link at that path is not a lock, so the run continues unlocked at once with one notice; remove it to restore the lock. A lock that could not be read and becomes readable again is handled like any other lock.
- **A result from another worktree is used only when the pages Git ignores under `docs/` are the same.** `sync` and `check` compare those pages when the run starts; if they differ, the run computes for itself instead of replaying the other worktree's result or write plan.
- **`init` adds its line to a `.gitattributes` in any encoding without changing the rest.** A file that isn't UTF-8 text keeps every byte.
- **`init` keeps Jira settings and handles `none` beside them clearly.** Running `init --tracker jira` again with the same profile and project — given as flags or taken from the stored table — keeps the whole `[tracker.jira]` table, including board, labels, issue type, workflow and comments. A first Jira setup writes the table as before, and a different profile or project writes a new one. `init --tracker none` while a `[tracker.jira]` table exists is refused before anything is written, with the validation exit code `6`; the message names `.opum/context/config.toml` and says to delete the lines from `[tracker.jira]` to the next table and run the command again. Selecting `quest` or `backlog` beside the table works as before.
- **`migrate` rewrites only real `$schema` values.** In a `.json` file, only a `"$schema"` key with a double-quoted value changes; a text string holding `$schema=…` or `$schema: …` stays as written and the file stays valid JSON. In `.yaml`, `.yml`, `.toml` and `.md` files the modeline changes only on a comment line; a double-quoted `"$schema"` key with a double-quoted value changes wherever it stands on a line when written with a colon, and only at the start of a line when written with `=` (TOML); the unquoted and single-quoted key forms change only at the start of a line, after `- ` or `{`. Text without such a double-quoted key and value, and a double-quoted YAML text holding `\n`, stay as they are. Opum Context 1.0.2 and older could leave a JSON file below `docs/` invalid when a text in it held such a line; `git diff` after the move shows it.
- **`migrate` keeps edits saved while it runs.** Before rewriting a file it reads the file again; if it changed since planning, `migrate` stops with exit `5`, puts back the files it already rewrote, and says to run `migrate` again. If a rewrite or the move fails, a completed write is put back only when it still holds exactly what `migrate` wrote; only the write that failed may still hold the beginning of it. A file changed by somebody else is left alone and named, with advice to compare it with `git diff`.

## [1.0.2] - 2026-12-28

### Added

- **A project can set a minimum version for writing** (OCTX-994): `[format] minimum = "1.3.0"` in `config.toml`, set by hand. An older version refuses to write (exit `6`) and writes nothing; `agents` and `cache clear` stay allowed; reading and `--dry-run` work, and `check` adds a warning. A test build such as `1.0.2-dev.5` counts as lower than `1.0.2`. A value that is not a full version stops writing too. So does a file that can't be read as TOML and shows a `[format]` setting. This holds back 1.0.2 and later only, **not 1.0.1 and 0.15.1**. No version of Opum Context writes the setting.
- **A settings file that can't be read is named** (OCTX-994). `query` and `read` add one warning on stderr and answer as before. Writing goes on as before, with one warning, unless the file shows a minimum version. Commands that need the settings fail as they did.

### Changed

- The `opum-context` command now looks up helper programs, such as git and Opum Tasks, outside the project folder; a project installation starts the Opum Tasks installed beside it. When it runs git, hooks find programs outside the project first; a hook that needs the project's version should name it by path.

- zod is updated to 4.6.7 (GHSA-mrhx-c7xc-m3w5); generated files stay the same, and no value that was accepted is refused now. Length limits count an emoji as one character instead of two, and an infinite number is named as `Infinity` in messages.

- **One unreadable page does not block `query` and `read`** (OCTX-993). A page whose frontmatter cannot be read or parsed is left out of the answer instead of failing the command: `query` prints the hits the healthy pages produced (an empty listing when there are none) and exits `6` with an error that names the broken page's file, field and problem — this is the one written exception to "stdout stays empty on failure", so **read the exit code, not only stdout**. `read` of a healthy page returns it, exit `0`, with one warning per broken page; `read` of the broken page itself keeps its old error, and an id that is not in the bundle keeps exit `3` with a hint naming the broken files. The `--json` envelopes of `query` and `read` carry `recordProblems`, with the broken pages listed in `unreadable`, only when a page couldn't be read; the content of a field is never repeated, `value` is always `null`, and a reason for an unreadable header never repeats text of the page. `sync`, `link`, `rename`, `check` and every other command still refuse a bundle with a broken page exactly as before.

- `check --external` no longer asks servers for compressed answers. A server that refuses such requests can now be reported as a dead link; this is still only a warning.
- The programs no longer send crash reports.

### Fixed

- **The both-folders refusal names what is only in `.lore/`** (OCTX-991). When both `.lore/` and `.opum/context/` exist, a write now refuses with the list of files that are only in `.lore/`, the list of those that differ between the two, and the by-hand steps to bring the first over, without replacing a file that is already there, and keep the `.opum/context/` version of the second. `migrate` carries the same lists and steps. A retained snapshot under `.lore/cache/snapshots/` is always listed; the rest of `.lore/cache/` is skipped. Links are listed, never followed. `.lore/` is called removable only when the two are separate folders and everything in it was read and found identical, or when it holds only a cache: never when either folder is a link or one lies inside the other, when `.lore/` holds a link, or when a folder could not be listed or changed meanwhile. A file whose place in `.opum/context/` is taken (by another letter case or accent form, for example) is listed as different; a dead link in the place of a file is listed as a broken link, not as different. Nor is it called removable when a file or folder at any depth is one and the same on both sides, or a link in `.opum/context/` leads into `.lore/`.
- **The reading warning names what is not shown** (OCTX-992). When both folders exist, a read still takes `.opum/context/`, and its stderr warning now names the count and the files that are only in `.lore/` — so a record no longer looks lost. The text shows at most five names; `--json` has all. When a folder can't be listed, the warning names it and the files already known to be only in `.lore/`. A failed read prints the warning too in text mode; with `--json` stderr stays one error object, and every `--json` read carries the same names in a `bothFolders` envelope key. A read compares no contents, so every form of the warning says to remove nothing.
- The published `@opum-ai/context` package.json no longer contains `patchedDependencies`, a setting that only the repository needs (OCTX-1002).

## [1.0.1] - 2026-12-26

### Fixed

- **A killed or empty Git answer is no longer read as "nothing there"** (OCTX-970). Where the result depends on the answer, the command ends with exit 2 or 6 and names the Git command. Where the result is complete without it, the command goes on and names the Git command in a warning, also with `--json`. In a bare repository `check` now ends with exit 6.

- Files that Git ignores are now recognised whatever letters their names contain. In earlier versions, an ignored Constitution file with an accented or other non-ASCII letter in its name or folder was not recognised, and `agents` could copy its rules into the agent instructions. If you have such a file, check CLAUDE.md and AGENTS.md, also in what you already committed.

## [1.0.0] - 2026-12-11

1.0.0 begins the version line that continues from `lore` 0.15.1. The pre-1.0 history follows in full below, under a heading naming the old product, because the version line continues (DEC-317 Q7). The `lore` command remains available through the `@opum-ai/lore` alias package, and the package itself still ships as `@opum-ai/context` with the `opum-context` executable.

### Added

- **OKF 0.3 support.** OKF 0.3 is read and written when a bundle declares it; new bundles stay on 0.2. Set `okf_version = "0.3"` in the profile to use it. A bundle that already declares `okf_version: "0.3"` is now judged and written by 0.3 rules; an unknown future version uses 0.3 rules with a warning. Nothing changes for OKF 0.1 and 0.2 bundles. A broken link is a warning in OKF 0.3, so CI should use `opum-context check --strict`.

- **A guide for moving a bundle to OKF 0.3.** [Move a bundle to OKF 0.3](https://github.com/opum-ai/opum-context/blob/v1.0.0/docs/runbooks/move-a-bundle-to-okf-0.3.md) gives the explicit steps for Opum Context 1.0.0, which reads and writes OKF 0.3 when a bundle declares it; new bundles still start on OKF 0.2 (DEC-317 (a67)), and nobody is moved without asking. In OKF 0.3 a broken link is a warning, so CI uses `opum-context check --strict`.

- **Context reads Opum Tasks 1.0.0's `.opum/tasks/` data directory as well as the legacy `.quest/`** (OCTX-896, OTSK-600 / DEC-305 (11) / DEC-317 Q3, (a6) Q4, (a9)). A fresh `quest init` under Tasks 1.0.0 writes `.opum/tasks/`, and Context now finds that workspace: the workspace gate, the `lore check`/`lore sync` rollup cache digest and `lore init`'s readiness probe all follow the same new/legacy/both/none classification Tasks uses. A legacy-only workspace keeps reading; when both directories exist, a read takes `.opum/tasks/` and Context prints one warning on stderr, because it drops Quest's own stderr and skips the task list on a cache hit (the probe still runs).

### Changed

- **Guides and agent files name `opum-context`** (OCTX-958). The `instructions` guides and every generated skill, managed block and context file name `opum-context` in every command, with one line saying `lore` is the older package's command; a printed guide names the command the program was started with. An old generated agent file from 0.15.1 that nobody edited is updated by the normal command; `--force` is only needed for a hand-edited one.

- **Context works without Opum Tasks installed** (OCTX-960). A repository with no Opum Tasks workspace has no tasks, and `init`, `new`, `check`, `query`, `graph`, `pack`, `impact`, `export`, `snapshot` and `explorer` still work; a missing or broken Opum Tasks costs at most the task links, with one stderr warning naming the tracker's own reason. A task link (`tasks:` in a concept's frontmatter) needs an Opum Tasks workspace (`.opum/tasks/`, or legacy `.quest/`) to resolve: without one it is reported unresolved, and the warning names `opum-tasks init`. A Tasks workspace added later connects without editing the config. `check` and `sync` still exit non-zero when links cannot be checked or read, and write nothing.

- The npm package no longer asks for Bun; it needs Node 18 or newer.

- Opum Context and Opum Tasks do not read `.env` or `bunfig.toml` from the current folder when Node starts them, which is what npm sets up. If Bun starts them (`bunx --bun`, or `bunx` without Node), Bun itself reads those files first.

- Programs are started by their full path.

- **OKF 0.3 bundles follow OKF 0.3 in `check` and `validate`.** A malformed optional field, an unquoted `yes`, `no`, `on` or `off`, an unknown `status`, a different spelling of a profile type, and a `.md` file without `type` (skipped with a warning) warn and keep their values; a broken body link warns (`--strict` exits 6). `index.md` and `log.md` are reserved files, not concepts, and only the root `index.md` may carry frontmatter. `check --as-of` takes a date-time with an offset as well as a date.

- **OKF 0.3 bundles follow OKF 0.3 in the writers and readers.** `sync` writes a dated `log.md` (converting old folder headings on its first run) and index lines with descriptions, leaves an unmarked `index.md` unchanged, and leaves a 0.3 `log.md` holding lines Opum Context did not write unchanged with a warning. `link` and `unlink` change only `tasks`; `sync`, `rename` and `supersede` change only the keys they own and keep other bytes; `supersede` writes `superseded_by: /x.md` and keeps `supersedes` a bare id. `new` writes `description` and `generated` provenance; `query` reads `description` as the summary and only text as tags; path fields and links resolve as OKF 0.3 says. Workspace commands (`query --workspace` and the like) still read a 0.3 member's title and description by the 0.2 rules.

- **The `context` and `tasks` verbs are renamed `pack` and `rollup`** (OCTX-827, DEC-317 Q10). `lore pack <id>` compiles a token-budgeted context pack and `lore rollup <id>` shows a concept's live task rollup; behaviour, flags and output are unchanged. The output envelope kinds (`context.export`, `tasks.rollup`) and the managed `lore:tasks` block name are machine contract and are NOT renamed. `lore agent context` is a different command and is unchanged. The old verbs are no longer accepted by the module; the `lore` alias will keep them behind its legacy marker for the alias window (DEC-317 (a6) Q1, later PR).

- **A workspace's projection root is now `.opum/context/cache/workspaces/1/<workspaceKey>/`** (OCTX-833, DEC-317 Q3). The frozen storage contract and the three documents that state it (the local-workspace identity spec, the indexing design note and the architecture reference) name the new layout's path; a not-yet-migrated workspace keeps its projections under `.lore/`, and the real cache path is resolved per repository at use. No command output and no machine-readable envelope carries the value, so this changes the description and the pinned docs, not the on-disk behaviour.

- **`lore agents` detects and updates the lore marketplace plugin under either id, `opum-context@opum` or `opum-lore@opum`** (OCTX-843). The report names one id: the first ENABLED id in `[opum-context@opum, opum-lore@opum]`, falling back to the first id with any row only when none is enabled; the report's `id` and every command in its `remedy` — install, enable, update — name that id. A fresh-install remedy now names `opum-context@opum`.

### Fixed

- **`opum-context init` shows its questions in a Windows terminal** (OCTX-771). The start script gave the program pipes instead of the terminal, so a plain `init` always reported that there was no terminal and wrote no agent files. Output that is redirected to a file or a pipe is passed on as before. A script that runs a plain `opum-context init` in a Windows terminal now meets the questions, as on macOS and Linux; `--json`, redirected input or error output, or any `init` flag other than `--allow-no-git` prevents that.

- **On macOS, commands that need the index say when OpenSSL 3 is missing and name the install command** (OCTX-956). When the embedded LadybugDB addon cannot load `libssl.3.dylib` or `libcrypto.3.dylib`, the warning now says indexed retrieval needs OpenSSL 3 and names `brew install openssl@3`, then falls back to the slower in-memory backend and says so. Other load failures keep their present warning, and other systems are unchanged.

- **`migrate` started in a subfolder no longer reports "Nothing to migrate"** (OCTX-961): when a parent folder inside the git repository holds `.lore/`, it writes nothing and exits 3, naming the folder to run it in.

- **A failed write puts every file back in `rename`, `supersede`, `replace` and `agents`** (OCTX-961). All new texts are prepared in memory and swapped through the one atomic multi-file helper: if any step fails, every file already swapped gets its old bytes and mode back, a moved file returns to its old name, a file that did not exist before is removed, and no temp file stays; a repeat after the failure applies once (or refuses). The error names the failure and says nothing was changed; if the restore itself fails it names each file not restored and never says nothing was changed. Exit codes and success output are unchanged. A kill between two swaps can still leave a mix of old and new files, which `lore check` reports. Backlog archive (`init --migrate-backlog --remove-backlog`) now checks an existing staging path before building anything and cleans up the inventory file with the zip; when uncommitted changes in `backlog/` refuse the removal after the migration applied, the error says the migration was applied, that `backlog/` was not removed, and the command that finishes it.

- **An interrupted `check` or `sync` releases its advisory lock, and a long wait says what it waits for** (OCTX-964). SIGINT, SIGTERM and SIGHUP while a run holds `<git-common-dir>/lore/advisory/check-sync.lock` now remove it through the module's own owner-checked release (a lock taken over by another process is never removed), stop the heartbeat, and end the process by that same signal, so the next run starts at once instead of waiting out the 30 s dead-pid floor. A run still waiting after 2 s writes one line on stderr, in JSON mode too, naming the lock path, the holder's pid and acquisition time when its record is readable, and its longest wait: the rest of the 30 s dead-pid floor for a dead same-host owner, otherwise the hard 11 min limit; stdout is unchanged. `SIGKILL` still leaves the lock, and the rules and times for abandoned locks are unchanged.

- **A protection against left-over processes that did not start says so** (OCTX-953). When the watcher that ends the native binary after its launcher was killed cannot start, the command prints one warning on stderr with the reason and goes on; until now it was silent. Known and not closed: a `SIGKILL` of the native binary itself, in the few milliseconds in which it takes its descendants down, can leave them stopped.

- **`migrate` refuses a half-recorded move instead of reporting already migrated** (OCTX-961). When the old data directory is gone and the new one is in place but git's index still lists paths under the old folder — the state a kill between the move on disk and the index update leaves — `migrate` now exits 6, changes nothing, names the command that completes the move (`git add -A -- <old> <new>` and the files that hold exactly its rewrite), and names a stale `index.lock` when present. A move is now recorded by one `git update-index` instead of `git mv` and `git add`, and is called staged only when the index holds it and every file rewritten outside the folder; a file whose name differs from the index only in case or in the stored form of an accent is staged as the file git takes it for; before writing, an entry of the old folder or a file to rewrite that is flagged assume-unchanged or skip-worktree, a submodule in the old folder, and a sparse checkout without the new one are refused with the command that ends the cause; a run killed before the rename is finished by the next run; a `.gitignore` rule covering `.opum/context/` is exit 6 naming the rule; a git failure with a `.git` entry present is also exit 6 with the reason, never a false success, while a repository-free folder stays exit 0 even without git.

- **The release-path pair gates read Opum Tasks, not the frozen `opum-ai/quest-cli`** (OCTX-898). `version-parity` and the breaking-bump gate now read `opum-ai/opum-tasks@dev` (`@opum-ai/tasks`), the module that carries the pair's version since the 1.0.0 rename, so a 1.0.0 dispatch no longer fails against quest-cli's frozen 0.15.1 or silently misses Tasks' breaking entries. Measured: opum-tasks has no `main` branch; its default is `dev`.

- **`lore init`'s readiness detection never throws on an unreadable Quest data directory** (OCTX-899). An EACCES/EPERM/EIO on `.quest/` or `.opum/tasks/` now reports the backend as not knowable instead of escaping as a raw Node error, and the Quest adapter maps the same class to a `denied`/`validation` LoreError. The both-present notice keys on the resolved root, so two spellings of one directory print it once, and its dead per-adapter latch is gone.

- **A legacy `.quest/` with no `workspace.toml` is hinted to `migrate`, never `init`** (OCTX-902, DEC-317 (a14), mirroring opum-tasks OTSK-661). Following the old `quest init` hint under Tasks 1.0.0 would write `.opum/tasks/` and turn the tree into the both-present state, where every write is refused. The Quest adapter's not-initialized refusal and `lore init`'s readiness offer and stop now name the resolved tracker binary's `migrate` command for that state; a workspace with neither directory still names `quest init`, and a tree that already carries both is told to reconcile them by hand.

- **Frontmatter parsing no longer edits YAML text, and an omitted value reads as `null` everywhere** (OCTX-955). Affected releases: **0.15.1 and earlier**. Lore rewrote the frontmatter text before parsing it: a block-text line of the form `Note:` became `Note: null`, and a value placed on the line after its key gained a false `null ` prefix (`summary:` then `  A long text` read as `null A long text`). That affected every read, not only rewrites. The parser now tells an omitted mapping value from an explicit empty string through its load schema and never edits the text first, so block text and next-line flow, plain and quoted values are read exactly as authored. Valid files that were refused until now are read: a list that is not indented under its key, and a comment or blank line before a list. `owner:#todo` (no space before the `#`) used to read as an empty value and is now refused with exit 6, as YAML requires. To repair it, put a space before the `#` for a comment, or quote the text to keep it. Such a line, nested as an only child, now reads as text; and the quoting repair needs the space too (`owner: "#todo"`). `lore check` and `lore validate` can newly fail on a document whose body opens with a second frontmatter block, because such a block is now recognised in more forms. An omitted mapping value (`key:` with no value) now reads as `null` in every position — including the list-of-mappings and empty-anchor forms that read as `""` before — so a rewrite writes `null` where it used to write `""`; as a result a required custom text field written `"owner":` with no value (which read as `""`) now fails validation, as plain `owner:` already did. Empty list items and empty keys still read as `""`. **Action for documents written by an affected release:** search your bundle for `: null` inside prose or block text, for text that starts with `null `, and for a first line that is only `null`, and restore any line it damaged; a hit is only a hint, because real text can contain or start with that word, and a character-for-character restore is needed because lore cannot tell authored `: null` from the rewritten form.

- **A killed `bin/lore.cjs` no longer leaves the native binary, or what it spawned, running, on darwin and linux (OCTX-799, DEC-282 (a2) item 2, (a20), (a21))**
  The wrapper now keeps the write end of a pipe whose read end is the native's fd 3. When the wrapper dies by any signal, `SIGKILL` included, or a caller's group-wide `SIGKILL` reaches only the wrapper, the native reads EOF, freezes its descendants (`SIGSTOP`, repeated until the walk is stable), `SIGKILL`s them, its own group when it owns one, and itself. The descendant walk runs in both modes, so the plugin installer's `detached` children (`gh`, `claude`) are reached too. It is armed only through `OPUM_CONTEXT_LIFELINE="<wrapper pid>:<own|shared>"` matched against the native's launch parent, so a nested run or a variable a person set never arms it. A normal run is unchanged (argv, stdio, exit status). **Stated residual on win32:** the lifeline is not armed (no process groups, no `killpg`), so a native process can outlive a wrapper that is killed; the post-1.0.0 win32 task (OCTX-842) measures before it builds, and no `taskkill` remedy is stated because none has been measured. Also not covered: pid reuse between the descendant walk and the signal, a double-forked daemon reparented to pid 1 in shared mode, and a process spawned at import time before the lifeline arms.

## History: lore (0.15.1 and earlier)

## [0.15.1] - 2026-11-21

0.15.1 carries everything 0.15.0 changed. `0.15.0` was a release candidate only and never reached `latest` (DEC-282 (a6)), so this is the first release to ship it. **Breaking, first of those changes:** `lore init --codex` now writes the Codex skill at `.agents/skills/lore/SKILL.md`, and `lore agents --check` exits `6` for a skill left at the old `.codex/skills/lore/SKILL.md` path; the full entry is under `[0.15.0]` below. It is described here rather than under a `### Changed (breaking)` heading because the breaking-bump gate (LCLI-632) refuses that heading in a patch release, and the move shipped as a minor step in the 0.15.0 section.

### Added

- **`lore check` and `lore sync` take an advisory lock per git common directory, and a concurrent run with the same inputs reuses the finished computation (LCLI-792, DEC-282 items 1-4, (a7) and (a8))**
  Four or five concurrent runs on a large tracker made about 45 quest processes and a load of about 128. The runs now serialise on one lock under `<git-common-dir>/lore/advisory/`, so every worktree of one clone contends on the same lock, and `check` and `sync` share it so a check never reads a half-written tree. The holder's output streams to its sinks exactly as an unlocked run's does — same order, same stdout/stderr, nothing buffered and nothing lost on Ctrl-C or SIGTERM — while it is recorded for a waiter. A run that had to wait, and whose input hash matches the holder's finished result, replays that recording byte-for-byte, exit code included, with stdout and stderr interleaved in the order the holder wrote them. For `sync` the waiter reuses the COMPUTATION only (the batched task read and the rendered managed blocks) and applies the holder's write plan to its OWN worktree's files, under the lock, and only over files that still hold what the holder planned against (a file edited in the meantime makes the waiter recompute rather than overwrite it); `check` is read-only and names no absolute path, so its whole result may be replayed. The hash covers the command and arguments, the output mode and colour, the root relative to the repository top level, `HEAD`, the tracked diff, every untracked non-ignored file's path and bytes, and the environment inputs that are not on disk (`LORE_QUEST_TIMEOUT_MS`, `LORE_QUEST_ACTOR`, `LORE_QUEST_ACTOR_KIND`, `LORE_QUEST_ACCOUNTABLE_HUMAN`, `LORE_BACKLOG_TIMEOUT_MS`), so any changed input recomputes; a later, non-waiting run never reuses. The resolved quest version is not hashed separately: the pair lock (LCLI-650) accepts exactly lore's own version, which IS hashed, and a mismatch throws uncached. Reuse is off for `check --external` and when a test seam is injected, and the lock is still taken. A stale holder never blocks forever: a dead pid is recovered on the next poll once the lock is older than 30 s, a lock from another host (or one this host cannot prove anything about) is stale after 10 minutes, one whose record cannot be read at all after 30 s, and a same-host LIVE process is never stolen from by age — a heartbeat starved by a synchronous stretch cannot cost a running holder its lock. Recovery is serialised through an exclusive `<lock>.break` file that is re-read under it before anything is removed; a wedged break file is cleared by age alone past the stale bound. The wait is bounded at 11 minutes per holder (the deadline resets when the holder changes, so a waiter behind a chain of holders can wait longer than 11 minutes in total; quest 0.15.1 bounds its wait from the waiter's start and lore matches that in 0.15.2, QCLI-578), after which the run proceeds unlocked — so a single healthy holder running longer than that, which lore never breaks by age, also releases its waiters, at the cost of one duplicated computation; a broken lock mechanism (`EACCES`, `EISDIR`, an uncreatable directory) does the same. Each unlocked path writes exactly one stderr line naming the cause (including a `git` failure inside a repository, such as a `safe.directory` refusal), and a routine wait prints nothing; stdout, exit codes and JSON shapes are unchanged. **Accepted residual, because this lock is advisory:** recovery does not promise it never moves a live holder's file — a breaker stalled past the stale bound with its break file aged out can unlink a successor's lock, and a release can race a steal — either of which can give two concurrent holders, whose worst cost is one duplicated computation. `lore check` and `lore sync` now write small lock and result files (owner-only) under the git common directory.

### Changed

- **`lore check` treats drift confined to a `lore:tasks` managed block as a warning: exit `0` by default, exit `6` only under `--strict` (LCLI-793, DEC-282 item 3)**
  A `lore:tasks` rollup that has fallen behind the tracker is regenerated by `lore sync`, so it no longer fails a default `lore check` with exit `6`. The finding (rule `managed-block-drift`) is still reported, now at warning severity, and `--strict` promotes it back to an error and exit `6`. Every other drift stays an error in both modes: a Story's written status (`status-drift`), `index.md`, a committed schema, broken links and anchors. A pipeline that relied on the default `lore check` exiting `6` for a stale `lore:tasks` block should add `--strict`.

- **Task references fold the way Quest folds them in `check`, `sync`, `link`, `unlink`, `tasks`, `orphans` and the export projection, and the fold table no longer depends on the Bun that runs lore (LCLI-791, LCLI-807, LCLI-809, DEC-282 (a12))**
  Task ids are compared through one full `unicode-case-folding` 1.1.1 map (NFC first, no `toLowerCase` fallback), so `STRASSE` names `straße` and an NFD alias names its NFC form, whatever Bun generation runs. `lore orphans` classifies orphans, links and dangling references by the same folded key over a task's id and aliases; the reconcile read behind `check` and `sync`, `link`'s already-linked test and `unlink`'s removal use it too. **Not yet alias-aware:** the export projection and `lore link`'s membership test match a reference against task ids (or the strings already stored in `tasks:`), not against a task's aliases, so a reference that names an alias projects as dangling and re-linking under an alias can add a duplicate; that follows after 0.15.1. The table is a generated, digest-pinned module in lore; quest carries no pin of its own yet.

### Fixed

- **`bin/lore.cjs` no longer leaves the native binary, or what it spawned, running when the wrapper is stopped, and now dies by the child's signal (LCLI-797, DEC-282 item 7 and (a2))**
  The POSIX launcher was a blocking `spawnSync`, so a caller that timed out and killed only the wrapper left the compiled `lore` (and the `quest`, `git`, `gh` it had spawned) running. It now runs the binary asynchronously and forwards `SIGTERM`, `SIGINT` and `SIGHUP`. When none of stdin, stdout and stderr is a terminal (every daemon or supervisor caller) the child runs in its own session and process group, signals go to the whole group and the wrapper sweeps the group when it is done, so a grandchild that ignored the signal is reaped too; when any of the three is a terminal the child stays in the caller's foreground group so Ctrl-C, Ctrl-\\, Ctrl-Z and `/dev/tty` prompts work as before, but there a signal sent to the wrapper alone reaches only the direct child, not what the child spawned. **Wait status changes for callers that tell the two apart:** when the child dies of a signal the wrapper now dies of that same signal (a shell loop breaks on Ctrl-C, Python sees `-15`) instead of exiting `128+signal`. A caller's group-wide `SIGKILL` no longer reaches the child when no standard stream is a terminal. **Caller remedy:** send `SIGTERM` to the wrapper (or to a group you created for it), wait more than 2 s plus the child's own exit time, then `SIGKILL`. **Off a terminal, the exit sweep is TERM-then-KILL (DEC-282 (a4)):** `SIGTERM` to the child's group, up to 2 s of grace for members to leave (a nested `quest` wrapper forwards it and sweeps its own group), then `SIGKILL`; on a terminal the direct child is still `SIGKILL`ed at once. An empty group costs no wait on the close path; on an uncaught-exception exit the sweep can use the whole grace. A caller that `SIGKILL`s the wrapper inside the grace stops the sweep before its `SIGKILL` leg, so the remedy above waits more than 2 s plus the child's exit time. **Stated residual until quest's lifeline (QCLI-571) ships:** off a terminal the `quest` npm wrapper that lore spawns puts native `quest` in its own group, outside lore's sweep, so a `SIGKILL` or OOM kill of native `lore` can leave native `quest` running (the uncaught-exception path and most of the `SIGTERM` race are closed by the grace). Not covered, and carried to the next patch release under DEC-282 (a2) items 2 and 4: `SIGKILL` of the wrapper (the lifeline pipe), and the plugin installer's `detached` children. Also not covered: a fatal signal that is not forwarded (`SIGQUIT`, `SIGALRM`, ...); a child dying of `SIGPIPE`, `SIGXFSZ` or `SIGUSR1` makes the wrapper exit `128+signal` rather than die by it, the Windows path, and a terminal Ctrl-C can reach the child twice.

- **`lore check` and `lore sync` read the task rollup with one `quest task list`, not one `quest task view` per linked task (LCLI-791, DEC-282 item 1)**
  The managed `lore:tasks` rollup needs only each task's id, title, status and file, all of which `task list --json` already carries, so the per-task views were pure spawn cost (about 45 quest processes and a load of 128 when several runs overlapped on a large tracker). The quest adapter now serves those four fields from one list (archived records included, as `task view` resolves them; a linked id or alias is looked up and only that record is validated; a reference matching more than one record is refused as ambiguous, as `quest task view` refuses it), cached across runs in `.lore/cache/quest/task-list.json` under a key hashing the lore version, the quest version and every file under `.quest` (so any task edit, add, move or removal re-reads, and an unreadable or corrupt cache is only a miss; a write that lands during the read is never cached). The spawn count no longer grows with the number of tasks. `lore tasks`, `lore link` and `lore orphans` are unchanged and still view per task, and a tracker backend without the new read falls back to per-task views.

- **A generation directory is owner-writable, so a lore run in a git worktree leaves that worktree deletable (LCLI-718, DEC-281 (a3))**
  `.lore/cache/graph/ladybug/1/generations/<hash>` is published `0755` instead of `0555`. Immutability stays on the files — the database `0444` and the control manifest `0400` — and the inspector keeps both file tests, drops the directory write-bit test, and now also checks that the files on disk are exactly the set the manifest lists. A `0555` directory can be read but not unlinked from, so a plain `rm -rf` and `git worktree remove` both failed on it, stranding any isolation worktree a session had run lore in. Two limits are accepted (DEC-281 (a4)): (i) the fast path does not hash the control manifest, so one swapped in by rename at `0400` passes — the mode check is accidental-edit protection, not tamper detection; (ii) a lore older than this change quarantines a `0755` generation and republishes it at `0555`, so a mixed-version checkout stays undeletable until `lore cache clear` (LCLI-740).

## [0.15.0] - 2026-10-31

> Release candidate only: `0.15.0` never reached `latest` and is superseded by `0.15.1` above, which carries its changes (DEC-282 (a6)).

### Changed (breaking)

- **`lore init --codex` writes the Codex skill where Codex reads it, and `lore agents --check` now exits `6` for a skill left at the old path (LCLI-771, ODOC-556)**
  The skill moves from `.codex/skills/lore/SKILL.md` to `.agents/skills/lore/SKILL.md`, the repository skill path Codex documents. Marked breaking because a workspace an older lore initialized with `--codex` and left unchanged goes from `lore agents --check` exit `0` to exit `6` (`orphaned` drift on the old-path file), which fails a CI job that runs the check. lore never deletes the old file. **Upgrade:** run `lore agents` to write the skill at the new path, then delete `.codex/skills/lore/SKILL.md` by hand. A bare `lore init` that does not engage the wizard (stdin or stderr not a terminal) now also prints a stderr notice naming the flags (`--codex`, `--agents`, `--yes`, `--tracker`) instead of silently writing no bridge. The generated plugin skill text does not name the path, so `skills/` is unchanged.

### Fixed

- **CI and the release's darwin-arm64 build leg run on a pinned `macos-15` runner, not `macos-latest` (LCLI-776, #700)**
  `macos-latest` resolved to `macos-26-arm64` 20261026.0455.2, where `bun test` repeatedly went silent on the macOS leg. The leg and the release build's `darwin-arm64` runner now name `macos-15` (`macos-15-arm64` 20261028.0489.1); `darwin-x64` stays on `macos-15-intel`. This is a mitigation, not a fix for the wedge: the pinned leg was green on 4 of 8 dispatches, and the `bun` runtime wedge and the return to `macos-latest` stay open under LCLI-776. macOS 26 is no longer exercised by CI or the release build meanwhile.

- **The bare-`lore init` notice names Codex-only flags (LCLI-774, ODOC-556)**
  The stderr notice added in LCLI-771 told an operator to "pass the flags: --codex --agents --yes --tracker ...", but `--agents` is an alias of `--claude`, so following it literally also wrote `.claude/skills/lore/SKILL.md` and `CLAUDE.md`. It now reads `--codex --yes --tracker <quest|backlog|jira|none> (add --claude for the Claude bridge)`, and a test runs the notice's own flags in a scratch repo and asserts nothing is written for Claude.

- **The release gate probe measures a shipped feature again, and its negative control is whole-line** (LCLI-751, ruling A).
  The probe's old feature (`[targets]`) was accepted by `0.14.1`, so the control could not fail. It now has the fresh binary write a Codex bridge into a scratch directory and checks it with each binary (`agents --check --target codex`): the fresh one exits 0, and `0.14.1`, which expects the skill at `.codex/skills/lore/SKILL.md`, exits 6 carrying the whole line `out-of-date .codex/skills/lore/SKILL.md`. Each arm now asserts the layout the fresh binary wrote (`.agents/skills/lore/SKILL.md` present, `.codex/skills/lore/SKILL.md` absent) before it measures, and the signature is matched as a whole line (CRLF-aware) rather than a substring. The probe goes red by design for the release after the one that ships LCLI-771; `docs/runbooks/release-publishing.md` now says to re-base it before dispatching. The `setup-quest` step in that job is likely dead weight now (tracked as LCLI-773).

- **`promote-latest.mjs` waits out npm read lag after its writes** (LCLI-689). STEP 7's post-write
  reads (every `latest`, then the launcher's integrity) now run for the `REGISTRY_WINDOW_SECONDS`
  window (default 1800s, one read per 15s) instead of a fixed 10 reads, so a promotion whose writes
  all succeeded no longer exits 1 on a lagging read before the GitHub Release and README read-back
  run. A read that never converges still exits 1 and names what it read; the two read-lag exit-1
  messages say nothing was rolled back and that re-running `--promote` resumes, while the
  integrity-MISMATCH exit prescribes `--rollback`. Each wait (the `latest` re-read, the launcher
  integrity re-read, and `--rollback`'s restore check) is announced before it starts.
  `--rollback`'s restore check uses the same window, falling back to 1800 on a value that is not a
  bounded whole number rather than refusing.
- **A resume no longer plans a publish over a launcher npm has applied but not yet served**
  (LCLI-748, DEC-225). When a record exists and the launcher reads absent while a platform's
  `latest` already reads the version, or present with no `dist.integrity`, step 8 re-reads for the
  `REGISTRY_WINDOW_SECONDS` window before deciding, instead of publishing, failing, and restoring
  every tag over a correct release. Never converging exits 1 with nothing moved; a different
  integrity is still refused as "needs a new version". A launcher a crash left genuinely
  unpublished is published by re-running with `REGISTRY_WINDOW_SECONDS=0`, which decides on one
  read (DEC-225 a1).

### Added

- **`lore agents --check` names the file that disables the `opum-lore` plugin, and what `up-to-date` covers**
  (LCLI-765, DEC-238 a5). A `.claude/settings.local.json` or `.claude/settings.json` override reaches
  `claude plugin list --json` as a `user`-scope row with `enabled: false`, so the old remedy
  (`claude plugin enable opum-lore@opum --scope user`) could never work. A disabled `user`/`synced`
  row now carries `override: {scope, file}`, a `plugin-claude-override` record in `--plain`, and
  the enable command for the scope where the override lives (`--scope local` or `--scope project`). A report that includes
  plugin state also says that `up-to-date` covers the managed block and the skill file only, and,
  under `skill_source = "plugin"` with no skill file and a disabled or missing plugin, that no lore
  skill is reachable in this checkout. The exit code is unchanged and still does not depend on
  plugin enablement.

  Also under `--json`: a `protected` SKILL.md entry in `files[]` carries `pending`, the exact bytes
  `lore agents --force` would write over it, so the difference is visible without a scratch copy
  (no new flag; `--plain` and the human view are unchanged).

- **`lore cache clear <path>` removes a checkout's read-only `.lore/cache`** (LCLI-740, LCLI-762,
  DEC-208). Projection generations are sealed 0555/0444 on purpose, so an outside recursive delete
  cannot remove them and `git worktree remove` fails partway. The command thaws and deletes
  `<path>/.lore/cache` through the lifecycle's own removal path, needs no git and no writer lock,
  works on a directory that is no longer a registered worktree, and refuses a symlinked `.lore` or
  `cache`, or a non-directory `cache`. Exit codes: `0` cleared, or `absent` (idempotent; the output
  names the path it looked at, and a stray non-directory `<path>/.lore` is `absent` with the reason
  naming it); `2` usage; `3` the path is missing, exists but is not a directory, or hit any other
  unclassified errno while resolving it, with the errno named; `4` a refused symlink, a permission
  or busy failure (including EACCES on an ancestor), or any errno while removing, with the errno
  named. Success is the postcondition: `cleared` (exit `0`) is reported only once the cache
  directory itself is gone. An `ENOENT` ends that walk; the cache is walked again, up to 3 re-walks. With the cache still
  present after the 3 re-walks it exits `4`, naming `ENOENT` and saying the cache is still being
  written, and the caller owns the retry. A symlinked `.lore` is refused (`4`) in every case. Nothing exits
  `1`. A relative path resolves against the working directory lore was started in. A clear that
  fails partway leaves generations thawed and partly deleted; rerun it to finish.

## [0.14.1] - 2026-10-20

**`0.14.0` was tagged and never published.** Tag `v0.14.0` names a commit and is not moved
(LCLI-714). Its Release run — `39347496150`, dispatched at that tag with `publish: false`,
attempt 1, head SHA `077ee53f7b167acab0fabb745fc74cbb92ab0b1e` — concluded `failure`, so no
`@opum-ai/lore*` package at `0.14.0` exists on the registry and `latest` still reads `0.13.0`.
Nothing was staged and nothing was re-run. `0.14.1` carries `0.14.0`'s changes, the commits
landed since the tag, and the repair below.

### Fixed

- **The release gate probe installs the `quest` peer its `lore check` drives** (LCLI-714,
  DEC-204 (b)). The `release-gate-probe` job added in LCLI-738 checks out the tree and downloads
  the qualified tarballs, but carried no way to obtain `quest`, so `lore check` failed closed
  before either arm could measure anything: the six jobs failed in their FRESH arm with
  ``error: the `quest` CLI is not installed or not on PATH`` and
  `hint: install @opum-ai/quest@0.14.0`. That is why run `39347496150` is red and `0.14.0` was
  never staged. The job now calls `.github/actions/setup-quest`, the same composite action the
  `tracker`, `docs-gate` and `build` jobs use, with the version derived from `CLAUDE.md`'s
  managed block and the source ref pinned alongside `ci.yml`'s `QUEST_SOURCE_REF`. The pin and
  the declaration move in lockstep, asserted by `test/release-workflow.test.ts` rather than by
  a comment.

## [0.14.0] - 2026-10-13

### Added

- **`lore check` errors on a duplicate ADR ordinal** (LCLI-712, DEC-180 (1)). `lore new adr` numbers
  from the working tree alone, so two branches that each scaffold "the next" ADR get different slugs
  (`0010-alpha.md`, `0010-beta.md`) that merge with no git conflict and no diagnostic. A new
  `duplicate-adr-ordinal` finding, **error-tier from its first release**, groups `adr/*.md` by the
  integer its leading digits parse to (so `0010-` and `10-` collide, `9` and `10` do not) and names every
  conflicting path and the ordinal. **This may turn a bundle that passed `lore check` on 0.13.0 red**
  (exit `6`). The fix: rename one of the colliding ADR files to an unused ordinal, and update every
  link that names it. The remedy is prose: no command is named, because no
  `lore adr renumber` exists yet. It exits `6` through the existing error-count gate.

- **`lore init` writes `docs/log.md merge=union` to the root `.gitattributes`** (LCLI-713, DEC-180 (4)).
  `docs/log.md` is append-only and regenerated from git history, so two branches that each append an
  entry conflicted at merge although either side plus a re-run of `lore sync` is correct. The attribute
  is a managed line: created when the file is missing, appended without clobbering an existing file, and
  byte-identical on a re-run. `lore sync` already keeps a union-merged log de-duplicated and
  canonically ordered (identity is `(timestamp, hash)`), verified against a real two-append merge.
  lore-cli's own `.gitattributes` adopts the line.

- **`lore check` warns when a 0.1 BUNDLE's task-coupled type closes `status` away from the rollup values**
  (LCLI-730, DEC-192 (8), opum-ai/opum-doc#1023; surface ratified by DEC-192 (10),
  opum-ai/opum-doc#1053). On an OKF 0.1 BUNDLE `status` IS the task-progress rollup key, so a profile
  that declares a CLOSED `status` enum lacking `todo`/`in-progress`/`done` on a task-coupled type has
  closed its own rollup key: a written `status: done` is refused by the generated type schema before
  any lifecycle check is reached. The new `task-status-enum-inherited` finding is a **warning**,
  emitted once per profile — once per offending type, however many bundles the run scans — and
  attributed to the profile file. It is never an error, so a profile
  that loads today keeps loading, and the schema's own refusal of such a document is unchanged. It
  names the type, the inherited enum and the remedy (declare `status` on that type — open, or
  including the rollup values). It is not raised for an OPEN `status`, nor for the built-in profile,
  whose base `status` is an open optional string, nor once the remedy has been applied. The gate is
  the version of the BUNDLE being checked, not the `okf_version` the profile file declares: the
  schema that refuses the rollup `status` is built per bundle, so a `okf_version = "0.2"` profile is
  still warned about over a bundle that resolves to 0.1, and a 0.1 profile is silent over a 0.2 one.

- **The budget report attributes every omitted ranked section** (LCLI-722 AC4, DEC-194 (6), (11) and
  (12)). `budgets.taskEvidence.omittedSections` names each ranked section the class considered and
  did not carry, with the reason it is absent, in declaration order. The two single-ceiling values
  say what the OTHER ceiling would have done, which is what makes them a remedy rather than a
  restatement of whichever check ran first: `cut-by-task-evidence-cap` for a section the declared
  `task_evidence` target refused and the pack budget would have admitted, `cut-by-max-tokens` for one
  the pack's own `max_tokens` refused and the target would have admitted, `cut-by-both-ceilings` for
  one both refused, so neither knob alone unblocks it, and `scored-zero` for one the zero-score
  filter dropped before any budget was spent. Before this, all of them were the same absence in the
  report: the catalog's reason is per SOURCE, so a source with one section selected and another cut
  for any reason read `partially-included`. The field is additive (`content` keeps its shape) and
  JSON-only, so no rendered pack grows by a byte.

- **An ADR type in `.lore/profile.toml` may declare `superseded_status`** (LCLI-723, DEC-192 (6)) —
  the `status` value `lore supersede` writes when the type's lifecycle enum does not contain
  `deprecated`, e.g. `{ name = "ADR", superseded_status = "approved" }` beside `fields` and
  `sections`. It must be a member of that type's effective `status` enum or the profile refuses to
  load, by name; it is profile configuration rather than a document field, so it is never emitted
  into `adr.schema.json`. The scaffolded `.lore/profile.toml` documents it. It is only needed where
  the enum has no `deprecated`: where it does, that value is written and this key is unused.

- **`lore link --decision <id>` links a decision id the way a task id is linked** (LCLI-670, DEC-192
  (2) and (5)). The concept's `decisions:` frontmatter (mirroring `tasks:`) gains
  repository-qualified `<repo>:DEC-N` entries, because a `DEC-n` exists in more than one fleet
  tracker. The write is document-side only — a decision has no back-reference for this command to
  edit — so `--no-back-ref` is refused with it. A bare `DEC-N` is qualified from `--repo` when given,
  else the `origin` remote's name (its last path segment without `.git`, the same for SSH and HTTPS),
  and otherwise the command refuses and says to pass `--repo`; the remote's name, never the directory
  name, is what makes a primary checkout and a review worktree write the same entry.

- **`lore check` fails when a source several agent profiles name leaves any of them over capacity**
  (LCLI-702, DEC-172 (4at)). A source NAMED by several `.lore/agents/*.toml` profiles — in `pinned`
  or `sources` — costs every one of them when it grows, and an author who raises only the budget they
  edited leaves the others over capacity: exactly the LCLI-677 incident, where `reference/cli-contract`
  grew, only `verification`'s budget moved, and `implementation`'s deficit silently widened. The new
  `agent-profile-pin-capacity` finding is **error-tier from its first release** and names each
  over-capacity pinning profile with its deficit, so a change must move EVERY pinning profile's budget,
  not only the one it edited. It is independent of DEC-11's `agent-profile-capacity` warning and its
  held flip (LCLI-646), which are unchanged. lore-cli's own budgets move in the same change, because
  both name the grown source: `implementation` 108000 -> 111000 and `verification` 96523 -> 97000, so
  the new gate passes here. **This may turn a bundle that passed `lore check` on 0.13.0 red** (exit
  `6`). The fix: raise the `budget` of every profile the finding names until its deficit is zero, or
  remove the source from the profiles that should not pin it.

### Changed

- **The scaffolded profile reference says `superseded_status` is valid on ANY type** (LCLI-729,
  DEC-192 (7)). The comment sat under a single `[[types]]` example, which read as though the key
  belonged to that one type. It now says plainly that the key is legal on **every** type and is
  validated against **that type's own** effective `status` enum — which is what the ratified ruling
  says, and what `lore supersede` has done since DEC-192 (6). The scaffolded `.lore/profile.toml`
  bytes change; nothing about how a profile is parsed or validated does.

- **A declared `task_evidence` target now CAPS evidence selection, not only measures it** (LCLI-722,
  DEC-194 (4), option A, opum-ai/opum-doc#1022). A profile that declares `[targets] task_evidence`
  selects ranked evidence only up to that many tokens, highest-scoring first; a profile that declares
  **no** `[targets]` behaves exactly as before, because lore is published and a pack silently bounded
  by a number the profile never wrote would surprise external users who never asked for one. Two
  consequences worth knowing. `task_evidence` can no longer report `over` — a capped class cannot
  exceed its own cap, so a pack that used to report a 48k-token evidence overrun against a 6000
  target now reports the 6000 it selected — and the 16k `taskEvidenceCeiling` follows it, but only
  WHERE a declared `task_evidence` sits below that ceiling: a profile that declares `[targets]`
  without `task_evidence`, or with a `task_evidence` above 16000, is measured against the ceiling
  exactly as before, because nothing capped its selection.
  And required content — the bundle's Constitution, when a profile RANKS it in `sources` — RESERVES
  ITS ROOM AGAINST BOTH BUDGETS, and reserves it BEFORE any ranked evidence is admitted: against the
  `task_evidence` cap and against the pack's own `max_tokens`. Reserving against the cap alone is not
  enough, because ranking puts the Constitution last at score zero, so a ranked section could
  consume the pack's room first and leave the mandatory content to be skipped. With both reservations
  in place the new `CONTEXT_REQUIRED_CONTENT_OVER_BUDGET` means exactly one thing, required content
  that cannot fit even alone, rather than being dropped; a pack silently missing mandatory content is
  indistinguishable downstream from a complete one. That floor is judged on the required content with
  no query section at all, so the bundle-wide query section can never raise it. A profile that
  declares NO `[targets]` is unaffected in behaviour but covered by the same reservation: its ranked
  Constitution is kept and its ranked evidence is trimmed, exactly as it compiled before this
  feature. The budget report also names the SECTION each entry came from rather than only its
  concept, so a residual can say what required it.

- **`lore check`'s committed-schema drift findings name the committing step** (LCLI-545). The
  `missing` / `stale` / `orphaned` schema-drift findings named `lore schema export` but stopped
  there, and regenerating *without committing* leaves the drift in place for the next reader — the
  step an integrator whose first bump past the check fails on content they never touched
  (opum-marketplace, 2026-09-19: 7 of 7 schemas, exit `6`, on a first bump) had to derive from a
  changelog. Each finding now names the full remedy at the point of failure — "run `lore schema
  export` and commit `.lore/schemas/`", and the prune-and-commit form for an orphaned schema. The
  `unattributable` finding still advises no command.

- **`lore check` reports the per-document frontmatter lint, and the retrieval commands stop
  emitting it** (LCLI-691). The Tier-3 extension findings — an unknown `type`, an extra/unknown
  key, and a missing or over-long `summary` — were reaching only the retrieval commands (`query`,
  `read`, `graph`, `context`, …): those load the whole bundle and printed every one to stderr,
  including for documents they did not return, while `lore check` dropped all warning-tier
  frontmatter findings and so reported `0 warnings` everywhere. Now `lore check` counts them,
  named per file and rule, in its summary line — a warning never changes the exit code, and only
  `--strict` promotes it — and the retrieval commands emit no bundle-wide frontmatter lint at all.
  A repository that was clean and now shows a non-zero warning count is **expected, not a CI
  break**: warnings alone still exit `0`. Per-file detail remains in `lore validate`.

- **The portability check flags angle-bracket autolinks** (LCLI-701). An autolink such as
  `<https://x.example/>` (or `<a@b.com>`) is a `link` node whose `<` and `>` are **link syntax**,
  so they never reach a text node and the raw-`<` hazard scan missed it; the portability lint now
  flags the angle-bracket form, naming the portable rewrite — a `[text](url)` link, not an escape
  (escaping the `<` breaks the link) and not a bare URL, which is plain text where GFM autolink
  literals do not render (DEC-172 (4bi) narrowed the remedy to `[text](url)` alone). A bare URL and
  a `[text](url)` link are **not** flagged, and a `<`/`{` inside an autolink's own URL is reported
  with the autolink rather than a second time. Decided by opum-doc DEC-172 (4at) and narrowed by
  DEC-172 (4bi); a repository that now shows a non-zero portability warning count is **expected, not
  a CI break** — warnings alone still exit `0`.

- **The denied `--remove-backlog` hint names only a recovery that works** (LCLI-525, DEC-172 (4af)).
  The old hint said to clean `backlog/` and rerun, and the rerun failed with a conflict (exit `5`) on
  the aliases the first run had created. The hint now says there is no removal-only path after an
  applied migration, and that deleting `backlog/` by hand skips the verified archive. The refusal's
  `input` also carries `migrationDigest` and `migrationApplied` (additive under cli-contract §7.1), the
  only channel a `--json` caller has, since stdout is empty on exit `4`.

- **The MDX autolink remedy reads "use `[text](url)`" only** (LCLI-706, DEC-172 (4bi)). A bare URL is
  plain text in the scaffolded MkDocs config, so it is dropped from the remedy. Detection is unchanged.

### Fixed

- **The LCLI-727 follow-ups: a qualified decision id supplied BY HAND, and a derived repository name
  that is not a name at all** (LCLI-729). Two behaviour fixes:

  - **A hand-supplied qualified id now takes the same predicate as the three arms beside it.**
    `lore link --decision opum-ai/lore-cli:DEC-9` was stored **verbatim**: this was the FOURTH arm
    writing the stored `<repo>:DEC-N` field, after `--repo`, the name derived from `origin` and the
    workspace member id, and the only one that never validated — so an owner/repo PATH reached a
    committed document, where DEC-192 (5) specifies a repository NAME that is identical in every
    clone and worktree. It is refused **by name** now. Whitespace cannot reach this arm (the id
    grammar excludes it), so `/` and `\` were the residual hole. **A valid `<repo>:DEC-N` is still
    stored verbatim and a bare `DEC-N` still takes the resolved qualifier**, unchanged.
  - **A remote URL whose last segment is a PORT yields no name.** The split on `:` takes the last
    colon, so `https://host:8080` and its trailing-slash twin left `8080` as the "repository" — a
    port is not one, and writing `8080:DEC-1` into a committed document is worse than refusing to
    guess. The derived arm now returns nothing and the caller answers with its own refusal that
    names `--repo`. A segment that truncates to nothing (`git@host:.git`) was already safe and is
    now pinned. **The single-suffix strip is unchanged and deliberate**: `x.git.git` still yields
    `x.git`, which is the directory `git clone` itself would create from that URL.

  Also, no production change: a padded workspace `memberId` is pinned as refused, with the reason
  recorded that it does NOT trim where `--repo` does (a member id is configuration, so a padded one
  would store a qualifier no reader can match back to the member it names); the doc-side
  case-collision proof now also asserts the colliding **sibling** was left untouched; and on the
  case-sensitive leg the runtime case probe is **asserted** rather than trusted, so a runner that
  collapsed the pair fails loudly instead of turning the proof into a green skip.

- **`lore link --decision`'s repository qualifier is a NAME at every arm, and it no longer refuses a
  document id for a reason only the task arm can encounter** (LCLI-727, the round-2 review follow-ups
  from LCLI-670). Two behaviour fixes:

  - **F11** — `--repo` accepted `/` and whitespace, so `--repo "lore cli"` wrote `lore cli:DEC-1`,
    which nothing can split back into repository and decision, and `--repo opum-ai/lore-cli` stored a
    SECOND spelling of a repository its own remote already names. ONE predicate now holds all three
    arms that produce a qualifier — the flag, the name derived from `origin`, and the workspace member
    id, which was unvalidated entirely — so a name carrying `/`, `\`, `:` or whitespace is refused by
    name. **A name that was already acceptable is still accepted, unchanged**; what changes is that
    such a value is no longer written.
  - **F12** — the Backlog-label guards (comma-bearing id, case-colliding id) ran on the `--decision`
    arm, whose write is doc-side only and which can never send a label, so `lore link adr/0001-a,b
    --decision DEC-9` was refused for a reason that arm cannot encounter. Both guards are skipped
    when the run sends no label. The task arm is unchanged, and still refuses both.

  Also: `originRepositoryName` takes an injectable synchronous `git` transport, so the branch that
  treats "no `git` to run at all" as "no remote to read" is finally reachable from a test (F13); and
  four code-hygiene nits are cleared (F16).

- **A profile that declares its own ADR `status` enum emitted that enum but was validated against the
  built-in one, so its own schema declared documents valid that `lore` refused to load** (LCLI-723,
  DEC-192 (4)). The effective lifecycle enum is now the profile's DECLARED `status` enum where it
  declares one, and the built-in `draft` / `stable` / `deprecated` only where it declares none — and
  one source feeds all three readers: the schema `lore init` and `lore schema export` emit, the
  load-time check, and `lore supersede`. A `[draft, approved]` profile now accepts `approved` on an
  ADR and rejects `stable`, on OKF 0.1 and 0.2 alike. **On OKF 0.2 the enum governs `status` for
  EVERY type, not only an ADR** — the ADR-only reach is the 0.1 carve-out for task-coupled types
  (whose `status` is the task rollup there), not a rule about 0.2; a custom profile that declares
  its own `status` enum is held to it on every type it declares, and a type that RE-declares
  `status` without an enum (`status = {}`) falls back to the built-in triple, because a type's own
  field replaces the base one rather than merging with it. **`lore supersede` follows the same enum**: it
  writes `deprecated` where the effective enum has it, else the type's `superseded_status`, and
  otherwise refuses by name, quoting the enum and the key to set, rather than writing an out-of-enum
  value. A profile that declares no `status` enum — including the built-in one, and every bundle with
  no `.lore/profile.toml` — behaves exactly as before, and its emitted `.lore/schemas/*.json` are
  byte-identical.

- **`lore supersede` wrote a lifecycle `status` that was never valid, and `lore check` did not report
  it on an OKF 0.1 bundle** (LCLI-669, DEC-192). The lifecycle enum is `draft` / `stable` /
  `deprecated` — declared in every profile's emitted `adr.schema.json`; `superseded` was never a
  member on 0.1 either. Two fixes: the enum is now enforced on **ADR documents on every OKF version**,
  not only on 0.2 (on 0.1 the same `status` field is the task-rollup key for task-coupled types, so
  the enum reaches only where it is the lifecycle field), and `lore supersede` writes `deprecated` on
  0.1 exactly as it already did on 0.2. **Existing 0.1
  bundles**: the one-line fix is `status: superseded` → `status: deprecated` on the superseded
  document; its `superseded_by` back-reference is unaffected. The defect is that `lore supersede`
  WROTE `superseded`, which was never a legal lifecycle value; on an ADR that spelling now fails to
  load (exit `6`), so it cannot be relied on. On a 0.1 document that is NOT an ADR the marker
  still loads — `status` is that type's task-rollup key — and `lore supersede` refuses it as a
  conflict (`5`) rather than overwriting the rollup, so it is never superseded twice.

- **The Lore pane no longer auto-starts in a teammate, headless or workflow process** (LCLI-705).
  Every Claude process loaded the plugin, opened the pane and refreshed it every 30 seconds with no
  in-flight guard — half a host-load incident on 2026-10-12 (host load reached ~300). On
  `session.start` the pane now opens, and its clock is registered, only when a person is at the
  prompt (`isInteractive`) and the process is not a teammate (`CLAUDECODE !== "1"`); an explicit
  open — the dashboard tool, or the band's button — still works and starts the clock then. The
  clock is registered once per process, its whole callback is guarded in flight so a slow period
  skips its tick rather than stacking, and the timer is cancelled at `session.end` (which clears both
  in-flight guards). A refresh already in flight **coalesces** a second request rather than dropping
  it — exactly one more refresh runs after the current one finishes, so a person's press is never a
  silent no-op. The only thing skipped in flight is a tick that meets a PRIOR TICK; a tick that meets
  an in-flight refresh is coalesced like any other caller. No subprocess
  spawns without its own timeout.

- **A rerun after a COMPLETED Backlog-to-Quest migration is an idempotent success, keyed on Quest's
  durable status rather than Lore's local record** (LCLI-700). LCLI-699 made a rerun idempotent only
  while its pending record survived, and a migration that completed with no removal requested cleared
  that record — so a later `--remove-backlog` rerun re-entered the fresh path and could collide on the
  aliases the first run created. Now a successful apply records the digest it applied as a durable
  hint in Lore's own state, and a rerun runs ONE read-only `preview` to compute the current digest and
  asks Quest's `migration backlog status`: an applied receipt returns the existing result with an
  additive `alreadyApplied: true` and applies nothing, and the local pending record is a
  crash-recovery cache only, never the gate. A current digest that differs from a hint Quest still
  confirms applied refuses with `backlog.diverged-from-migration`, whose remedy now names BOTH causes
  — `backlog/` changed (restore it), or this run's migration flags differ (the digest is
  option-sensitive; rerun with the original flags) — and carries `--actor`/`--actor-kind` on the
  printed rollback command so it runs as shown. The post-migration notice's `--remove-backlog` next
  step is now truthful, and `docs/reference/cli-surface.md` no longer offers discarding `backlog/` as
  a recovery a rerun can use.

- **A rerun after an applied Backlog-to-Quest migration whose pending record survives is an
  idempotent success, not an exit-5 alias collision** (LCLI-699). `lore init --tracker quest
  --migrate-backlog --remove-backlog` now clears its pending migration record only *after* the
  removal resolves, so a refused `--remove-backlog` (a `backlog/` git cannot prove recoverable) — or
  a crash before the removal — keeps the record and a rerun resumes it: one read-only `preview`
  fingerprints the source, a match returns the existing receipt with an additive `alreadyApplied:
  true` and applies nothing, and a changed source refuses with `backlog.diverged-from-migration`.
  Previously the record was cleared first, so a rerun re-previewed and died on the aliases the first
  run created; the refusal hint and the migration docs now name that rerun as the recovery. This
  covers the paths where the record survives; a migration that COMPLETED with no removal requested
  clears its record on success, so a later `--remove-backlog` rerun re-enters the fresh path — fixed
  by LCLI-700, which keys that rerun on Quest's durable status.

- **The portability check no longer flags the character references its own message recommends**
  (LCLI-663). `mdxHazardFindings` scanned each mdast text node's **decoded** value, and mdast
  resolves character references before that value reaches the scan — so a source `&#123;` arrived
  as a literal `{` and a source `&lt;` as `<`, and both were flagged. The finding's message names
  escaping as one of its two remedies, so an author who followed it (`&#123;`, `&lt;`) stayed red,
  contradicting the portable-markdown spec, which states that escaping **is** portable. The scan
  now reads each text node's **source** span, so references pass and raw `<`/`{` in prose still
  warn. Found in the field by opum-doc on lore 0.12.0, measured 2026-10-01.

- **`lore sync` logs no entry for a commit whose only bundle change is `docs/log.md`** (LCLI-711,
  DEC-172 (4bq)). The log's own file counted as a touched folder, so every sync that committed the log
  earned another entry and the log never reached a fixed point. A mixed commit (the log plus a concept)
  is still logged by its other paths, and `index.md` still counts. Entries for commits that also touched
  `docs/log.md` therefore move from the shared parent section (for example `## docs`) to their other
  paths' deepest common folder (for example `## docs/adr` or `## docs/reference`); the set of entries
  is unchanged, so a sync that only moves entries between sections loses and duplicates none
  (LCLI-763).

- **`scripts/promote-latest.mjs` refuses a zero-byte promotion record** (LCLI-641). An empty record
  read as "no record", so a `--promote` reached the exclusive record write and died with an uncaught
  `EEXIST`. It is now refused before any registry write, on `--dry-run` and `--promote` alike, naming
  the path and exiting `1`. A missing record still takes the fresh path unchanged.

## [0.13.0] - 2026-10-07

### Added

- **The `opum-lore` plugin now ships the Lore pane** (LCLI-664; OPAG-1075) — a Claude Code
  hooks module ("mod") that puts the repository's documentation bundle in a pane. It browses
  the bundle's concepts by type from `lore query` and opens one rendered as Markdown or raw
  with its frontmatter; internal link clicks navigate in the pane with a Back history; search
  takes free text with type and tag filters, and a refs toggle adds `--across-refs` to read
  open pull requests; New creates a document through `lore new` and opens whatever id comes
  back, so the pane mints no ids of its own and cannot collide with documents created on a
  branch; a fields form rewrites the open document's frontmatter, then validates the written
  file with `lore validate`, keeping the previous bytes and showing lore's own message when
  validation fails; rename, supersede, link and unlink run the matching `lore` command and
  then `lore sync`. Everything goes through the CLI rather than a reimplementation, so link
  repointing on rename and managed task blocks stay lore's own behaviour. Body editing is the
  fields form, a **lightweight inline editor** for the body (text, cursor, insert/delete and
  undo/redo in a `Client` region, drawn with the engine's own elements and saving through the
  same `lore validate` path), an **Open in editor** action that hands the file to the person's
  own `$EDITOR` through the session's shell escape (the inline editor is offered only on the
  terminal and desktop surfaces, and the pane points at this action instead wherever the surface
  has no editor region — the VS Code surface has none, and the mobile surface is told the pane
  needs the terminal or desktop), and an **Ask Claude…** button that fills
  the prompt box and sends nothing itself, so Claude's normal permissions and this
  repository's documentation rules apply; Markdown, diff and syntax highlighting use the
  engine's own `Markdown` and `Code` elements rather than a bundled renderer, and the editing
  model is vendored `@codemirror/state` with its license and provenance recorded beside it
  (a hooks module can import only its own files and `claude-code`). The
  pane ships in the plugin cut from this repository's release tag, so a plugin user gets the
  pane matching the CLI version they installed; mods need Claude Code 2.1.287 or later. Its
  component reference is [Lore pane mod](docs/reference/lore-pane-mod.md).
  The module's tests run under the Claude Code engine against a stage of exactly what the
  plugin ships — `bun run test:mod` (`scripts/mod-test.mjs`) — and CI runs them in a
  `mod gate (opum-lore plugin)` job. That harness fails rather than skipping when it cannot
  test anything (no `claude`, one older than 2.1.287, a shipped directory absent, a stage with
  no module), and it reports its typecheck as **NOT TYPECHECKED** rather than implying one it
  could not run: the typecheck is machine-local against the engine's own declaration and CI
  cannot assert it. Covered by the module's tests: browse, read, Back, Raw, search and its refs
  toggle, New, the fields form with its validation-failure path, the inline editor (a key,
  the cursor cell, undo, Save through `lore validate`, and the rejected-save restore), and the
  rename/`lore sync` argv. Not covered, and so not claimed: supersede, link, unlink, Ask
  Claude…, Open in editor, and the uncommitted-changes landing strip.

- **The Lore pane gains a full-screen toggle and an entry point of its own** (LCLI-666, LCLI-667,
  LCLI-668) — opum-doc's "add full screen mode and a toggle for it" and "'lore-pane' to just
  'lore'". `z` inside the pane flips it between its normal size and the largest the surface
  allows, and the dashboard tool's `full` argument opens it full screen directly; a second press,
  or `full` again, returns it to normal, and the choice is remembered across sessions. In full
  mode the pane draws the outline, or the search results, beside the open document once it has at
  least 120 body columns, and keeps its stacked layout below that. The pane's command name moved
  `/lore-pane` → `/lore` in the design and then off the slash surface entirely: the engine refuses
  a mod command named `lore`, which the plugin's own `lore` skill owns, and registering one skips
  the whole `session.start` hook — so the pane ships **no slash command of its own**, and its only
  entry point is the module's `mcp__opum-lore__dashboard` tool, which the `lore` skill routes to.
  `/lore dashboard` (and the plain words "lore dashboard") opens the pane as it stands;
  `dashboard full`, `dashboard <doc-id>` and `dashboard search <text>` map to the tool's `full`,
  `doc` and `query` inputs, and every argument that does not start with `dashboard` goes to the
  CLI as before. The tool never takes the keyboard — a Tab or a click gives the pane the keys.

### Changed

- **The pinned Bun moves back to `1.3.14`, and `engines.bun` narrows to `>=1.3.14`** (LCLI-686;
  DEC-163 (8), opum-doc, 2026-10-06). The LCLI-660 two-window measurement found the Linux epoll
  runtime race on the `1.4.2` pin (10/20 and 17/20 CI runs) and never on `1.3.14` (0/20 in both
  windows), and that race is what failed the required ubuntu `lint · typecheck · test` leg even on
  diffs that cannot reach a test. The `1.4.2` floor existed for the LCLI-648 parser panic, which
  DEC-163 (8) works around by avoiding the construct — lore's source carries no `Bun.Transpiler`
  and no top-level `declare` binding, so the panic cannot reach shipped code. The floor test that
  exercises the repro now skips itself on `1.3.14` and names LCLI-648, re-arming if the pin moves
  forward again. Breaking for consumers who read `engines.bun`, as LCLI-648's move was.

- **The `lore agent context` pack footer now counts the eligible deck, and a
  zero-score omission carries its own reason** (LCLI-680; ODOC-437 slice 1, AC1).
  `total`, `shown` and `truncated` are computed over the candidates that remain
  after the zero-score exclusion — selection step 4 of the opum-doc task-context
  contract, `docs/specs/opum-task-context-and-evidence-contract.md`, which drops a
  candidate scoring zero once the task's own terms rank the deck. Such an exclusion
  happens before any budget is spent, so it is not a budget cut and no longer sets
  `truncated`: a pack that holds every eligible candidate reports `truncated:
  false` however many zero-score candidates it excluded (measured on this
  repository's own `implementation` profile: the LCLI-289 pack now reads
  `198 of 198; truncated: no` where it previously counted the full declared deck;
  the count moved from 197 to 198 because this change's own documentation edits
  grew the declared deck).
  The exclusion stays visible — the catalog reports a source all of whose
  candidates were excluded this way with the new reason `omitted-by-relevance`,
  distinct from `omitted-by-budget`, so a zero-relevance exclusion is never
  reported as a budget cut. Contract-visible for consumers of
  `agent.context.export`: the meaning of the footer's `total`/`truncated` changes
  as described, so that envelope's `schemaVersion` is bumped `2` → `3` under
  cli-contract §7.1 — a meaning change to existing fields, scoped to that `kind`.
  The `agent.workflow.projection` envelope is bumped `1` → `2` by the same change,
  since it embeds a pack compiled by the same selection code, so `total`, `shown`,
  `selectedCount`, `topScore` and `reason` move inside it too (`lore help --json`
  now reports `kindSchemaVersions: {"agent.context.export": 3,
  "agent.workflow.projection": 2}`); its embedded pack stays hit-free. A source
  dropped whole by relevance now reads a different `reason` than one dropped by
  budget; the new `reason` value is additive under §7.1, as the workspace-only
  reasons were.

### Fixed

- **The capacity measurement now stands for the largest pack a real task can compile** (LCLI-662;
  DEC-98 B, [ADR-0025](docs/adr/0025-the-capacity-measurement-reserves-the-worst-case-bundle-wide-query-section-and-renders-score-annotations-at-full-width-dec-98.md)).
  `lore check`'s `agent-profile-capacity` measurement previously excluded the bundle-wide query
  section a real `lore agent context` pack renders, and rendered its score placeholders one character
  wide where real scores render seven to ten — so a green check could certify a profile whose real
  task pack dropped a declared source by budget (measured: a declared set green at 2957 tokens
  against a 2982-token budget, `omitted-by-budget` on the pack; and hit-free packs up to ~500 tokens
  larger than the measurement on this repository's own profiles). The measurement now reserves the
  query section's worst case, task-independently, and renders score annotations at full width, so a
  budget that satisfies it cannot start dropping declared evidence on a task — up to the one residual
  ADR-0025 records and measures: the pack header renders the task text verbatim, so a task much
  longer than the measurement's fixed stand-in can still consume the margin. The finding is still
  computed from the declaration and the bundle, never from a task. This ships as a **warning** for
  one release before LCLI-646 flips it to an error (DEC-11).
- **The Lore pane's full mode now follows the engine's own sizing, and its answers report what
  actually drew** (LCLI-675; DEC-154). The pane asked for `rows - 6` inline, where the engine caps
  an inline pane at `rows - 11`, so a full request could never be granted as asked; its docked
  request was computed from the conversation column — a shrink request that a kept
  `pluginPanes.dockColumns` then beat anyway — and the `dashboard` tool answered with the size it
  asked for rather than the size that drew. The module now asks `rows - 11` inline and recovers
  the terminal width in the dock from one render (transcript + the drawn body + the divider, less
  the engine's 24-column floor), asks once per toggle rather than on every resize, tells the
  person plainly when a width they set is being kept (`Width kept at 80 (you set it): drag the
  pane edge to change`) instead of a generic hint — its first cut read "held" from an ask's
  outcome and stayed quiet on a bare shortfall, which LCLI-676 corrected to the design's own
  rule and Quest's board's, below — and reports the drawn size — `the full size` only within
  4 cells of the ask, the drawn size and its reason otherwise, `full requested` when the draw
  is not yet known.
- **The Lore pane's kept-width line, its tool answer and its mode control now read the same
  state the same way** (LCLI-676; seq 243, `ODOC-OP-2026-10-03-74`). The operator's re-test at
  `466dee64` found the held-width line (`Width kept at 80 (you set it): drag the pane edge to
  change`) never drawing while `pluginPanes.dockColumns` was kept, and the `dashboard` tool
  answering `opened at 80 columns; the pane kept its width` — the not-held wording, with
  "opened" twice — where Quest's board said `the width is kept` for the same state. Measured
  in a real pty on Claude Code 2.1.288: the line's condition suppressed the render that spends
  a full ask, and a kept width makes the module's size request a no-op, so no further draw
  came to say it on and the suppressed draw stood permanently. The line now reads the
  design's own rule on every short docked draw (within 4 cells granted, anything further off
  the person's own — the classification Quest's board makes of the same state, seq 234), the
  tool's dock short case uses that classification and Quest's wording (`Opened the Lore pane
  at 80 columns; the width is kept.`), and the header's mode control shows the current state
  with the key as its hint (`Normal · z for full` / `Full · z for normal`) rather than the
  action it used to name.

## [0.12.0] - 2026-09-29

### Added

- **`lore query --across-refs` — read the bundle across refs, read-only** (LCLI-652; ODOC-330 /
  DEC-40, paired with quest-cli QCLI-417). A document added on an open pull request is invisible
  until it merges, because a checkout sees only its own bundle; this answers for the repository.
  Bare, the population is `origin/dev` plus every open pull request into `dev`, discovered
  through `gh`; given one or more ref names, it is exactly those refs, resolved locally with no
  forge and no fetch. Every hit gains `refProvenance` `{ref, pullRequest, sha}` — a separate key
  from `--workspace`'s `provenance`, which carries an unrelated workspace identity — and every
  answer reports `coverage` `{complete, population, discoveredAt, refsRead[], refsUnreadable[]}`
  as an envelope key between `data` and `principal`, in the shape agreed byte-for-byte with
  quest-cli. Conflicting copies of one id are shown side by side, never merged: an id on
  `origin/dev` always emits dev's row, another ref's copy emits a row only when its bytes differ,
  and an id absent from dev emits one row per ref carrying it. Nothing is written — other refs
  are read with a destination-less `git fetch` (objects only) and `git archive` into a temporary
  directory, and `lore sync` refuses the flag, since a branch's managed blocks regenerate only
  from that branch's own records. An incomplete read is a `drift` error at exit `6` naming the
  unreadable refs and carrying the coverage object in the error's `input`, with nothing on
  stdout; `--allow-partial` answers at exit `0` with `complete: false` instead. With no `gh` on
  PATH, or an `origin` that is not GitHub, the run degrades to `population: "dev-only"` the same
  way — incomplete coverage, never an uncaught failure.

### Changed (breaking)

- **The pinned Bun moved from `1.3.14` to `1.4.2`** (LCLI-648, pair with quest-cli QCLI-411).
  Marked breaking because `engines.bun` moves with it to `>=1.4.2`, so the declared support floor
  narrows: a consumer running the package from source on Bun 1.3.x is now outside it. Nothing
  else about the surface changes.
  `1.3.14` mis-parses a TS contextual keyword — `declare`, `type`, `abstract`, `namespace`,
  `module`, `global`, `interface` — that starts a larger expression, desynchronising the parser's
  scope tracking and panicking the runtime: `oven-sh/bun#31239`'s repro exits 133 with no output
  on `1.3.14` and exits 0 on `1.4.2`, and `test/bun-declare-binding.test.ts` pins that on the
  pinned runtime. Two upstream behaviour changes ride along. `Bun.Glob` now descends
  into dot-directories by default — `.github/workflows/*` returns 0 matches on `1.3.14` and 4 on
  `1.4.2` (`dot: true` returned 4 on both) — which changes what a dotted `lore replace --in`
  pattern matches, previously nothing. And `Bun.TOML.parse` rejects an imprecise bare integer
  literal that `1.3.14` silently rounded; both runtimes still surface a stable `validation` error
  naming the config file, and `test/config.test.ts` covers each shape.

- **`lore` now refuses to drive a `quest` that is not its exact pair version** (LCLI-650; DEC-31
  adopting the opum-doc ADR `lock-lore-and-quest-to-their-exact-pair-version-at-runtime`). The two
  CLIs carry one version number in every release (constitution Article 3 clause 1), so a correct
  install never notices: the check compares the full version string once, at the capability gate
  every quest-backed command passes before its first quest spawn. A mismatch fails — exit `6`,
  `validation`, with a message naming both installed versions and the side to upgrade — rather than
  warning. Marked breaking because a mixed pair that used to work (lore X against quest Y) now
  refuses until the older side is upgraded; that is the intended cost, and the message names it.

- **`lore init` detects a tracker, offers, and instructs — it never installs, initializes, or migrates
  one for you** (LCLI-656; DEC-57, adopting ADR-0024). Every path that used to act on the operator's
  behalf now stops with the exact commands instead. A `quest` selection with no `quest` on `PATH`
  stops with the install pinned to lore's own exact version (`npm install -g
  @opum-ai/quest@<lore's version>`) plus `quest init` (dropped when the repository already has a
  Quest workspace) and the rerun; a `backlog` selection likewise names `backlog.md` and its floor.
  A repository holding a Backlog project is offered the migration commands rather than migrated
  from the wizard, and no TTY means the same stop rather than an assumed "no". Marked breaking
  because three previously-advisory cases are now stops: `--tracker quest` or `--tracker backlog`
  with the CLI missing or the project uninitialized used to warn and persist a selection (exit `0`)
  and now stop with the instructions (exit `3`/`6`), writing nothing at all — the stop precedes the
  scaffold, so neither the selection nor the bundle lands until the backend can serve it. `--install-tracker` and `--no-install-tracker` are accepted for one release as no-ops that
  print a deprecation note — they install nothing, on any path, and together remain a usage error.
  The wizard's post-migration `backlog/` removal offer is gone with the wizard's migration arm
  (the flag path's `--remove-backlog`/`--no-remove-backlog` is unchanged), `--no-tracker` remains the
  documented opt-out, and a bare non-interactive `lore init` still pins the default backend and
  probes nothing (LORE-260). The remedy names lore's own exact quest version, never `latest`, so the
  onboarding message and the runtime pair-lock refusal are one sentence.

### Changed

- **A profile anchor on a heading nested inside a blockquote or a list item resolves, instead of
  crashing `lore agent context`** (LCLI-647; DEC-22 option A). The renderer read top-level headings
  only while the validator's walk saw every node, so such a profile validated and then exited `1`
  with zero bytes of stdout; both now read one shared heading enumeration. A nested section's region
  stops at its container and its breadcrumb names its nested ancestors; an anchor that matches no
  heading is a `validation` refusal (exit `6`) with a remedy, never an uncaught crash. Where a
  duplicate heading takes a slug (a quoted `# Overview` beside a top-level `## Overview`), an anchor
  on that slug now resolves to the heading the slugger assigns it — the meaning the validator and
  GitHub's own anchors already used. That re-points one case a profile could have relied on: an
  anchor of `#overview` where a quoted `# Overview` took the slug resolves to the QUOTED heading,
  not the top-level one the pre-fix renderer picked; anchor `#overview-1` for the top-level heading.
  Classified `### Changed` rather than breaking: the pack item's target changes, but nothing is
  refused that worked before, and the pre-fix target was the violation of this repository's own
  retrieval spec.
- **A RESUMED `promote-latest` run now refuses when any package's current `latest` is newer than
  `--version`** (LCLI-638, twin of quest-cli QCLI-405). The LCLI-631 gate validated the record a
  FRESH run was about to write, and a resume reuses the record the first run wrote instead — so
  nothing compared the registry as it reads NOW with `--version`, and a run resumed after something
  else moved `latest` ahead would move it backwards, the move the ADR refuses. `planPromotion` now
  makes the same numeric comparison on the resume path, before any write, naming the package and
  both versions; a package already at `--version` stays accepted, which is the partial state a
  resume exists for. The comparison is by the release a live value leads with, so a registry
  `latest` of `5.7.0-rc.1` counts as newer than `5.6.7` and refuses, while `5.6.7-rc.1` or
  `5.6.7+build.7` is not newer than `5.6.7` and still resumes. On a fresh run, a package whose
  current `latest` is not a plain `X.Y.Z` now gets a headline in the registry's own terms before
  `validateRecord`'s "recorded prior latest ...", which named a value nothing had recorded yet.
- **Every release script now runs its CLI when it is invoked through a symlinked path** (LCLI-637,
  twin of quest-cli QCLI-404). Six scripts guard `main()` — `launcher-equivalence`, `pair-receipt`,
  `promote-latest`, `version-parity`, `github-release` and `check-breaking-bump` — and all six
  compared `resolve(process.argv[1])` with `fileURLToPath(import.meta.url)`. That is false through
  any symlinked path, because `resolve()` never follows a link while Node resolves `import.meta.url`
  to the module's real one; the macOS tmpdir (`/var` -> `/private/var`) trips it with no symlink of
  anyone's own. The failure was silent in the worst way: the process exited 0 having done nothing,
  so a release gate reported success for work it never did. All six now call one shared
  realpath-based `isMain()` in `scripts/is-main.mjs`, and `test/lcli637-is-main-symlink.test.ts`
  invokes each of them through a real symlink and fails against the old guard. Measured before:
  `node scripts/version-parity.mjs --help` exits 2 with 52 bytes of usage, the same file through a
  symlinked directory exits 0 with 0 bytes. After: both exit 2 with byte-identical output.
  `check-breaking-bump.mjs` is in the list because re-measuring the inventory repo-wide found it,
  not the four sites the record named.
- **`provenance-post`'s not-published warning now leads with the cause that run's publish job
  allows** (LCLI-635, LCLI-628's reviewer finding F4). A package this release should have published
  but the registry does not list has two explanations — a publish that stopped partway, or the
  registry read API lagging a publish that succeeded (LCLI-460). The warning led with the partial
  publish either way, so on a run whose publish job was green it named a cause that could not be
  true and prescribed "Re-run failed jobs" for bytes that were already on the registry. `release.yml`
  now passes `needs.publish.result` to `scripts/release-provenance.mjs --post` as the new
  `--publish-result` flag, which is required there: `success` means every package is on the registry,
  so the warning leads with the read-API lag and does not prescribe a resume, while any other value
  makes a partial publish the likely cause and sends the reader to the publish job's log, the one
  thing that tells the two apart. The same choice orders the job summary's verdict. A value outside
  GitHub's result vocabulary is refused (exit 2) rather than read as "not success", and
  `--publish-result` is refused on `--pre`, which has no not-published branch.
- **A malformed window variable now fails the release BEFORE the first publish, and fails a
  `publish:false` rehearsal too** (LCLI-634, extending LCLI-630). `vars.REGISTRY_WINDOW_SECONDS` and
  `vars.PROVENANCE_WAIT_SECONDS` are refused unless they are a whole number of seconds (0 to
  999999999, no leading zero), naming the variable and showing the value escaped. A new always-run
  `release-window` job refuses the repository/organisation-scoped value on every dispatch; the
  `publish` job refuses the environment-resolved one before its first publish. The LCLI-630
  post-publish check stays as defence in depth. `scripts/release-provenance.mjs`'s `--wait-seconds`
  now refuses `30m`, `08`, `1e3` and `abc` instead of reading them as 30, 8, 1 and a crash.
- **Release prep refuses a patch-level bump when the notes for the version being released carry a
  breaking-change marker** (LCLI-632, paired with quest-cli QCLI-328; ADR in opum-doc).
  `scripts/check-breaking-bump.mjs` compares the checked section with the previous version heading
  and refuses a patch bump when that section carries a `### ... (breaking)` heading, or lore's
  legacy bold behaviour-change marker, whose refusal names the canonical `### Changed (breaking)`
  spelling. Because lore and quest share one version (constitution Article 3 clause 1), the gate
  also reads quest-cli's `CHANGELOG.md` by ref and applies the same rule, and an unreadable quest
  changelog is a refusal, not a pass. `release.yml`'s new `breaking-bump` job gates the publish job.
- **`scripts/release-provenance.mjs` refuses an `acknowledge_dangling_provenance` dispatch input
  that could forge workflow commands** (LCLI-636). The value previously printed raw inside
  `::warning::` lines, so an API dispatch with an interior CR/LF could have forged runner commands
  and annotations. The input is now refused (exit 2) when it still contains `%`, a newline, any
  other control character, or DEL after trimming, with the value shown escaped.
- **`lore` reads quest's terminal statuses from `quest task status-flow` instead of treating only
  `Done` as complete** (LCLI-633, paired with quest-cli QCLI-331 and its later QCLI-406). A task in
  quest's `closedStatus` is now complete for Story/Task coupling and `lore check`, and the adapter
  accepts a terminal status set within the status flow plus `closedStatus`. A genuinely foreign
  terminal status is still drift, and its message names a lore/quest version mismatch rather than a
  too-old quest.
- **`lore read` renders the markdown body when stdout is a terminal** (LCLI-615). It renders
  headings, emphasis, lists and task lists, block quotes, fenced code, links (as `text (url)`) and
  GFM tables, word-wrapped to the terminal's width. `--plain`, piped output and `--json` are
  unchanged and byte-for-byte, so `lore read <id> | tail -n +3` still recovers the body. Terminal
  control sequences in a document are removed before rendering, including ones produced by
  character references such as `&#x202E;`. `NO_COLOR` removes all styling and keeps the layout.
  New exact-pinned build dependencies, compiled into the binary: `mdast-util-gfm` 3.1.0 and
  `micromark-extension-gfm` 3.0.0 (MIT; the binary grows by about 66 KB).
- **`scripts/promote-latest.mjs` cuts lore's GitHub Release itself, and refuses before anything
  moves if it could not** (LCLI-622, paired with quest-cli QCLI-398 and QCLI-401). On `--dry-run`
  and `--promote` alike, before the record or any registry write, it refuses when `CHANGELOG.md`
  has no non-empty `## [X]` section, when `gh` cannot read the repository, or when `vX` already
  exists as a draft, a prerelease or with different notes. An existing release is never edited.
  Once `latest` is verified it removes the private npmrc, then creates `vX` from that section
  (non-draft, non-prerelease, `--verify-tag`, marked latest), or only marks an identical existing
  release latest. A failed cut exits `3` with "do NOT roll back" and the repair command
  `node scripts/github-release.mjs --version X --create`, and the README read-back still runs. The
  post-latest checklist reports the outcome instead of printing `gh release create`. The first
  live cut is the next promotion.
- **`scripts/promote-latest.mjs` refuses a `--version` that would move `latest` backwards, or is
  not plain `X.Y.Z`** (LCLI-631, paired with quest-cli QCLI-402). On a fresh `--dry-run` or
  `--promote`, before any registry write, it refuses a `--version` older (numerically) than any
  package's current `latest`, naming both versions, and it refuses when a current `latest` is not
  a plain release. Before this, such a run wrote a record that both resume and `--rollback` then
  refused, which stranded the promotion. A prerelease `--version` was already refused earlier, by
  the equivalence check, and a test now holds that end to end. Backports and prereleases are not
  a promote use case. A resumed run was not re-checked against a current `latest` until LCLI-638,
  which closed that: see the bullet above.
- **The root launcher stages as `X-rc.N`; the platform packages still stage as `X`** (LCLI-621,
  constitution Article 3 clause 5 as amended by ODOC-302). The Release run's `npm-packages`
  artifact now carries eight tarballs: the six platform packages at `X`, the launcher at `X-rc.N`
  and the launcher at `X`. Staging, from `release.yml`'s `publish` job or from
  `scripts/publish-release.sh`, publishes seven of them under `release-candidate`: the platforms
  at `X` and the launcher at `X-rc.N`, which pins the platforms at exactly `X`. The `X` launcher
  is carried and never staged. `N` is the new `launcher_rc` dispatch input, which defaults to `1`.
  A re-stage of the same `X` takes the next `N`, and works only if the new run's platform tarballs
  are byte-identical to the ones already on the registry. That has been measured once: two Release
  dispatches on the same commit, `20a1d24b` (0.6.1, runs 34783940117 and 34786808767), produced
  seven byte-identical tarballs. From a different commit it is unmeasured. The final `X`
  launcher reaches `latest` through `scripts/promote-latest.mjs`; see the next entry.
- **`latest` gets the launcher by a fresh publish of the qualified `X`, last** (LCLI-621, Part B).
  `scripts/promote-latest.mjs` now takes `--release-run <id>`. It downloads that run's
  `npm-packages` artifact afresh and re-runs the equivalence gate on it. It then re-reads the
  pass-1 receipt against the artifact. That receipt's `commit` must be what `v<version>` peels to,
  its `launcherVersion` must be the artifact's `X-rc.N`, and its `launcherSubstitution` must be
  `MATCH` naming the basename `opum-ai-lore-<X>.tgz` at the artifact `X` launcher's sha256. The
  staging check reads `X-rc.N` on the launcher, and the pair receipt's `launcherVersion` is now
  required and must equal the artifact's rc. A receipt without `launcherVersion` refuses, as
  quest-cli's reader refuses it. Before anything moves, and again after the six platforms move by
  dist-tag, `npm pack` of the registry's `X-rc.N` must be sha256-identical to the artifact's rc.
  The `X` launcher must be equivalent to that served rc and still hash to the receipt's
  `finalTarball.sha256`. Then it runs `npm publish <X> --tag latest`, last. That is the one publish
  in the repository without `--tag release-candidate`, and a test holds it to that one site. If
  `X` is already on npm as the artifact's bytes, it moves the tag instead. Other bytes refuse
  before anything moves. Afterwards it verifies `latest` on all seven packages and npm's `X`
  integrity. It then reads the package-level `readme` back; the next entry says how (LCLI-616
  replaced a warn-only byte count). A failed platform move or launcher publish restores every
  `latest` that run moved, the launcher's included, by dist-tag. A failure in the step-7 checks
  afterwards restores nothing by itself, by design, and names `--rollback <record>` as the remedy.
  `--rollback` restores every recorded `latest`. Nothing is unpublished. Every npm call the promotion
  and pair-receipt scripts make passes both `--registry=https://registry.npmjs.org/` and
  `--@opum-ai:registry=https://registry.npmjs.org/`. That covers the dist-tag moves, the publish,
  every `npm view`, and the `npm pack` of the served rc. `--registry` alone does not beat an
  `@opum-ai:registry` set in a user, project or global npmrc, as measured on npm 12.1.0. Every
  read also passes `--userconfig=/dev/null`, so no token is sent. The Release run must be a
  `workflow_dispatch` run built from `opum-ai/lore-cli`. The spec is quest-cli's promote clause
  (QCLI-399, `e3c59d7b`) and opum-cli-e2e's `receipts/README.md` steps 5 to 7 (`4f078e6b`).
- **The README read-back runs after the final `latest` publish, with three verdicts** (LCLI-616,
  OPAG-474 AC3). `scripts/promote-latest.mjs --promote` runs `scripts/readme-readback.sh` once,
  after step 7, in a private directory holding the `X` launcher tarball's own `package.json` and
  `README.md`. The registry pins travel in its environment. Every inherited npm config variable,
  in either case, is dropped first, because an uppercase `NPM_CONFIG_@OPUM-AI:REGISTRY` beat the
  lowercase pin. `REGISTRY_WINDOW_SECONDS` passes through, and `--dry-run` does not run it. The
  script now ends every path, an interrupted one included, with one line:
  `A4 VERDICT: PASSED|NOT-CONFIRMED|FAILED <reason>`. Promote reads that line, not the last line
  printed. An empty `readme` after the window is settled by one packument read of `readme` and
  `versions`. If that read already lists the version, the verdict is FAILED (OPAG-474). If not, it
  is NOT-CONFIRMED, because lag is not ruled out: the packument had no `readme` before this
  publish. The previous-release pick skips `X-rc.N` versions, which sort just below `X` and never
  set the field. PASSED exits `0`. NOT CONFIRMED and DID NOT PASS both exit `3`, which since
  LCLI-622 also means the GitHub Release was not cut: a post-latest step did not complete. The message says the promotion is complete and verified, says not to run `--rollback`,
  and gives the commands that re-read the readme or re-run the read-back by hand. A temp
  directory, extraction or script that fails is a NOT CONFIRMED tooling failure, never an OPAG-474
  claim. `release.yml`'s staging `publish` job no longer runs the read-back. A staged rc never sets
  the field, and the job's sparse checkout never carried the script, so every `publish: true` run
  concluded `failure` and could not be promoted. `test/release-workflow.test.ts` now requires every
  `scripts/` file a job runs to be in that job's own checkout, and states what it cannot see.
- **The post-latest steps are printed after the promotion, not after staging** (LCLI-618).
  `scripts/publish-release.sh`'s closing checklist, from `--print-checklist` and at the end of a
  real run, now lists only what applies before the final `latest` publish. It tells opum-cli-e2e
  the staged pair is ready, with the Release run id, and gives the promote `--dry-run` and
  `--promote` commands. It then points at `scripts/promote-latest.mjs` for the rest. The README
  read-back, the GitHub Release, the "lore is live" notices, the LCLI-469 marketplace handshake
  and the release-truth record are gone from it. `promote-latest.mjs --promote` now prints them as
  a post-latest checklist when it finishes, whether or not the read-back passed. The checklist
  carries the read-back's state (PASSED, NOT CONFIRMED or DID NOT PASS) and verdict line, and
  the GitHub Release's outcome, which LCLI-622 made an executed step rather than a printed command. It lists the "lore is live" notices for quest-cli, opum-cli-e2e
  and opum-agent. It gives the four LCLI-469 handshake values, resolved: the tag object and
  peeled commit, and the `skills/` tree SHA read through `gh api`. It also gives the run id and
  record path. It cites runbook section 3 item 8, which carries the
  same five steps, and a test holds the two together. publish-release.sh's post-publish
  registry-state table is now printed after the registry-visibility wait, not before it. On the
  0.11.0 staging it read the launcher as `ABSENT` through propagation lag, and the poll after it
  then found the launcher.
- **A resumed staging skips a package only if the registry holds this run's bytes** (LCLI-621).
  Both `release.yml`'s `publish` job and `scripts/publish-release.sh` compare an already-published
  package's `dist.integrity` with the run's tarball, platforms included, and refuse on a difference
  or an unreadable value. The comparison runs for all seven in a pre-flight before the first write,
  so a refusal leaves nothing published and never waits out the registry-visibility window. Before
  this, a platform package already on the registry was skipped unchecked, so an `X-rc.N` staged
  from a new Release run could install an older run's `X` platform bytes. Whether a package is
  already published is read as absent only from npm's own not-found (E404); any other `npm view`
  failure refuses, while the registry-visibility poll still retries it.

- **Staging now requires the receipt fields promotion requires** (LCLI-621).
  `scripts/publish-release.sh` gates staging on `scripts/pair-receipt.mjs --check-release-receipt`.
  That is the same `evaluateReleaseReceipt` promotion runs, and it replaces a 60-line inline
  `node -e` checker that had never learned opum-cli-e2e's TASK-126 fields. A receipt must now name
  this run's `X-rc.N` as `launcherVersion`. It must also carry a `launcherSubstitution` of `MATCH`
  whose `finalTarball` names the basename `opum-ai-lore-<X>.tgz` at the carried launcher's sha256.
  Its `tarballs` must name exactly the seven staged packages. The carried `X` launcher is no longer
  accepted there even at its true digest, per opum-cli-e2e's `receipts/README.md` at `e0021c7`.
  Before this, staging accepted receipts that promotion then refused. The closing checklist's
  promote commands now pass `--release-run <run-id>`, without which `promote-latest.mjs` exits 2.

### Changed (breaking)

- **`lore check` fails on every error-tier `quote-safety` finding that `lore
  validate` reports** (LCLI-612, ADR-0007). It uses the same rule name and byte-identical messages,
  for every type. The findings cover an unquoted YAML-1.1 boolean (`yes`/`no`/`on`/`off`/`y`/`n`),
  a value that starts with a YAML indicator character, and a value containing `: `. Before this,
  such a file failed `validate` and passed `check`. Run `lore validate` to preview what `check`
  will now fail on. A bare `YYYY-MM-DD` date stays a validate-only warning. Frontmatter that is not
  valid YAML still stops `check` at the parse error, before per-file rules run. A fleet measurement
  by ref found 0 such findings in 396 files across 11 repositories. This ships in a minor release.

### Added

- **`lore check` reports an agent profile whose declared sources cannot fit its `max_tokens`
  budget** (LCLI-642, DEC-11). The new `agent-profile-capacity` finding is computed from the profile
  declaration alone — every candidate of every `pinned`/`sources` reference plus the auto-pinned
  Constitution, rendered by the same code the pack compiler uses, score annotations included — so it
  is the same on every task, needs no task string and compiles no pack. That distinction is the whole point of the check: a real
  pack omits declared sources on most tasks while being entirely within capacity, so a check built on
  a compiled pack would false-positive (measured on this repository's own `documentation` profile
  before the check was written). The finding names the profile, its budget, the declared set's size,
  and the sources that cannot fit, in declaration order. DEC-11 rules that it ships as a **warning
  for one release and then as an error**; this release is the warning's, and the flip is one line —
  `AGENT_PROFILE_CAPACITY_SEVERITY` in `src/core/check.ts` — held by LCLI-646 and listed in the
  release runbook's "Held release steps" so the ordering is not left to memory. The `check.report`
  also carries `agentProfileCounts` (`read`, `overCapacity`, `unmeasurable`) and the printed report
  names it, so a clean capacity answer can never be a zero-input artifact. This repository's four
  profiles were re-budgeted to hold their complete declared sets — 108000 / 63000 / 94000 / 63000 —
  rather than narrowed, so no declared coverage was dropped; the budgets carry headroom for the task
  line and the query section, which the measurement itself does not count.

- **Launcher equivalence gate** (LCLI-621). `scripts/launcher-equivalence.mjs` refuses an
  `X-rc.N` launcher that differs from the `X` launcher by anything but the version string. It
  compares entry by entry over the unpacked tarballs: the same set of paths, the same type and
  mode per entry, and byte-identical content after every `X-rc.N` is replaced with `X`. It also
  refuses an rc whose own `package.json` is not `X-rc.N`, and an rc pinning a platform at
  anything but `X`. It reads each archive to its end and refuses non-zero data after a zero
  block, because node-tar installs an entry placed after a lone zero block. It refuses any entry
  that is not a regular file or a directory, since a link's target is never compared (npm pack
  emits none). It runs in `release.yml`'s `package` job and in `scripts/publish-release.sh`, and
  both launchers get the LCLI-510 shipped-README assertion and install-sanity.

### Fixed

- **The GitHub Release's notes come from `CHANGELOG.md` at the commit `v<version>` peels to, not
  from the operator's working tree** (LCLI-639, twin of quest-cli QCLI-407). `releaseNotesFor` read
  `<checkout>/CHANGELOG.md` out of the tree `scripts/promote-latest.mjs` ran in, so an uncommitted
  edit — or a section edited after the tag — became the body of a NEW release. An existing release
  was never at risk: differing notes are refused, and never edited. The bytes are now read with one
  pinned `gh api` raw-contents call at the peeled sha, for the pre-move refusal, the cut and the
  repair tool alike, addressed by the commit rather than the tag ref (a ref can be re-pointed, a
  commit cannot). `releaseNotesFor` is a pure function of the text it is given, and the repair
  command resolves the tag first: a tag whose commit carries no such section refuses naming that
  commit, and its remedies are a re-tag or a hand-cut, not an edit to a checkout the tag does not
  name. Measured on this repository: `node scripts/github-release.mjs --version 0.9.0` now reports
  "would mark it latest" where the working-tree read reported differing notes. The extractor's fence
  handling is the rule agreed with quest-cli, refined after both reviews found the first version
  wrong in three ways: the fence state is computed for the whole document first and remembers the
  opener's character and run length (so a tilde line no longer closes a backtick fence, a
  four-marker fence no longer swallows the next entry, and a line of fewer markers no longer closes
  a longer one), a backtick fence's info string may not itself contain a backtick, and the section's
  START is subject to that state too, so a fenced `## [X]` line can no longer hijack a section out
  of the real heading below it. An unclosed fence still runs to the end of the file. It implements
  the fence state and nothing else of CommonMark — no indented-code-block interaction, no lazy
  continuation, no container or list scoping.
- **`provenance-post` checks what a Release run published: the platforms at `X` and the launcher
  at `X-rc.N`** (LCLI-625). Since LCLI-621 a Release run stages the launcher as `X-rc.N`, but
  `scripts/release-provenance.mjs --post` still checked every package at `X`. On a
  `publish: true` run it asked for `@opum-ai/lore@X`, which did not exist yet, and never checked
  the rc the run did publish. `--post` now requires `--launcher-rc N`. `release.yml` passes it
  from the `launcher_rc` input, and the script refuses a missing or malformed value with exit 2.
  The launcher's version is chosen by package name, so a `--package` override cannot route it
  back to `X`. `--pre` is unchanged, and refuses `--launcher-rc`. Each `--post` run says, in the
  log and the job summary, that the `X` launcher was not checked. That launcher is published
  later by `scripts/promote-latest.mjs` and carries no provenance. The release runbook now
  records it as "provenance-missing, byte-bound to the qualified rc". The equivalence gate and
  `finalTarball.sha256` bind its bytes to the qualified rc, but they do not substitute for
  provenance. Restoring provenance on the final publish belongs to opum-agent's OPAG-127, for
  both CLIs.
- **`provenance-pre` re-verifies releases, not launcher version strings** (LCLI-627). LCLI-625
  left `scripts/release-provenance.mjs --pre` unchanged. It still checked all seven packages at
  every version in the launcher's packument, which since LCLI-621 holds `X-rc.N` strings the
  platform packages never have. Against a packument of `0.7.0`, `0.7.1` and `0.8.0-rc.1` to
  `rc.3`, `--pre --limit 3` asked for 21 attestations, 18 of them for platform versions that can
  never exist. It never reached `0.7.1`, never checked a platform at `0.8.0`, and exited 0.
  `--pre` now groups the launcher's versions into releases by `X`, which is the version with only
  a trailing `-rc.N` removed. `N` follows the `--launcher-rc` rule. For each release it checks the
  platforms at `X` once, including a release whose launcher has only rcs, and the launcher at
  each version it has, once each. Every other version is its own release, checked at that exact
  string for every package. That includes a prerelease `X` such as `1.0.0-beta.1`, which is
  separate from `1.0.0`. It also includes a version that is not semver-shaped, which sorts last.
  `--limit` counts releases. A release at or below the baseline takes its rcs with it. Within a
  release, rcs run in numeric `N` order and `X` comes last. The defect was latent: no
  prerelease of `@opum-ai/lore` is on the registry yet. It had to be fixed before the first
  `publish: true` Release run under LCLI-621 puts one there.
- **`scripts/publish-release.sh` refuses a malformed registry window or propagation cushion before
  it reads anything remote** (LCLI-629). Both `REGISTRY_WINDOW_SECONDS` and
  `PROPAGATION_CUSHION_SECONDS` were first read after all six platform packages were published,
  and neither was checked. Measured on the real script under macOS `/bin/bash` 3.2.57, a window of
  `30m` or `08` skipped the visibility gate and the cushion together, so the launcher was staged
  over a platform package that never became visible, and the run exited 0. A window of `abc`
  exited 0 after six platform publishes, with the launcher never published and no error. A cushion
  of `abc` was skipped, and `30m` became a real 30-minute wait, because macOS `sleep` accepts unit
  suffixes. Both variables now have to be whole seconds, 0 to 999999999 with no leading zero. That
  is the grammar `scripts/readme-readback.sh` and `scripts/promote-latest.mjs` already use, and
  tests hold all three to one pattern. Anything else exits 2 before the version-parity read, any
  download, or any registry call, dry run included. The value is shown `printf %q` escaped on one
  line. `--verify-only` and `--print-checklist` read neither variable and are exempt. Unset or
  empty keeps the defaults, 1800 and 20.
- **`provenance-post` tells a never-published version from one published without an attestation**
  (LCLI-628). npm's attestation endpoint answers a 404 in both cases. It was measured returning the
  same `{"error":"Not found"}` for `@opum-ai/lore@0.11.0` and for the never-published
  `9.9.9-rc.1`. So a Release run whose `publish` job died before the launcher reported the rc
  launcher as unattested and blamed LCLI-482. It also spent the propagation window on a version
  that did not exist. `--post` still reads the attestation first, so a readable one is judged
  exactly as before. Only after a 404 does it ask whether the version exists. It believes a
  version-document 404 only when the packument also answers without that version, and reports
  that as `not-published`: its own verdict, with no propagation wait, and a warning that names a
  partial publish or read-API lag (LCLI-460). Any other answer to the existence read, such as an
  outage or a whole-package 404, is `inconclusive`, never `not-published`.
- **`promote-latest --rollback` refuses a recorded prior `latest` newer than the release**
  (LCLI-617, paired with quest-cli QCLI-391). A hand-edited record whose `priorLatest` was newer
  than its `version` (`5.7.0` in a `5.6.7` record) passed every earlier check. `--rollback` then
  moved `latest` onto a version no receipt qualified, because `--rollback` is not receipt-gated.
  Every `priorLatest` must now compare below `record.version`, each component compared by length
  and then lexically. That is exact numeric order past 2^53, so `0.10.0` is newer than `0.9.0`.
  `record.version` itself must be a plain `X.Y.Z` string. The two repositories give identical
  verdicts, measured by each reading the other's rule by ref: 0 differences over 2583 inputs, with
  a positive control.
- **`release.yml`'s post-publish visibility wait refuses a malformed `REGISTRY_WINDOW_SECONDS`
  before it reads anything** (LCLI-630). The variable went into bash arithmetic unchecked. This was
  measured by running the step's own `run:` block as `bash -e` in an `ubuntu:24.04` container,
  bash 5.2.21, which is not a GitHub runner. There, `abc` or an empty value silently made the
  window 0 seconds, so a lagging package got a green step and no content check. `30m` or `08`
  left the deadline empty, and against a lagging registry the step looped until the job timeout.
  An arithmetic subscript such as `x[$(cmd)]` ran `cmd` inside the `publish` job, which holds
  `id-token: write`. No such variable is set today at repository, `release`-environment or
  visible organisation level, so the hole has not been live. The step now refuses anything
  outside the shared `REGISTRY_WINDOW` grammar, whole seconds from 0 to 999999999 with no leading
  zero, with exit 2. It does this before any registry read, deadline or sleep. The value is shown
  `%q`- and `%25`-escaped on one `::error::` line. A test pins the pattern to
  `REGISTRY_WINDOW.source`. The guard still runs only after the publish; checking both window
  variables before the first publish is LCLI-634.

## [0.11.0] - 2026-09-27

### Upgrade notice: schema drift on every repository that commits `.lore/schemas/`

- **This release adds two built-in document types, so the built-in profile's digest changes and
  every committed `.lore/schemas/` goes stale at once** (LCLI-599, OPAG-425 R10). After upgrading,
  `lore check` exits `6` with `schema-drift` findings until you run **`lore schema export`** and
  commit the regenerated `.lore/schemas/*.json`. That covers the re-stamped existing schemas plus
  the new `constitution.schema.json` and `constants.schema.json`. Nothing else is needed; do not
  hand-edit the stamps. Measured by ref on 2026-09-26: 10 of 10 fleet repositories commit
  `.lore/schemas/` (nine hold the eight pre-Constitution schemas), so every one of them needs this
  step in the same change that bumps its lore pin.
- **The `lore agents` managed block now depends on the lore version when a Constitution or
  Constants document exists** (LCLI-597). A repository that adds either document and regenerates
  its block with this release will fail `lore agents --check` under an older lore, and an older
  lore would strip the new lines again. Upgrade every CI job that runs `lore agents --check` in
  the same change. A repository with neither document is unaffected: its block is byte-identical.

### Added

- **Built-in `Constitution` document type** (LCLI-595, OPAG-425 R1-R4, R9). At most one per bundle.
  It carries required `version`, `ratified`, `last_amended` and `amendment_authority`, and the
  sections Principles, Governance and Amendment log. `### P<n>. <Name>` principles need an RFC
  2119 keyword, `Rationale:` and `Check:`. `lore validate` and `lore check` both enforce the
  shape, and `lore new constitution` writes a document that passes.
- **Built-in `Constants` document type** (LCLI-596, OPAG-425 R1, R2, R5-R7, R9). A catalogue of
  named concrete values, at most one per bundle. Each `###` entry is an id, cited by its heading
  anchor (the anchor drops dots: `service.http-port` is `#servicehttp-port`). `lore check`:
  - compares every entry whose `source_of_truth` names a git-tracked JSON, TOML or YAML file and
    key against that file (new rule `source-of-truth`);
  - warns on a link to a deprecated or retired entry (`deprecated-reference`);
  - fails a Constants document from which no entry was read (`zero-entries-read`);
  - prints the entry, comparable-source and reference counts it read (`readCounts` in `--json`).

  No finding ever prints what a source file holds. `lore new constants` writes a document that
  passes.
- **`lore agents` renders governance into its managed block** (LCLI-597, OPAG-425 R8). With a
  Constitution present, the block gains its path, version and each principle's MUST/MUST NOT
  rules. With a Constants document present, it gains a read-before-you-name trigger line and
  `id = value` for active entries flagged `hot`. `lore agents --check` reports drift when either
  document changes. Document text is rendered inert.
- **`lore agent context` pins the bundle's built-in Constitution first in every pack** (LCLI-609,
  OPAG-425 R8 as clarified by Amendment 4). That covers every profile's pack, an unknown profile's
  degraded pack, and the pack that `lore agent project` and `lore agent context --contract` embed.
  It carries the catalog reason `constitution`, and in the projection its file is listed in
  `inputRevisions`.
  - A profile that already references the Constitution keeps its own reference and gets no second
    copy.
  - A profile-declared `Constitution` type is never auto-pinned.
  - `--workspace` packs are unchanged.
  - The auto-pin counts toward the budget like any pin, so a Constitution the budget cannot hold
    exits `6`. Narrow it to a heading in the profile instead.
  - With no built-in Constitution, every pack is byte-identical to before.
  - **Additive contract effects:** a new catalog `reason` value, and `packDigest`/`contextDigest`
    change for any bundle that has a Constitution.

### Changed (breaking)

- `lore check` now fails on the error-tier `frontmatter` and `required-section`
  findings `lore validate` reports, for every type (LCLI-606). Ships in a lore minor release.
  Until now `lore check` could exit `0` over a document that `lore validate` failed. It now exits
  `6` on every such finding: a missing required section (an ADR without `## Consequences`, a Story
  without `## Acceptance criteria`), a missing `type`, a missing or mistyped field (including one
  your own `.lore/profile.toml` requires), and an invalid enum value (for example an OKF 0.2
  lifecycle `status` that is not `draft`, `stable` or `deprecated`). The findings keep `validate`'s
  rule names and messages, and `check` judges each file exactly as `validate` does, with its
  repository-relative path and the `docs/` root's OKF version and profile, even in a scoped
  `lore check <dir>`. A stray second frontmatter fence stays one finding, under the
  `double-frontmatter` rule `check` has used since 0.4.0. **Before upgrading, run
  `lore validate`**: its `required-section` findings and error-tier `frontmatter` findings are
  exactly what `lore check` will now fail on. Files without frontmatter are still skipped.
  `validate`'s error-tier `quote-safety` findings, and its resource and warning-tier findings, stay
  `validate`-only. A `tasks:`-linked document with invalid frontmatter now draws an ordinary
  `frontmatter` finding and is left out of reconciliation. Before, it aborted the run with the
  first such error only (a thrown error on stderr, `complete: false` in `--json`). The exit code is
  still `6`. The `--json` report's shape is unchanged: the new findings are new values of the
  existing `rule` field. LCLI-598 measured the ten fleet repositories on 2026-09-26 and found 1 of
  384 documents that would newly fail, since fixed. A re-measurement before merge, counting every
  error-tier finding, found 0 of 385.

### Changed

- **Declaring the built-in `Constants` type adds `owner` and `last_reviewed` to the profile-wide
  frontmatter key order** (LCLI-596). A document of any type that already carries `owner:` has it
  reordered on its next lore rewrite. Measured 2026-09-26: 0 fleet documents affected.

### Fixed

- **`lore unlink` no longer fails when another writer removed the back-reference label first**
  (LCLI-614). It removes the label only when its own read found it, and it removes every case
  variant by its stored spelling. A guarded Quest edit whose own task's labels or documentation
  changed under it is retried as a conflict, even when quest 0.10.0 reports it as a validation
  miss. `lore link` now guards its whole-list `--doc` write with `--if-revision` too. Conflict
  retries back off briefly, with jitter. **Behaviour change:** only a conflict from an edit that
  actually sent a precondition is retried. A Jira rate limit or timeout on `lore unlink` or a
  rename's back-reference move now fails after one attempt, where before there were up to four
  immediate attempts.
- **A Claude Code plugin row set by your administrator (`managed` scope) now decides, and is never
  updated** (LCLI-604, LCLI-608; ADR ruling 28). Scope precedence is managed > local > project >
  user > synced. A managed row applies to every project, and among several managed rows a
  disabled one wins. `lore agents --target claude --force` never runs an update against it and
  never prints `--scope managed`. Installed or disabled, it reports `update: not-run` with a
  remedy naming the administrator's managed settings, not a command you can run.
- **The shared output sanitiser also strips bidi overrides, isolates and invisible format
  characters** (LCLI-607): U+202A-U+202E, U+2066-U+2069, U+200B, U+2060 and U+FEFF. An RLO in a
  document title or a runtime message can no longer reorder a printed line. ZWJ, ZWNJ, LRM, RLM
  and ALM are kept, because they carry meaning in emoji and RTL, Persian and Indic text. The class
  is identical to quest's.
- **`lore link` no longer half-applies when Quest has no actor declared** (LCLI-582). With
  `LORE_QUEST_ACTOR` unset, it used to write the concept's `tasks:` frontmatter, then fail the
  back-reference edit with exit `6`, leaving a one-sided link. It now refuses before any write, so
  the exit `6` leaves the concept file byte-identical. A run that needs no back-reference edit
  (label and documentation entry already present) still succeeds without an actor. `lore unlink`
  applies the same check before removing tasks with back-references on. **Behaviour change:**
  unlinking a task whose label is already gone now needs an actor too, where before it succeeded;
  `--no-back-ref` skips the check.

## [0.9.3] - 2026-09-25

### Added

- **Every plain `lore agent context` pack is query-augmented** (LCLI-575; opum-doc ADR "Make lore
  agent context always query-augmented", ODOC-265, and its Amendment 1). A `## Bundle-wide query
  hits` section lists up to
  three `lore query` hits for the task that the pack does not already quote, as id, title and
  snippet, with no bodies. In `--json` these are three additive fields on `agent.context.export`:
  `queryHits`, `queryHitsOmitted` (how many hits the token budget cut, so an empty section is never
  ambiguous between an empty corpus and a tight budget), and `queryHitsSectionOmitted` (set when
  the budget left no room for the section at all, a case also named on stderr). The section never
  raises the mandatory-pin floor: a `--max-tokens` that compiled before still compiles. With
  `--workspace --repository`, hits come from the selected members only. The opum-agent-workflow/v1
  projection (`lore agent project`, `lore agent context --contract`) does not carry the section:
  its embedded pack, `packDigest` and `inputRevisions` are byte-identical to 0.9.2's, so a
  document outside the profile's catalog cannot move a pinned digest (Amendment 1).
- **`lore help --json` lists `kindSchemaVersions`**, the per-`kind` `schemaVersion` overrides
  (additive; cli-contract §7.1). Today it is `{"agent.context.export": 2}`.

### Changed

- **`lore agent context <unknown profile>` exits `0`, not `3`.** It degrades to the query section
  plus a warning, in the pack and on stderr, and sets `profileMissing: true`. This remaps an
  existing exit code, which the CLI contract treats as a contract-level change; it is recorded as
  amendment §5.6 there, citing ODOC-265 decision 2. `agent show`, `agent project` and `agent
  context --contract` are unchanged on an unknown profile.
- **BREAKING (`--json`): the `agent.context.export` envelope's `schemaVersion` is `2`** (was `1`),
  for the exit `3` → `0` remap above — settled by the ADR's Amendment 1 (opum-doc `main` a8bb596)
  and recorded in cli-contract §5.6. The bump is scoped to that one `kind`: every other envelope,
  `agent.workflow.projection` included, stays `schemaVersion` `1`. A consumer pinned to `1` for
  `lore agent context --json` should read `profileMissing` where it relied on exit `3`, then
  accept `2`.

### Fixed

- **The README quickstart runs** (LCLI-571). It named a `lore new spec --story` option that never
  existed, and it coupled Backlog.md task ids that no fresh repository has, while `lore init`
  defaults the tracker to Quest. It now initializes Quest first, declares the actor Quest writes
  need, and links two tasks it creates. The install section names Quest. CI runs the quickstart
  verbatim from README.md against each freshly compiled binary, so it cannot silently break again.

## [0.9.2] - 2026-09-24

### Changed

- **Agent guidance now starts with retrieval: `lore query` then `lore read`, not browsing
  `docs/index.md`** (LCLI-573, OPAG-378). A new `lore instructions retrieval` topic teaches
  single-repository search. The overview loop and every generated bridge (the Claude and Codex
  skills and the `CLAUDE.md`/`AGENTS.md` nudges) lead with it. On one fleet repository, measured
  across 69 of its own tracker records, a query plus one read found the documented answer in the
  top five for 51 to 68 of them, depending on how the question was worded, at a median of about
  5 KB. A cat of the whole docs tree is hundreds of KB.
- **Every bridge's topic list is derived from `lore instructions`**, so none can fall behind
  again. The hand-kept copies listed 5 of the 7 topics.
- **The committed plugin skill (`skills/lore/SKILL.md`) is now generated** from the same builder
  as the per-repository skill, and a test fails when it drifts. It now lists `read`, `types` and
  `backlog`. It also states `--max-tokens` as the hard ceiling LCLI-478 made it: the old text
  called it advisory. Regenerate it with `bun run scripts/plugin-skill.ts --write`. This file
  reaches `opum-lore` plugin users at the next tag.
- **The generated skills drop the Backlog/`.codex` "commit-side-effect preflight".** It routed
  commands through a retired `backlog-handover` gate. What remains is accurate: `lore link`,
  `unlink`, `rename` and `sync` commit tracker files only on the Backlog backend. The `sync` and
  `init` summaries in `lore help` no longer say "commit backlog/" or "backlog check".
- **The overview no longer ends by pointing at `docs/runbooks/agent-onboarding.md`,** a file most
  repositories do not have.
- **Regenerating a repository's bridges picks these up, and a repo-mode skill needs `--force`.**
  Measured on bridges written by 0.9.0: `lore agents --check` exits 6. The `CLAUDE.md` block
  reports `updated`, and `lore agents` rewrites it. The repo-mode `.claude/skills/lore/SKILL.md`
  reports `protected`, because its bytes differ from what this release generates, so only
  `lore agents --force` rewrites it. Repositories on `skill_source = "plugin"` have no such file.

## [0.9.1] - 2026-09-23

A patch release with one fix: `lore new story` scaffolds into `docs/stories/` again (ODOC-262).
The rollout notes under 0.9.0 still apply unchanged. This release adds no exit code, type, alias
or field, so the profile digest does not move and committed schemas stay current.

### Fixed

- **`lore new story` scaffolds into `docs/stories/` again, and still writes `type: Arc`**
  (LCLI-570; ruling OPAG-376, recorded as opum-doc ODOC-262). 0.9.0 put both spellings in
  `docs/arcs/`. That broke lore's own README quickstart, which runs `lore new story` and then
  addresses `stories/<slug>`, and it broke a consumer that asserts the folder. Until 1.0.0 the
  output directory follows the spelling you typed: the `Story` spelling, in any case, scaffolds into
  `docs/stories/`, and `lore new arc` keeps `docs/arcs/`. The written `type:` is always the
  canonical `Arc`, so no new document carries the deprecated spelling. Documents 0.9.0 already wrote
  under `docs/arcs/` stay where they are and keep working. Nothing migrates them, and an Arc
  validates, links and checks the same way in either directory. A custom profile whose canonical
  type is itself named `Story` also scaffolds into `docs/stories/` again, as it did before 0.9.0.

### Deprecated

- **What 1.0.0 removes with the `Story` alias:** the `Story` input spelling (`lore new story`,
  `type: Story` documents, `lore query --type Story`), `story.schema.json`, and the `docs/stories/`
  output path that `lore new story` uses. From 1.0.0, `lore new arc` is the only spelling and
  `docs/arcs/` is the only scaffold directory. Documents already under `docs/stories/` are not
  moved by lore; move them with `lore rename` before upgrading if you want them in `docs/arcs/`.

## [0.9.0] - 2026-09-22

The headline is LCLI-565: **committed schemas now say which lore profile generated them, and
`lore check` gains a seventh exit code, `7` (`indeterminate`), for a schema it cannot attribute.**
Before this release, `lore check` could not tell an orphaned schema it had written itself from one
it had never seen, so it advised the same prune for both. That advice is destructive, and
LCLI-546 came one `git add -A` away from committing its result. This release makes the difference
decidable, and it never advises deleting a file it cannot attribute.

The version is `0.9.0` rather than a patch because exit `7` is a breaking CLI-contract change under
ADR-0005. It is **not** chosen to match `quest`'s number. Whether this lore and any quest release
form a qualified pair is for `opum-cli-e2e` to measure, and nothing here claims one. **Detect a
capability by presence, never by comparing versions.**

### Rollout — read this before bumping your lore pin (LCLI-565)

- **Exit `7` / `error_type` `indeterminate` is a new `lore check` outcome, and it is a breaking
  CLI-contract change.** A consumer that freezes the exit-code taxonomy (`0` `2` `3` `4` `5` `6`),
  or that branches only on `6`, will misread it. Exit `7` means "cannot judge this from here":
  do not auto-repair it, and do not run `lore schema export` or `lore sync` as a fix. Read
  `git log` on the named file. A run with both `6`-class and `7`-class findings exits `7`
  (OPAG-373). The capability manifest's error taxonomy gains `indeterminate: 7` (nine keys), and
  ADR-0005 and the CLI contract carry a dated amendment.
- **The first stamping release makes EVERY committed schema STALE (exit `6`), NOT
  unattributable.** No committed schema in any repository carries the stamp yet. An unstamped
  schema whose type still exists is reported `stale`, and **one `lore schema export` re-stamps all
  of them**. Only an unstamped schema that is *also* an orphan (no type owns it) reports exit `7`.
  The Story -> Arc rename below adds `arc.schema.json`, which a pre-0.9.0 bundle lacks and which
  reports `missing` (exit `6`). The same export writes it.
- **Fleet consumers skip 0.8.0. Move the lore pin to `0.9.0` AND run `lore schema export` in the
  SAME pull request.** A pin-only PR goes red on the docs gate, because the new binary finds every
  committed schema stale. Commit the regenerated `.lore/schemas/*.schema.json` with the pin change
  (opum-agent OPAG-326).
- **After a legitimate type removal, the removed type's schema reports unattributable (exit `7`)
  until a human deletes it.** Removing a type changes the profile digest, so the leftover file
  carries a stamp the running binary does not recognise. **`lore schema export` will no longer
  prune it.** It is kept and reported instead. A legitimate removal now costs one deliberate `rm`.
  That is the design: a leftover file needing a deliberate `rm` is a much cheaper failure than
  deleting a file the tool could not attribute.
- **A future lore release that changes the digest projection or the reserved coupling fields
  moves every repository at once.** The digest covers each type's name, slug, aliases, and
  declared fields with their requiredness, reserved coupling fields included. It covers no lore
  version, so an ordinary release does not move it. A release that adds or removes a type, alias,
  or field, or changes the projection itself (`lore-profile-digest/1`), takes every committed
  schema in every consuming repository stale at once. Such a release will ship its own rollout
  note. The stability contract is stated beside `profileDigest` in `src/core/schema.ts`.
- **`lore schema export --json` gains `keptUnattributable`.** It lists the orphans that were kept
  because their stamp is absent or foreign. `removed` now lists only orphans whose stamp matches
  the running binary's own profile. Outside `--json`, a stderr warning names each kept file.

### Provenance — read this before checking the packument

- **LCLI-482 is still open.** OIDC trusted publishing still cannot authenticate for this
  repository. If 0.9.0 goes out through the manual `scripts/publish-release.sh` path, as 0.8.0,
  0.7.0, 0.6.2 and 0.6.1 did, it carries no provenance attestation. That is expected and is not
  evidence of tampering.

### Added

- **Committed-schema generator stamp** (LCLI-565, spec LCLI-563). `lore schema export`, and
  `lore init` through the same emitter, writes `x-lore-generator.profileDigest` into every emitted
  schema, alias files included. The value is `sha256` over a documented, versioned projection of
  the compiled profile's type definitions. Editors and validators treat the key as an inert unknown
  keyword.
- **`lore check` exit `7`, rule `schema-unattributable`** (LCLI-565). An orphaned schema with a
  matching stamp is still `orphaned` (exit `6`, prune advised). An orphan with a differing or absent
  stamp is `unattributable` (exit `7`), and no prune is advised. Every schema finding now carries a
  `schemaClass` (`missing` / `stale` / `orphaned` / `unattributable`). The schema pass runs first,
  so a later validation throw cannot hide an unattributable schema: that throw is escalated to
  `indeterminate`, and the original message and `error_type` are kept.
- **Deprecated type aliases in profiles** (LCLI-553). A `[[types]]` table may declare `aliases`. An
  alias resolves to its canonical type everywhere a type name or slug is read, and `lore schema
  export` emits a byte-identical schema file for each alias spelling. Name and slug collisions are
  rejected.

### Changed

- **The built-in `Story` type is now `Arc`, and `Story` stays as a deprecated alias until 1.0.0**
  (LCLI-554, OPAG-255). Existing `type: Story` documents keep working. `lore new Story` writes
  `type: Arc`, and both spellings scaffold into `docs/arcs/`. *(Corrected in 0.9.1: `lore new
  story` scaffolds into `docs/stories/` until 1.0.0, ODOC-262. Only `lore new arc` uses
  `docs/arcs/`.)* `lore query --type Story` matches
  documents of either spelling, and required-section enforcement applies to aliased documents.
  Consumers gain `arc.schema.json` beside a byte-identical `story.schema.json`.

### Fixed

- **`lore schema export` no longer deletes a case-variant schema on a case-insensitive filesystem**
  (LCLI-565). This defect predates this release. It was reproduced on APFS, and NTFS has the same
  case-insensitivity. A committed `ADR.schema.json` and the `adr.schema.json` that export writes
  are one directory entry there. Export's prune then read back the bytes it had just written,
  found them owned, and deleted the only `adr` schema. Prune decisions now come from a snapshot of
  the directory taken before any write. An entry whose case- and normalization-folded name matches
  a written name is never deleted. `lore check` had the same defect on the reporting side. It
  called the owned schema missing and advised pruning its variant. A stamped variant now stands in
  for the owned schema when the exact name is absent, and an unstamped or foreign one reports
  unattributable.
- **The generated type schema accepts alias spellings** (LCLI-558). Alias *resolution* shipped
  without alias *acceptance*: a `type: Story` document resolved to `Arc` and was then rejected by
  the schema's single-value `type` literal, so `lore link` still refused it. `type` now accepts the
  canonical name and every alias. An aliasless type keeps its `const` form byte-for-byte.

### Internal

- **The Windows launcher-qualification test no longer flakes on `EBUSY`** (LCLI-564). Every
  assertion passed. The scratch-tree removal threw because Windows briefly holds a handle after
  the launcher exits. It now uses the bounded retrying remover the same file already tests.
- **Documentation:** the 0.8.0 retained-snapshot upgrade note (LCLI-561), and the schema-drift
  remedy named in it (LCLI-545). See the 0.8.0 entry's "Known incompatibility" section.

## [0.8.0] - 2026-09-18

Released as a **pair with `quest` 0.9.0**, and the mismatched numbers are the point. "The pair"
means released and qualified together, not numbered alike. Exact-version lockstep was retired by
decision: the two CLIs have independent change sets, and a matched version string that is not a
matched contract invites callers to use the number as a compatibility check. **Detect a capability
by presence, never by comparing versions.**

The theme: **0.8.0 makes lore's own type vocabulary reachable, and stops lore emitting things its
own validator rejects.** Three of the fixes below are cases where the tool contradicted itself — a
scaffold its validator refused, a documented example its parser rejected, a type it suggested but
could not resolve.

### Known incompatibility — added 2026-09-20, after release (LCLI-561)

**This section was not in the original 0.8.0 notes. It is added here because the
incompatibility is real, already published, and a reader who hits it will look
at this release's entry first.**

0.8.0 is the first version that writes the ADR-0021 relation qualifiers
(`statement`, `version`, `relationOrdinal`) into retained snapshot edges, in
commit `dd0876dc` (LCLI-540, #170). The schema they join is `.strict()`, so an
**older** `lore` rejects any snapshot file 0.8.0 wrote, with:

```
retained snapshot is malformed or unsupported
```

**The failure is scope-wide, not per-file.** One 0.8.0-written file makes
`list`, `retain`, load *and* `delete` all throw for the older binary in that
scope — including the drain path you would reach for to clear it.

The reverse direction is deliberately handled (ADR-0021 ruling 13,
`isRetainedQualifierBackfill`), so this is **not** a symmetric break. Upgrading
`lore` is the only complete remedy: the binary that rejects the file has already
shipped and cannot be patched retroactively.

**The exposed configuration is narrower than it sounds.** The store is
`.lore/cache/snapshots/1`, which is gitignored, so this does not travel through
your repository — it needs a store that outlives a version downgrade on one
filesystem, or a CI cache of `.lore/` restored into a job with an older pin.

Full note, with the measurements and the containment steps:
[Upgrade note: retained snapshots written by lore 0.8.0](docs/reference/upgrade-note-0-8-0-retained-snapshots.md).


### Provenance — read this before checking the packument

- **0.8.0 ships with NO provenance attestation, and neither did 0.7.0, 0.6.2 or 0.6.1.** Expected,
  not tampering. **LCLI-482 remains open and unresolved**: OIDC trusted publishing still cannot
  authenticate for this repository. GitHub issues immutable-format subject claims
  (`repo:opum-ai@<id>/lore-cli@<id>:...`) and npm's Trusted Publishing matches the classic
  `repo:opum-ai/lore-cli:...` form, so the exchange is refused and npm returns E404 on PUT. There is
  no repository-level opt-out — setting `use_immutable_subject: false` is accepted and has no
  effect. 0.8.0 therefore goes out through the manual `scripts/publish-release.sh` path, which
  cannot mint an attestation. Do not read this release as having fixed it.

### Added

- **`lore types` — the type vocabulary, as data** (LCLI-537). Prints the active profile, its OKF
  version and casing convention, then every declared type with its slug, its required sections and
  its full field table. The unknown-type warning now also names the valid set and offers a nearest
  match, so a typo is answerable without opening `profile.toml`.
- **`profile.strict_types`** (LCLI-538). Makes an unknown type an unconditional **error** rather
  than a warning, for projects that do not want tolerated producer extensions. Off by default;
  existing bundles are unaffected.

### Changed

- **`lore check` now detects committed-schema drift** (LCLI-539). A `.lore/schemas/*.json` that no
  longer matches what the profile would generate is reported rather than silently trusted.
  - **This can turn a previously-green `lore check` red on content you did not touch**, which is
    the intended behaviour: the drift was already there and unreported. **Clear it with
    `lore schema export`**, then commit the regenerated `.lore/schemas/*.json`. Consuming
    repositories that run `lore check` as a required CI context pin lore by hand, so this reaches
    them only when they bump that pin deliberately — and it fires on the FIRST such bump past
    0.8.0, against schemas committed under an older lore, for every type at once (exit 6).
    Measured by opum-marketplace on 2026-09-19: all 7 of its profile schemas failed on its first
    0.8.0 CI run, and `lore schema export` cleared it.

### Fixed

- **`lore new <multi-word-type>` is reachable from its own slug** (LCLI-534). `Attested
  Computation` is the one multi-word built-in and it was unreachable from `attested-computation`:
  type resolution consulted only the lower-cased NAME, whose key contains a space — a spelling no
  shell argument can carry. `lore new attested-computation "X"` therefore wrote
  `type: attested-computation` verbatim, emitted no `$schema` modeline, scaffolded no `runtime`
  field, and `lore validate` degraded to an unknown-type **warning** while suggesting the very type
  it had failed to resolve. Type resolution now also consults each type's lower-kebab slug, in both
  resolution sites, so a slug-named type is known to every consumer rather than only to `lore new`.
- **`lore new` scaffolds a profile type's declared sections** (LCLI-535). A type's `sections` are
  **enforced** by `lore validate` but were never **written** by `lore new`, so the tool's own
  scaffold produced a file the tool's own validator immediately rejected. Built-in types were
  unaffected only because their hand-written templates already carry theirs. A user template that
  overrides the body wholesale is deliberately outside the guarantee — removing a required heading
  from your own template is your decision, and `lore validate` will say so.
- **`lore new --template <name>.md` resolves the file you named** (LCLI-536). The extension was
  appended to a name that already had one, so lore looked for `feature.md.md` and failed even
  though the exact file existed — and the not-found hint told you to create the doubled file,
  advice that would have made the error permanent. Both template sources now normalize identically.
- **`lore export --help` advertises a version the exporter accepts** (LCLI-512). Help, the manifest
  and `cli-surface.md` all claimed `--schema-version 1.0` and shipped it as a worked example while
  the exporter had moved to `1.1`, so running the tool's own documented example exited 2. Every
  advertised value now derives from the constant rather than restating it, and two guards fail the
  build if a literal is reintroduced anywhere — one of which *runs* each advertised example.
- **`lore link`/`lore unlink` no longer clobber a concurrent tracker edit** (LCLI-522). Label edits
  are read-modify-write: lore read a task's labels, decided what to remove, then wrote — and a
  competing writer landing in between made that decision stale while the write applied anyway.
  Against a tracker that supports an optimistic-concurrency precondition, lore now asserts the
  revision it read and retries the whole read-decide-write cycle, bounded, when the record moved.
  - **Support is detected by presence, never by a version comparison.** Passing the flag
    unconditionally would have raised lore's effective tracker floor and broken every version in
    between — an external compatibility change wearing the costume of a bug fix. Trackers without
    the concept are unaffected.
- **Retained snapshots now carry the ADR-0021 relation qualifiers** (LCLI-540). `edgeValue` dropped
  `statement`, `version` and `relationOrdinal` — the three fields `ProjectionEdgeRecord` declares
  under the comment *"carried verbatim so an indexed read is as precise as a direct one"* — so the
  projection carried them and the retained snapshot did not. The consequence was that `lore changed`
  could never report a relation re-pin, and `lore provenance` could not recover which
  `claim_version` was cited at a past snapshot, which is the question ADR-0021 exists to answer.
  The three fields are now optional members of the retained edge value and **the format version
  stays `lore-retained-snapshot/1`**: every snapshot written before this release still validates.
  `lore-retained-snapshot/2` was considered and deliberately NOT taken, so that existing snapshots
  keep validating; the qualifiers are additive and optional precisely to make that possible.
- **`lore snapshot retain` no longer reports a corrupt cache when only Lore's serializer changed.**
  A snapshot key derives from the source projection stream rather than from the retained bytes, so
  re-retaining a commit you had already retained before upgrading produced the same key over
  different bytes and raised *"retained snapshot key refers to different bytes"*. That was a false
  report — nothing of yours had changed. The upgrade difference is now recognised and the retain
  succeeds. It is recognised **narrowly**: a qualifier whose value changed, a qualifier that
  disappeared, and any difference outside those three fields all still raise the original error.

### Internal — the release's own gates

- **`docker/e2e/selftest.sh` stays a gate as it grows** (LCLI-533). A failing assertion appended
  below its reporting line ran, printed, was never counted, and left the script exiting **0** — in a
  required CI step whose entire purpose is that a gate must be *observed* failing rather than
  assumed to work. The conditional-exit idiom at the tail is replaced by an `exit` handler, which
  observes the true final state no matter where a future case is added. A trailing check would not
  have been enough: it only ever sees cases inserted *above* itself, and appending at the end of the
  file is exactly how this arrives.

### Upgrade notes — things that will look like bugs and are not

Each has the same shape: *you upgraded, and something looks broken.*

- **`lore check` may go red on content you never edited.** See LCLI-539 above. The drift was already
  present and unreported; regenerating the committed schemas clears it.
- **A one-time wave of `changed` edges.** `lore changed` compares the retained value field by field,
  so every edge that gains a qualifier compares unequal to its older retained self exactly once.
  Comparing two snapshots both retained after this release shows nothing spurious.
- **A snapshot retained before this release never gains the qualifiers.** The retained entry is left
  exactly as it was retained rather than rewritten, because it is a record of what Lore held at that
  time and back-dating it would claim Lore had recorded qualifiers when it had not. Re-retaining that
  commit now reports `unchanged`, which is honest — nothing changed. To get the qualifiers for a past
  commit, delete that snapshot and retain it again.
- **Snapshots written by this release cannot be read by an older Lore.** The retained edge schema
  rejects unknown keys, so an older binary reading a newer snapshot fails validation — and because
  the store parses every file in a scope to enumerate it, that fails the whole scope rather than the
  one file. This only bites a deliberate downgrade: a pinned older Lore, a bisect, or a second
  worktree. The store is the gitignored local cache under `.lore/cache/snapshots/`, so the remedy is
  to remove the scope directory and re-retain. Nothing shared or committed is affected.

## [0.7.0] - 2026-09-15

Quest ships 0.7.0 alongside this release, continuing the lockstep pairing. The release's theme:
**0.7.0 makes the graph and the contract legible to an agent, not just to a reader** — anything an
agent parses must be able to express what it does not currently say.

### Provenance — read this before checking the packument

- **0.7.0 ships with NO provenance attestation, and neither did 0.6.2 or 0.6.1.** This is expected
  and is not tampering. OIDC trusted publishing still cannot authenticate for this repository:
  GitHub issues immutable-format subject claims (`repo:opum-ai@<id>/lore-cli@<id>:...`) and npm's
  Trusted Publishing matches the classic `repo:opum-ai/lore-cli:...` form, so the token exchange is
  refused and npm returns E404 on PUT. There is no repository-level opt-out — setting
  `use_immutable_subject: false` is accepted and has no effect. 0.7.0 therefore goes out through the
  manual `scripts/publish-release.sh` path, and a manual publish cannot mint an attestation.
  **LCLI-482 is open and unresolved**; do not read this release as having fixed it, and do not read
  the absent attestation as evidence the tarballs were altered.
- **Every version published before 2026-09-10 carries a provenance link that can never resolve.**
  Unchanged from 0.6.2's entry and repeated because it is the other fact most likely to be misread:
  the repository was deleted and recreated that day, destroying the commits those attestations pin.
  The tarballs, checksums and signatures are intact and correctly signed; only the commit the
  provenance *names* stopped existing, and npm forbids republishing a version, so this cannot be
  repaired. A destroyed SHA **still resolves in a local clone's loose objects**, so `git cat-file`
  wrongly reports it healthy — the live GitHub API is the only valid check (LCLI-481,
  `docs/runbooks/release-publishing.md`).

### Added

- **`lore read <id>` — one concept, exactly as authored** (LCLI-478). Its frontmatter mapping and
  full body, verbatim: no assembly, no neighborhood, no ranking, and **no budget flag at all**, so
  there is no configuration under which it returns less than the whole concept. Plain output is one
  header line, a blank line, then the body, so `lore read <id> | tail -n +3` recovers the body
  byte-for-byte.
  - A **separate operation** from `lore context` rather than a flag on it. `context` assembles and
    is lossy by design; collapsing a bounded read and an exact read into one operation makes the
    caller who needs fidelity and the caller who needs cheapness share a code path, and one of them
    loses.
  - It reports no `backend` (LCLI-499), and that absence is deliberate: an exact read is always a
    direct filesystem load, so there is no backend choice to report.

### Changed

- **`lore context --max-tokens` is now a hard ceiling, not an advisory label** (LCLI-478). The
  emitted pack's `tokenEstimate` never exceeds a supplied budget. Previously an oversized target was
  emitted in full and merely flagged `truncated` — the caller asked for a guarantee and received a
  suggestion, with no way to tell which they had got.
  - To stay within the budget, `context` drops neighbors nearest-first and then, only if the target
    still does not fit, the target's own `body`. **Omitting the flag applies no cap at all**
    (LCLI-203), which is unchanged; what changed is what happens when it *is* supplied.
  - **Nothing is dropped silently.** `data.omitted` carries `{ records, fields }` — dropped
    neighbor ids in the order they would have been included, and any field the budget removed.
    **Both are present even when nothing was dropped**, as empty arrays: if the marker appeared only
    on a trimmed pack, its absence would be ambiguous between "nothing was dropped" and "a version
    that does not report omission", and a consumer would have to diff against a full fetch to tell.
    With no `--max-tokens` the key is absent entirely, which is a different and unambiguous
    statement.
  - A budget too small to hold even the target's **identity** is refused with exit `6` naming the
    required figure, matching `lore agent context`'s existing refusal for the same situation, rather
    than answered with something unusable.
  - `target.body` is now optional in `context.export`, and the plain renderer prints an explicit
    notice in its place pointing at `lore read`. The former "over budget" footer is gone: the state
    it described cannot occur any more, and a line that can never render reads as a guarantee that
    something still checks.
  - **Is this a `schemaVersion` bump? Deliberately no — and the reasoning is recorded here rather
    than only the verdict.** [`cli-contract`](docs/reference/cli-contract.md) §7.1 makes *removing*
    an existing field a breaking change, and a budgeted pack can now omit `target.body`, which
    `0.6.2` always emitted — an oversized target went out in full, merely flagged `truncated`. It is
    scoped as non-breaking for two reasons: the field is absent **only when the caller supplies
    `--max-tokens`** and so opts into a bound, never on an unbudgeted call; and `data.omitted.fields`
    names every field the budget removed and is **present even when empty**, so absence is always
    positively reported rather than inferred. A consumer pinning `schemaVersion: 1` that reads
    `target.body` unconditionally **on a budgeted call** must read `omitted.fields` instead.
    Written down because a version signal that stays still is a *claim*, and an unstated claim is
    indistinguishable from an oversight — the same principle this release applies everywhere else:
    anything an agent parses must be able to express what it does not currently say.
  - **Documentation reconciled rather than left contradictory**: ADR-0015's "`--max-tokens` is a
    guardrail, not a guarantee" now says what is actually approximate — the `chars/4` unit, not the
    enforcement — and records that the previous wording described the defect. The agent-profile spec
    no longer points at `lore context --depth 0` as the way to inspect an omitted source, because a
    depth-0 pack is budgeted too and may drop the very body the agent is trying to read.
  - Shares the contract quest-cli implements for `quest task view` (lore DEC-2 / quest DEC-3):
    projection opt-in and additive, a supplied bound enforced, omission always reported including
    the zero case. The unit and spelling differ because the substrates do — quest bounds by record
    count, lore by tokens across an assembled pack.


- **`lore graph`, `query`, `context`, `path` and `impact` now name the retrieval backend that served
  the request** (LCLI-499). Their `--json` `data` carries `backend`: `"indexed"` or `"reference"`.
  This is a new capability, not a restoration — no version of lore has ever exposed a positive
  backend signal, confirmed by opum-cli-e2e reading `retrieval.ts`, `workspace-retrieval.ts` and all
  five command files and verifying empirically against 0.6.2.
  - **Present on every successful response, never only on a degraded one.** A marker that appeared
    only when something went wrong would have an absence ambiguous between "the good case" and "a
    version that does not report this". The existing stderr advisory has exactly that defect: the
    reference backend is reached by more than one route and at least one of them prints nothing, so
    empty stderr is consistent with both "indexed ran" and "fell back silently". A partial signal
    invites the inference that it is total.
  - **Why it matters now.** LCLI-497 disabled the indexed backend outright on any Quest-backed
    workspace with a prerequisite, and could only be found by accident, because nothing a consumer
    can read said which path ran. Fixing that without this leaves the class undetectable.
  - Added at the envelope layer, so `core/query`, `core/graph`, `core/context` and `core/traversal`
    stay storage-neutral: which backend answered is a fact about the load, not about the result.
    The `--json` envelope is versioned additively (cli-contract §7), so no `schemaVersion` moves, and
    plain/pretty rendering is unchanged.
  - **Backend parity comparisons must now exclude one field and assert it separately** — the two
    backends are required to agree on the answer and to disagree about `backend`. `lore`'s own
    indexed/reference conformance suite and the ladybug benchmark's parity gate were updated to do
    exactly that, which makes them stronger: they now check that each backend names itself, which
    byte equality never could.


- **Typed authored relationships, and claim state as its own axis** (LCLI-477,
  [ADR-0021](docs/adr/0021-typed-authored-relationships-and-claim-state.md)). Until now a bundle had
  exactly one way to record that one document depends on, contradicts, or competes with another —
  an ordinary markdown link, which reaches the graph as `link` alongside every "see also" aside. An
  argument recorded that way is legible to a reader and invisible to `lore graph`, `lore path` and
  `lore impact`, which are the three commands anyone would use to ask what a change breaks.
  - **`relations`** is a new reserved frontmatter list. Each entry carries a `kind` and a `target`,
    plus optional `statement` and `version` qualifiers that make the reference precise: *which*
    statement, at *which* version. `kind` is one of `requires`, `alternative`, `refutes`,
    `supersedes`, `superseded_by` — the last two being the existing reserved coupling fields under a
    second, more precise spelling, producing the same edge kind so a reader never has to know which
    the author used.
  - **`claim_outcome`, `claim_evidence_level`, `claim_version`** are a third axis beside the two
    ADR-0019 separated. Lore never derives them from `status`, from `lore_task_status`, or from each
    other, and never writes them itself. `supported` is deliberately not `proved` and `checked` is
    deliberately not `verified`: lore validates the syntax of a record and never the truth of one.
  - **`--proof-only`** on `lore graph`, `lore path` and `lore impact` selects the proof-bearing
    kinds — `requires`, `refutes`, `supersedes`, `superseded_by` — and excludes plain links and
    `alternative`. `alternative` is the member a hand-written `--edge` list gets wrong: it is a
    relationship *between* claims, not support *for* one. Unlike `--edge`, the preset is not
    rejected on a bundle that has no such kinds — an empty proof view is the correct answer, not a
    typo. The two flags cannot be combined.
  - **`lore check` reports version drift as a question.** `relation-version-drift` names a dependent
    whose recorded `version` no longer matches its target's `claim_version`, worded as possible
    impact and warn-tier on principle: lore can see that a cited version moved and cannot see
    whether the citing argument still holds. `broken-relation` and `unknown-relation-kind` join it.
  - **`lore graph --json` carries `versionState` on every relation edge**, including when nothing
    drifted: `current`, `stale`, `unversioned` (the relation recorded no version) or `untracked`
    (the target declares none). Reporting only the drifted case would leave silence ambiguous
    between "compared and agreed" and "nothing was comparable".
  - **Nothing changes for a bundle that adopts none of it.** Every field is optional, the new
    reserved keys are appended to the canonical order so a document omitting them serializes
    byte-identically, and a projection of a relation-free bundle produces the identical record
    stream and export digest it did before. Relation edges ride projection schema `1.1` rather than
    forcing `1.2`, because `1.1` has never shipped — no consumer has ever held a `1.1` without
    relations, so there is nothing for a second bump to distinguish.
  - `lore rename` and `lore supersede` repoint `relations[].target` alongside the flat ref fields.
    A target-bearing field the rewrite engine does not know about is a field that silently dangles
    on the first rename, and the `REF_FIELDS` compile-time pin only covers refs whose whole value is
    the reference.

### Changed

- **Projection export schema is now `1.1`** (LCLI-476). Task records carry a `dependencies` array and
  the stream carries a new `dependency` edge kind, so the shape changed and the version says so —
  a consumer reading `1.0` that silently gained a field would have no way to tell.
  - **`lore export --schema-version 1.0` is now refused**, naming `1.1` in the hint. A bare
    `lore export` is unaffected. Every projection digest changes, so any pinned golden must move.
  - **Reading stays tolerant.** Projections retained under `1.0` are still read, because
    `lore provenance` answers questions about history and history cannot be re-exported at a newer
    schema. `dependencies` is simply absent on those records — the manifest's own version is how you
    tell "absent because older" from "empty because none".

### Fixed

- **The indexed-retrieval fallback names its cause, and every route announces itself** (LCLI-498).
  One sentence — "native indexed retrieval failed" — covered a corrupt snapshot, an unloadable
  driver and a version mismatch alike, so a user could not act on it and a maintainer could not
  triage it without attaching a debugger. That is literally the route LCLI-497 had to take.
  - The reasons are a **closed set defined in one place**: unsupported platform, driver
    unavailable, verification failed, no usable snapshot, preflight failed, unrecognised. A closed
    set rather than the underlying error's own text for two reasons that both matter — the cause
    reads "Ladybug projection verification failed: …", and the storage engine is an implementation
    detail this CLI does not expose; and a free-form interpolation is not testable, while a caller
    can assert that a reason *is* `verification-failed`.
  - **The route that fell back silently now warns too.** Under the default policy there were three
    ways to reach the reference backend and one of them emitted nothing at all, so empty stderr was
    consistent with both "indexed ran" and "fell back". A signal that fires on some routes and not
    others invites the inference that it is total. Found by opum-cli-e2e asking what their own
    stderr assertion could actually prove.
  - Verification failures are classified from a **declared marker** the driver stamps, not by
    matching the message text — a proxy that happens to correlate with the thing you mean is not
    the thing you mean, which is LCLI-497's lesson one layer up.
  - Workspace retrieval uses the same reasons, deriving its sentence from the shared one rather
    than restating it, so the two vocabularies cannot drift.


- **Projection task records now name the adapter that actually produced them** (LCLI-494).
  `sourceAdapterVersion` was the literal `"backlog-json/1"` written at the projection site, so every
  record claimed Backlog.md whatever had run — including on a Quest-backed repository, which is
  lore's default for new bundles. Measured on this repository, before and after: `backlog-json/1` →
  `quest-json/1`.
  - **A field that omits an answer is recoverable; one that states a wrong answer is not, because
    nothing looks missing.** This one sits in the same record as `dependencies`, whose emptiness is
    itself backend-dependent — Quest's task list carries dependencies, Backlog.md's and Jira's do
    not — so a consumer trying to tell "no prerequisites" from "this backend does not report them"
    would reach for exactly this field and be misled.
  - The value is now a **required member of the tracker adapter interface**, threaded from the
    producing adapter, so a new backend cannot reach a projection record without supplying one. The
    Backlog adapter keeps `backlog-json/1` deliberately: retained projections carry that exact
    string and `lore provenance` reads them. Quest is `quest-json/1`, Jira `jira-rest/1`.
  - It is also folded into the projection **freshness fingerprint**, so a repository repointed at a
    different backend rebuilds rather than reusing a generation built against the old one. Both
    sides derive the value through one rule — the identity as *stamped*, which is `null` when there
    are no records to stamp — because a fingerprint that disagreed with itself on an empty tracker
    would miss the reuse fast path on every reconcile with no error anywhere, which is precisely the
    failure LCLI-476 found twice.
  - LCLI-476's source-scanning invariant test **is widened** to adapter-identity literals, answering
    that task's open question rather than leaving it implicit: no module outside the three adapters
    that declare their own identity may spell one.


- **The indexed retrieval backend works again on a tracker that carries prerequisites** (LCLI-497).
  LCLI-476's task→task `dependency` edges reached `readIndexedBundleGraph`, which selects authored
  edges with `kind <> 'task'` — a filter about the concept→task coupling edge that says nothing
  about a task→task one — and then resolved both endpoints against a concept-only key map. Every
  indexed read of such a bundle failed verification, and the default `auto` policy fell back to the
  reference backend on every command. Output stayed correct and the fallback warning was printed, so
  the only cost was a shipped performance feature that never engaged — on what, after LCLI-476, is
  the ordinary shape of a Quest-backed workspace (this repository: 94 tasks with a non-empty
  `dependencies` array).
  - The reader now filters on the **declared endpoint kinds of each record**, the same predicate the
    traversal reader already used — which is why `lore path`/`impact` were unaffected while
    `lore graph`/`query`/`context` quietly stopped using the index. A denylist of edge kinds would
    have fixed this instance and re-armed the trap for the next kind whose endpoints are not
    concepts.
  - The conformance fixture now carries a task dependency, so all twenty-odd indexed/reference
    cases exercise it. The suite could always see this defect; its fixture never produced the
    trigger. Two new cases assert the **backend that was selected**, because a fallback returns
    correct output and no output-only assertion can fail.

- **`lore path`, `lore impact` and `lore export` now see tracker dependency edges** (LCLI-476).
  `lore path PGF-3 PGF-2 --from-kind task --to-kind task --direction outbound` returned `paths=[]`
  for two tasks connected by a real prerequisite, and `lore export` emitted `parentTaskId` with no
  dependencies at all — lore saw containment and never ordering. The cause was one field dropped at
  the adapter boundary: Quest's `task list --json` carries `dependencies`, and lore read it only in
  the per-id detail path while building projections from summaries. Dependency edges run dependent →
  prerequisite, render distinctly from Story-ownership (`task`) and concept (`link`) edges, are
  selectable with `--edge dependency`, and honour the same bounded depth and cycle handling as every
  other edge. An unresolvable prerequisite is reported as `dangling` rather than dropped — omitting
  it would make a blocked task look ready.
- **A cached Ladybug generation is no longer permanently invalidated by a schema bump** (LCLI-476).
  The reuse fast path compared the stored generation against a hard-coded `"1.0"` while the exporter
  wrote a constant, so the first bump made every cached generation incompatible and the fast path
  missed on every reconcile — silently reloading the whole source, with no error anywhere.
- **The synthesized workspace projection manifest no longer announces a version it does not emit**
  (LCLI-476). It hard-coded `schemaVersion: "1.0"` while emitting records of the current shape.

- **Required flags are now marked as required, in the help text and in the machine manifest**
  (LCLI-479). `lore impact <id>` looked like a complete command and always exited 2, because
  `--kind` and `--direction` are mandatory and nothing said so. Five flags were affected across
  `lore impact` and `lore path`, and an audit of the whole command surface found two more on
  `lore provenance` — which required both `--kind` and `--snapshot` while marking neither.
  Usage lines now carry them (`lore impact <id> --kind <value> --direction <value>`) and the flag
  list annotates them `(required)`.
- **`lore provenance` no longer reports an omitted flag as an invalid value.** Leaving out `--kind`
  answered `--kind must be concept, task, or edge` — a complaint about a value that was never
  passed. Absent and invalid are now reported distinctly, from a single shared definition, so the
  two cannot drift apart again.

### Added

- **`lore sync --fail-on-drop` refuses the run, before any write, when regenerating `docs/log.md`
  would drop unrecognized content** (LCLI-492). 0.6.2 added a warning for that loss, which is the
  right answer for an operator watching a terminal and no answer at all for an unattended one: a
  CI job, a scheduled sync or an agent loop has no reader, so the run exits 0 and the loss surfaces
  later in a diff someone thinks to take. The flag turns the same condition into a `drift` failure
  (exit 6) carrying the same count and the same bounded samples, so a captured log is enough to act
  on. It is **opt-in** — without it `sync` still warns, proceeds, and exits 0, unchanged. The
  refusal is raised before the docs write set is committed and before the tracker sweep, so a
  refused run leaves the working tree byte-identical. `--dry-run` still refuses (it writes nothing
  either way, and a nonzero exit is exactly what a pre-check wants); `--fail-on-drop --no-index` is
  a usage error (exit 2) rather than a silent no-op, because `--no-index` skips log regeneration
  entirely and the pair would read as protection while providing none.
- **`lore help --json` flag entries may now carry `required: true`.** Additive per
  the envelope's §7 contract, so `schemaVersion` is unchanged and a consumer that does not know the
  field reads exactly what it read before. This matters for agents: the manifest exists so a tool
  can construct a valid invocation without reading lore's source, and with no way to express
  requiredness it described every flag as optional. The contract was not wrong, it was silent — and
  silence parses as "optional".

## [0.6.2] - 2026-09-13

Quest ships 0.6.2 alongside this release, continuing the lockstep pairing.

### Provenance — read this before checking the packument

- **0.6.2 ships with NO provenance attestation, and so did 0.6.1.** This is expected and is not
  tampering. OIDC trusted publishing cannot authenticate for this repository: GitHub issues
  immutable-format subject claims (`repo:opum-ai@<id>/lore-cli@<id>:...`) and npm's Trusted
  Publishing matches the classic `repo:opum-ai/lore-cli:...` form, so the token exchange is
  refused and npm returns E404 on PUT. There is no repository-level opt-out — setting
  `use_immutable_subject: false` is accepted and has no effect. Releases therefore go out through
  the manual `scripts/publish-release.sh` path, and a manual publish cannot mint an attestation.
  **LCLI-482 is open and unresolved**; do not read this release as having fixed it.
- **Every version published before 2026-09-10 carries a provenance link that can never resolve.**
  The repository was deleted and recreated that day, destroying the commits those attestations
  pin — 0.6.0's names `59ba30e4…`, for which the live GitHub API answers 422 "No commit found for
  SHA". The tarballs, checksums and signatures are all intact and correctly signed; only the commit
  the provenance *names* stopped existing, and npm forbids republishing a version, so this cannot
  be repaired. Note that a destroyed SHA **still resolves in a local clone's loose objects**, so
  `git cat-file` wrongly reports it healthy — the live API is the only valid check
  (LCLI-481, `docs/runbooks/release-publishing.md`).

### Added

- **`lore sync` now tells you when it is about to drop content from `docs/log.md`.** The file is
  regenerated from git history plus the entries still parseable in it, and anything else — prose,
  stray hand edits — has always been discarded silently. Sync now warns, naming the count and
  sampling the text, and reports `N added, N carried forward, N dropped` on every run (also in
  `--json`). Blank lines and the `# Change log` title are structure and are never reported, so the
  warning stays signal rather than firing on every healthy sync. The contract itself is now written
  down in `docs/reference/cli-contract.md` rather than living only in a source comment — a consumer
  previously asserted that authored prose would survive a sync, and the failing test was
  investigated across three repositories before the expectation was found to be outside the
  contract (LCLI-485, LCLI-484).
- **A release-time provenance gate.** `scripts/release-provenance.mjs`, wired into `release.yml`
  as `--pre`/`--post`, fails a release whose published attestation pins a commit the **live**
  GitHub API cannot resolve — catching a future history rewrite at release time instead of leaving
  it to be discovered on npmjs.com. An absent attestation passes with a recorded note rather than
  failing, because that is the current, documented state of every release while LCLI-482 is open; a
  gate that blocked the only working publish path would simply be deleted. Waiving a genuine
  finding requires a dispatch input naming a reference, never a boolean, and a waiver hardcoded
  into the workflow is a test failure (LCLI-481).

### Fixed

- **A slow npm registry no longer looks like a broken release.** The registry's read API lags its
  own publish confirmation, and on this package set the lag is worsening rather than random: 0.4.5
  ~15s, 0.4.6 ~35s, 0.5.0 ~25 minutes. Both publish paths now poll with backoff against a single
  shared 30-minute window — sized against that history — and distinguish "not visible yet", which
  is propagation and never fails a release, from "visible but serving different bytes than were
  published", which fails immediately and is proven by comparing the registry's `dist.shasum`
  against the sha1 of the tarball actually published. Previously the manual path's install smoke
  test called `die` with "the packages are published but the install path is broken" on any
  failure, including a propagation lag — seconds after the one irreversible step of a release, and
  phrased in a way that invites `npm unpublish` on packages that are fine (LCLI-460).
- **`scripts/publish-release.sh`'s closing instructions no longer name a version three minors
  stale.** The closing message was a quoted heredoc, so it could not interpolate and told every
  release for months to cut a GitHub Release for v0.3.5 and to message tmux panes that no longer
  exist. It now derives from `$VERSION`, and the usage examples are placeholders rather than a
  newer hardcoded pair, so the same clock cannot restart (LCLI-483).


## [0.6.1] - 2026-09-11

### Fixed

- **`lore sync` no longer destroys `docs/log.md` entries it cannot re-derive.** Log regeneration
  replaced the committed file wholesale, so every entry behind a commit the visible git history can
  no longer reach was deleted — and because `log.md` is deliberately exempt from `lore check`'s
  drift gate (ADR-0007), `check` still exited 0 on the truncated file and nothing downstream
  noticed. A history rewrite is only one way to reach that state: a shallow clone, a grafted
  history, or a CI checkout with a limited fetch depth all hand lore a strict subset of what the
  committed log records, and all produced the same silent truncation. Regeneration now **merges**:
  derived entries render from history, any committed entry the history cannot account for is
  carried forward under the folder it was recorded in, and the result is a superset. Where history
  only grows — every healthy repository — output is byte-identical to before, so idempotency and
  byte-stability are unchanged. Two consequences are deliberate and documented in `core/log.ts`: a
  rewritten commit appears under both its old and new hash (indistinguishable from two genuine
  commits, and over-reporting history is recoverable where under-reporting is not), and a
  carried-forward subject is emitted verbatim rather than re-escaped. Reported against quest-cli,
  which lost 279 dated entries across five syncs (LCLI-474).

## [0.6.0] - 2026-09-09

Quest ships 0.6.0 at the same time, continuing the lockstep pairing 0.5.0 started.

### Added

- **Fixes a reported bug: `lore init --migrate-backlog` could fail with an unrecoverable `Alias
  collision` error (exit 5)** when a Backlog.md project had a dotted subtask (`task-1.1`) alongside
  an unrelated plain task whose id Quest's positional renumbering happened to land on. Quest's own
  fix for this already existed (`--preserve-source-ids --source-family <PREFIX>`) but `lore init`
  never exposed a way to reach it — an operator hitting the collision had no recourse short of
  abandoning the flow and driving Quest's CLI by hand. Both flags are now accepted and threaded
  through to Quest exactly as its own contract requires (LCLI-465).

- **A new `--antigravity` agent bridge writes project-local `GEMINI.md` context** for Google
  Antigravity and Gemini CLI, which both read the same filename at the workspace root (confirmed
  against each tool's own official docs). Offered in the interactive wizard's multi-select
  whenever the `gemini` binary is on `PATH`, mirroring how `--claude`/`--codex`/`--hermes` are
  each gated on their own binary (LCLI-464).

### Changed

- **The interactive wizard's up-to-three sequential yes/no agent-bridge questions (Claude, Codex,
  Hermes) are now one multi-select** ("Select instruction files to write (space toggles, enter
  accepts)"), listing only the bridges actually detected on `PATH`. **Nothing starts pre-checked**
  — a bare Enter writes no bridge files at all, the same "decline every bridge" outcome this
  wizard already supported, now the free default rather than something to opt back into (the
  user's own original complaint was tools writing files nobody asked for, so pre-checking
  anything would have reproduced it). Coordinated directly with quest-cli so both CLIs answer the
  fleet's "which instruction files should this write?" question the same way — same library
  (`@clack/prompts`), same wording, same empty-selection-legal/cancel-cleanly semantics
  (LCLI-462). The non-interactive flag path (`--agents`/`--codex`/`--hermes`/`--antigravity`,
  `--yes`) is unchanged; this replaces only the interactive prompt.
- **The `AGENTS.md` option's label now names pi and OpenCode**, both confirmed to read `AGENTS.md`
  as their primary convention (`CLAUDE.md` only as a fallback) — no dedicated file needed for
  either, unlike Claude Code (whose `CLAUDE.md` has no native `AGENTS.md` fallback at all) or
  Antigravity/Gemini CLI (whose `GEMINI.md` is a genuinely separate, equally-official convention
  per Google's own docs, hence the new dedicated `--antigravity` bridge above) (LCLI-464).

## [0.5.0] - 2026-09-08

**Lore and Quest move in lockstep from this release on.** Quest ships 0.5.0 at the same time, and
every stacked release from here forward names the pair with one shared version number rather than
two independently-numbered CLIs that happen to be tested together.

### Removed

- **BREAKING: `InitResult.backlog` and the internal `legacyBacklogCheck` helper
  are removed.** `trackerCheck` (added in 0.3.5) is now the only tracker-capability field `lore
  init --json` emits — it names whichever backend was actually probed, where `backlog` could only
  ever describe a Backlog.md bundle and silently omitted a Quest or Jira probe's result under the
  same shape. A `--json` consumer reading the deprecated field must move to `trackerCheck` before
  upgrading past 0.4.x (LCLI-359).

### Added

- **A new `lore instructions agents` topic documents how `lore agents`/`lore agents --check`
  decide which agent bridge (Claude, Codex, or both) to check or write.** The underlying
  presence-based scoping (LCLI-442) was already correct — a Codex-only repository's `--check`
  already stayed green without a Claude bridge nobody asked for — but the behavior itself was
  undocumented outside source comments, which is exactly the class of confusion LCLI-437 first
  reported. Also adds regression coverage for a Codex-only repository's OWN bridge drift, which
  every existing drift test exercised only with both bridges present (LCLI-437).

### Fixed

- **Configuration error diagnostics stay stable and actionable across the whole declared-supported
  Bun range (1.3.14 through the newest release), instead of leaking a specific runtime's exact TOML
  parser wording.** Bun 1.4.x changed both malformed-TOML error text and how an imprecise bare
  integer literal is handled (Bun's own parser now rejects it at parse time, rather than silently
  rounding it for lore's own precision check to catch) — both are stable, actionable `validation`
  errors either way; only the exact code path producing them differs by runtime. CI now also runs
  the configuration test suite against the newest available Bun, not only the pinned floor, so a
  future wording change is caught immediately (LCLI-436).

- **`lore export` and the Ladybug indexed source builder no longer reject a tracker-none bundle.**
  A docs-only bundle (`lore init --tracker none`) already passes `lore validate --strict`, but
  `lore export` and workspace/indexed retrieval unconditionally constructed a real tracker adapter
  to list tasks, throwing "this bundle has issue-tracker coupling disabled" even though a read-only
  projection just needs an empty task set. A genuine tracker write (`lore link`, etc.) still rejects
  disabled coupling exactly as before (LCLI-435).

- **`lore check` no longer walks into a git-ignored vendor/cache directory when its bundle root
  contains one.** A large gitignored non-bundle tree (a vendored toolchain, `node_modules/`, a
  build cache) sitting inside a checked directory used to be read like any other content, turning
  every stray `.md`-shaped file in it into real findings — a docs gate failing on files the project
  never wrote. `lore check` (with or without an explicit path argument — both share the same walk)
  now skips anything `git` reports as ignored, falling back to the original unfiltered walk outside
  a git repository so this stays advisory, never a hard requirement (LCLI-379).

- **BREAKING: Lore's Quest writes no longer declare every actor `human`, and now
  require one to be declared at all.** `src/adapters/quest.ts` hardcoded `--actor lore --actor-kind
  human` on every task edit, task create, and Backlog migration apply/rollback, so a
  delegated-agent session's identity and accountable human were lost the moment the write reached
  Quest — and any caller reached Quest at all, since the hardcoded identity always satisfied
  Quest's own actor requirement. The adapter now accepts an explicit actor context (`actor` option,
  or the `LORE_QUEST_ACTOR`/`LORE_QUEST_ACTOR_KIND`/`LORE_QUEST_ACCOUNTABLE_HUMAN` environment
  variables), validated the same way Quest validates its own `--actor`/`--actor-kind`/
  `--accountable-human` flags. **A `lore link`/`lore unlink`/`lore init --migrate-backlog` invocation
  against a Quest-backed bundle that previously declared no actor at all now fails closed instead of
  silently succeeding under a fabricated human identity, uniformly reporting `error_type: "validation"`
  at the top level (exit 6) with the fix named in the hint** — set the three environment variables
  above before upgrading past 0.4.x if your invocation doesn't already. `lore link`/`lore unlink`
  previously would have folded this into LORE-58's generic per-task `drift` wrapper instead, the same
  as any other per-task edit failure; a missing actor declaration is identical for every task in a
  batch and a caller configuration error, not per-task drift, so it now bypasses that wrapper and
  surfaces directly, matching the shape `lore init --migrate-backlog`'s Quest apply/rollback always
  had (LCLI-434, unified in LCLI-459; see `lore instructions linking` for the exact shape).

## [0.4.6] - 2026-09-07

### Fixed

- **`lore sync`/`lore check` no longer throw when a Story links a task Quest has paused to its new
  `Blocked` status.** Quest 0.4.0 adds a non-terminal `Blocked` status deliberately excluded from
  `task status-flow`'s ladder; the tracker adapter now reads Quest's `pausedStatus` field and
  classifies a matching task status as active (`in-progress`) instead of failing the reconciliation
  with "not in the project's configured status flow" (LCLI-455).

## [0.4.5] - 2026-09-07

### Fixed

- **`lore agents --check` no longer labels an absent, correctly plugin-sourced SKILL.md as "up to
  date".** Under `skill_source = "plugin"`, once the per-repo file has been removed, `--check`
  previously fell through to the generic `unchanged` → "up to date" label — accurate about the exit
  code (0) but misleading about the file, naming a path that must not exist as if it were a
  maintained target that happened to match. It now renders "absent (skill source: plugin)" instead
  (LCLI-446).

## [0.4.4] - 2026-09-05

### Added

- **`lore agent context <profile> --workspace <manifest> --repository <member-id>` compiles a
  profile-bounded evidence pack across an explicit workspace manifest** (PLAN.md §4.6; LCLI-432).
  A profile's `sources`/`pinned` entries stay unqualified and bundle-relative, so the same profile
  works bare and cross-repo: in workspace mode an unqualified reference fans out to every selected
  `--repository` member, qualified as `<member-id>::<source-id>`, while an explicitly qualified
  reference (`opum-doc::reference/opum-fleet-operating-model`) pins exactly that one member without
  fanning out. `pinned` stays strict (a missing pinned reference is still a hard failure); `sources`
  relaxes — a reference missing from one loaded member is reported `missing-in-member` in the
  catalog rather than failing the whole pack. A manifest member that cannot be loaded at all (a
  dormant fleet member) is skipped rather than rejecting the compile: it is named once at the top
  of the pack under `## Skipped workspace members`, and every source that would have targeted it is
  reported `member-skipped`. Every resolved item and catalog entry carries the originating member's
  provenance.

### Fixed

- **`lore agent context` no longer crashes uncaught on a qualified (`member::path`) reference
  compiled bare, without `--workspace`.** A bare compile has exactly one bundle, so the qualifier
  can only ever mean that one — it now resolves against the bare bundle directly, falling back only
  if the unqualified path also fails to resolve, and reports a clean, classified error in that case
  rather than crashing. This lets a profile pin its own repository's docs with an explicit
  qualifier and compile identically whether run bare or cross-repo, with no profile fork required
  (LCLI-449).
- **The `opum-lore` Claude Code plugin's `.claude-plugin/plugin.json` now stays in lockstep with
  the npm package version.** `0.4.3` shipped without this: the release bump touched all seven npm
  manifests but not the plugin manifest, so a marketplace pin moving to `v0.4.3` still resolved as
  `0.4.2` in every installed copy — Claude Code's plugin-update resolution reads `plugin.json`'s
  own version, not the git tag. `plugin.json` is now bumped in the same commit as the release, and
  a test fails on every PR the moment the two disagree (LCLI-447).

## [0.4.3] - 2026-09-05

### Added

- **`[agents].skill_source` config key and `lore init --skill-source <repo|plugin>` flag.** Opting
  into `skill_source = "plugin"` tells `lore agents`/`lore agents --check` that
  `.claude/skills/lore/SKILL.md` is owned by the `opum-lore` marketplace plugin, not this
  repository, so a bare `lore agents` run stops proposing or regenerating it. The default
  (`"repo"`, unset) is unchanged: every existing repository keeps generating its own SKILL.md
  exactly as before. An explicit, scoped `lore init --claude`/`--agents` request always still
  materializes the file regardless of this setting — "explicit beats config" (LCLI-443).

### Changed

- **A leftover `SKILL.md` under `skill_source = "plugin"` is now flagged as drift, not silently
  ignored.** `lore agents --check` reports it `orphaned` and exits 6 naming the file and the
  remedy; a plain `lore agents` reports the same without deleting it. `lore agents --force` removes
  it only when its bytes exactly match lore's own generated content — a hand-edited or otherwise
  differing file is left in place even under `--force`, the same refusal `protected` already applies
  to an unexpected in-place edit (LCLI-443).

### Fixed

- **The `CLAUDE.md` agent-bridge nudge no longer names a SKILL.md path under `skill_source =
  "plugin"`.** It previously pointed at `.claude/skills/lore/SKILL.md` unconditionally, so a
  repository that opted into the plugin and removed its per-repo copy was left with a nudge
  pointing at a file that must not exist. The nudge now names the `opum-lore` plugin instead
  whenever `skill_source` is `"plugin"` (LCLI-444).

## [0.4.2] - 2026-09-05

### Added

- **The `opum-lore` Claude Code plugin**, shipping the `lore` skill from this same repository and
  tag so a skill can never describe a CLI version you don't have. Install it from the `opum`
  marketplace to drive `lore` from Claude Code without a project-local `SKILL.md` copy.

### Changed

- **`lore init`'s interactive wizard now defaults to one agent harness, not both.** With both
  Claude Code and Codex detected, pressing Enter through both agent-bridge questions used to
  select both bridges; Enter-Enter now selects the Claude bridge only. Answering "yes" explicitly
  to the Codex question still sets up both, exactly as before — only what a bare Enter selects has
  changed (LCLI-442).

### Fixed

- **`lore link`, `lore unlink`, and `lore rename` no longer fail after mutating both sides under a
  Quest-backed tracker.** A Quest task's own storage-location metadata (wanted since 0.4.1's
  hyperlink fix) was being misread as a path lore itself needed to `git commit`, so every
  quest-backed coupling edit landed both writes and then still exited 6. The metadata is preserved
  everywhere it's actually used; only the git-commit-candidate list stops seeing it (LCLI-433).
- **`lore agents --check` no longer proposes an uninvited Claude bridge on a Codex-only
  repository.** A repository initialized with `lore init --codex` alone could never pass its own
  drift check, because the Claude bridge was planned unconditionally regardless of which harness
  was actually selected (LCLI-442).

## [0.4.1] - 2026-09-04

### Fixed

- **Managed `<!-- lore:tasks -->` block links to a non-markdown task file no
  longer corrupt into a dead `…json.md` target.** `lore sync`/`lore check`
  linked every task row through the same "missing `.md` is added" coercion
  used for OKF concept cross-links — a no-op for Backlog's already-`.md` task
  files, but destructive against a Quest task's real `.quest/tasks/<id>.json`
  path, turning a resolvable link into one that never resolves. A tracker
  adapter's task-file path is now always linked verbatim (LCLI-428).

## [0.4.0] - 2026-09-02

### Changed

- **Breaking: `lore check` and `lore validate` now flag double-frontmatter
  files as errors.** A concept whose body opens with a second, parseable
  `---` frontmatter fence — reachable by hand-editing, copying, or a future
  scaffold path, not just `lore new` (already rejected at scaffold time) —
  now fails the gate with a new error-tier `double-frontmatter` check rule
  and a matching `validate` finding. A bundle that exited 0 under 0.3.5 can
  exit non-zero under 0.4.0 with no other change, since a clean `lore check`
  is this project's definition of a compliant docs bundle (LCLI-372).

### Added

- `lore orphans --json` now separates `pendingLinks` (a Quest `--doc`-created
  task with recorded documentation but no `tasks:`/`doc:`/ancestor linkage
  yet — run `lore link`) from `orphanTasks` (documented nowhere at all), so a
  pending task no longer reads as fully healthy and trains a user to skip
  `lore link` (LCLI-374).
- `lore new adr --help` and `docs/adr/index.md` now document the existing
  `NNNN-` ADR auto-numbering convention for hand-authored ADRs (LCLI-373).

### Fixed

- `lore orphans`'s `danglingLinks` section no longer misreports a Done,
  correctly-linked Quest task as dangling. Quest 0.2.7–0.3.0's bulk `task
  list` silently drops terminal-status tasks; `orphans` now confirms only the
  specific suspect ids against a per-task view before reporting them,
  matching `lore check`'s existing per-task resolution (LCLI-375).
- `lore check` now detects a stale `<!-- lore:index -->` managed block — a
  directory whose committed index no longer matches what `lore sync` would
  regenerate — as an always-on error, not gated behind `--strict` (LCLI-377).
- `lore init --tracker backlog` now reports a discriminated, fatal error code
  for a below-floor Backlog.md install, matching the existing Quest
  version-floor behavior; previously it read identically to a
  merely-uninitialized install (LCLI-370).
- `lore init --tracker quest` (and the setup wizard) no longer persists
  `backend = "quest"` when the Quest package is installed but the workspace
  itself was never initialized. Previously `lore check` stayed green over a
  fully broken tracker selection (LCLI-376).
- `lore agent context` now retrieves full concept bodies for an indexed
  bundle instead of the metadata-only indexed retrieval graph, which
  previously produced empty agent evidence packs (LCLI-371 / ODOC-63.1).

## [0.3.5] - 2026-08-29

### Fixed

- The Quest version gate is a **minimum floor**, not a frozen allow-list, so
  Lore and Quest can be released independently. `MIN_QUEST_VERSION` is `0.2.7`
  and any Quest at or above it is accepted; 0.3.4's frozen
  `SUPPORTED_QUEST_VERSIONS = [0.2.7, 0.2.8]` refused the published Quest
  `0.2.9`, so **the two current releases of the pair could not be used
  together at all** — every tracker-touching command exited 6. The floor is
  safe because the version is not what enforces compatibility: every Quest call
  already validates `schemaVersion`, envelope kind, data presence, and the
  required command set (LCLI-356, ADR-0020).
- `lore init --tracker quest` now evaluates that gate **before** persisting the
  choice. It previously exited 0 and wrote `[tracker] backend = quest` against
  an unsupported Quest, committing the user to a backend that then refused
  every later command. Only a below-the-floor rejection is fatal; every other
  probe failure stays advisory, as LORE-319 intended (LCLI-356).
- A version rejection no longer masks concept-id lookup: `lore tasks
  <unknown-id>` reports `not_found` again rather than `validation`, so
  diagnostics stay truthful about what actually failed (LCLI-356).
- `lore scaffold mkdocs` no longer generates a `docs/tags.md` that Lore's own
  validator rejects. It carried a legacy `timestamp` frontmatter key, which
  `lore validate --strict` treats as an error — so scaffolding regressed a
  bundle that had just passed. It now emits OKF 0.2 `generated.at` through the
  same helper every other Lore-written concept uses (LCLI-357).
- `lore init` requires a git worktree and runs every check before its first
  write, so a refused run leaves nothing behind; git failures are classified
  rather than conflated, and `git init` is deferred (LCLI-358.1).
- `lore init`'s Backlog migration is gated on a real Backlog project and no
  longer hijacks the tracker question (LCLI-358.5).

### Added

- `lore init` detects which tracker backends are installed **before** asking
  which to use, offers to install one, and probes the backend the bundle
  actually selected rather than assuming Backlog (LCLI-358.2, LCLI-358.3).
- `lore init` can configure Jira, validating the configuration before
  persisting it (LCLI-358.4).

### Changed

- `lore scaffold`'s documented contract. It said configs are written
  "additively **outside** `docs/`"; two of the three targets contradict that —
  `mkdocs` adds `docs/tags.md` and `obsidian` adds `docs/.obsidian/*`, each
  required by its consumer. The real invariant is **additive**: scaffolding
  only adds files and never moves, renames, restructures, or rewrites authored
  content. ADR-0010 §2 carries a dated retraction (LCLI-357).
- `docs/index.md` no longer names a published version. It points at
  `docs/reference/lore-cli-release-truth.md`, which is now the single file in
  the bundle carrying the current release number (LCLI-361).

## [0.3.4] - 2026-08-27

### Fixed

- The Quest adapter now accepts the Quest 0.2.7 released structured criterion
  contract — `acceptanceCriteria` and `definitionOfDone` items of the shape
  `{index, text, checked}` — mapping them losslessly to Lore criteria with
  the positional `index` deliberately dropped, and failing loud (drift) on
  any other shape; 0.3.3 is incompatible with public Quest 0.2.7 (LCLI-352).

## [0.3.3] - 2026-08-26

### Fixed

- The capability manifest now declares `agent.profiles` — the kind the primary
  `agent list` action emits — as the agent command's default kind, restoring
  the live-vs-manifest golden cross-check and registry discoverability;
  `show` and `context` result kinds are unchanged (LCLI-350).

### Added

- New bundles persist Quest as their tracker backend, and Lore drives the
  explicitly qualified, locally installed Quest `0.2.7` artifact's
  schema-versioned task contract without silent fallback or dual writes.
  Existing explicit Backlog and Jira selections remain unchanged; legacy
  zero-config Backlog bundles use Quest's receipt-backed, alias-preserving
  migration or pin Backlog explicitly (LCLI-315.4).
- The release remains an owner-gated, separately evidenced lifecycle; local
  Quest qualification does not claim registry publication (LCLI-333).

## [0.3.2] - 2026-08-17

### Fixed

- Matching-host package qualification now gives its fixture Backlog process the
  logical repository root through `BACKLOG_CWD`, while keeping the physical
  subprocess cwd isolated from a protected environment-file sentinel
  (LCLI-337).

## [0.3.1] - 2026-08-16

### Fixed

- Backlog subprocesses now launch from an isolated empty directory while
  retaining their logical project root through `BACKLOG_CWD`. This prevents a
  protected ambient environment file from causing a false “not --json-capable”
  error during repository and workspace export (LCLI-335).

### Added

- Agent instructions and generated Claude/Codex bridges now explain explicit
  multi-repository workspace selection, bounded retrieval, and provenance
  (LCLI-334).

## [0.3.0] - 2026-08-16

### Added

- **`lore backlog adopt` now provides deterministic, digest-guarded Backlog
  knowledge adoption** (LCLI-330/LCLI-331). Its `preview`, `apply`, `status`,
  and `rollback` operations create provenance-bearing Lore concepts and
  receipts, require the approved preview digest before mutation, remain
  idempotent, and compensate exactly or report a blocked-incomplete outcome.

### Fixed

- `lore check` no longer reads the machine clock for OKF 0.2 `stale_after`.
  `--as-of YYYY-MM-DD` pins date-sensitive rules explicitly; otherwise they
  use HEAD's recorded commit date, keeping unchanged repository state and
  inputs byte-stable across runs (LCLI-323).
- `lore check` now reports relative links that escape the documentation root
  instead of silently skipping them (LCLI-324).
- Docker E2E no longer writes a repository-local Git identity that can leak
  into unrelated commits (LCLI-327).

## [0.2.0] - 2026-08-09

### Added

- **Lore can now use either Backlog.md or Jira Cloud as its task tracker**
  (LCLI-315.1/315.2/315.3). A backend-neutral adapter owns task reads,
  writes, search, creation, and status flow; the Jira backend delegates
  credentials, HTTP, timeouts, transitions, and ADF conversion to
  the separately installed `jira-cli`. `lore init --tracker backlog|jira` provides a
  prompt-free selection equivalent to the interactive wizard, while existing
  zero-config repositories remain byte-stable Backlog projects.
- **OKF 0.2 Attested Computations are a first-class, representation-only
  concept type** (LCLI-314.5). Lore can scaffold, validate, link, and check
  their runtime, parameters, computation, executor, and attester metadata,
  including missing-resource diagnostics, but never executes bundle code.

### Changed

- **New bundles now emit OKF 0.2 while declared OKF 0.1 bundles remain
  readable, strict-clean, and byte-stable** (LCLI-314.1 through LCLI-314.6).
  OKF 0.2 concepts use `generated: { by, at }` provenance and `sources`
  frontmatter, including internal provenance edges and credibility signals.
  Lore also models `verified` and `stale_after`, warns when content is stale,
  and keeps authored OKF lifecycle `status` separate from derived
  `lore_task_status`. Legacy `timestamp`, body `# Citations`, unknown fields,
  and unknown types remain tolerated under their negotiated consumer rules;
  migration is never an implicit read or check side effect.
- **OKF validation, checking, projection, schemas, templates, generated
  guidance, and Docker E2E coverage now negotiate the bundle's declared
  producer version** (LCLI-314). The permissive OKF conformance floor remains
  separate from Lore's stricter profile and documentation-coherence gates.

### Fixed

- Generated `docs/log.md` commit subjects containing MDX-sensitive `<` or `{`
  characters are now wrapped in collision-safe CommonMark code spans, so a
  successful `lore sync` cannot make `lore check --strict` fail (LCLI-316).
- `lore init` now distinguishes an uninitialized Backlog project from a
  genuinely non-JSON-capable Backlog binary and recommends `backlog init`
  instead of an unnecessary reinstall (LCLI-319).
- Automatic indexed retrieval now reports a sanitized preflight-fallback
  advisory when source loading fails before native activation, without
  misclassifying it as a LadybugDB failure or changing explicit-indexed
  behavior (LCLI-317).
- Explicit workspace `--repository` selections are validated against the
  manifest before member, Git, Backlog, source, or native loading, so an
  unknown ID is reported consistently even in a single-member workspace
  whose declared member is not yet valid (LCLI-318).

## [0.1.1] - 2026-08-04

### Added

- **Windows ARM64 is now a first-class compiled release target** (LCLI-297).
  The launcher selects `@opum-ai/lore-win32-arm64`, the release workflow builds
  and qualifies it on `windows-11-arm`, and Windows ARM64 uses Lore's
  reference-index fallback because LadybugDB 0.19.0 publishes no matching
  native addon.

### Changed

- **The pinned Bun toolchain is now 1.3.14** (LCLI-297), the first qualified
  project pin with a Windows ARM64 runtime and `bun-windows-arm64` compile
  target. Runtime, CI, Docker, benchmark, and package qualification pins move
  together.

### Fixed

- Global npm installs for the next release no longer require
  `--allow-scripts=@ladybugdb/core`; LadybugDB is build-only, its qualified
  addon is embedded in macOS/Linux executables, and Windows retains the
  dependency-free reference fallback.
- Native LadybugDB packages now publish the exact matching-host-qualified
  binaries, so supported global installs activate the persistent index; an
  unavailable native backend emits a sanitized fallback advisory instead of
  failing silently (LCLI-302).
- Unknown `--repository` selections under an explicit workspace now return a
  validation error before native retrieval for `graph`, `query`, `context`,
  `path`, and `impact` (LCLI-303).
- `lore link` now refuses task coupling for concept types that do not declare a
  `tasks` field, `lore check --strict` reports legacy unsupported coupling, and
  `lore unlink` fully removes legacy residue (LCLI-304).
- `lore sync` now regenerates a Story's managed task block when its final task
  is unlinked, while `lore check --strict` reports the corresponding stale
  managed-block drift (LCLI-305).
- `lore check` now reports unknown active-profile concept types and
  `lore check --strict` fails on them in parity with `lore validate --strict`
  (LCLI-306).

## [0.1.0] - 2026-08-03

### Added
- **`lore init` now detects and configures Claude Code and Codex independently**
  (LCLI-281). A bare interactive run offers each installed agent separately;
  prompt-free `--claude` and `--codex` flags provide deterministic setup for
  scripts and CI, while `--agents` remains an alias for Claude Code. Codex setup
  generates `.codex/skills/lore/SKILL.md` and surgically maintains Lore's
  managed block in `AGENTS.md`, preserving unrelated repository instructions
  and protecting a differing whole-file skill from overwrite. The additive
  `init` JSON result now includes `codex` only when that setup step runs.
- **`lore export` now emits a deterministic, consumer-neutral OKF projection for downstream
  indexes** (LCLI-279). The versioned JSONL stream contains a manifest, full canonical concepts,
  every authored concept edge, the current Backlog task snapshot, concept-to-task associations,
  dangling targets, stable SHA-256 content/bundle/stream hashes, and Git provenance, followed by a
  trailer. Duplicate authored links remain distinct through stable ordinal identity. Unsupported
  projection schema versions fail before bundle, Backlog, or Git reads; global `--json` wraps the
  same records in `kind: projection.export`. The command is registered in help and agent
  capability surfaces and documented in `docs/reference/okf-projection-contract.md`.

### Changed
- **The unpublished npm package family now uses the canonical `@opum-ai` scope** (LCLI-295).
  The user-facing launcher is `@opum-ai/lore`; its five OS/CPU-specific optional packages,
  Node launcher resolution, release tarball names, package qualification, install examples,
  tests, and Trusted Publisher instructions use the same scope. The names under
  the earlier scope remain only in historical records; no published package
  migration is required because both the old and new six-name families were unpublished.

### Fixed
- **The release dependency graph no longer carries the vulnerable `js-yaml@4.1.0` parser**
  (LCLI-280). Upgraded to `js-yaml@5.2.2`, migrated ESM imports to its named-export contract, and
  preserved lore's established empty-config and byte-stable leading-zero-string behavior across
  the major-version parser changes. Existing anchor-expansion bounds and prototype-pollution
  regression tests remain in force.
- **Release-facing documentation and bootstrap mechanics now match the implemented CLI and current
  npm policy** (LCLI-274/275 and release-readiness review). README/tech-stack no longer present the
  retired fork as a live git dependency, README identifies the hand-rolled parser and 0.1 release
  candidate state, and Docker E2E documentation records the active required `dev` check plus its
  admin bypass. The first-release runbook now uses an interactive 2FA publish of the exact
  CI-produced `0.1.0` tarballs before configuring Trusted Publishing, because npm requires a
  package to exist before trust can be created. A real `bun run build` script now matches the
  contributor instructions and compiles to a same-filesystem `dist/lore`.
- **`docker/e2e/run-e2e.sh` now fails closed instead of silently mutating the caller's working
  directory when run outside its Docker container** (LCLI-269). The harness deliberately runs
  under `set -uo pipefail` without `-e` (so it can keep going past individual failed assertions).
  Before the fix, the script already created `$RESULTS_DIR` and truncated `$REPORT` before ever
  reaching its unguarded `cd /workspace` — on a host, where `/workspace` doesn't exist, that `cd`
  failed but the script kept running anyway, silently executing every
  later phase (`git init`, `backlog init`, `lore init`, dozens of real, mutating `backlog`/`lore`
  calls) against whatever directory the caller happened to invoke it from. Hit for real during
  round 5 wave 1 (LCLI-267): a direct `bash docker/e2e/run-e2e.sh` on the host overwrote
  `backlog/config.yml`'s `project_name` (stripping its ADR-0012 header comment), created 3
  spurious real Backlog tasks under `backlog/tasks/`, and wrote stray `.lore/.gitignore`,
  `.lore/profile.toml`, `.lore/schemas/`, `.lore/templates/`, and `AGENTS.md` into a host
  worktree — all uncommitted and fully reverted that time, but only because it was noticed before
  anything was staged. Fixed with two independent, purpose-built signals checked immediately
  after `set -uo pipefail`, before `$RESULTS_DIR`/the report file are even created and before any
  mutating phase runs: a `LORE_E2E_CONTAINER=1` `ENV` now baked into `docker/e2e/Dockerfile`
  (present only in images built from it), and `/workspace` actually existing (the directory the
  same Dockerfile's `WORKDIR` guarantees). Either signal missing prints a clear message naming the
  correct invocation (`docker compose -f docker/e2e/docker-compose.yml up --build
  --exit-code-from e2e`) and exits 1. The literal `cd /workspace` line is also now guarded
  (`|| { ...; exit 1; }`) as defense-in-depth. `set -e` was deliberately NOT added — verified by
  temporarily flipping the expected exit code on two unrelated `step` assertions and re-running
  the full in-container harness: both were reported as `[FAIL]` by name and the run continued
  through all ~300 remaining checks to a final tally of `300 passed, 2 failed` (exit 1), proving
  the harness still reports every failing assertion rather than stopping at the first; reverting
  both restored `302 passed, 0 failed` (exit 0). Every other `cd`/directory-change in the script
  was swept (found at the pre-init probe, the docusaurus build, and the nested-checkout phase) —
  each is inside a subshell, command substitution, or `bash -c '...'`, always `&&`-chained to the
  command depending on it, so none can leak a changed cwd into the rest of the script or mutate the
  wrong directory the way the bare top-level `cd /workspace` did, and none needed a fail-closed
  guard of their own. LCLI-273 closes the separate reporting gap at the two nested-checkout
  carve-outs: backlog configuration is now a counted `step`, and the final git-status assertion
  runs inside a child whose failed `cd` returns nonzero instead of becoming a vacuous empty-string
  PASS. The other setup substitutions each have a named downstream assertion. LCLI-272 adds a
  Docker-free host regression test that executes the guard in an empty temporary directory,
  verifies exit 1 plus the exact supported Compose command and zero writes, and statically pins the
  script guard to the Dockerfile's container-only environment marker.
  A host-side invocation of the now-guarded script was verified by hand: `git status --porcelain`,
  `backlog/tasks/` file count, and `backlog/config.yml`'s checksum were snapshotted before and
  after and were byte-identical (the run printed the guard message and exited 1 without touching
  anything). `docs/runbooks/docker-e2e-testing-environment.md` gained a note warning against
  direct invocation and documenting the new guard.
- **`lore agents`'s pretty-mode output no longer paints a `protected` bridge file green** (LCLI-267,
  found during the LCLI-260 review). `protected` means a bridge file (currently only
  `.claude/skills/lore/SKILL.md`) looked hand-edited and was deliberately left untouched — the
  bridge is stale and needs `lore agents --force` — but `renderPretty` (`src/commands/agents.ts`)
  used a two-way `file.action === "unchanged" ? ANSI.dim : ANSI.green` mapping, so every non-
  `unchanged` action, `protected` included, came out the same green as an actual write. `lore init`'s
  own renderer already had the correct three-way mapping (`unchanged` dim, `protected` yellow, else
  green) since LCLI-260, so the same action rendered in two different colors depending on which
  command printed it. Fixed by extracting that three-way mapping into a single exported
  `bridgeActionColor()` in `src/commands/agents.ts`, which both `agents.ts`'s own `renderPretty` and
  `init.ts`'s `renderPretty` now call, so the two commands cannot diverge on this mapping again.
  `created`, `updated`, and `unchanged` keep their existing colors; `--json` output and exit codes
  are unchanged. A follow-up (LCLI-271) also makes the distinction textual rather than
  color-dependent: under `--check`, protected drift now reads
  `out of date (protected; needs --force)` in pretty output and
  `out-of-date-protected` in `--plain`, while ordinary stale files retain `out of date` /
  `out-of-date`. This intentionally updates the stable plain contract so `NO_COLOR`, piped, and CI
  consumers can identify the exact file requiring `--force`, preserving cli-contract.md §6's
  never-load-bearing color guarantee. Verified live under a
  real pty (`script`): both `lore agents` and `lore init --agents`, run against a hand-edited
  `SKILL.md`, now emit the identical `\x1b[33mprotected\x1b[0m` sequence (previously `lore agents`
  emitted `\x1b[32mprotected\x1b[0m`); a piped (non-TTY) run of the same case emits zero ANSI bytes.
  Tests in `test/agents.test.ts` pin `bridgeActionColor` for all four `BridgeAction` values,
  the live `protected`-is-yellow rendering, that `created`/`unchanged` keep their own colors, and the
  non-TTY suppression. `bridgeActionColor` itself is backed by a `Record<BridgeAction, string>`
  (`src/commands/agents.ts`), a total mapping with no fallback branch, so a future action added to
  the `BridgeAction` union without a matching entry is a `bun run typecheck` failure (TS2741, missing
  property), caught before any test runs rather than silently defaulting to green at runtime — proved
  by temporarily adding a fifth variant and confirming typecheck fails, then reverting it.
  `bun test` 2180/0 pass (2176/0 baseline, +4), `typecheck`/`lint` clean, `lore check` (40 files, 0
  errors/warnings), docker e2e harness 302/0 (unchanged baseline).
- **`.github/workflows/release.yml`'s `publish` job now declares `environment: release`, the out-of-file
  hook for closing the `workflow_dispatch`-on-any-ref exposure LCLI-255's reviewer flagged and
  LCLI-268 addresses — inert until two repo-admin steps are done (see below)**: npm Trusted Publishing
  matches an OIDC token on repository + workflow **filename**, not a ref, and this workflow
  is `workflow_dispatch`-reachable on any branch — so an actor with write access could push a branch
  carrying a `release.yml` with every in-file guard stripped (the `if: inputs.publish == true` gate,
  the `0.0.0` refusal, the npm-version floor) and dispatch it there, and the resulting OIDC token would
  still authenticate. An in-workflow `if: github.ref == …` guard is explicitly **not** a fix for this —
  it lives in the same file the attacker already controls, so it is trivially stripped along with
  everything else. `environment: release` instead ties the job to GitHub Environment protection rules
  (required reviewers / deployment branch policy), which are repo Settings configuration evaluated by
  GitHub's deployment subsystem, not workflow content — they still apply to a run using a
  wholesale-replaced copy of the file. **The declaration alone does not yet provide protection**: this
  change does not and cannot create the GitHub Environment or configure its protection rules (the same
  human/repo-admin boundary as LCLI-196/LCLI-257), and referencing an environment that doesn't exist
  yet auto-creates it with no rules by default. `docs/runbooks/release-publishing.md` gained a new
  "Repo-admin setup for the release Environment (LCLI-268)" section spelling out the two
  remaining manual steps — creating the `release` GitHub Environment with required reviewers
  (a deployment branch policy alone is not sufficient in this repo today), and setting all
  six packages' npm Trusted Publisher "Environment name" field to `release` (closing the
  residual loophole where an attacker simply omits the `environment:` line from a forged
  workflow copy) — and states plainly that the exposure remains open until both are done.
  `test/release-workflow.test.ts` gained a new assertion pinning `doc.jobs.publish.environment` to
  `"release"` (mutation-verified: deleting the line fails exactly that one test, 9 pass/1 fail, restored
  and re-verified green). Every existing LCLI-255 guarantee is unchanged: `workflow_dispatch`-only
  trigger, `publish` input defaulting `false`, `id-token: write` scoped to the `publish` job alone, the
  npm `>= 11.5.1` fail-closed floor, platform-packages-before-root publish ordering, and the `0.0.0`
  refusal. Verified against `dev`: `bun test` 2177/0 pass (baseline 2176 + 1 new test), `lore check` (40
  files, 0 errors/warnings), `typecheck`/`lint` clean, `actionlint .github/workflows/release.yml` clean.
- **`lore orphans` no longer reports a Backlog subtask as orphaned when its parent task is already
  linked to a doc** (LCLI-261, surfaced by the Meridian 56-concept/40-task e2e stress test: `orphans`
  first reported 8 orphaned tasks instead of the intended 2, because linking a parent task to a Story
  via `lore link` does not stamp each of its subtasks with its own `doc:` back-reference). Chose
  **orphans-side hierarchy awareness** over a link-side cascade or documenting the gap as expected
  behavior: `commands/orphans.ts`'s `computeOrphans` now walks a task's `parentTaskId` chain (the
  `--json` adapter already carries it on every task in the same `task list --json` snapshot `orphans`
  reads — no extra per-task `view` call) and exempts a subtask when any ancestor is forward-referenced
  by a concept's `tasks:` list or itself carries a `doc:` label; a corrupt/cyclic parent chain is
  guarded with a visited-id set and fails toward "still reported," never an infinite loop. A task under
  a genuinely unlinked parent — or a standalone task with no parent at all — is unaffected and still
  reported (no false negatives). `lore orphans`'s exit codes and the `orphans.report` `--json` shape
  are unchanged; only which tasks land in `orphanTasks` changes. `docs/reference/cli-surface.md`'s
  `orphans` entry updated to describe the hierarchy-aware scope. Verified against `dev`: `bun test`
  2136/0 pass (10 new regression cases covering linked-parent/unlinked-subtask, multi-level chains, a
  vanished-ancestor case, and cyclic/self-referencing `parentTaskId` data), `typecheck`/`lint` clean,
  `lore check` (39 files, 0 errors/warnings), plus a live run against a real `backlog`-backed bundle
  (a linked parent with two `--parent`-created subtasks) confirming both the exemption and, after
  fully unlinking the parent, that the same subtasks correctly reappear as orphans. A mutation check
  (reverting just this fix) reproduced 5 failing tests, confirmed fixed with the change restored.
- **`writeFileAtomic` / `writeFileNoFollow`'s commit `renameSync` now retries a bounded number of
  times on Windows' transient antivirus/indexer lock codes** (LCLI-256). Both write-temp-then-rename
  helpers finish with a single `renameSync(tmpPath, absPath)`, which on Windows can intermittently
  fail with `EPERM`/`EBUSY`/`EACCES` when an antivirus scanner or the Search indexer briefly holds
  the destination open — LCLI-252 fixed the deterministic `openSync` `ENOENT` but deliberately left
  this transient hazard for later. The commit step in both functions now goes through a new, shared,
  unexported `renameOverDestination` helper (`src/commands/fswrite.ts`): a bounded 4-total-attempt
  sequence (the first attempt plus up to 3 retries) with 20ms/40ms/80ms backoff between attempts via
  `Bun.sleepSync` — a first-party synchronous sleep, since `src/` is Bun-only (`package.json`
  `engines.bun`), needing no `Atomics.wait`/busy-wait fallback. Retried **only** on those three named
  errno codes, gated on the errno itself rather than `process.platform` — a POSIX run essentially
  never produces one of these codes in the narrow commit window, so the ordinary case is unchanged
  (still exactly one `renameSync` call). Any other errno is never retried, and once the bounded
  budget exhausts the LAST failure is what's thrown into each function's existing `catch`/`ioError`
  classification, so a persistent failure still ends in the identical classified outcome it always
  did (a persistent `EACCES`/`EPERM` still becomes the same `denied` `LoreError`) — never a
  swallowed false success. The LCLI-231 temp-leak guard, LCLI-117 mode/ownership
  preservation, and LCLI-130/92 symlink refusal are untouched — only the commit step can repeat.
  Verified with `bun test` (spying on `fs.renameSync` to throw a deterministic errno for an exact
  call count before delegating to the real implementation — not a real lock, not a sleep-based
  flake) and confirmed green on the `windows-latest` CI matrix leg (PR #249) since a local macOS
  worktree cannot produce that evidence directly. Re-verified against `dev`: `bun test` 2126/0 pass,
  `typecheck`/`lint` clean, `lore check` (39 files, 0 errors/warnings).
- **`lore rename` / `lore supersede --rewrite-links` now warn on stderr when a retargeted inbound
  link's display text still names the OLD id** (LCLI-262, surfaced by the Meridian e2e stress
  test, which needed a manual fix after the run). `rewriteInbound` (`src/core/rewrite.ts`) has
  always retargeted every inbound body link's *destination* correctly, but never checked whether
  the link's *visible text* still named the concept being renamed/superseded — so a supersession
  doc's own `[ADR-0005](…)` citation, retargeted to point at ADR-0006, could ship with the prose
  and the link silently disagreeing. The retarget itself is unchanged (LCLI-262 AC#2: no
  regression) — skipping it outright was rejected, because `rename` deletes the old file and a
  skipped link would become genuinely dangling. Instead, a new `RewritePlan.textMismatches:
  LinkTextMismatch[]` field (populated by `computeBodyEdits`'s new
  `oldIdNameCandidates`/`textNamesOldId` heuristic — the bare id, its basename, and for lore's
  `NNNN-slug` ADR/RFC ids, the digits and `<dir>-<digits>`, matched case-insensitively: substring
  for a full `dir/id`, word-boundary for a bare candidate) is rendered as one `warning:` line per
  mismatch by both `commands/rename.ts` and `commands/supersede.ts`, through a shared
  `renderLinkTextMismatchWarning`, on a fresh `WarningCollector` (not the already-flushed
  bundle-load one — `flush()` is non-draining). Scoped to **inbound** files only, never the moved
  file's own self-link retarget. Exit codes and the `--json` envelope are unchanged — this is
  advisory-only. Verified against `dev`: `bun test` 2110/0 pass (including the new
  `test/rename.test.ts`/`test/supersede.test.ts` coverage), `typecheck`/`lint` clean, `lore check`
  (39 files, 0 errors/warnings).
- **`loadBundle` no longer warns about lore's own generated `index`/`log` hubs** (LCLI-258).
  `src/core/bundle.ts`'s `loadBundle` previously fired the `no frontmatter mapping` advisory for
  *any* non-concept file, including the machine-generated `index.md`/`log.md` hubs that
  `indexes.ts`/`log.ts` regenerate wholesale and which are always frontmatter-free by design
  **below the bundle root** (the bundle-root `docs/index.md` is itself a concept with real
  frontmatter — LCLI-192, `BUNDLE_ROOT_INDEX_PATH`/`effectiveProfileFor`) — so every command that
  threads a `WarningCollector` through `loadBundle` — `link`, `unlink`, `sync` and `tasks` (the
  four the bug was filed against), plus `query`, `graph`, `context`, `orphans`, `rename` and
  `supersede`, all fixed uniformly by the single choke point — printed spurious warnings on every
  ordinary invocation, training users to ignore them entirely. `loadBundle` now checks the skipped
  file's basename against `RESERVED_STEMS` (`core/scaffold.ts`: `index`/`log`) and suppresses the
  advisory only for those two known-reserved stems; a genuinely unexpected non-concept file still
  warns exactly as before. `check` (never calls `loadBundle` — it runs its own file scan,
  deliberately, per LCLI-27) and `validate` (already tallies a silent `skippedCount`) needed no
  change. Verified against `dev`: `bun test` 2110/0 pass, `typecheck`/`lint` clean, `lore check`
  (39 files, 0 errors/warnings); a before/after repro on this repo's own bundle (mutating the
  `RESERVED_STEMS` guard to always warn) showed `sync --dry-run`/`tasks` dropping from 5 spurious
  warning lines — the five non-root reserved-stem hubs (`docs/adr/index.md`, `docs/log.md`,
  `docs/reference/index.md`, `docs/runbooks/index.md`, `docs/specs/index.md`) — to 0, with `check`
  unchanged.
- **ADR-0002 now distinguishes a missing `backlog` binary (exit `3`) from a present-but-incapable one (exit `6`)**
  (LCLI-60, a doc-accuracy gap found via the LCLI-56 Docker E2E harness against a real
  pinned-upstream `backlog` binary). Decision point 5 of `docs/adr/0002-backlog-integration-json-only.md`
  previously claimed that a missing, too-old, or non-`--json`-capable `backlog` binary all mapped to
  a single "validation/drift exit code `6`" — but the real, deliberate code in
  `src/adapters/backlog.ts` (`probeBacklog`) has always split this into two cases, with its own
  inline comment explaining why: a fully missing binary (`ENOENT` on `backlog --version`) throws
  `not_found` (exit `3`, with an install hint), while a present-but-too-old-or-incapable binary
  throws `validation` (exit `6`, pointing at the patch runbook) — so a caller can tell "install
  backlog" apart from "upgrade backlog" from the exit code alone, without parsing the message. The
  ADR text now states both cases explicitly and names the split as intentional. Confirmed
  `docs/reference/backlog-cli-contract.md` already documented the correct split and needed no
  change; `docs/runbooks/agent-onboarding.md` asserts no numeric exit code for the probe and also
  needed no change. `docs/runbooks/docker-e2e-testing-environment.md` and
  `docker/e2e/run-e2e.sh`'s inline comments, which had flagged this as an open doc-accuracy gap,
  are updated to reflect that it's now fixed.

- **`lore new Story` now scaffolds the `lore:tasks` managed block, so a fresh Story is `lore sync`-able
  immediately** (LCLI-59, found via the LCLI-56 Docker E2E harness against a real pinned-upstream
  `backlog` binary). `STORY_TEMPLATE` (`src/core/template.ts`) previously shipped no `<!-- lore:tasks:begin
  -->`/`<!-- lore:tasks:end -->` markers — just `# {{title}}` / `## Goal` / `## Acceptance criteria` /
  `## Notes` — even though Story is the one type carrying the `tasks:` coupling that `lore sync`
  regenerates in place. Because `managed-block.ts` treats a totally-absent block as a hard validation
  error (exit `6`) rather than something to create on first sync — a deliberate ADR-0008 §2 "never guess,
  never write a partial block" contract, already exercised by the existing `test/sync.test.ts` fail-loud
  test — the canonical `lore new` → `lore link` → `lore sync` → `lore check` loop documented in
  `agent-onboarding.md` failed at the `sync` step on every freshly-created Story, requiring an undocumented
  manual edit to hand-add the two marker lines before syncing would work. Fixed by giving `STORY_TEMPLATE`
  a `## Tasks` section carrying the empty managed block by default, between `## Acceptance criteria` and
  `## Notes`; `managed-block.ts`/`sync.ts` are untouched, so a Story whose markers are hand-deleted
  entirely still fails loud at exit `6` exactly as before. `docs/runbooks/agent-onboarding.md` and
  `docs/specs/lore-design.md` §3.2/§6.2 now document that the block ships empty from `lore new` and gets
  filled in by the first `lore sync`. Verified with a full unit pass (`bun test`: 1500/1500) plus a real
  pinned-upstream-binary run via `docker/e2e/` (82/82) — a freshly `lore new`-created Story now completes
  the full `new` → `link` → `sync` → `check` loop at exit `0`, with the managed block genuinely populated
  by rendered task content, not just empty markers. Updated `run-e2e.sh`'s LCLI-59 step (flipped expected
  exit `6`→`0`, removed the manual marker-append workaround, added a check that the rendered table is
  present) and the E2E runbook's known-regressions list accordingly.

- **`lore link`/`unlink --json` no longer leaks a success-shaped envelope on a nonzero exit**
  (LCLI-58, found via the LCLI-56 Docker E2E harness against a real pinned-upstream `backlog`
  binary). When a per-task Backlog back-reference write (or the `backlog/` commit) failed,
  `link`/`unlink` still printed a full, well-formed `link.result`/`unlink.result` envelope to
  stdout despite exiting `6` (`drift`), with stderr empty — violating cli-contract §4's "stdout
  parses or stays silent" invariant: a caller following the documented contract (nonzero exit →
  read the `ErrorEnvelope` from stderr) found nothing there. `runLink`/`runUnlink`
  (`src/commands/link.ts`) now throw a `drift` `LoreError` instead of emitting the report whenever
  any per-task edit or the commit fails — uniform with every other lore command. The doc-side
  frontmatter write and any successful per-task edits still happen and are not undone; the same
  per-task detail (`concept`/`changed`/`tasks`/`backlogCommit`) moves from the stdout report into
  the `ErrorEnvelope`'s `input` field on stderr instead of being lost. `docs/reference/cli-contract.md`,
  `docs/reference/cli-surface.md`, and `docs/runbooks/agent-onboarding.md` now say explicitly that a
  *partial* per-item failure on a multi-item command follows the same stdout/stderr rule as any other
  failure, closing the ambiguity that let the original bug ship unnoticed.

- **`editTask()` no longer sends an unsupported `--json` flag to `backlog task edit`** (LCLI-57,
  found via the LCLI-56 Docker E2E harness against a real pinned-upstream `backlog` binary). Per
  PR #790's scope, upstream Backlog.md only added `--json` to three read commands (`task list`,
  `task view`, `search`) — `task edit` never got one, so every real call to `backlog task edit
  <id> --json ...` failed immediately with `error: unknown option '--json'`, before Commander
  even parsed `--add-label`/`--remove-label`/`--status`/`--doc`. `editTask` never read any JSON
  from the response (it only checked `exitCode`/`stderr`), so `--json` was dead weight that
  actively broke the call. This silently broke every write that goes through `editTask`: `lore
  link`/`unlink`'s `doc:` back-reference label write and `lore rename`'s task back-ref
  repointing. The unit suite never caught it — it mocks `BacklogAdapter` entirely, so the fake
  never enforced the real CLI's flag surface.

- **`tech-stack.md` corrected to match the actually-shipped dependency set** (LCLI-14, a Bun
  compile-compatibility spike). The doc claimed three dependencies that were never actually
  adopted — `commander` (CLI parsing is hand-rolled in `src/cli.ts`; Commander remains the named
  but deferred eventual entrypoint), the full `unified`/`remark-parse`/`remark-stringify`
  pipeline (lore ships only the parser, `mdast-util-from-markdown`; every write is
  parse-to-locate-then-string-splice, never AST re-serialization — a deliberate byte-stability
  choice, not an oversight), and `remark-validate-links` (internal link/anchor validation is
  hand-rolled directly over the parsed mdast in `core/bundle.ts`/`core/check.ts`) — none of which
  are in `package.json`. Also tightens the existing `DEVELOPMENT.md` **compile-time caveat**
  (documented in an earlier session from the "cloned onto an external volume" angle): `bun build
  --compile` silently emits a 0-byte binary at exit `0` (no error on either stream) whenever
  `--outfile` lands on a **different mounted filesystem** than the source checkout (`EXDEV` on the
  internal rename step) — confirmed by compiling this repo's own checkout to same-device vs.
  cross-device output paths, resolving that note's earlier hedge ("very likely" the volume) to a
  precise, filesystem-boundary-agnostic root cause. The existing CI `compile smoke` job already
  avoided this (single-runner filesystem) and already asserted non-empty/working output, not just
  exit code; both docs' comments now explain why and cross-reference each other. Confirmed none of
  lore's four v1 runtime dependencies (`gray-matter`, `js-yaml`, `mdast-util-from-markdown`, `zod`)
  ship a native addon, so this caveat is the only `bun build --compile` gotcha the current
  dependency set has.

### Added
- **`lore init` folds the rest of onboarding into one command via a TTY-gated interactive wizard**
  (LCLI-260): a bare `lore init` on an interactive terminal now walks through the Claude Code agent
  bridge, a downstream doc-site scaffold (mkdocs/docusaurus), an Obsidian vault config, and a
  backlog `--json`-capability check, replacing the old `init` → `agents` → external `lore-setup.sh`
  → manual-Obsidian sequence. **Strictly TTY-gated** (the npm-init pattern, [ADR-0017](docs/adr/0017-interactive-init-wizard-tty-gated.md),
  amending [ADR-0004](docs/adr/0004-cli-first-skill-bridge-mcp-deferred.md)/[ADR-0005](docs/adr/0005-cli-contract.md)):
  the wizard runs only when **both stdin and stderr** are real TTYs, `--json` was not requested,
  *and* none of `init`'s own flags was passed; a non-TTY stdin or stderr (CI, pipes, this repo's own
  docker e2e harness, or a caller that redirects only one of the two streams), `--json`, or **any**
  flag forces the fully non-interactive path with no prompt able to block it. Both streams matter
  because every wizard question is written to stderr (cli-contract §4) — gating on stdin alone would
  leave the wizard blocked on a prompt nobody can see behind a redirected stderr (the universal shell
  idiom `cmd >/dev/null 2>&1`, which `lore-setup.sh` itself uses). Every wizard question has a 1:1
  flag equivalent — `--agents` (the bridge), `--scaffold <target>` (repeatable; `mkdocs`/`docusaurus`/
  `obsidian`), `--obsidian` (shorthand for `--scaffold obsidian`), `--check-backlog`/`--no-backlog`
  (force/skip the advisory-only backlog check), and `--yes`/`--non-interactive` (skip the wizard even
  on a TTY, applying bare defaults — this is npm's `-y`, i.e. "skip every prompt," not "answer every
  question with its default": the agent-bridge question defaults to yes, but `--yes` installs
  nothing). EOF (Ctrl-D) mid-wizard is a `usage` error (exit `2`) with a rendered diagnostic, never a
  silent success. **The non-interactive default is completely unchanged**: with no flags and a
  non-TTY stdin (the automatic case for every existing caller), `lore init` does exactly what it
  always did — scaffold `docs/`/`.lore/` and nothing else; `interactive`/`scaffolds` are always
  present in the `--json` envelope (`false`/`[]` on the default path) and `agents`/`backlog` appear
  only when those steps ran — all four purely additive (ADR-0005 §versioning), so this is not a
  contract-breaking change. The agent-bridge and scaffold steps are idempotent because they reuse
  `lore agents`/`lore scaffold`'s own primitives directly — `applyAgentsBridge`
  (`src/commands/agents.ts`) and `applyScaffold` (`src/commands/scaffold.ts`) were extracted out of
  `runAgents`/`runScaffold` (which are now thin arg-parse/emit wrappers over them) specifically so
  `lore init` never prints a second, separate envelope onto the stdout stream its own `--json`
  contract owns. `lore init`'s own renderers reuse `lore agents`' actionable trailer verbatim
  (`renderTrailer`, now exported) for a hand-edited/`protected` bridge file, and paint `protected`
  as a warning rather than the same green as an actual write. The backlog-coupling check
  (`adapter.probe()`) is advisory-only — a missing or non-`--json`-capable `backlog` becomes a
  stderr warning plus `backlog: {capable: false, warning}` on the result, never a failed `init` run.
  The wizard's TTY gate and its prompt I/O are both injectable (`InitOptions.stdinIsTTY`/
  `stderrIsTTY`/`prompter`, resolved once at the `cli.ts` boundary alongside the existing
  `isTTY` handling) rather than read from `process.stdin`/`process.stderr` at the command call site,
  so the wizard is unit-tested with a scripted prompter and never touches a real terminal; `runInit`
  stays a plain (non-`async`) function returning `number | Promise<number>` (mirroring `lore check
  --external`'s existing sync/async split), so the common zero-flag path returns a plain number
  exactly as before this change. The agent bridge is applied before scaffold targets are
  pre-flighted, so a scaffold conflict (or an EOF after the bridge question) can leave the bridge
  already written while the run still exits non-zero — this ordering is unchanged/deliberate;
  idempotency is what makes re-running `lore init` afterward safe (it picks up exactly where the
  interrupted run left off). Documented in the new ADR-0017, [`cli-surface.md`](docs/reference/cli-surface.md)'s
  `init` entry, a new "Bootstrapping a brand-new repo" section in
  [`agent-onboarding.md`](docs/runbooks/agent-onboarding.md), and the README quickstart; discoverable
  via top-level `lore --help` and `lore help init`. Verified against `dev`: `bun test` 2176/0 pass (up
  from the 2136/0 baseline — 55 tests in `test/init.test.ts`, up from 19, plus 4 router-level
  wizard-wiring tests in `test/cli.test.ts`; the stdin/stderr TTY gate, the `--json` veto, the
  flag-bypass check, and the EOF/`close()` handling were each mutation-tested by reverting the fix
  and confirming their dependent tests genuinely fail — one of them (the EOF race) genuinely hangs
  once reverted, itself proof the regression test exercises a real bug — then restored to green),
  `typecheck`/`lint` clean, `lore check` (40 files, 0 errors/warnings), live pty verification of both
  the fixed hang (`lore init --plain >/dev/null 2>&1` under a real pty, previously hung forever, now
  completes in well under a second) and the fixed EOF behavior (Ctrl-D mid-wizard now renders `error:
  stdin closed or the wizard was interrupted before it finished (EOF/Ctrl-D or Ctrl-C)` and exits
  `2`, leaving only the base scaffold on disk), and a full run of the docker e2e harness
  (`docker/e2e/run-e2e.sh`) — 302 passed, 0 failed, unchanged from its existing baseline (no assertion
  needed changing: the harness never exercises `init`'s new flags, and the default path it does
  exercise is byte-for-byte unchanged).
  A follow-up review round found and fixed two blocking defects in the initial cut of this feature
  (the stdin-only TTY gate, and the EOF-hangs-forever wizard promise) plus several accuracy/UX
  corrections: the unknown-option error envelope on `lore init --bogus` normalizes to the same shape
  every other command's unknown-option error already uses (drops the `input.options` field, matches
  the `hint` wording) — a small, deliberate divergence from `dev`'s envelope for this one error; and
  `--plain` now prints a line for an already-up-to-date scaffold step instead of nothing.
- **`.github/workflows/release.yml` gained a real `publish` job — OIDC trusted publishing to npm,
  gated on an explicit dispatch input** (LCLI-255). The workflow stays `workflow_dispatch`-only
  (never push/tag-triggered); the new `publish` job additionally requires
  `if: ${{ inputs.publish == true }}`, with the `publish` boolean input defaulting to `false`, so a
  plain dispatch only builds/packages/dry-run-verifies every platform artifact and the `publish` job
  simply does not run. `id-token: write` is scoped to **only** the `publish` job — workflow-level
  `permissions:` stays `contents: read`, so no other job can mint an OIDC token — and publishing goes
  through npm's own OIDC Trusted Publishing (hence the CLI floor below), with `actions/setup-node`
  supplying the toolchain and the registry URL rather than a stored npm token. Before publishing
  anything, the job installs `npm@^11` and fails closed if the resolved CLI version is below the
  `>= 11.5.1` floor OIDC trusted publishing requires. The five platform packages are published
  **before** the root launcher (`optionalDependencies` on the root pin the platform packages at an
  exact version, and publishing root first would open a window where `npx` with the root name
  resolves a launcher whose platform deps 404); the publish loop is **resumable** — `publish_or_skip`
  checks the registry (`npm view`) before each publish and skips anything already there, so
  re-dispatching after a partial failure (`run:` steps execute under `bash -e`) completes the rest
  instead of 403ing on packages already published. A hard-refusal precondition rejects publishing the
  placeholder version `0.0.0` (checked once against the root tarball's manifest, before any tarball is
  published), closing a real window the First-release checklist's step ordering (Trusted Publisher
  setup before the version bump) would otherwise leave open. New regression tests
  (`test/release-workflow.test.ts`) parse `release.yml` with `js-yaml` (`JSON_SCHEMA`) and assert the
  dispatch gate, the `needs` chain, the scoped `id-token: write`, the publish-order partition, the
  0.0.0 refusal, and a fail-open extraction bug in `publish_or_skip`'s name/version parsing (a
  here-string always supplies `read` a delimiter, so a `tar`/`node` failure previously went unnoticed
  under `bash -e` without `pipefail`) — each mutation-verified to fail without its corresponding fix.
  Also adds `docs/runbooks/release-publishing.md`'s first-release checklist (version bump, the
  `bin.lore` flip, npm Trusted Publisher setup, post-publish smoke install) and a partial-publish
  rollback procedure, plus amendments to
  [ADR-0001](docs/adr/0001-runtime-build-distribution.md) and
  [tech-stack.md](docs/reference/tech-stack.md) correcting their prior "publish-free"/"a deliberate
  follow-up" wording now that the publish job is implemented. Verified against `dev`: `bun test`
  2126/0 pass, `typecheck`/`lint` clean, `actionlint` clean, `lore check` (39 files, 0
  errors/warnings).
- **Daily upstream-release watch for MrLesk/Backlog.md's tagged `--json` release** (LCLI-254). A
  new scheduled workflow (`.github/workflows/upstream-backlog-watch.yml`, daily `cron` plus
  `workflow_dispatch`) runs a new standalone script (`src/scripts/upstream-backlog-watch.ts`) —
  repo-maintenance tooling, not part of the `lore` CLI surface: no `--json` envelope, no
  exit-code contract, not reachable via `lore <command>`. lore's adapter
  (`src/adapters/backlog.ts`) and lore's own first npm release are both blocked on
  MrLesk/Backlog.md tagging a release whose history actually contains commit `22a091b` (PR #790 /
  BACK-545, stable `--json` output on `task list`/`task view`/`search`) — nothing upstream
  notifies lore when that happens, so LCLI-253 (the follow-up adapter migration) could otherwise
  stall indefinitely. The script filters the upstream Releases API to releases published at/after
  the PR's merge date (`candidateReleases`), resolves each candidate tag's commit sha, and
  ancestor-checks it against the target commit via GitHub's compare API
  (`isAncestorCompareStatus`: `status` `identical` or `ahead`) — distinguishing a genuinely
  `--json`-capable tag from one merely numbered newer than the last-known `v1.48.0`. The first
  qualifying release opens a one-time GitHub issue in this repo labeled `upstream-watch` naming
  LCLI-253 as the next step; kept idempotent by checking for an existing labeled issue (open or
  closed) before doing any upstream work, since every later release also contains the target
  commit forever after. Documented in the new
  `docs/runbooks/upstream-backlog-md-json-tag-watch.md` runbook. Included here even though it is
  repo-tooling rather than CLI behavior, matching this file's own existing precedent for logging
  CI/tooling additions (see the "CI (LCLI-8)" / "Dev tooling (LCLI-7)" entries below). Verified
  against `dev`: `bun test` 2110/0 pass (including 13 tests in
  `test/upstream-backlog-watch.test.ts` covering the date-cutoff filter, all four compare
  statuses, and `watchOnce`'s already-surfaced/no-match/opened paths against a stubbed fetcher),
  `typecheck`/`lint` clean, `actionlint` clean, `lore check` (39 files, 0 errors/warnings).
- **`lore scaffold obsidian` — the third consumer-scaffolding target** (LCLI-41). Writes a single
  `docs/.obsidian/app.json` preset (`useMarkdownLinks: true`, `newLinkFormat: "relative"`,
  `alwaysUpdateLinks: true` — consumer-compatibility.md §3.2), plus Files & Links UI guidance
  printed after the file summary (plain and `--json`), since Obsidian only reads `app.json` on
  startup and some builds (mobile in particular) don't honor it at all — the Settings UI is the
  real guarantee. Reuses the same never-silent-clobber/`--force` contract as `mkdocs`/`docusaurus`.
  Fixed a real `.gitignore` gap found while dogfooding against a live vault: the enumerated
  `docs/.obsidian/workspace*.json` / `docs/.obsidian/cache` patterns missed `appearance.json` and
  `core-plugins.json` (both real files a fresh Obsidian vault-open creates); replaced with an
  exclude-all-except pair (`docs/.obsidian/*` + `!docs/.obsidian/app.json`), which no longer
  depends on enumerating every file Obsidian might create. Verified against a real, running
  Obsidian instance (installed with its CLI enabled specifically for this): `docs/index.md`
  resolves 33 real outgoing links and receives backlinks from 12 files when `docs/` is opened as
  the vault, and `app.vault.getConfig(...)` confirmed the live app actually loaded the scaffolded
  settings from disk, not just that the bytes looked right.
- **`lore scaffold docusaurus` — the second consumer-scaffolding target** (LCLI-40). Writes a
  `website/` directory (additive, outside `docs/`, per ADR-0010): `package.json` pinning
  `@docusaurus/core`/`@docusaurus/preset-classic` to the same exact version (Docusaurus packages
  must stay in lockstep) plus `react`/`react-dom`; `docusaurus.config.js` with
  `markdown.format: 'detect'` (the load-bearing flip — without it, raw `<`/`{` in hand-written OKF
  prose and `<!-- lore:tasks:begin -->`-style comments are parsed as MDX/JSX and break the build),
  `onBrokenLinks`/`onBrokenAnchors: 'warn'` (the default `'throw'` would fail on OKF's tolerated
  broken links), `docs.path: '../docs'`, `blog: false`; and a fully-autogenerated `sidebars.js`.
  All three files are emitted as **CommonJS** (`module.exports = {...}`), not the ESM
  `export default` form consumer-compatibility.md previously (incorrectly) documented — verified
  against a real `docusaurus build` that the ESM form crashes the production build
  (`TypeError: require.resolveWeak is not a function`, an ESM/webpack-SSR interaction), while the
  identical settings succeed once CJS; the doc's snippet is corrected alongside this change. Reuses
  the same never-silent-clobber/`--force`/all-or-nothing-rollback contract `lore scaffold mkdocs`
  established, via a small generalization of `ConsumerScaffoldPlan` to carry its own `dirs` (mkdocs
  needed none beyond the always-present `docs/`; docusaurus needs a fresh `website/`). A real
  `docusaurus build` against the scaffolded config and this repo's own bundle — including its raw
  `<`/`{` prose — now runs as its own CI job (`scaffold-docusaurus`), mirroring `scaffold-mkdocs`'s
  separation of a heavyweight external toolchain from `bun test`. Any other target string, or one
  not yet implemented, is a `usage` error (exit `2`).
- **`lore scaffold mkdocs` — the first consumer-scaffolding target** (LCLI-39). Writes a repo-root
  `mkdocs.yml` (Material theme, `navigation.indexes`, `search`/`tags` plugins, `strict: false` with
  `not_found`/`anchors: warn` honoring OKF's broken-link tolerance, `absolute_links: relative_to_docs`)
  plus a `docs/tags.md` tag-index page — both additive and outside `docs/`, so the OKF bundle stays the
  single source of truth (ADR-0010). Unlike `lore init`'s silent-skip-if-present, scaffolding is
  **never-silent-clobber**: if any planned file already exists the whole run refuses (exit `5`, naming
  every collision) and writes nothing, until `--force` is passed. `docs/tags.md` is a normal, appendable
  OKF `Reference` concept once scaffolded (not a reserved stem like `index`/`log`), serialized against
  the structural default profile so a custom profile's required fields can't break the scaffold — the
  same choice `lore init`'s root index makes and for the same reason. A real `mkdocs build` against the
  scaffolded config and this repo's own bundle now runs as its own CI job (`scaffold-mkdocs`), mirroring
  the existing compile-smoke job's separation of a heavyweight external toolchain from `bun test`.
  `docusaurus`/`obsidian` remain documented targets pending their own tasks (LCLI-40/41); any other
  target string, or one not yet implemented, is a `usage` error (exit `2`). Under `--json` it emits
  `kind: scaffold.result` — `{ target, force, files: [{ path, action }] }`. Now advertised in `lore
  help`, the `lore help --json` manifest, and the generated agent bridge.

  A `/code-review max` fold on this entry fixed two SEVERE correctness bugs found post-merge:
  `writeAllOrRollback`'s rollback used to delete a pre-existing file it merely failed to *read*
  (e.g. a permission error) instead of restoring it, risking real data loss on rollback; and a
  freshly-created `docs/` directory was not tracked by the rollback undo stack, leaving a residual
  empty directory behind on a later write failure. Both are fixed and covered by regression tests
  that were confirmed to fail against the pre-fix code. Also closed a TOCTOU gap in the
  never-clobber guarantee (the `!force` write path now routes through the same atomic `wx`-based
  primitive `lore init`/`lore new` use), and promoted the rollback logic from a private
  `scaffold.ts` function into a shared, exported `fswrite.ts` primitive for future scaffolds to
  reuse.
- **Release pipeline mechanics: compiled binaries + dual-artifact npm packaging** (LCLI-9,
  ADR-0001). `bin/lore.cjs` is the published package's future launcher — plain, dependency-free
  Node CommonJS that resolves the current platform's compiled binary via `require.resolve`
  against five `optionalDependencies` (`lore-{darwin,linux}-{arm64,x64}` and
  `lore-win32-x64` under an earlier scope, each npm `os`/`cpu`-gated) and execs it, forwarding argv/stdio/exit code verbatim.
  `package.json`'s `bin.lore` deliberately still points at `src/cli.ts`, not `bin/lore.cjs` —
  flipping it any earlier would break every pre-publish install path (git dependency, `npm`/`bun
  link`), since the platform packages it resolves don't exist until a real publish ships them;
  the flip is the first step of actually cutting a release (see the runbook below). A new
  `.github/workflows/release.yml` (`workflow_dispatch`-only — never fires on a push or tag) first
  asserts all six release `package.json` versions are in lockstep, then cross-compiles all five
  targets from a single runner, executes the native linux-x64 binary, size-checks the rest,
  `npm pack`s all six packages (packing the root with `bin.lore` patched to `bin/lore.cjs` in a
  scratch copy only, so the dry-run proves the launcher exactly as a real release will ship it
  without touching the committed file), and proves the full `npx`/launcher resolution chain
  end-to-end via a real pack+install+run — without ever calling `npm publish`. Verified locally
  end-to-end (compile, pack, install, run, and the missing-platform-package error path); a
  `bun:test` suite exercises the launcher itself under a real `node` subprocess via
  `NODE_PATH`-simulated installs. The workflow file itself awaits its first real GitHub Actions
  run (`workflow_dispatch` requires the file on the default branch to trigger, so this can only
  happen post-merge) — actionlint-clean, but not yet CI-verified; a maintainer should trigger it
  once and confirm green before relying on it for a release. Publishing is a deliberate follow-up
  gated on configuring npm's Trusted Publisher (OIDC) for all six packages — see the new
  [release-publishing runbook](docs/runbooks/release-publishing.md) for the exact steps.

  A third `/code-review high` fold caught two SEVERE correctness bugs plus five more: `bin/lore.cjs`
  was masking every `require.resolve` failure (a permission error, a corrupted install,
  `ERR_PACKAGE_PATH_NOT_EXPORTED`, …) as the generic "unsupported platform" message, hiding real,
  fixable install problems behind a misleading one — only `MODULE_NOT_FOUND` is now treated as
  "not installed," everything else propagates and is reported distinctly; a signal-terminated
  child now forwards the conventional `128 + signal` exit code (e.g. `143` for `SIGTERM`) instead
  of a flat `1`, so a caller inspecting `$?` sees the real signal. `verify-versions` now also
  checks the root `optionalDependencies` pin and `license`/`author`/`repository` metadata across
  all six release packages, not just the bare version number, so a missed bump anywhere in that
  chain fails loud before any compile work instead of surfacing later as "no compiled binary found
  for this platform." The five-platform list is now single-sourced from a new `setup` job instead
  of being hand-typed in three places in `release.yml`. `test/bin-lore.test.ts` switched to
  `beforeEach`/`afterEach` scratch-dir setup (matching the rest of the suite) and gained two new
  tests covering the signal-exit-code and error-masking fixes.

- **`lore orphans` — the bidirectional doc↔task coupling report** (LCLI-32). Surfaces two kinds of
  gap in one pass: **orphan tasks** (a Backlog task no concept lists in its `tasks:` frontmatter and
  that carries no `doc:<conceptId>` back-reference label — work documented nowhere) and **dangling
  links** (a concept `tasks:` id the current-branch Backlog snapshot no longer knows — a doc pointing
  at a deleted/renamed task). It reads Backlog **once** (`task list --json`, all statuses) and derives
  both directions by set arithmetic against the loaded graph — no per-task probing. `--tasks-only` /
  `--docs-only` narrow the report to one side. Under `--json` it emits `kind: orphans.report` —
  `{ orphanTasks[], danglingLinks[] }` (object-wrapped for additive growth; the section a flag excludes
  is omitted, never emitted as an empty array, so `--docs-only --json` can't be misread as "no orphan
  tasks"). Backlog capability is probed up front (a missing binary exits `3`, a non-`--json` binary
  exits `6`); it is a **report, not a gate** — always exit `0` on success, even when the report is
  non-empty. Now advertised in `lore help`, the `lore help --json` manifest, and the generated agent
  bridge.
- **`lore tasks <id>` — a concept's live Backlog task rollup** (LCLI-25). Loads the `docs/` bundle,
  resolves the concept, and prints each `tasks:`-linked task's **current** status pulled fresh from the
  Backlog JSON adapter — the read-only view of what `lore sync` materializes into the managed block,
  written nowhere. `--status <S>` filters to one Backlog status (case-insensitive). Under `--json` it
  emits `kind: tasks.rollup` — `{ concept, status?, tasks: [{ id, title, status }] }` (object-wrapped,
  like every list command, so the contract can grow additively). Backlog capability is probed up front
  (a missing binary exits `3`, a non-`--json` binary exits `6`), which lets a `tasks:` id Backlog no
  longer knows be dropped from the rollup with a stderr advisory (exit `0`) rather than mistaken for an
  outage; an `<id>` absent from the bundle exits `3`. Now advertised in `lore help`, the `lore help
  --json` manifest, and the generated agent bridge.
- **`lore help` — human help plus a machine-readable capability manifest** (LCLI-38). `lore help`
  prints the command catalog and `lore help <command>` prints one command's detail (args, flags,
  output `kind`, exit codes, examples); an unknown command exits `3`. Under `--json` it emits
  `kind: help.manifest` — a curated manifest of every **shipped** command (name, summary, args,
  flags, `--json` availability, `kind`, exit codes, examples) plus the global flags and the exit-code
  taxonomy, so an agent learns the whole CLI surface in one read. `lore help <command> --json` returns
  the same manifest shape scoped to that one command. The manifest is now the **single source** for
  help text: the hand-kept `USAGE` literal is gone and `lore --help` renders from it too, so the two
  are byte-identical. Flags/kinds/exit codes are transcribed from live command source (not the design
  docs), and the exit-code taxonomy is built from `errors.ts` so it cannot drift; a bidirectional
  lockstep test pins the manifest's command set to the real router (every advertised command
  dispatches, and every dispatch case is advertised).
- **`lore agents` — generate/refresh the Claude Code agent bridge** (LCLI-36, ADR-0004). Writes a
  generated `.claude/skills/lore/SKILL.md` (a small, grounded teacher that names the command surface,
  the `--json`/exit-code contract, and points at `lore instructions` as the source of truth) and a
  tiny marker-delimited `CLAUDE.md` nudge (`<!-- lore:agents:begin/end -->`) that points at the skill.
  Idempotent: regenerating with no change is byte-identical. The nudge is a **managed block** upserted
  via a new generic `upsertManagedBlock` engine (the insert-or-update sibling of the `lore:tasks`
  regenerator), so it never clobbers surrounding prose or an unrelated block (e.g. Backlog.md's).
  SKILL.md is a whole lore-owned file: the default run leaves a differing (hand-edited) one untouched
  and reports it, while `--force` overwrites it. `--check` reports drift without writing — a CI gate
  that exits `6` (`drift`) when the bridge is stale, `0` when current. Output is `kind: agents.result`.
  Generated content is grounded in live source, never a runbook (it names only real commands — no
  `lore tasks`), guarded by a lockstep test that runs each advertised command through the real router.
- **`lore link` / `lore unlink` — wire a concept's `tasks:` frontmatter to Backlog task ids**
  (LCLI-24, ADR-0009 §1–§2). `link` adds task ids to the concept's `tasks:` list and records the
  back-reference on each task: a queryable `doc:<conceptId>` label plus the concept's repo-relative
  path via `--doc` (display-only). `unlink` removes both sides. Every task id is validated to exist
  before `link` writes anything (fail loud, no partial edit); `unlink` tolerates a task id already
  deleted from Backlog — the doc-side reference is still cleaned up, the back-reference edit is
  simply skipped. Because `--doc` is a SET/REPLACE flag (backlog-cli-contract §2.4), both commands
  read the task's current `documentation` array first and write back the full desired array, so
  linking/unlinking never clobbers an unrelated doc reference on a multiply-referenced task; when
  removal would leave the array empty, `--doc` is omitted entirely (Backlog cannot clear it via an
  empty value) — the cosmetic drift ADR-0009 already documents as an accepted tradeoff. `--no-back-ref`
  skips the Backlog-side edit on either command. Every task's back-reference edit is independent and
  freshly re-read right before writing; a single Backlog subprocess failure is reported on that
  task's row (`backRef: "failed"`) rather than aborting the rest, and the command exits `6` (`drift`)
  when any edit failed — edits run one at a time within an invocation (ADR-0012 §5: no concurrent
  mutating Backlog commands). Neither command will target a reserved hub stem (`index`/`log`), or a
  concept whose id collides case-insensitively with another concept's — Backlog's own label store
  de-dups case-insensitively, so two such concepts could not have independently addressable `doc:`
  back-references. `lore rename` now also moves every linked task's `doc:<conceptId>` label and
  `--doc` path to the renamed concept's new id/path (the file move commits first; the back-ref move
  is best-effort per task, `drift`/exit `6` on a partial failure, and never attempted for an
  unlinked concept or under `--dry-run`) — closing the gap where a rename would otherwise silently
  orphan a task's back-reference. For a concept relocated **outside** `lore rename` (`git mv`, an
  IDE refactor), `lore unlink <id> <taskId…> --allow-missing` tolerates `<id>` not resolving to a
  live concept and cleans up just the stale Backlog-side `doc:` label/`--doc` entry (there is no
  concept file to touch `tasks:` on) — the case-collision guard still protects a *live* concept
  whose id collides with `<id>`. Now consumed by `lore sync` (LCLI-26); `lore check`'s read-only
  drift gate over the same data is LCLI-27's job.
- **`core/reconcile.ts` — roll a Story/Spec's linked task statuses up into one derived `status`**
  (LCLI-23). The pure engine behind the `status:` half of `lore sync`/`lore check` (ADR-0009 §3):
  `reconcileStatus(taskStatuses, statusFlow, overrides?)` classifies each linked task by its
  position in the project's **config-driven** ordered status flow — never hardcoded to the three
  Backlog defaults — and rolls up by elimination: every task terminal → `done`; any task in a
  non-first, non-terminal state → `in-progress`; otherwise → `todo`. A doc with no linked tasks
  returns `null` so its authored `status` is left untouched (a narrative-only doc is never forced
  into a workflow state). Fails loud (exit 6) on a task status absent from the flow (and with no
  override) or a degenerate (empty/duplicate) flow — lore reports a status it cannot classify rather
  than guessing. **`overrides` (LCLI-26)** — sourced from `.lore/config.toml`'s `[reconcile.overrides]`
  — lets a status map straight to a rollup value, bypassing flow position entirely; validated against
  the three rollup values here (`config.ts` deliberately defers that check to this module). Reading
  `backlog/config.yml`'s `statuses:` and resolving each linked task's live status are command-layer
  concerns; wired into `lore sync` (LCLI-26).
- **`core/managed-block.ts` — regenerate the `<!-- lore:tasks -->` region from live Backlog data**
  (LCLI-22). The pure engine behind `lore sync` (writes) and `lore check` (diffs) rewrites a Story's
  managed task table from the JSON the LCLI-21 adapter's `viewTask` returns. Markers are located
  **structurally** — the document is parsed with `mdast-util-from-markdown` and only a top-level
  `html` comment node is a candidate, so a sentinel inside a code fence or blockquote is never
  mistaken for a boundary — then the table is built as a **frozen-format string** and **spliced over
  the byte range between the markers**, copying frontmatter, editor modeline, and prose verbatim.
  This supersedes ADR-0008's `remark-stringify` step: lore ships no markdown serializer, so it
  follows the settled parse-to-locate + string-splice pattern of `rewrite.ts`/`indexes.ts` (ADR-0008
  amended). Regenerating an unchanged block is **byte-identical** (a fixpoint — a no-op `lore sync`
  touches zero bytes and the drift gate stays exact), and each row link comes from the task's
  `filePathRelative` (portable, cross-subtree, `%20`-encoded), never reconstructed from the
  upper-cased display id; a linked task with no on-disk file yet is tolerated (its id renders as
  plain text, never a broken link or an error). Malformed markers (missing/duplicated/crossed) fail
  loud (exit 6). Wired into `lore sync` (LCLI-26); `lore check` (LCLI-27) still diffs read-only.
- **`lore sync [paths…] [--dry-run] [--no-index]` — the write counterpart to `lore check`**
  (LCLI-26, ADR-0009, ADR-0012, ADR-0013). For every concept whose `tasks:` links Backlog tasks:
  resolves each linked task's live status (`viewTask`, every id validated to exist **before** any
  write — a missing id fails loud, `not_found`/exit 3, no partial state), recomputes `status` via
  `reconcile.ts` (honoring `[reconcile.overrides]`) and rewrites it when changed, and regenerates the
  `<!-- lore:tasks -->` managed block (`managed-block.ts`) from the same data. Unless `--no-index`,
  also regenerates every bundle `index.md` (`indexes.ts`) and the git-history-derived `log.md`
  (`log.ts`, via a new real `git log`-shelling adapter, `adapters/git.ts`) pinned to the current
  `HEAD` sha (a repo with no commits yet gets an empty log, not an error). Every write is a byte-diff
  against current disk content first, so a fully clean tree is a true no-op (AC#1) — verified end to
  end against a real git repository, not just fakes. `--dry-run` computes and reports the same diff
  but writes nothing (`docs/` or `backlog/`); `[paths…]` scopes which concepts get
  reconciled/managed-block-regenerated (index/log stay whole-bundle, being inherently global). Each
  changed file is written **atomically** (`fswrite.ts`'s new `writeFileAtomic`: temp file + rename) —
  `sync` is the one command that can write many files in one invocation, so a crash mid-run must
  never leave any single file truncated. **`src/state.ts` (new)** — the `.lore/`-and-git-ownership
  module the design spec calls for (§2.4): a fourth injectable seam (`GitSpawn`, mirroring
  `BacklogSpawn`) backing `commitBacklogIfDirty`, which detects whatever is currently uncommitted
  under `backlog/` (from an earlier `link`/`unlink`/`rename`, or a human's direct `backlog task
  edit`) and commits exactly those paths in one `lore`-authored commit — satisfying ADR-0012's "lore
  is the sole committer of `backlog/`" (AC#2) by vacuuming up drift regardless of source, rather than
  requiring every Backlog-writing command to commit its own touch (tracked as a follow-up,
  retrofitting `link`/`unlink`/`rename` to commit immediately per the design's own sequence flow).
  Skipped entirely under `--dry-run`. Also new: `adapters/backlog.ts`'s `readStatusFlow` reads the
  project's ordered status flow directly from `backlog/config.yml`'s `statuses:` (defaulting to the
  three Backlog defaults when absent), rather than shelling a further Backlog subcommand.
- **`lore check` — status reconciliation + managed-block drift, the last two ADR-0007 passes**
  (LCLI-27). `check` now reuses the exact pure engines `lore sync` writes with
  (`reconcile.ts`'s `reconcileStatus`, `managed-block.ts`'s `regenerateTaskBlock`) but only diffs
  against disk — this command never writes. A `Story`/`Spec` whose persisted `status` no longer
  matches its live Backlog rollup is a `status-drift` finding; a `<!-- lore:tasks -->` region that
  no longer matches what `sync` would render is a `managed-block-drift` finding — both are **errors**
  that always gate exit `6`, unlike the warn-only portability lint. **`commands/reconcile-shared.ts`
  (new)** extracts the task-resolution + reconcile-compute gather previously inline in `sync.ts` so
  both commands share one implementation rather than drifting apart; `sync.ts` was refactored onto
  it with no behavior change. Reconciliation runs per discovered bundle root (mirroring the existing
  multi-root link/anchor pass) but shares a single `BacklogAdapter` instance across roots, so its
  capability probe still runs at most once. A bundle with no `tasks:`-linked concept at all never
  constructs an adapter (mirrors `rename.ts`'s precedent) and `check` stays fully synchronous, the
  existing contract every caller relies on; otherwise `check` now returns a `Promise<number>`. A
  linked task id that no longer exists still fails loud (`not_found`, exit `3`); a concept with
  `tasks:` but malformed/missing managed-block markers still fails loud (`validation`, exit `6`) —
  both reuse `sync`'s own contracts unchanged. `check`'s file-discovery walk silently treats a
  malformed concept as reconciliation-ineligible **only when it carries no `tasks:` link** — that
  document's well-formedness is `lore validate`'s Tier-2 finding to report (ADR-0007's own
  validate/check split), not a second thing `check` re-derives. A malformed concept that DOES declare
  `tasks:` (or whose frontmatter YAML is itself unparseable, so its `tasks:` status can't be ruled
  out) still fails loud instead — `lore sync` would refuse to touch that exact file too, so silently
  treating it as un-linked would be the one case where `check` really would disagree with `sync`.
  **Behavior change:** discovery advisories (a skipped symlink, an unreadable sub-directory) now
  flush to stderr *before* the `check.report` is emitted to stdout, on every invocation — the reverse
  of `check`'s pre-LCLI-27 order, deliberately: advisories are now known and flushed in full before
  any reconciliation step that could throw, so a later failure can never silently drop them (mirrors
  `sync`'s own long-standing order). A script that merges stdout+stderr and assumes report-then-
  advisories should re-check that assumption.
- **`adapters/backlog.ts` — the typed JSON-only Backlog.md read/write surface** (LCLI-21). The
  capability probe (LCLI-4) now backs a full typed adapter over the same injectable `BacklogSpawn`
  seam — the sole place a `backlog` subprocess is spawned and the sole place the `--json` schema is
  parsed. Reads (`listTasks`, `viewTask`, `searchTasks`, `searchByLabel`) `JSON.parse` the
  `{schemaVersion, kind, data}` envelope, assert `schemaVersion`/`kind`, Zod-validate `data` against
  the promoted contract mirror (moved out of the test support module into `src/`, so runtime and the
  golden fixtures lock to one schema), and map into lore's internal `BacklogTask`/`BacklogTaskDetail`
  types — surfacing only the portable `filePathRelative`, dropping the non-durable AC/DoD/comment
  `index`, and keeping `id` as identity. There is **no `--plain` text fallback** (ADR-0002): a bad
  envelope fails loud (exit 6). Writes go through `createTask` (id captured from the `Created task
  <ID>` stdout line, never JSON) and `editTask` (incremental `--add-label`/`--remove-label`);
  `viewTask` returns `null` on a missing id via empty stdout, never trusting `task view`'s exit code.
  The probe is memoized into every path, so a non-`--json`-capable Backlog is refused before any
  output is trusted. **Not yet wired into the CLI** — the coupling commands (`link`/`sync`/…) are
  LCLI-22+; this is the adapter layer only.
- **`lore check --external` — opt-in external-URL liveness** (LCLI-48). With `--external`, `lore
  check` probes every `http(s)` link in the bundle with Bun `fetch` (no Rust/lychee runtime
  dependency) and reports dead, unreachable, or timed-out URLs as advisory `external-link`
  findings. Because liveness is **non-deterministic**, these findings are kept entirely out of the
  deterministic gate (ADR-0007): they **never change the exit code — not even under `--strict`** —
  and the network IO lives in the command layer, never in pure `core/` (ADR-0014). Each distinct
  URL is fetched once (bounded concurrency, per-request timeout) and reported per referencing file;
  the `--json` envelope carries them in a separate `externalFindings` array, leaving the gate
  `errorCount`/`warningCount` untouched.
- **`lore check` portability lint additions** (LCLI-48, warn-only): **MDX hazards** (un-escaped raw
  `<`/`{` in prose and raw HTML tags, which break Docusaurus's MDX build), **filename rules**
  (leading-underscore files/folders Docusaurus ignores as partials, and `.mdx` files), a precise
  **Obsidian block-reference** (`^id`) detector (sparing `x^2`, footnotes, and mid-prose carets
  while catching digit-leading auto ids), **accidental-colon filenames** (`notes:2026.md`, read as
  a `scheme:` URL), and **trailing-slash directory links** (`../reference/`).

- **`lore query` — full-text search the bundle with frontmatter filters** (LCLI-33). `lore query
  ["<text>"] [--type <T>] [--tag <t>]… [--status <S>] [--field k=v]… [--limit <n>]` ranks concepts by
  **BM25-style** in-memory relevance to the search text and filters them by frontmatter — `--type`,
  `--tag` (repeatable, AND), `--status`, and an arbitrary `--field key=value` (repeatable, AND), all
  matched **case-insensitively** (AC#1). The lexical index is built fresh from the loaded graph over
  each concept's id, `title`, `summary`, `description`, `tags`, and body; a text query also acts as a
  relevance filter (a concept with none of its terms is dropped), and ties — and a **filters-only**
  query, where every score is `0` — break by ascending id, so the order is fully deterministic. Each
  hit carries a `summary`-derived one-line snippet (falling back to `title`, else omitted — the same
  compaction `lore context` applies). Output is **bounded** by `--limit` (default 20) with the standard
  `total`/`shown`/`truncated` signal and a *narrow-it* hint (AC#2). **No vectors, RAG, or chunking**
  (ADR-0015) — a deterministic lexical index, not a semantic one. Output follows the uniform CLI modes:
  a ranked text listing (pretty/plain) or the `kind: query.results` envelope under the global `--json`.
  Exit `0` ok (zero hits is still `0`) · `2` bad usage (unknown/repeated/value-less flag, non-integer/
  too-large/non-positive `--limit`, malformed `--field`, or a second positional). The BM25 search lands
  in the shared `core/query.ts` beside the `subgraph` traversal — the two halves of "navigate the
  bundle" (lexical relevance and structural reach) over one `BundleGraph`.
- **`lore context` — assemble a token-budgeted context pack for a concept** (LCLI-34). `lore context
  <id> [--max-tokens <n>] [--depth <n>]` emits the target concept's **full body** plus a **one-line
  `summary` compaction** of its neighbors out to `--depth` hops (default 1), so an agent can be handed
  a concept *and* enough of what surrounds it within a budget. It is deliberately **structural, not
  ranked** (no relevance heuristics — that is `lore query`'s job): the neighborhood comes from the same
  shared, undirected, cycle-tolerant `core/query.ts` `subgraph` traversal `lore graph` uses, and
  neighbors are taken **nearest-first** (depth-1 before depth-2). Each token figure is the chars/4
  heuristic: the target is charged the whole-concept estimate (the same `~tokens` `lore graph` reports),
  and each neighbor is charged its emitted entry — `id` + `type` + `summary` (`summary` falls back to
  `title`, else nothing) — so a wide neighborhood of short summaries can't silently overrun the budget.
  `--max-tokens` trims neighbors greedily, **stopping at the first that would exceed the budget** (a
  predictable nearest-first prefix), reporting dropped neighbors via the standard `total`/`shown`/
  `truncated` signal with a *raise `--max-tokens`* hint. The **target is always included** even when it
  alone exceeds the budget — and that pack is honestly flagged `truncated` (with an `over budget` line),
  so a `truncated: false` always means "everything fit", never a silent overrun. With no `--max-tokens`
  the pack is bounded only by `--depth`. The `<id>` is normalized like `lore graph`/`rename`, and output
  follows the uniform CLI modes: a pasteable text pack (pretty/plain) or the `kind: context.export`
  envelope under the global `--json`. Exit `0` ok · `2` bad usage (missing or duplicate `<id>`,
  unknown/repeated/value-less flag, non-integer/too-large/out-of-range `--max-tokens` or `--depth`) ·
  `3` `<id>` not in the bundle. The `title` a concept reports is now byte-identical across `lore graph`
  and `lore context` (one shared `core/bundle.ts` `frontmatterScalar` coercion).
- **`lore graph` — emit the bundle's cross-link graph** (LCLI-31). `lore graph [<id>] [--dot] [--depth
  <n>]` surfaces the graph `loadBundle` already builds — concepts as nodes (each with its `type`,
  optional `title`, and a chars/4 token estimate), OKF body cross-links and the
  `specs`/`supersedes`/`superseded_by` frontmatter refs as edges (a broken reference is a visible
  `dangling` edge, never an error). With **no `<id>`** it exports the whole bundle; with an `<id>` it
  exports the **subgraph** rooted there, bounded to `--depth` hops (unbounded when `--depth` is
  omitted), narrowed by a new shared, undirected, cycle-tolerant neighborhood traversal
  (`core/query.ts` `subgraph`) that `lore context`/`orphans` will reuse. The `<id>` is normalized like
  `lore rename`'s, so a path/`.md`/`./` form resolves to the same concept. Output follows the uniform
  CLI modes: a human node/edge listing (pretty/plain) or the `kind: graph.export` envelope under the
  global `--json` (nodes, edges, summed token estimate). `--dot` instead emits Graphviz DOT, so `lore
  graph --dot | dot -Tpng` works (a piped stdout auto-selects plain); `--dot` and `--json` are
  mutually exclusive. Exit `0` ok · `2` bad usage (`--dot` with `--json`, unknown/repeated/value-less
  flag, non-integer or too-large `--depth`, `--depth` without a root) · `3` root `<id>` not in the
  bundle.
- **`lore schema export` — materialize the profile's editor JSON Schemas** (LCLI-20). `lore schema
  export [--out <dir>] [--type <T>]` writes one Draft-7 JSON Schema per active-profile type to
  `.lore/schemas/` (default), so the `# yaml-language-server: $schema=…` modeline `lore new`/`lore
  init` stamp resolves and drives YAML autocomplete/validation in VS Code and Obsidian (AC#1). The
  profile is loaded from the project's `.lore/profile.toml`, so a project's **custom** types export
  too (AC#2); with no profile present it is the built-in story-convention profile (zero-config). The
  per-type bytes come from the **shared** `core/schema.ts` `emitSchemaFiles` emitter that backs `lore
  init`, so an exported schema is byte-identical to a scaffolded one (two-space pretty JSON, one
  trailing newline). `--type <T>` exports a single type (resolved case-insensitively); `--out <dir>`
  redirects output and is **confined to the repo** (a `..`-escaping or absolute path is a usage error,
  so an overwrite can never clobber files outside the bundle). A **full** export (no `--type`) also
  **prunes** orphaned `<slug>.schema.json` files left by a type the profile no longer declares, so
  `.lore/schemas/` mirrors the active profile instead of drifting; a single-`--type` export prunes
  nothing. Two type names that reduce to the same lower-kebab slug — which would collide on one schema
  (and template) file — are now rejected at profile load (`core/profile.ts`) rather than silently
  overwriting each other. Output `kind: schema.result`; exit `0` ok · `2` bad usage / unknown or
  repeated flag / unknown `--type` / repo-escaping `--out` · `4` output directory not writable.
- **`lore supersede` — record a supersession both ways** (LCLI-35.3, the last of LCLI-35's three
  refactoring commands; delivers the supersede half of LCLI-35). `lore supersede <oldId> <newId>
  [--rewrite-links] [--dry-run]` marks one concept superseded by another and wires the relationship in
  both directions: on the **old** concept it sets `status: superseded` and `superseded_by: <newId>`;
  on the **new** concept it **appends** `<oldId>` to `supersedes` (normalizing a scalar to a list and
  never clobbering or duplicating an existing entry — a concept may supersede several). Both edits go
  through the byte-stable `serializeConcept` under the **active profile** (so the written `status` is
  validated against the project's own profile — a custom `status` enum that forbids `superseded` fails
  fast here rather than slipping through to break the next `lore validate`), in canonical key order,
  so the wiring is the only diff and the whole body round-trips verbatim (ADR-0011). Unlike `lore
  rename`, the old file is **preserved as history** — nothing moves, nothing is deleted, and no
  `index.md` is regenerated (listings are unchanged). With `--rewrite-links` it repoints inbound
  **body links** to the successor by reusing the same pure `core/rewrite.ts` `rewriteInbound` engine
  `lore rename` ships, in place-only (`move:false`) mode, with two supersede-specific restrictions:
  (a) `specs`/`supersedes`/`superseded_by` **frontmatter** refs are left intact — because the old file
  is preserved, a third party's ref to it is a valid historical record, not a dead pointer, so
  repointing it would fabricate a relationship that never happened; and (b) the two **principals** and
  the machine-owned `index.md`/`log.md` hubs are **excluded** — the old doc's own (historical) body
  links and the new doc's legitimate links *to* its predecessor stay intact (so the successor is never
  made to link to itself), and a generated hub is never hand-rewritten. All validation lives in the
  thin `commands/supersede.ts` (the engine's `move:false` path checks only that `oldId` exists): both
  ids must name concepts and neither may be a reserved hub name; the old concept must not already be
  superseded — `status: superseded` (matched case-insensitively) **or** an already-recorded
  `superseded_by` (which would otherwise be silently overwritten, losing the recorded successor).
  Exit `0` ok · `2` bad usage / self-supersede / reserved id · `3` either id not found · `5` old id
  already superseded. The `rewriteInbound` engine gained two reusable options for this —
  `rewriteFrontmatterRefs` (default `true`, preserving `lore rename`'s behavior) and an `exclude` id
  set — and `core/bundle.ts` now exports a shared `conceptNotInBundle` `not_found` factory so the
  command layer and the engine surface identical wording.
- **`lore rename` — graph-aware concept rename** (LCLI-35.2, the second of LCLI-35's three refactoring
  commands; delivers LCLI-35 AC#2). `lore rename <oldId> <newId> [--dry-run]` moves a concept to a new
  id/path and repoints **every** inbound reference to it — body cross-links (including used
  reference-style definitions, with any `#fragment`/`?query` preserved) and `specs`/`supersedes`/
  `superseded_by` frontmatter refs (rewritten to the canonical bare-id form) — then recomputes the
  moved file's **own** outbound links against its new directory (a sibling becomes a `../` link, a
  self-link retargets, and even a dangling link is corrected by pure path arithmetic), and regenerates
  the affected `index.md` listing hubs against the post-rename graph. The new pure `core/rewrite.ts`
  engine (`rewriteInbound`, 100% func) computes the rewrite plan from the bundle graph and edits link
  destinations by a **surgical mdast-position string splice** — never parse→stringify — so authored
  prose outside a changed destination is byte-for-byte unchanged (AC#3) and no markdown serializer is
  pulled in (ADR-0001/ADR-0008 §7). Because a parsed `node.url` is not byte-equal to its source
  (angle-bracket `<…>` wrapper stripped, `\(`→`(` unescaped, `"title"` dropped), the destination's
  exact byte range is located structurally inside each link node rather than by text search.
  Resolution mirrors the bundle graph's own rules (case-sensitive, leading-slash absorbed), so it
  rewrites exactly the edges the graph counts; only **concept** files are rewritten (a link from a
  non-concept file is left for `lore check`). The thin `commands/rename.ts` owns IO: it loads the
  bundle, relocates the renamed file atomically (`fswrite.moveFile` renames the inode), skips an
  unrelated already-canonical hub (no churn), and emits a `rename.result` report. Exit `0` ok · `2`
  bad usage / same id / reserved target name · `3` old id not found · `5` new id already exists.
  Hardened after a `/code-review max` pass that found 15 correctness defects, all folded — a cluster
  of them silent **data loss**: a case-only rename (`Foo`→`foo`) on a case-insensitive filesystem no
  longer deletes the just-written file (the file is **renamed**, not write-new-then-delete-old); a
  `newId` that collides with an existing file is rejected even when it differs only in **case** or is
  a **non-concept** `.md` (the conflict guard now checks the filesystem, not just the graph); renaming
  onto a reserved `index`/`log` name is refused; renaming into a **not-yet-existing directory** now
  creates it (`mkdir -p`) instead of failing ENOENT; and emptying a directory of its last concept now
  **clears that directory's stale `index.md` listing** instead of leaving a dead link in a managed
  block. The rewrite engine was tightened too: the moved file's own path-form **frontmatter** refs to
  *other* concepts and its **orphan** reference definitions are now recomputed for the new location
  (previously asymmetric with body links); a `#fragment`/`?query` is preserved from the **source**
  bytes (not the decoded `node.url`), keeping AC#3 byte-fidelity; and the engine now **reuses**
  `bundle.ts`'s `resolveRef`/`internalTarget`/`resolvePath`/`REF_FIELDS` (exported) instead of
  re-implementing them, so its trimming and classification can no longer drift from how the graph
  counts edges. (Full cross-file transactional rollback on a mid-commit IO failure remains a shared
  concern with `lore replace`, deferred.)
- **`lore replace` — managed-region-safe find-and-replace** (LCLI-35.1, the first of LCLI-35's three
  refactoring commands). Literal or regex (`--regex`, with `$1`/`$&` substitution) find-and-replace
  across one doc or the whole `docs/` bundle (`--in <glob>`, repeatable), with `--dry-run` to preview.
  Its inviolable rule is AC#1: a lore-**managed region is never touched**. The pure `replaceInText`
  engine (`core/replace.ts`) partitions each file at its managed-region boundaries and rewrites only
  the author-owned gaps, stitching every managed region back byte-for-byte and counting matches
  outside those regions only — so a refactor can never corrupt or churn machine-owned content that
  `lore sync` regenerates. Managed regions come from a small extensible marker registry
  (`MANAGED_MARKERS`); today the only kind is the `<!-- lore:index:begin/end -->` listing block
  (markers imported from `core/indexes.ts` for one source of truth), with `<!-- lore:tasks -->` a
  one-entry addition once LCLI-22 lands. The thin `commands/replace.ts` owns discovery/IO: `.md`-only
  targeting (a glob match on `mkdocs.yml` or other config is left alone), `Bun.Glob` scoping confined
  to the repo, overwrite writes via a new `fswrite.writeFileOverwriting`, and a `replace.result`
  report (per-file counts + run totals). Exit `0` ok · `2` invalid regex / bad usage. Delivered as
  pure core (100% line/func) + tests.
  Hardened after a `/code-review max` pass that found 11 correctness defects, all folded: the engine now
  runs **one pass over the whole document** (so regex anchors/`\b`/lookaround bind to the real document,
  not to the gaps around a managed block) and skips any match overlapping a managed region, with explicit
  `$1`/`$&`/`` $` ``/`$'`/`$<name>` expansion verified byte-for-byte against `String.prototype.replace`;
  an empty-**matching** pattern (`x*`, `a?`, `\b`, `^`, …) is rejected up front, not just the literal
  empty find; managed-region bounds are now located by the **shared** `indexes.locateManagedBlock`
  (first-begin → last-end) so `replace` protects exactly the span `lore sync`/`check` regenerate
  (including the prose between two blocks); discovery **skips symlinks** (a write can't escape the repo),
  **de-duplicates by canonical realpath** (one physical file rewritten once, never double-applied),
  resolves **absolute `--in` globs** correctly, and **excludes the generated `log.md`**; the pattern is
  validated **once up front** so a bad pattern fails even with zero matched files; all reads + replaces
  complete **before any write** (a read error or bad pattern aborts atomically, leaving the bundle
  untouched); a **no-op** replacement (`find === replace`) changes and reports nothing; and
  `writeFileOverwriting` maps `EISDIR` to a `conflict` (exit 5). The shared file-read/identity helpers
  were extracted to `commands/discover.ts` (`readSource`/`canonicalIdentity`/`toRepoRelative`/
  `withinRepo`), de-duplicating the copies in `check`/`validate`. (The shared flag-tokenizer cleanup
  across the four command parsers is deferred.)
- **`lore check` — internal link/anchor validation + portability lint** (LCLI-30). A new read-only
  coherence gate built on the pure `checkBundle(files)` engine (`core/check.ts`): a whole-bundle pass
  that (1) resolves every internal relative `.md` cross-link against the **full bundle file set**
  — concepts *and* the frontmatter-free `index.md`/`log.md` hubs, so a generated hub link to a
  non-concept sub-index resolves rather than falsely reporting broken (the LCLI-29 link-gate
  follow-up) — reporting a missing target as a `broken-link` **error**; (2) validates every
  `#fragment` against the target file's GitHub-style heading slugs (deduped `-1`/`-2`), reporting
  anchor rot as a `broken-anchor` **error** (AC#1), including same-file anchors; and (3) lints
  portability — non-portable link *form* via the shared `validateLink` classifier plus an
  mdast-text-node scan for wikilinks, embeds, callouts, highlights, `%%`-comments, and block refs
  — as **warnings** that never fail the gate on their own (AC#2). Built on the existing
  `mdast-util-from-markdown` + `walkMdast` machinery (no `remark-validate-links` / `unified`
  dependency, keeping zero-config `bunx`); the thin `commands/check.ts` owns discovery/IO/exit and
  exits `6` on any broken link/anchor (or any warning under `--strict`), `0` otherwise. `--external`
  (external-URL liveness) is **accepted but deferred** — a stable surface with no non-deterministic
  networking in the gate. Scope (LCLI-30): the two deterministic, dependency-free passes; the
  status-reconciliation and managed-block-drift passes (which need the Backlog JSON adapter +
  `lore sync`, LCLI-26) are wired in later. Delivered as pure core + tests (`core/check.ts` 100%
  line/func).
  Hardened after a `/code-review max` pass: the GitHub slugger now runs the full github-slugger
  collision loop (so `Release`/`Release 1`/`Release` yield `release`/`release-1`/`release-2`, not a
  false broken `#release-2`); each root passed to `lore check` is now an **independent bundle with
  its own id namespace** (two roots sharing a relative path like `index.md` no longer drop or shadow
  one another); a `/`-absolute link resolves against the bundle root (not the linking dir); the
  callout detector is anchored to the start of a blockquote line (a literal `[!important]` mid-prose
  no longer false-warns under `--strict`); the bundle-escape test no longer mis-skips a file literally
  named `..x.md`; each file body is parsed by mdast **once** and shared across the heading/link/
  portability passes; and `bodyText` reuses the canonical `normalizeInput` + gray-matter boundary
  (with `nodeText` hoisted to `bundle.ts` so anchor slugging and section matching can't drift). The
  noisy block-reference detector and accidental-colon-filename detection are deferred to LCLI-48.
- **`validateLink` `unencoded` lint aligned with the writer's alphabet** (LCLI-30, from the same
  review). A path segment is now canonical iff it is only RFC-3986 unreserved characters and valid
  `%`-escapes — so a raw `! ' *` (which `encodePathSegment` percent-encodes) is flagged, keeping the
  linter and writer in agreement, while an over-encoded `%41` or lowercase `%c3` still passes.
- **`validateLink` classifier hardening** (LCLI-30, folded from PR #19's `/code-review max`). Fixed
  the per-link portability classifier now that `lore check` is its first caller: a **wrong-case**
  `.md` (`orders.MD`) is flagged (404s on a case-sensitive host) while **dotfiles** (`.gitignore`),
  **directory links** (`../reference/`), and other **asset** extensions are correctly left alone; the
  extension is judged on the **decoded** path so the linter and the bundle resolver agree;
  destination-breaking characters in a `#fragment`/`?query` are now scanned (not just the path); a
  **valid-but-non-canonical** encoding (`a%41b.md`, lowercase `%c3`) is accepted instead of mislabeled
  `unencoded`; an interior `//` is reported; and a **malformed** `%`-escape gets its own message. A
  shared `pathPart()` (`stripQuery ∘ stripFragment`) replaces the three duplicated call sites and is
  reused by `bundle.ts`.
- **Graph-derived `index.md` generation — `core/indexes.ts`** (LCLI-29). A pure
  `generateIndexes(g, { existing })` that regenerates every bundle `index.md` as a deterministic,
  byte-stable **navigable hub**: the reserved root entry point plus one local hub per
  concept-bearing directory (and its ancestors, so the tree links from the root down), each listing
  its immediate child concepts and child-directory indexes as portable, percent-encoded relative
  `.md` links sorted with `compareCodeUnits`. Index files are **hand-authored documents with one
  machine-owned region**: only the `<!-- lore:index:begin -->…<!-- lore:index:end -->` block is
  regenerated, **string-spliced into the file's raw bytes** so frontmatter, the root index's in-fence
  modeline, and all curated prose survive byte-for-byte (lore-design §6.2) — never round-tripped
  through `serializeConcept` (which would drop the modeline). The current on-disk bytes enter through
  an injected `existing` seam (the determinism boundary `log.ts` draws with `GitAdapter`), keeping
  core pure; a sub-index that does not yet exist is synthesized **frontmatter-free** (AC#2), and the
  root index's `okf_version`/creation stays `lore init`'s job. Splicing is a **fixpoint** — a
  no-change run is a byte-level no-op — so `index.md` stays trustworthy under `lore check`'s
  regenerate-and-compare drift gate (AC#1). Delivered as pure core + tests (`indexes.ts` 100%
  line/func); the `lore sync` wiring that reads/writes the files is LCLI-26, the remark/mdast
  unification of all managed regions is LCLI-22, and the temporary local path-segment encoder is
  swapped for `links.ts`'s shared `encodePathSegments` once LCLI-28 lands on `dev`.
  Hardened after a `/code-review max` pass: untrusted titles are single-lined, bracket-escaped, and
  have HTML-comment sentinels neutralized (a title cannot break a link or poison its own block); the
  splice collapses duplicate blocks (first-begin → last-end) and rewrites a truncated region to EOF
  so regeneration converges to a fixpoint from a merge-corrupted file; and a present-but-empty index
  is synthesized like an absent one. Known follow-up for the link gate: a generated root hub links to
  frontmatter-free sub-indexes (not graph concepts), so `lore check` (LCLI-27) must treat reserved
  `index.md`/`log.md` link targets as resolved, not broken.
- **`core/links.ts` — the canonical cross-link form in one place** (LCLI-28). The single home for
  the ADR-0010 link rule (relative · URL-encoded · `.md`-suffixed · no leading slash · no
  wikilinks), so the form can never be spelled two ways. `normalizeLink(fromPath, toPath, anchor?)`
  is the deterministic **writer** (path arithmetic over `posix.relative`, canonical lowercase `.md`
  coercion, per-segment encoding); `validateLink(target)` is the per-link portability **classifier**
  (`leading-slash`/`missing-extension`/`unencoded`) that `lore check`'s lint will compose. The
  segment encoder (`encodePathSegments`) is shared with the `resource:` URL stamper, and the
  destination classifiers (`isExternalTarget`/`decodeTarget`/`stripFragment`/`stripQuery`) moved out
  of `bundle.ts` into `links.ts` and are re-imported there. Pure core (lore-design §2.1): string in,
  string/typed-finding out; non-portable input is a finding, never a throw. The command wiring
  (new/sync/link/index-gen/managed-block) and the graph-wide passes land with their consumers
  (`validateLinks`+anchors → LCLI-30; `rewriteInbound` → LCLI-35). **Behavior ripple:** the shared
  encoder now also percent-escapes the markdown-significant `! ' ( ) *` that `encodeURIComponent`
  leaves raw, so a `lore new` `resource` URL for a doc path containing those characters is now
  correctly escaped (an unbalanced `)` previously truncated such a link on CommonMark/MkDocs). To
  keep that ripple non-breaking, `lore validate`'s resource-drift check now compares decode-tolerantly
  (`decodeTarget` on both sides), so a `resource` stamped before the encoder tightened (literal
  `( ) ! ' *`) is recognized as equivalent — not falsely reported "stale" — on upgrade.
- **`GitAdapter` seam + git-history `log.md`, and `resource` stamping** (LCLI-47). Two pieces of
  the ECK↔lore alignment (D5):
  - The **third injectable deterministic seam, `GitAdapter`** (after the clock and the Backlog
    subprocess — lore-design §8, ADR-0014), plus a pure `generateLog` that renders the bundle's
    `log.md` from commit history: per-folder, directory-sorted, commits sorted by
    `(timestamp, hash)`, so output is order-independent and **byte-stable**. git is local,
    deterministic computation over a **pinned commit range** — not a network model — so it stays
    offline-, air-gap-, and CI-reproducible. `core/log.ts` (interface + pure fn) is delivered and
    tested against a **fixed fake history** (never real `git`); the real `git`-shelling adapter and
    the `lore sync` wiring that materializes `log.md` land with `sync`. Because a git-derived
    `log.md` changes on every commit, it is a `sync`-time artifact **excluded** from `lore check`'s
    drift gate (ADR-0007 amended); `index.md` and managed blocks stay gated.
  - `lore new` now **stamps the OKF-recommended `resource` key** from the profile's
    `[profile].resource_base`: `resource = <resource_base>/<repo-relative doc path>`, exactly one
    join slash, each path segment URL-encoded (slugs unchanged; spaces/non-ASCII percent-escaped),
    `.md` kept. It is **opt-in and byte-safe**: an empty `resource_base` (the default) omits the key
    entirely, and index/sub-index files never carry it, so zero-config output is unchanged.
    `resource` is a recognized OKF key (`schema.ts` `OKF_RESERVED_KEYS`), not a profile field, so it
    raises no extra-key warning and changes no generated validator or committed schema (ADR-0013
    amended) — except on an `index.md`, where a hand-authored `resource:` *is* warned (an index
    carries none). Whether to stamp is decided **per-type**: a type that declares its own `resource`
    field defers only for *that* type, and a `resource = { required = true }` string field is
    satisfied by the stamp (not failed) — an incompatible `datetime`/`enum`/`list` field still
    defers. `lore validate` also gains an advisory **`resource` drift** warning: a present `resource`
    that no longer matches its path + `resource_base` is flagged stale (inert under zero-config).
- **Declarative `.lore/profile.toml` — the type system is now data, not code** (LCLI-46). A
  committed, declarative profile is the single source of truth for the type vocabulary, each
  type's frontmatter shape, its required body sections, and its template; lore **generates** its
  runtime Zod validators *and* the editor Draft-7 JSON Schemas from it at load (inverting
  ADR-0006: declarative profile → generated Zod → `z.toJSONSchema`). The grammar (TOML, with a
  `.json` form) declares `[profile]` (name, okf_version, case, resource_base), `[base.fields]`
  (fields every type carries; `type` must be required), and `[[types]]` (name, `fields` with
  `kind`/`enum`/`items`/`required`/`default`, required `sections`, and a `template` ref). It is
  **zero-config**: absent — or every line commented — falls back to the built-in
  story-convention profile (Epic/Story/Spec/ADR/Runbook/Reference), so existing bundles behave
  byte-for-byte as before. A custom profile is read by the **standalone binary as data** — no
  code, no library; the declarative language is the boundary (no escape hatch). Two things stay
  lore built-ins (not declaratively expressible): the ADR-0006 §5 summary heuristic and the
  `supersedes`/`superseded_by` `string | list` coupling fields. A type's editor schema filename
  is its **LOWER-KEBAB slug** + `.schema.json` (`QA Plan` → `qa-plan.schema.json`); single-word
  story types are unchanged. `lore init` now scaffolds a commented `.lore/profile.toml`. The
  grammar is validated against ECK's 17-type SDD vocabulary with zero consumer-file edits.
  `src/core/profile.ts` owns loading + compiling; `schema.ts`/`concept.ts`/`validate.ts`/
  `scaffold.ts` and the commands thread the compiled `Profile` (ADR-0006/0007/0011/0013 amended).
- `lore validate [paths…]` (LCLI-19): tiered, per-file conformance reporting. Unlike the
  fail-fast write path, validate is an **aggregating reporter** — it surfaces *every* file's
  findings in one pass, tiered error/warning, and emits a `kind: validate.report` payload on
  stdout, then **returns** exit `6` when any error-tier finding exists (or any warning under
  `--strict`); the report is the payload, the exit code is the gate signal. Tiers (ADR-0007):
  **OKF §9** (frontmatter parses, non-empty `type`) and **per-type shape** — the strict Zod
  schema **plus per-type required body sections** — are errors; an **unknown type / extra key /
  summary** issue is a warning (OKF tolerance: unknown types never fail, LCLI-19 AC#1); and a
  cross-cutting **frontmatter quote-safety** check flags unquoted scalars a YAML-1.1 consumer
  would coerce (`yes`→bool, bare dates, leading `@`/`*`/… indicators, colon-space). Required
  sections follow a **minimal, evidence-based** policy (ADR → `Status`/`Context`/`Decision`/
  `Consequences`; Story → `Acceptance criteria`; others none) so the existing hand-authored
  bundle stays green while a fresh `lore new` of any type still validates clean. With no paths
  the whole `docs/` bundle is walked; explicit `[paths…]` (a file or directory) validate only
  those — the staged-only pre-commit run (AC#2). A non-concept file (no frontmatter) is
  **skipped**, not failed. Flags: `--type <T>` (limit to one type), `--strict` (warnings fail).
  `src/core/validate.ts` is the pure engine (`validateConceptText`/`validateFiles`/
  `quoteSafetyFindings`); `src/commands/validate.ts` the thin discovery/I/O layer. Required
  sections are a single source of truth in `schema.ts` (`requiredSectionsFor`); `walkMarkdown`
  is exported from `bundle.ts` for reuse.
- `lore new <type> "<title>"` (LCLI-18): scaffold a typed concept from a template.
  lore **owns the frontmatter** — it is built structurally (type/title/summary/timestamp,
  plus `--tags`) and serialized through the byte-stable concept boundary, so a title or
  summary containing YAML-special characters can never corrupt the file — while the
  **template owns the body**: a body-only markdown skeleton with `{{placeholders}}`
  resolved from `.lore/templates/<name>.md` when present, else a built-in per type. New
  docs **validate clean by construction** (a known type, a stub `summary`, and the editor
  modeline spliced inside the fence) and a re-run never clobbers an existing file (a
  `conflict`, exit `5`). `src/core/template.ts` is the pure renderer (`slugify`,
  `renderTemplate`, `buildNewConcept`); `src/commands/new.ts` the thin I/O layer. Flags:
  `--var k=v` (repeatable; an unfilled `{{var}}` fails loud, exit `6`), `--template <name>`,
  `--summary`, `--tags a,b`, `--out <path>` (confined to the `docs/` bundle root, never the
  reserved `index.md`). The type token is validated (no path-escaping/whitespace), `--`
  ends option parsing (a dash-leading title), a value-taking flag won't swallow a following
  flag, and a user template is resolved case-insensitively. Unknown types are accepted (OKF
  tolerance) and scaffolded against the lenient shape without a modeline.
  Type config gains a per-type output directory (`typeDirectory`) and case-insensitive
  type resolution (`canonicalType`) in `schema.ts`; `DOCS_DIR` is exported from
  `scaffold.ts`; the never-clobber/conflict write path is factored to `src/commands/fswrite.ts`
  and shared with `lore init`. (Coupling flags `--epic`/`--story`/`--resource` deferred to
  the story-task coupling work, ADR-0009.)
- Concept frontmatter layer (LCLI-15): `src/core/schema.ts` + `src/core/concept.ts` —
  the frontmatter boundary and Zod source of truth. `schema.ts` authors the
  story-convention profile (the six known types `Epic`/`Story`/`Spec`/`ADR`/`Runbook`/
  `Reference`) in Zod; `validateFrontmatter` enforces the OKF tiers — a missing `type`
  or a mistyped known field throws a `validation` `LoreError` (exit `6`), while an
  unknown type, an extra key on a known type, or a missing/over-long `summary` is a
  warning (OKF tolerance), recorded on a `WarningCollector` rather than printed.
  Validation never rewrites the data, and dates stay ISO **strings** (ADR-0006 §2).
  `concept.ts` turns a `.md` file into a typed `Concept {id, path, type, frontmatter,
  body}` (`parseConcept`) and back (`serializeConcept`) through one frozen
  gray-matter + js-yaml engine (`JSON_SCHEMA` keeps timestamps as strings; pinned dump
  options give deterministic block style, no wrapping, stable minimal quoting). Output
  is **byte-stable**: known keys emit in a fixed canonical order with unknown keys
  preserved verbatim, so re-serializing a canonical doc reproduces the exact bytes and
  the round-trip is a fixpoint (ADR-0011; golden + idempotency tests, design §9.2). A
  literal `__proto__` frontmatter key is preserved as data without prototype pollution.
  New runtime deps, version-pinned for serializer stability (ADR-0011): `gray-matter`,
  `js-yaml`, `zod`. JSON-Schema emission and the above-fence editor modeline are
  deferred to `lore init`/`lore new` (LCLI-17), where they are consumed.
- Output-mode layer (LCLI-12): `src/output.ts` — lore's single rendering seam.
  `resolveMode`/`resolveOutput` resolve one of three modes up front with the locked
  precedence `--json > --plain > pretty`; a non-TTY stdout auto-selects `--plain`
  (deterministic pipes without a flag) and `--json` always overrides (cli-contract §1).
  The returned `OutputContext` carries `mode` as the single routing key (plus the
  env-dependent `color`); `errorRenderOpts(ctx)` derives the `{ json, color }` pair
  `reportError`/`WarningCollector.flush` consume, so the success and error paths can't
  disagree and errors.ts keeps owning no TTY/mode logic. Color is enabled **only** in
  pretty mode with `NO_COLOR` unset (any value, including the empty string, suppresses;
  cli-contract §6). `successEnvelope` builds the additive-only
  `{ schemaVersion, kind, data }` success envelope (`SCHEMA_VERSION = 1`, §2). `emit`
  serializes the `--json` envelope **then validates those exact bytes** before writing,
  so a malformed/non-serializable payload (`undefined`/primitive/`Date`-like/`BigInt`/
  circular `data`, or a non-`object`/array result) throws with empty stdout (the "stdout
  parses or stays silent" invariant, §4) rather than emitting a lie at exit 0; pretty/
  plain output is normalized to exactly one trailing newline (an empty or whitespace-only
  body stays silent, significant trailing whitespace is preserved). `truncation`/
  `renderTruncationLine` provide explicit, count- and newline-guarded bounded-output
  hints (`showing 30 of 120 — narrow with …`, §3). Hardened across four `/code-review max`
  passes. Module + tests only; commands wire it in at M1 (matches the errors.ts/config.ts
  precedent). `errors.ts` additionally exports `singleLine`/`asText` (shared text
  discipline) used by the truncation hint.
- `.lore/config.toml` loader (LCLI-10): `src/config.ts` — `loadConfig({ root?, env? })`
  parses the committed config with **Bun-native TOML** (no added dependency) into a
  typed, validated `LoreConfig` (`reconcile`, `validate`, `confluence`). Zero-config
  (a missing file yields the documented defaults), deterministic via injectable
  `root`/`env` seams, and snake_case TOML keys map to camelCase fields. The Confluence
  token is read **only** from `$LORE_CONFLUENCE_TOKEN` and is never persisted; a token
  committed under `[confluence]` fails loud. Malformed TOML or an out-of-contract value
  throws a `validation` `LoreError` (exit `6`); unknown keys/sections are tolerated for
  forward-compatibility. lore's own `.lore/config.toml` is committed; `.lore/cache/`
  stays gitignored (ADR-0013).
- Shared error model (LCLI-11): `src/errors.ts` — the `LoreError` taxonomy and
  centralized semantic exit-code mapping (`0` ok, `2` usage, `3` not-found,
  `4` denied, `5` conflict, `6` validation/drift; `1` reserved for uncaught
  bugs), the `--json` `{error_type,message,hint,input}` error envelope rendered
  on stderr, and a warnings-not-errors `WarningCollector` (advisory warnings go
  to stderr and never change the exit code by themselves). Mode/color are caller
  inputs — the module resolves no TTY/`NO_COLOR` and never writes stdout
  (cli-contract §4–§5 / ADR-0005). The CLI wires this in at M1. The error path is
  crash-safe: the `--json` envelope serializes through a `safeStringify` fallback
  that tolerates a circular, `BigInt`-bearing, or throwing-`toJSON`/getter
  `LoreError.input` (true cycles → `[Circular]`, `BigInt` → decimal string, shared
  acyclic refs preserved, an individual unserializable field → `[Unserializable]`)
  while `error_type`/`message`/`hint` always survive; the safe path honors a
  custom `toJSON` (a `Date` → its ISO string), so it agrees with the fast path
  and respects a `toJSON` written to hide fields. The uncaught branch guards
  message derivation against a hostile `toString`/`Symbol.toPrimitive` and
  surfaces a thrown non-Error object's detail (its `message`, else a JSON
  projection, with an empty `message` honored as-is rather than dumping the
  object's other fields) instead of `"[object Object]"`. The envelope coerces
  `message`/`hint` to single-line strings, omits an empty `hint`, and echoes only
  a non-null, non-array object `input` (cli-contract §5.2).
  `WarningCollector.flush` is documented as non-draining, and `EXIT_CODES` is
  frozen.
- CI (LCLI-8): GitHub Actions workflow running `lint`, `typecheck`, and
  `bun test --isolate` across Ubuntu/macOS/Windows (Windows tuned with
  `--max-concurrency=4` for stability), plus a Linux compile smoke. The Bun
  version is sourced from `.bun-version` (single source of truth). A
  `.gitattributes` pins text files to LF so the lint gate is stable on Windows.
- Dev tooling (LCLI-7): Biome for lint + format (honoring `.editorconfig`) and the
  `bun test` harness with coverage (`bunfig.toml`, text + lcov reporters). Scripts:
  `format`, `lint`, `lint:fix`, `test`, `test:coverage`. (Biome was chosen over the
  task's original ESLint+Prettier to satisfy the *thin* and *match Backlog.md* rules.)
- Bun + TypeScript toolchain scaffold (LCLI-6): `package.json` (`lore` under an
  earlier scope, bin `lore`), strict `tsconfig.json`, Bun pinned to `1.2.23` (`.bun-version` +
  `packageManager`/`engines`) with rationale and bump procedure in `DEVELOPMENT.md`,
  and a stub `lore` CLI (`src/cli.ts`).
- Project bootstrap: repository, MIT license, `.gitignore`/`.editorconfig`, community files.
- Product specification (`lore-spec.md`) and the OKF documentation bundle under `docs/`
  (architecture, tech stack, design, ADRs, runbooks, references).
- Build plan tracked as Backlog.md milestones and tasks.

### Changed
- **`lore link`/`lore unlink`'s `--plain` per-task line, the shared bad-concept-id hint, and
  `lore tasks`/`lore context`'s missing-arg usage text were harmonized in one pass** (LCLI-259).
  **The `--plain` reformat is a contract-level change** per
  [cli-contract.md](docs/reference/cli-contract.md) §1.3 ("substantial reformatting of `--plain`
  output is treated as a contract change, not a cosmetic one") and §7.2 (which separately lists
  substantially reformatting `--plain` output among the non-JSON changes still counted as breaking):
  `renderTaskReport`'s (`src/commands/link.ts`) per-task success line moved from
  `<task>: <status> (doc), back-ref <backRef>` to `<task>: tasks: <status>, back-ref: <backRef>` —
  naming the concept's own `tasks:` frontmatter field, which the bare, unexplained `(doc)` qualifier
  never did, so both halves of the line now read the same way. This is the entry most likely to break
  an existing consumer: any pipeline splitting the old line on `", "` or matching the literal string
  `(doc)` breaks. Second, the shared `conceptNotInBundle` `not_found` hint (`src/core/bundle.ts`) —
  surfaced through `link`/`unlink`, `tasks`, `rename`'s rewrite engine, `supersede`, and
  `graph`/`context`'s subgraph traversal — moved from ``run `lore check` to list concept ids`` to
  ``run `lore query` or `lore graph` to see known concept ids``: verified live that `lore check`
  only ever prints a pass/fail summary count and never lists an id, so the old hint misdirected
  every one of those commands' bad-id path. The same wrong ``run `lore check` to list concept
  ids`` clause also appeared standalone in `sync`'s `scopeConcepts` not-found path (behind its
  own `check the id/path and try again —` preamble, not routed through `conceptNotInBundle`) and
  was repointed the same way, so the harmonization doesn't leave a stale duplicate. Third,
  `lore tasks`/`lore context`'s missing-`<id>` usage error changed from the bare
  `missing concept <id>` to `` `lore tasks` needs a concept id `` / `` `lore context` needs a
  concept id `` respectively, matching the `` `lore
  <command>` needs a <thing> `` template `link`/`new`/`rename`/`replace`/`scaffold`/`supersede`/
  `schema` already used — `tasks` and `context` were the only two commands still diverging from it;
  each command's own actionable hint text is unchanged (the message itself is what changed, from the
  bare `missing concept <id>` to the templated form). **Exit codes and the `--json` envelope shape are
  unchanged** — every affected surface changed a `message`/`hint` string value (plus the one
  `--plain` line above); no envelope field was added, removed, or retyped.
  Verified against `dev`: `bun test` 2126/0 pass, `typecheck`/`lint` clean, `lore check` (39 files, 0
  errors/warnings).
- **`lore scaffold <target>` — a bare re-run against an unchanged config is now an idempotent
  no-op; exit `5` is narrowed to an actual user edit or a directory blocker** (LCLI-263). **A
  user-visible exit-code contract change.** Previously *any* already-existing planned file always
  hard-errored `conflict`/exit `5` on a bare re-run — even when its on-disk bytes were
  byte-identical to what the run would generate — so simply re-running `lore scaffold mkdocs` (or
  `docusaurus`/`obsidian`) against an untouched, already-scaffolded bundle always failed unless
  `--force` was passed. A new `classifyExistingFile` (`src/commands/fswrite.ts`: `missing` /
  `unchanged` / `differs`, `lstat`-based, never following a symlink, conservative — never
  `unchanged` — on a non-regular entry or a read failure) lets `runScaffold`
  (`src/commands/scaffold.ts`) now tell "nothing to do" apart from "the user edited this": exit
  `5` now names only a planned file whose on-disk bytes genuinely `differs` (a real user edit) and
  points at `--force`; a non-directory entry blocking a planned directory is the same exit `5` but
  a different hint from `conflictHint` — remove or rename the blocking entry, since `--force`
  cannot fix it (under `--force` this preflight is skipped entirely and the later `mkdirSync`
  throws `EEXIST` on the same entry, a second `conflict`) — the byte-identical case is no longer a
  collision at all. A byte-identical bundle now exits `0`,
  writes nothing (`scaffold.result.files: []`), and prints `<target> config already up to date —
  nothing to do`, mirroring `lore sync`'s own `0 files changed` no-op model. Classification is
  per-file, so a partially-recreated bundle (one generated file untouched, its sibling separately
  deleted) recreates only the missing file rather than refusing the whole run. `mkdocs`'s
  `docs/tags.md` stamps a real wall-clock `timestamp` on every fresh scaffold, which would
  otherwise defeat this idempotency on every real re-run purely because time moved forward; a
  bare (non-`--force`) `mkdocs` run now reuses the on-disk file's own `timestamp` via the new
  `preservedTagsTimestamp` instead of a fresh clock read (`--force` is unaffected, always
  stamping fresh). The docker e2e harness's `run-e2e.sh` Phase 18 assertions were rewritten at
  merge time to cover both regression directions (stale-conflict-on-unchanged and
  silent-clobber-on-edit); a follow-up doc-accuracy fix corrected
  `docs/reference/cli-surface.md`'s Exit/Output rows, which had briefly still described the
  pre-change always-conflicts contract. Verified against `dev`: `bun test` 2110/0 pass,
  `typecheck`/`lint` clean, `lore check` (39 files, 0 errors/warnings).
- **Deduped the shared task-summary-row type and aligned-row renderer** (LCLI-51). `lore tasks`'s
  `TaskRollupRow` and `lore orphans`' `OrphanTask` were byte-identical `{id, title, status}`
  redeclarations, and `orphans.ts`'s orphan-task block re-implemented `tasks.ts`'s id/status/title
  aligned-table logic independently. Both now share `output.ts`'s new `TaskSummaryRow` type and
  `renderTaskSummaryRows` (backed by the existing spread-free `maxLen`, which `tasks.ts`'s
  `Math.max(...array)` now inherits too, closing the same six-figure-list `RangeError` risk
  `orphans.ts` was already hardened against) — a column-layout change is now a one-place edit
  instead of two independently-drifting copies. No output change (golden tests pin it byte-for-byte).

  A `/code-review max` fold found this refactor had reintroduced the same `RangeError` class at a
  different call site: `orphans.ts`'s orphan-task block spread `renderTaskSummaryRows`'s output
  into `lines.push(...)`, and spreading a large array into a function-call argument list has its
  own engine argument-count ceiling — confirmed to throw at ~700,000 orphan tasks. Fixed with a
  plain per-item loop (matching the sibling `danglingLinks` block, which was never affected); a
  700k-scale regression test was added and confirmed to reproduce the original failure.
- **`lore link` / `lore unlink` / `lore rename` now commit their `backlog/` writes immediately**
  (LCLI-49): each command's `doc:<conceptId>` back-reference edit is committed in one `lore`-authored
  commit right after it is written (via `state.ts`'s new `commitBacklogFiles`), instead of being left
  uncommitted in the working tree until the next `lore sync` swept it up — matching design §3.6 and
  [ADR-0012](docs/adr/0012-backlog-coexistence-git-ownership.md) ("lore is the sole committer of
  `backlog/`"). The commit is **scoped to exactly the task file(s) the command edited** (ADR-0012 §1:
  "stage only the specific task file(s)") — each pathspec `:(literal)`-quoted so a wildcard in a
  filename (`[`, `*`, `?`) matches only itself and can never glob in an unrelated sibling — so an
  unrelated in-flight `backlog/` edit is never swept in, and `--no-back-ref`, a fully idempotent
  re-link/unlink, an unlinked rename, and `--dry-run` (which write nothing) commit nothing. `lore
  sync` remains the catch-all that later commits anything still uncommitted under `backlog/`. The
  outcome is now reported — `link.result` / `unlink.result` / `rename.result` gain a `backlogCommit:
  { committed, files }` field, and text output appends a `committed backlog/: N files` line. A failed
  commit surfaces loudly as `drift` (exit 6) — but is **captured, not thrown**, so the command still
  emits its per-task report (naming every write it made) with a `backlog/ commit failed: …` line
  before exiting, rather than dropping the report on the failure path.
- **`lore check` internals** (LCLI-48): the `validate`/`check` finding model is unified on a shared
  `Severity`/`Finding<Rule>` (`core/finding.ts`); the filesystem-errno→`LoreError` mapping is
  consolidated into one `ioError` policy (`errors.ts`); `bundle.ts`'s markdown walk is generalized to
  a predicate-driven `walkFiles`; and `normalizeLink` now rejects absolute operands and computes a
  cwd-independent relative link.

[Unreleased]: https://github.com/opum-ai/lore-cli/commits/dev
[0.1.0]: https://github.com/opum-ai/lore-cli/releases/tag/v0.1.0
