/**
 * commands/discover.ts — the shared file-discovery + read seam for the command layer.
 *
 * Every command that operates over a set of bundle files — `validate`, `check`, `replace` (and the
 * `rename`/`supersede` consumers next) — needs the same three primitives: read a file as UTF-8 with
 * the project's `denied`/`not_found` error classification, derive a stable **canonical identity** for
 * de-duplication, and render a file's **repo-relative** display path. They lived as near-identical
 * copies in each command (a `/code-review max` finding); centralizing them here keeps one behavior, so
 * two commands can't classify a read failure or fold a duplicate path differently. Pairs with
 * {@link fswrite} (the write seam) — discovery/read here, write there, judgement in `core/`.
 */

import { readFileSync, realpathSync } from "node:fs";
import { isAbsolute, join, posix, relative, sep } from "node:path";
import { type ChildAnswer, childAnswer } from "../adapters/child-answer";
import { judgeGitAnswer } from "../adapters/git-answer";
import { readableRootIndexPath, walkFiles, walkMarkdown } from "../core/bundle";
import type { OkfVersion } from "../core/okf-version";
import { DOCS_DIR } from "../core/scaffold";
import { ioError, LoreError, stderrHint } from "../errors";

/** Read one file as UTF-8, mapping an I/O failure to a classified {@link LoreError} via the shared {@link ioError} policy. */
export function readSource(abs: string, display: string): string {
  try {
    return readFileSync(abs, "utf8");
  } catch (cause) {
    ioError(cause, {
      denied: { message: `permission denied reading ${display}`, hint: `make ${display} readable` },
      notFound: { message: `cannot read ${display}`, hint: "check the path exists and is readable" },
      input: { path: display },
    });
  }
}

/**
 * The bundle's markdown files as {@link walkMarkdown} finds them, minus every git-ignored file and
 * directory: the file set `lore check` judges (its `expandRoot`, LCLI-379), so a command that reads
 * the bundle for committed output never includes a local, ignored draft a clean clone does not have
 * (LCLI-597 review S2: an ignored `docs/a-drafts/constitution.md` was rendered into `CLAUDE.md`, and
 * CI's `lore agents --check` then failed on a clone without it). Outside a git repository, or
 * without `git`, nothing is ignored, exactly as in `expandRoot`.
 */
export function walkUnignoredMarkdown(absRoot: string): string[] {
  const ignored = gitIgnoredEntries(absRoot);
  if (ignored === null) {
    return walkMarkdown(absRoot, undefined);
  }
  return walkFiles(
    absRoot,
    undefined,
    (name) => /\.md$/.test(name),
    (relDir) => ignored.has(`${relDir}/`),
  ).filter((rel) => !ignored.has(rel));
}

/**
 * The git-ignored entries under `root` (LCLI-379), keyed exactly the way `walkFiles` keys its own
 * results: a wholly-ignored directory as `<relDir>/` (so a walk can prune it before reading its
 * contents, the `.herdr/`-shaped case a large vendored toolchain reported), an individually-ignored
 * file inside an otherwise-tracked directory as its bare relative path (this repo's own
 * `docs/.obsidian/*.json`). `null` when `root` is not inside a git repository or `git` itself is
 * unavailable: gitignore-awareness is advisory, never a hard requirement, so callers fall back to an
 * unfiltered walk rather than failing outside a git repository. A git child ended by a signal is
 * NOT the same condition: it throws the `drift` error (exit 6) rather than scanning files git may
 * ignore (OCTX-970). An empty answer with exit 0 stays a real answer — nothing is ignored.
 *
 * The ONE copy (LCLI-610): `lore check`'s `expandRoot` and {@link walkUnignoredMarkdown} (`lore
 * agents` discovery, LCLI-597) both use it, so the two can never disagree about which files exist.
 */
export function gitIgnoredEntries(root: string): ReadonlySet<string> | null {
  let proc: ChildAnswer;
  try {
    proc = childAnswer("git", ["ls-files", "--others", "--ignored", "--exclude-standard", "--directory"], {
      cwd: root,
    });
  } catch (cause) {
    if (cause instanceof LoreError) throw cause;
    return null;
  }
  const output = judgeGitAnswer(proc, {
    command: "git ls-files --others --ignored",
    consequence: "could not tell which files git ignores",
    hint: stderrHint(proc.stderr.toString("utf8")) ?? "check that git is healthy and rerun the command",
    emptyIsLegitimate: true,
  });
  if (proc.exitCode !== 0) {
    return null;
  }
  return new Set(
    output
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length > 0),
  );
}

/** The reserved index file name (mirrors `core/indexes.ts`'s own private constant of the same name). */
const INDEX_FILE = "index.md";

/**
 * Read every existing `index.md` under the bundle as `bundle-relative-path → raw bytes` — the
 * determinism seam `core/indexes.ts`'s `generateIndexes` splices into. Shared by `rename.ts` and
 * `sync.ts`, both of which regenerate index hubs against whatever is currently on disk. When
 * `version` is given, an in-bundle symlinked root index that version may read is included too.
 */
export function readIndexBytes(docsRoot: string, includeDotPaths = true, version?: OkfVersion): Map<string, string> {
  const bytes = new Map<string, string>();
  for (const rel of walkMarkdown(docsRoot, undefined, includeDotPaths)) {
    if (posix.basename(rel) === INDEX_FILE) {
      bytes.set(rel, readSource(join(docsRoot, rel), `${DOCS_DIR}/${rel}`));
    }
  }
  if (version !== undefined) {
    const rootIndex = readableRootIndexPath(docsRoot, version);
    if (rootIndex !== null && !bytes.has(INDEX_FILE)) {
      bytes.set(INDEX_FILE, readSource(rootIndex, `${DOCS_DIR}/${INDEX_FILE}`));
    }
  }
  return bytes;
}

/**
 * A stable de-duplication key for an absolute file path: its `realpath` when resolvable (which folds
 * case on a case-insensitive filesystem and collapses symlinks, so two spellings of one physical file
 * — or a symlink and its target — share a key), else the path verbatim (a file that vanished mid-walk
 * still gets a key, and {@link readSource} raises the real I/O error).
 */
export function canonicalIdentity(abs: string): string {
  try {
    return realpathSync.native(abs);
  } catch {
    return abs;
  }
}

/**
 * The repo-relative POSIX path for a discovered file, for stable display and de-duplication. A path
 * inside the repo renders relative (`docs/adr/x.md`); a path **outside** the repo keeps its absolute
 * form (the relative path would escape with `../`). The `..` escape is matched by path **segment**, so
 * a real in-repo file whose first segment merely starts with `..` (e.g. `..notes/x.md`) is not pushed
 * out to its absolute form.
 */
export function toRepoRelative(root: string, abs: string): string {
  const rel = relative(root, abs);
  if (rel === "" || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    return abs;
  }
  return rel.split(sep).join("/");
}

/**
 * Whether `abs` resolves **inside** the repo `root` — the single repo-containment predicate the
 * commands share, so the bundle-escape decision is made one way everywhere (a `/code-review max`
 * finding: `validate` and `replace` had drifted on the `..`-segment edge). Matches
 * {@link toRepoRelative}'s segment rule: a path equal to `..`, beginning `../`, or absolute after
 * relativizing is outside; anything else is inside.
 */
export function withinRepo(root: string, abs: string): boolean {
  const rel = relative(root, abs);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}
