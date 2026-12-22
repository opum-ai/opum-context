/**
 * commands/bundle-of.ts — the ONE place that decides by which bundle, and so by which OKF version, a
 * file is judged. `lore check` and `lore validate` both ask here, so they cannot disagree.
 *
 * The decision is made for the TARGET of a command (the folder named, or the folder of the file
 * named), never for a nested folder on its own:
 *
 * 1. The nearest folder at or above the target whose index.md declares a version is its bundle
 *    ({@link bundleOfTarget}). When that is OKF 0.3, the target is part of that bundle and
 *    everything in it is judged by 0.3.
 * 2. Otherwise the pages follow the docs bundle's version ({@link pageStateOf}), as they did before
 *    0.3. A 0.3 folder somewhere below such a target does not change that.
 * 3. `validate` alone adds one thing ({@link judgementOf}): while `docs/` is 0.3, an older bundle
 *    beside it is judged by its own state, not by that of `docs/`.
 */

import { existsSync, lstatSync, readFileSync } from "node:fs";
import * as nativePath from "node:path";
import { loadBundleState } from "../core/bundle";
import { tryReadFrontmatter, visibleOkfVersion } from "../core/concept";
import { type BundleState, okfCapabilities, resolveBundleState } from "../core/okf-version";
import { DOCS_DIR } from "../core/scaffold";
import { WarningCollector } from "../errors";
import { canonicalIdentity } from "./discover";

const { dirname, isAbsolute, join, relative, sep } = nativePath;

/** The state of a bundle that declares OKF 0.3. */
const OKF_03_STATE: BundleState = { okfVersion: "0.3", source: "declared" };

/**
 * Treat a declared OKF 0.3 bundle as 0.3 while the version negotiation table still lists 0.2 as its
 * newest supported version; once 0.3 is generally enabled this is a no-op.
 */
export function consumeDeclared03(state: BundleState): BundleState {
  return state.source === "future-best-effort" && state.declaredVersion === "0.3" ? OKF_03_STATE : state;
}

/** Whether a bundle is read by the OKF 0.3 rules. */
export function isOkf03State(state: BundleState): boolean {
  return okfCapabilities(state.okfVersion).pathFields === "okf-paths";
}

/** A symlink check that does not follow the link. */
export function isSymlink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

/**
 * What a folder's own index.md declares: its `okf_version` as authored (any YAML value), or
 * `undefined` when it has none. An unreadable index declares nothing.
 */
export function declaredVersionOf(dir: string): unknown {
  let raw: string;
  try {
    raw = readFileSync(join(dir, "index.md"), "utf8");
  } catch {
    return undefined;
  }
  try {
    return tryReadFrontmatter("index.md", raw)?.okf_version;
  } catch {
    return visibleOkfVersion(raw);
  }
}

/**
 * `dir` and the folders above it, up to and including `boundary`, or to the filesystem root when
 * `boundary` is not above `dir`. Folders are compared by the running system's path rules, so on
 * Windows two spellings of one drive letter are one folder; `path` is injectable for tests.
 */
export function foldersUpTo(
  dir: string,
  boundary: string,
  path: Pick<typeof nativePath, "dirname" | "relative"> = nativePath,
): string[] {
  const folders: string[] = [];
  for (let current = dir; ; current = path.dirname(current)) {
    folders.push(current);
    if (path.relative(current, boundary) === "" || path.dirname(current) === current) {
      return folders;
    }
  }
}

/**
 * How far up a bundle root is looked for: the git repository root above `dir`, else the command root
 * when it contains `dir`, else `dir` itself. Never `/`.
 */
function searchBoundary(dir: string, root: string): string {
  for (let current = dir; ; current = dirname(current)) {
    if (existsSync(join(current, ".git"))) {
      return current;
    }
    if (dirname(current) === current) {
      break;
    }
  }
  const repoRoot = canonicalIdentity(root);
  const rel = relative(repoRoot, dir);
  if (rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))) {
    return repoRoot;
  }
  return dir;
}

/** A bundle root: the folder, and the `okf_version` its index.md declares. */
interface DeclaringRoot {
  readonly dir: string;
  readonly declared: unknown;
}

/** The nearest folder at or above `dir` whose index.md declares a version (OKF 0.3 §2), or `null`. */
function findDeclaringRoot(dir: string, root: string): DeclaringRoot | null {
  for (const current of foldersUpTo(dir, searchBoundary(dir, root))) {
    const declared = declaredVersionOf(current);
    if (declared !== undefined) {
      return { dir: current, declared };
    }
  }
  return null;
}

/** The bundle a command's target stands for. */
export interface TargetBundle {
  /** The bundle's root folder; the target itself when no folder at or above it declares a version. */
  readonly dir: string;
  /** The target inside a 0.3 bundle, as a `/`-separated path from {@link dir}; `""` when it is the root. */
  readonly folder: string;
  /** Whether the bundle declares OKF 0.3. */
  readonly okf03: boolean;
  /** Whether {@link dir} declares a version at all. */
  readonly declares: boolean;
  /** The bundle's own state, by what it declares: legacy when it declares nothing. */
  readonly state: BundleState;
}

/**
 * The bundle `dir` stands for. `dir` is a real path: a folder reached through a link belongs where
 * it really is.
 */
export function bundleOfTarget(dir: string, root: string): TargetBundle {
  const found = findDeclaringRoot(dir, root);
  if (found === null) {
    return { dir, folder: "", okf03: false, declares: false, state: resolveBundleState(null).state };
  }
  const okf03 = found.declared === "0.3";
  const folder = okf03 ? relative(found.dir, dir).split(sep).join("/") : "";
  const state = consumeDeclared03(resolveBundleState({ okf_version: found.declared }).state);
  return { dir: found.dir, folder, okf03, declares: true, state };
}

/** The docs bundle's state, or why it has none, and the version warnings to print. */
export interface DocsState {
  /** Absent when `docs/index.md` cannot yield a usable state. */
  readonly state?: BundleState;
  readonly error?: unknown;
  readonly warnings: WarningCollector;
}

/** Resolve the docs bundle's state once per run. Never throws. */
export function docsStateOf(root: string): DocsState {
  const warnings = new WarningCollector();
  try {
    const loaded = loadBundleState(join(root, DOCS_DIR), warnings);
    const state = consumeDeclared03(loaded);
    return { state, warnings: state === loaded ? warnings : new WarningCollector() };
  } catch (error) {
    return { error, warnings: new WarningCollector() };
  }
}

/**
 * The state the PAGES of a bundle are judged by: its own when it is 0.3, else that of the docs
 * bundle, because a scoped folder has no version of its own. Without a usable docs bundle it is
 * its own.
 */
export function pageStateOf(own: BundleState, docs: BundleState | undefined): BundleState {
  return isOkf03State(own) ? own : (docs ?? own);
}

/** How `lore validate` judges one file. */
export interface FileJudgement {
  readonly state: BundleState;
  /**
   * `false` when only the page rules apply: under a target that is no 0.3 bundle, `check` has no
   * verdict on an index.md or log.md, so `validate` has none either.
   */
  readonly judgesReserved: boolean;
}

/**
 * How `lore validate` judges the files of one target, as a function of a file's real folder.
 *
 * It is `check`'s decision ({@link pageStateOf}) with one difference: an older bundle beside a 0.3
 * `docs/` keeps its own state for its pages too, where `check` applies the docs bundle's page rules.
 * Such a bundle was judged by its own rules before 0.3 and still is. That covers a bundle with no
 * version, which is known by its index.md; a target with neither is just a folder, judged as
 * `check` judges it, and so is a 0.3 folder below any of these.
 *
 * @throws LoreError for a linked 0.3 root index that `check` refuses too, and for an older docs bundle
 *   whose state is needed and cannot be read.
 */
export function judgementOf(target: TargetBundle, docs: DocsState, root: string): (fileDir: string) => FileJudgement {
  if (target.okf03) {
    // A linked root index is refused when it leaves the bundle or cannot be parsed, as in `check`.
    // Any other fault is a finding about that file, so it does not stop the run.
    if (isSymlink(join(target.dir, "index.md"))) {
      loadBundleState(target.dir);
    }
    return () => ({ state: target.state, judgesReserved: true });
  }
  if (docs.state === undefined && declaredVersionOf(join(root, DOCS_DIR)) !== "0.3") {
    throw docs.error; // an older docs bundle that cannot be read ends the run, as it always did
  }
  if (docs.state !== undefined && !isOkf03State(docs.state)) {
    const state = docs.state;
    return () => ({ state, judgesReserved: true });
  }
  const own = target.state;
  const pages = pageStateOf(own, docs.state);
  const asCheck: FileJudgement = { state: pages, judgesReserved: !isOkf03State(pages) };
  const isBundle =
    target.declares ||
    foldersUpTo(target.dir, searchBoundary(target.dir, root)).some((dir) => existsSync(join(dir, "index.md")));
  if (!isBundle) {
    return () => asCheck;
  }
  return (fileDir) =>
    findDeclaringRoot(fileDir, root)?.declared === "0.3" ? asCheck : { state: own, judgesReserved: true };
}
