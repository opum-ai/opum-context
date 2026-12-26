/**
 * core/leftover-folder.ts — the legacy `.lore/` folder that reappeared beside `.opum/context/`
 * (OCTX-991 and OCTX-992; DEC-317 (a9)).
 *
 * When both data directories exist, a WRITE refuses and `migrate` exits 5: the refusal now names
 * what is only in the legacy folder and what differs between the two, and says how to bring the
 * records over without losing one (OCTX-991). A READ takes `.opum/context/` and prints one stderr
 * warning that names the files it is NOT showing, so a record no longer looks lost (OCTX-992);
 * `--json` carries the same names in an envelope extension key.
 *
 * This module owns the filesystem walk and the texts, so the write guard, the read notice, the
 * migrate conflict and the advisory-lock input hash all describe one folder the same way.
 *
 * THE ONE RULE FOR "CAN BE REMOVED": it is said only when the two folders are really different
 * places on the disk and every file in `.lore/` was read and found identical in `.opum/context/`.
 * In every other case, doubt included, it is not said: a folder that is a link, two names for one
 * folder or one folder inside the other, a link inside `.lore/` (it is compared, never read), a
 * file or folder at any depth that both sides reach (by device and file number, links followed) or
 * that cannot be told apart, a link in `.opum/context/` that leads into `.lore/`, a folder that
 * could not be listed, and a folder or a list of names that changed while it was looked at.
 *
 * Walk rules (shared by both callers):
 *
 * - The comparison is per NAME: an entry exists in both folders or only in one. Before an entry is
 *   called "only in `.lore/`", its path is looked up in `.opum/context/` with `lstat`: a disk that
 *   ignores letter case or accent form, or a folder sitting where the file would go, makes the
 *   place taken, and copying there would overwrite. Only the write refusal also compares file
 *   contents (and link targets); the read warning and the `--json` key compare names only.
 * - `.lore/cache/` is skipped — it is derived, regenerable state — EXCEPT `cache/snapshots/`: a
 *   user retained those on purpose, so they are always listed and compared.
 * - Symbolic links are listed, never followed: reading through one could walk outside the
 *   repository or block on a special file. Two same-named links compare by target.
 * - An unreadable file counts as different (its bytes cannot be shown to match); an unreadable
 *   DIRECTORY is named as one that could not be listed, never read as "nothing there".
 * - Listed paths are data-directory-relative and "/"-separated on every system, so printed text
 *   and the JSON keys are byte-identical across platforms.
 */
import { type Dirent, lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, parse } from "node:path";
import { stripAnsiAndControls } from "../errors";
import { inStartedName } from "./command-name";
import { LEGACY_DATA_DIRECTORY, NEW_DATA_DIRECTORY } from "./data-directory";

/** What one walked entry is: a regular file, a symbolic link, or something that could not be read. */
type EntryKind = "file" | "link" | "unreadable";

/** A folder on the way to a data directory that is a symbolic link, and where it leads. */
export interface FolderLink {
  readonly folder: string;
  readonly target: string;
}

/** Why the two names cannot be treated as two separate folders. */
export interface FolderTie {
  readonly links: readonly FolderLink[];
  /** `same`: one folder under two names; `inside`: one lies inside the other. */
  readonly relation: "same" | "inside" | null;
}

/** A path at which the two folders are, or may be, tied together below the top. */
export interface TiedPath {
  /** Relative to the repository root, "/"-separated. */
  readonly path: string;
  /** `into`: a link that leads into `.lore/`; `same`: one file or folder; `unknown`: doubt. */
  readonly how: "into" | "same" | "unknown";
}

/** The compared state of the two data directories. */
export interface LeftoverFolders {
  /** Files that exist only under `.lore/`, data-directory-relative, "/"-separated, sorted. */
  readonly onlyInOld: readonly string[];
  /** Entries whose place is taken in the new folder and that were not shown to be identical. */
  readonly different: readonly string[];
  /** Taken places in the new folder that hold a link to nothing (write survey only), sorted. */
  readonly brokenLinks: readonly string[];
  /** True when `.lore/` holds at least one file under `cache/` (outside `cache/snapshots/`). */
  readonly hasCache: boolean;
  /** True when something under `cache/` was left out of the comparison. */
  readonly skippedCache: boolean;
  /** True when at least one `.lore/` entry was compared (so "holds only a cache" is not a lie). */
  readonly comparedAny: boolean;
  /** The folders whose contents could not be listed, e.g. `.opum/context/`; sorted. */
  readonly unlisted: readonly string[];
  /** Links inside `.lore/`: compared by target, never read, so nothing is shown to be identical. */
  readonly linksNotFollowed: readonly string[];
  /**
   * Set when the two are not separate folders. The write survey compares nothing then; the read
   * survey looks only when it would otherwise say that every name in `.lore/` is also in
   * `.opum/context/`.
   */
  readonly tie: FolderTie | null;
  /** What ties the two together below the top, sorted by path (write survey only). */
  readonly tied: readonly TiedPath[];
  /** True when a folder was replaced or went away while it was looked at. */
  readonly changed: boolean;
}

const NOTHING_COMPARED: LeftoverFolders = Object.freeze({
  onlyInOld: Object.freeze([]),
  different: Object.freeze([]),
  brokenLinks: Object.freeze([]),
  hasCache: false,
  skippedCache: false,
  comparedAny: false,
  unlisted: Object.freeze([]),
  linksNotFollowed: Object.freeze([]),
  tie: null,
  tied: Object.freeze([]),
  changed: false,
});

/**
 * Compare `.lore/` and `.opum/context/` under `root`, or return `null` when both do not exist.
 * `compareContent` selects the write refusal's byte comparison (`true`) or the read path's
 * names-only walk (`false`). Synchronous: the read path runs this on every command in a
 * both-present repository, and two `readdirSync` walks stay well below a noticeable delay.
 */
export function surveyLeftoverFolders(root: string, compareContent: boolean): LeftoverFolders | null {
  const legacy = join(root, LEGACY_DATA_DIRECTORY);
  const modern = join(root, NEW_DATA_DIRECTORY);
  if (!isDirectory(legacy) || !isDirectory(modern)) return null;

  // Only the write refusal says anything about removing, so only it asks whether these are two
  // places. It asks FIRST: a comparison of a folder with itself would find everything identical.
  let before: string | null = null;
  if (compareContent) {
    before = identity(legacy, modern);
    if (before === null) return { ...NOTHING_COMPARED, changed: true };
    // A top folder without a usable number cannot be told from the other one.
    const unnumbered = [LEGACY_DATA_DIRECTORY, NEW_DATA_DIRECTORY].filter(
      (folder) => fileId(join(root, folder)) === null,
    );
    if (unnumbered.length > 0) {
      return { ...NOTHING_COMPARED, tied: unnumbered.map((folder) => ({ path: `${folder}/`, how: "unknown" })) };
    }
    const tie = folderTie(root);
    if (tie === undefined) return { ...NOTHING_COMPARED, changed: true };
    if (tie !== null) return { ...NOTHING_COMPARED, tie };
  }

  let hasCache = false;
  let skippedCache = false;
  const unlisted: string[] = [];
  const oldEntries = walk(legacy, {
    markCache: () => {
      hasCache = true;
    },
    markSkipped: () => {
      skippedCache = true;
    },
    onUnlisted: (rel) => unlisted.push(folderName(LEGACY_DATA_DIRECTORY, rel)),
  });
  const newEntries = walk(modern, {
    markCache: () => {},
    markSkipped: () => {},
    onUnlisted: (rel) => unlisted.push(folderName(NEW_DATA_DIRECTORY, rel)),
  });
  const onlyInOld: string[] = [];
  const different: string[] = [];
  const brokenLinks: string[] = [];
  const linksNotFollowed: string[] = [];
  let comparedAny = false;
  for (const [rel, kind] of oldEntries) {
    comparedAny = true;
    if (kind === "link") linksNotFollowed.push(rel);
    const other = newEntries.get(rel);
    if (other === undefined) {
      // No entry of exactly this name was listed, but the place may still be taken.
      if (!isTaken(join(modern, rel))) onlyInOld.push(rel);
      else (compareContent && kind !== "link" && isBrokenLink(join(modern, rel)) ? brokenLinks : different).push(rel);
      continue;
    }
    if (!compareContent) continue; // the same name exists in both: nothing is hidden from a read
    // Only where `.lore/` has content of its own: two links compare by target, broken or not.
    if (kind !== "link" && isBrokenLink(join(modern, rel))) {
      brokenLinks.push(rel);
      continue;
    }
    if (sameContent(kind, other, join(legacy, rel), join(modern, rel))) continue;
    different.push(rel);
  }
  const ties = compareContent ? tiedBelow(legacy, modern, (folder) => unlisted.push(folder)) : [];
  // A folder that cannot be listed already says "remove nothing", and explains the doubt.
  const tied = ties.filter((entry) => unlisted.length === 0 || entry.how !== "unknown");
  // The names once more: a file that came or went during the look was not compared.
  const changed =
    compareContent &&
    (identity(legacy, modern) !== before || !sameNames(legacy, oldEntries) || !sameNames(modern, newEntries));
  onlyInOld.sort();
  different.sort();
  brokenLinks.sort();
  linksNotFollowed.sort();
  return {
    onlyInOld,
    // A names-only walk compares no content, so it has nothing to call different.
    different: compareContent ? different : [],
    brokenLinks,
    hasCache,
    skippedCache,
    comparedAny,
    unlisted: [...new Set(unlisted)].sort(),
    linksNotFollowed,
    // Only a read that would say every name is in both asks whether the two are one place.
    tie: !compareContent && onlyInOld.length === 0 ? (folderTie(root) ?? null) : null,
    tied,
    changed,
  };
}

/** Whether `root` still lists the same names, each of the same kind. */
function sameNames(root: string, seen: ReadonlyMap<string, EntryKind>): boolean {
  const ignore = () => {};
  const now = walk(root, { markCache: ignore, markSkipped: ignore, onUnlisted: ignore });
  return now.size === seen.size && [...now].every(([rel, kind]) => seen.get(rel) === kind);
}

/** Device and file number; `null` for numbers that cannot tell two files apart. */
function idOf(stats: { readonly dev: bigint; readonly ino: bigint }): string | null {
  return stats.dev === 0n || stats.ino === 0n ? null : `${stats.dev}:${stats.ino}`;
}

/** {@link idOf} of a path with links followed, `null` also when it cannot be read. */
function fileId(path: string): string | null {
  try {
    return idOf(statSync(path, { bigint: true }));
  } catch {
    return null;
  }
}

/** The most entries looked at behind links that lead out of `.opum/context/`; more is doubt. */
const LINKED_ENTRY_LIMIT = 10_000;

/**
 * Every place below the top where the two folders are, or may be, one: a file or folder of
 * `.opum/context/` (also behind a link) that is one of `.lore/`, a link in it that leads into
 * `.lore/`, a `.lore/` link that reaches its own counterpart, and anything that cannot be told.
 * The cache is included: what it holds is derived, but a link through it can still be the way in.
 */
function tiedBelow(legacy: string, modern: string, onUnlisted: (folder: string) => void): TiedPath[] {
  const found: TiedPath[] = [];
  const note = (directory: string, rel: string, how: TiedPath["how"]): void => {
    found.push({ path: rel === "" ? `${directory}/` : `${directory}/${rel}`, how });
  };
  const list = (abs: string, directory: string, rel: string): Dirent<string>[] => {
    try {
      return readdirSync(abs, { withFileTypes: true });
    } catch {
      onUnlisted(folderName(directory, rel));
      return [];
    }
  };
  const below = (rel: string, name: string): string => (rel === "" ? name : `${rel}/${name}`);

  // What `.lore/` is made of: its own files and folders, never what its links lead to.
  const old = new Set<string>([fileId(legacy) ?? ""]);
  const oldFolders = [{ abs: legacy, rel: "" }];
  for (let next = oldFolders.pop(); next !== undefined; next = oldFolders.pop()) {
    for (const dirent of list(next.abs, LEGACY_DATA_DIRECTORY, next.rel)) {
      const abs = join(next.abs, dirent.name);
      const rel = below(next.rel, dirent.name);
      if (dirent.isSymbolicLink()) {
        const mine = followed(abs);
        const other = followed(join(modern, rel));
        // Doubt is named at a path that exists: the `.lore/` link, unless the other one is at fault.
        if (mine === "unknown") note(LEGACY_DATA_DIRECTORY, rel, "unknown");
        else if (other === "unknown") {
          note(exists(join(modern, rel)) ? NEW_DATA_DIRECTORY : LEGACY_DATA_DIRECTORY, rel, "unknown");
        } else if (mine !== null && other !== null && mine.id === other.id) note(NEW_DATA_DIRECTORY, rel, "same");
        continue;
      }
      const id = fileId(abs);
      if (id === null) note(LEGACY_DATA_DIRECTORY, rel, "unknown");
      else old.add(id);
      if (dirent.isDirectory()) oldFolders.push({ abs, rel });
    }
  }

  const seen = new Set<string>();
  let linkedEntries = 0;
  const newFolders = [{ abs: modern, rel: "", linked: false }];
  for (let next = newFolders.pop(); next !== undefined; next = newFolders.pop()) {
    for (const dirent of list(next.abs, NEW_DATA_DIRECTORY, next.rel)) {
      const abs = join(next.abs, dirent.name);
      const rel = below(next.rel, dirent.name);
      const isLink = dirent.isSymbolicLink();
      if (next.linked && ++linkedEntries > LINKED_ENTRY_LIMIT) {
        note(NEW_DATA_DIRECTORY, next.rel, "unknown");
        return onePerPath(found);
      }
      if (isLink) {
        const into = leadsInto(abs, old);
        if (into !== false) {
          note(NEW_DATA_DIRECTORY, rel, into === true ? "into" : "unknown");
          continue;
        }
      }
      const target = followed(abs);
      if (target === "unknown" || (target === null && !isLink)) {
        note(NEW_DATA_DIRECTORY, rel, "unknown");
        continue;
      }
      if (target === null) continue; // a broken link that leads nowhere near `.lore/`
      if (old.has(target.id)) {
        note(NEW_DATA_DIRECTORY, rel, "same");
        continue;
      }
      if (target.folder && !seen.has(target.id)) {
        seen.add(target.id);
        newFolders.push({ abs, rel, linked: next.linked || isLink });
      }
    }
  }
  return onePerPath(found);
}

const HOW_RANK: Readonly<Record<TiedPath["how"], number>> = { into: 0, same: 1, unknown: 2 };

/** Sorted by path, each path once: a link into `.lore/` says more than "the same", which beats doubt. */
function onePerPath(found: readonly TiedPath[]): TiedPath[] {
  const sorted = [...found].sort((a, b) =>
    a.path < b.path ? -1 : a.path > b.path ? 1 : HOW_RANK[a.how] - HOW_RANK[b.how],
  );
  return sorted.filter((entry, index) => entry.path !== sorted[index - 1]?.path);
}

/** Whether anything, a broken link included, is seen at `path`. */
function exists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

/** A link that reaches nothing: it holds its place in the folder and no content. */
function isBrokenLink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink() && followed(path) === null;
  } catch {
    return false;
  }
}

/** What `path` reaches: `null` when nothing is there, "unknown" when that cannot be told. */
function followed(path: string): { readonly id: string; readonly folder: boolean } | null | "unknown" {
  try {
    const stats = statSync(path, { bigint: true });
    const id = idOf(stats);
    return id === null ? "unknown" : { id, folder: stats.isDirectory() };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ENOTDIR" ? null : "unknown";
  }
}

/**
 * Whether following the link at `path`, one step at a time, passes through a file or folder of
 * `old`. A broken link is followed as far as it goes, so one that points into `.lore/` counts.
 */
function leadsInto(path: string, old: ReadonlySet<string>): boolean | "unknown" {
  const separator = process.platform === "win32" ? /[\\/]/ : "/";
  try {
    let current = realpathSync(dirname(path));
    const pending = [basename(path)];
    let hops = 0;
    for (let part = pending.shift(); part !== undefined; part = pending.shift()) {
      if (part === "" || part === ".") continue;
      if (part === "..") {
        current = dirname(current);
        continue;
      }
      const next = join(current, part);
      if (lstatSync(next).isSymbolicLink()) {
        if (++hops > 40) return "unknown";
        const target = readlinkSync(next);
        const root = isAbsolute(target) ? parse(target).root : "";
        if (root !== "") current = root;
        pending.unshift(...target.slice(root.length).split(separator));
        continue;
      }
      current = next;
      const id = fileId(current);
      if (id === null) return "unknown";
      if (old.has(id)) return true;
    }
    return false;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ENOTDIR" ? false : "unknown";
  }
}

/** `statSync` a data directory with the probe policy: only ENOENT/ENOTDIR reads as absent. */
function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return false;
    throw error;
  }
}

/** Which two folders the names reach now, or `null` when one cannot be reached. */
function identity(first: string, second: string): string | null {
  try {
    return [first, second]
      .map((path) => {
        const stats = statSync(path, { bigint: true });
        return `${stats.dev}:${stats.ino}`;
      })
      .join(" ");
  } catch {
    return null;
  }
}

/**
 * How the two data directories are tied together, `null` when they are two separate real folders,
 * or `undefined` when that could not be found out.
 */
function folderTie(root: string): FolderTie | null | undefined {
  try {
    const legacy = realFolder(join(root, LEGACY_DATA_DIRECTORY));
    const modern = realFolder(join(root, NEW_DATA_DIRECTORY));
    const relation = sameFolder(legacy, modern)
      ? "same"
      : liesInside(legacy, modern) || liesInside(modern, legacy)
        ? "inside"
        : null;
    // A linked `.opum/` matters only when it ties the two together; a linked data directory
    // always does, because what it leads to is not this repository's own folder.
    const names = [LEGACY_DATA_DIRECTORY, NEW_DATA_DIRECTORY, ...(relation === null ? [] : [NEW_PARENT])];
    const links: FolderLink[] = [];
    for (const folder of names) {
      const path = join(root, folder);
      if (lstatSync(path).isSymbolicLink()) links.push({ folder, target: readlinkSync(path) });
    }
    return relation === null && links.length === 0 ? null : { links, relation };
  } catch {
    return undefined;
  }
}

const NEW_PARENT = dirname(NEW_DATA_DIRECTORY);

/**
 * The real path of a folder. A folder that refuses access cannot be resolved on every system; it
 * is still a case to NAME, so a real (not linked) one is then resolved through its parent. The
 * spelling does not matter, because folders are compared by file number.
 */
function realFolder(path: string): string {
  try {
    return realpathSync(path);
  } catch (error) {
    if (lstatSync(path).isSymbolicLink()) throw error;
    return join(realpathSync(dirname(path)), basename(path));
  }
}

/** Device and file number, so a second spelling or a second mount of one folder is still one. */
function sameFolder(first: string, second: string): boolean {
  const a = statSync(first, { bigint: true });
  const b = statSync(second, { bigint: true });
  return a.dev === b.dev && a.ino === b.ino;
}

/** Whether `parent` is one of the folders `child` lies in. */
function liesInside(child: string, parent: string): boolean {
  for (let current = child; dirname(current) !== current; current = dirname(current)) {
    if (sameFolder(dirname(current), parent)) return true;
  }
  return false;
}

/**
 * Whether anything is, or may be, at `path`: only a plain "there is nothing" frees the place. A
 * parent that is a file (ENOTDIR) or a folder that refuses the look leaves it taken.
 */
function isTaken(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ENOENT";
  }
}

function folderName(directory: string, rel: string): string {
  return rel === "" ? `${directory}/` : `${directory}/${rel}/`;
}

interface WalkOptions {
  /** Called when the walk sees a cache: the `cache/` folder, or an entry it skips there. */
  readonly markCache: () => void;
  /** Called when the walk skips an entry under `cache/` (outside `cache/snapshots/`). */
  readonly markSkipped: () => void;
  /** Called with the relative path of a folder that could not be listed ("" for the root). */
  readonly onUnlisted: (rel: string) => void;
}

/**
 * Walk `root` without following links, recording files, links and unreadable directories. Entries
 * under `cache/` are skipped except `cache/snapshots/`, which is walked like everything else.
 */
function walk(root: string, options: WalkOptions): Map<string, EntryKind> {
  const entries = new Map<string, EntryKind>();
  const stack: Array<{ readonly abs: string; readonly rel: string }> = [{ abs: root, rel: "" }];
  while (stack.length > 0) {
    const current = stack.pop() as { abs: string; rel: string };
    let dirents: Dirent<string>[];
    try {
      dirents = readdirSync(current.abs, { withFileTypes: true });
    } catch {
      // A failure is never read as "nothing there": the folder is named, and a subdirectory is
      // also recorded as one unreadable entry.
      options.onUnlisted(current.rel);
      if (current.rel !== "") entries.set(current.rel, "unreadable");
      continue;
    }
    for (const dirent of dirents) {
      const rel = current.rel === "" ? dirent.name : `${current.rel}/${dirent.name}`;
      // The cache directory itself counts as "a cache left" even when empty; a FILE named `cache`
      // is not the cache directory and is compared like any other file.
      const inCache = (rel === "cache" && dirent.isDirectory()) || rel.startsWith("cache/");
      const inSnapshots = rel === "cache/snapshots" || rel.startsWith("cache/snapshots/");
      if (dirent.isDirectory()) {
        if (rel === "cache") options.markCache();
        if (inCache && !inSnapshots && rel !== "cache") {
          options.markCache();
          options.markSkipped();
          continue;
        }
        stack.push({ abs: join(current.abs, dirent.name), rel });
        continue;
      }
      if (inCache && !inSnapshots) {
        options.markCache();
        options.markSkipped();
        continue;
      }
      if (dirent.isSymbolicLink()) {
        entries.set(rel, "link");
        continue;
      }
      entries.set(rel, dirent.isFile() ? "file" : "unreadable");
    }
  }
  return entries;
}

/**
 * Whether the same-named entries in both folders have the same content: file bytes, or link
 * targets for two links. Anything that cannot be read — including a kind mismatch — is NOT the
 * same (OCTX-991: an unreadable file counts as different).
 */
function sameContent(kind: EntryKind, other: EntryKind, oldPath: string, newPath: string): boolean {
  if (kind !== other || kind === "unreadable") return false;
  try {
    if (kind === "link") return readlinkSync(oldPath) === readlinkSync(newPath);
    return readFileSync(oldPath).equals(readFileSync(newPath));
  } catch {
    return false;
  }
}

/** A name fit to print: a part made only of characters that do not show is written as escapes. */
function printable(path: string): string {
  return path
    .split("/")
    .map((part) => {
      const clean = stripAnsiAndControls(part);
      if (clean !== "" || part === "") return clean;
      return Array.from(part, (char) => `\\u${(char.codePointAt(0) as number).toString(16).padStart(4, "0")}`).join("");
    })
    .join("/");
}

/**
 * Render a path list for text: the first five paths, then `and N more` with where to get them all.
 * Each name is sanitized the way every other printed name is (a control character in a file name
 * cannot split the line or paint the terminal); JSON carries the raw names, where JSON escaping
 * applies.
 */
export function formatLeftoverPathList(paths: readonly string[], whereAll = "`--json` lists all"): string {
  const clean = paths.map(printable);
  if (clean.length <= 5) return clean.join(", ");
  return `${clean.slice(0, 5).join(", ")}, and ${clean.length - 5} more (${whereAll})`;
}

const BOTH_EXIST = `both ${LEGACY_DATA_DIRECTORY}/ and ${NEW_DATA_DIRECTORY}/ exist`;

/** The shared first line of the both-folders texts (OCTX-991). */
export const BOTH_FOLDERS_HEAD = `${BOTH_EXIST}; Opum Context uses ${NEW_DATA_DIRECTORY}/ and will not write until ${LEGACY_DATA_DIRECTORY}/ is gone`;

/** The first line when moving `.lore/` away is not yet safe to ask for. */
const BOTH_FOLDERS_TIED_HEAD = `${BOTH_EXIST}, so Opum Context writes nothing`;

/** The by-hand remedy every both-folders refusal and warning points at (OCTX-991). */
export const BOTH_FOLDERS_HINT = `by hand: 1. copy the files that are only in ${LEGACY_DATA_DIRECTORY}/ to the same place in ${NEW_DATA_DIRECTORY}/; don't replace a file that is already there. 2. compare the different ones; keep the ${NEW_DATA_DIRECTORY}/ version unless you changed the old one on purpose. 3. rename ${LEGACY_DATA_DIRECTORY}/ to ${LEGACY_DATA_DIRECTORY}-old, and delete it only when everything works.`;

/** The steps when the new folder holds a broken link where `.lore/` has a file: never keep that one. */
const BROKEN_LINK_HINT = BOTH_FOLDERS_HINT.replace(
  " 3. rename",
  ` Where ${NEW_DATA_DIRECTORY}/ has a broken link, do not keep it over the ${LEGACY_DATA_DIRECTORY}/ file: point it at a real file, or replace it with a copy of the ${LEGACY_DATA_DIRECTORY}/ one. 3. rename`,
);

const TIED_HINT = `by hand: 1. remove nothing. 2. make a copy of the files in both folders somewhere else, following the links. 3. make ${NEW_DATA_DIRECTORY}/ a real folder of its own with your files in it; only then rename ${LEGACY_DATA_DIRECTORY}/ to ${LEGACY_DATA_DIRECTORY}-old.`;

const UNLISTED_HINT =
  "make the folders that could not be listed readable, then run the command again; remove nothing until it can list them all.";

const CHANGED_HINT = "run the command again; remove nothing until it has looked at both folders.";

/** The `input` of a both-folders refusal. A list is absent when nothing was compared. */
export interface BothFoldersInput {
  readonly reason: "both_folders";
  readonly onlyInOld?: readonly string[];
  readonly different?: readonly string[];
  readonly brokenLinks?: readonly string[];
  /** Present and true when the comparison is not complete: empty lists then prove nothing. */
  readonly incomplete?: true;
  readonly links?: readonly FolderLink[];
  readonly relation?: "same" | "inside";
  readonly tied?: readonly TiedPath[];
  readonly unlisted?: readonly string[];
  readonly linksNotFollowed?: readonly string[];
}

export interface LeftoverRefusal {
  /** The multi-line text-mode message. */
  readonly printed: string;
  /** The single-line `--json` message; the lists travel in `input` instead. */
  readonly message: string;
  readonly hint: string;
  readonly input: BothFoldersInput;
  /** Set when `printed` ends in "can be removed". */
  readonly removable?: true;
}

/**
 * The refusal of a write, and of `migrate`, when both folders exist (OCTX-991). `null` is a folder
 * that went away between finding both and looking into them.
 */
export function leftoverWriteText(state: LeftoverFolders | null): LeftoverRefusal {
  if (state === null || state.changed) {
    const fact = "the folders changed while they were looked at; remove nothing";
    return {
      printed: `${BOTH_FOLDERS_TIED_HEAD}\n  ${fact}`,
      message: `${BOTH_FOLDERS_TIED_HEAD}; ${fact}`,
      hint: CHANGED_HINT,
      input: { reason: "both_folders", incomplete: true },
    };
  }
  if (state.tie !== null) {
    const { links, relation } = state.tie;
    return tiedRefusal(tieFacts(state.tie), { links, ...(relation === null ? {} : { relation }) });
  }
  if (state.tied.length > 0) {
    const facts = state.tied.slice(0, 5).map(tiedFact);
    if (state.tied.length > 5) facts.push(`and ${state.tied.length - 5} more (\`--json\` lists all)`);
    return tiedRefusal(facts, {
      tied: state.tied,
      ...(state.unlisted.length === 0 ? {} : { unlisted: state.unlisted }),
    });
  }

  const lines = [BOTH_FOLDERS_HEAD];
  const incomplete = state.unlisted.length > 0;
  if (incomplete) {
    lines.push(`  could not be listed: ${formatLeftoverPathList(state.unlisted)}; remove nothing`);
  }
  if (state.onlyInOld.length > 0) {
    lines.push(
      `  only in ${LEGACY_DATA_DIRECTORY}/ (${state.onlyInOld.length}): ${formatLeftoverPathList(state.onlyInOld)}`,
    );
  }
  if (state.different.length > 0) {
    lines.push(`  different in both (${state.different.length}): ${formatLeftoverPathList(state.different)}`);
  }
  if (state.brokenLinks.length > 0) {
    lines.push(
      `  broken link in ${NEW_DATA_DIRECTORY}/ (${state.brokenLinks.length}): ${formatLeftoverPathList(state.brokenLinks)}`,
    );
  }
  const unmatched = state.onlyInOld.length + state.different.length + state.brokenLinks.length;
  let removable = false;
  if (!incomplete && unmatched === 0) {
    if (state.linksNotFollowed.length > 0) {
      lines.push(
        `${LEGACY_DATA_DIRECTORY}/ holds links that were not followed (${state.linksNotFollowed.length}): ${formatLeftoverPathList(state.linksNotFollowed)}; look at them before you remove anything`,
      );
    } else if (state.hasCache && !state.comparedAny) {
      removable = true;
      lines.push(`${LEGACY_DATA_DIRECTORY}/ holds only a cache and can be removed`);
    } else {
      removable = true;
      const except = state.skippedCache ? ", apart from the cache" : "";
      lines.push(
        `every file in ${LEGACY_DATA_DIRECTORY}/ is also in ${NEW_DATA_DIRECTORY}/ with the same content${except}; ${LEGACY_DATA_DIRECTORY}/ can be removed`,
      );
    }
  }
  return {
    printed: lines.join("\n"),
    message: BOTH_FOLDERS_HEAD,
    ...(removable ? { removable: true as const } : {}),
    hint: incomplete ? UNLISTED_HINT : state.brokenLinks.length > 0 ? BROKEN_LINK_HINT : BOTH_FOLDERS_HINT,
    input: {
      reason: "both_folders",
      onlyInOld: state.onlyInOld,
      different: state.different,
      ...(state.brokenLinks.length === 0 ? {} : { brokenLinks: state.brokenLinks }),
      ...(incomplete ? { incomplete: true as const, unlisted: state.unlisted } : {}),
      ...(state.linksNotFollowed.length === 0 ? {} : { linksNotFollowed: state.linksNotFollowed }),
    },
  };
}

const TIED_FACT: Readonly<Record<TiedPath["how"], string>> = {
  into: `leads into ${LEGACY_DATA_DIRECTORY}/`,
  same: `is one and the same as a file or folder in ${LEGACY_DATA_DIRECTORY}/`,
  unknown: `could not be told apart from what is in ${LEGACY_DATA_DIRECTORY}/`,
};

function tiedFact({ path, how }: TiedPath): string {
  // Doubt about a `.lore/` path is doubt against the OTHER folder.
  const fact =
    how === "unknown" && path.startsWith(`${LEGACY_DATA_DIRECTORY}/`)
      ? `could not be told apart from what is in ${NEW_DATA_DIRECTORY}/`
      : TIED_FACT[how];
  return `${printable(path)} ${fact}`;
}

function tieFacts({ links, relation }: FolderTie): string[] {
  const facts = links.map((link) => `${link.folder} is a link to ${printable(link.target)}`);
  if (relation === "same") facts.push(`${LEGACY_DATA_DIRECTORY}/ and ${NEW_DATA_DIRECTORY}/ are one folder`);
  if (relation === "inside") {
    facts.push(`one of ${LEGACY_DATA_DIRECTORY}/ and ${NEW_DATA_DIRECTORY}/ lies inside the other`);
  }
  return facts;
}

/** The "remove nothing" refusal: what is tied together, and never the steps that move `.lore/`. */
function tiedRefusal(found: readonly string[], input: Omit<BothFoldersInput, "reason">): LeftoverRefusal {
  const facts = [...found, "remove nothing"];
  return {
    printed: [BOTH_FOLDERS_TIED_HEAD, ...facts.map((fact) => `  ${fact}`)].join("\n"),
    message: [BOTH_FOLDERS_TIED_HEAD, ...facts].join("; "),
    hint: TIED_HINT,
    input: { reason: "both_folders", incomplete: true, ...input },
  };
}

/**
 * The one stderr line a READ prints when both folders exist (OCTX-992): the count and the names
 * of the files the read is NOT showing, or, when every name exists in the new folder too, that
 * only names were compared.
 */
export function leftoverReadWarning(state: LeftoverFolders): string {
  const prefix = `warning: ${BOTH_EXIST}; reading ${NEW_DATA_DIRECTORY}/ only`;
  // A failed read's `--json` carries no list, so a cut list names a read that does not fail.
  const whereAll = inStartedName("`opum-context types --json` lists all");
  if (state.unlisted.length > 0) {
    // What the look did find is still true. A locked folder is named once, as not listed.
    const known = state.onlyInOld.filter((rel) => !state.unlisted.includes(folderName(LEGACY_DATA_DIRECTORY, rel)));
    const also =
      known.length === 0
        ? ""
        : `; known to be only in ${LEGACY_DATA_DIRECTORY}/: ${formatLeftoverPathList(known, whereAll)}`;
    return `${prefix}; could not be listed: ${formatLeftoverPathList(state.unlisted)}${also}; remove nothing.`;
  }
  if (state.tie !== null) return `${prefix}; ${[...tieFacts(state.tie), "remove nothing"].join("; ")}.`;
  const caution = "contents and links were not compared, so remove nothing because of this.";
  if (state.onlyInOld.length === 0) {
    return `${prefix}; every name in ${LEGACY_DATA_DIRECTORY}/ is also in ${NEW_DATA_DIRECTORY}/; ${caution}`;
  }
  const count = state.onlyInOld.length;
  const noun = count === 1 ? "file is" : "files are";
  const verb = count === 1 ? "is" : "are";
  const merge = count === 1 ? "Merge it" : "Merge them";
  const list = formatLeftoverPathList(state.onlyInOld, whereAll);
  return `${prefix}. ${count} ${noun} only in ${LEGACY_DATA_DIRECTORY}/ and ${verb} not used: ${list}. ${merge} by hand. ${caution.charAt(0).toUpperCase()}${caution.slice(1)}`;
}

/** The envelope extension key a `--json` read carries when both folders exist (OCTX-992). */
export function leftoverReadKey(state: LeftoverFolders): {
  readonly count: number;
  readonly onlyInOld: readonly string[];
  readonly unlisted?: readonly string[];
  readonly links?: readonly FolderLink[];
  readonly relation?: "same" | "inside";
} {
  const relation = state.tie?.relation ?? null;
  return {
    count: state.onlyInOld.length,
    onlyInOld: state.onlyInOld,
    ...(state.tie === null ? {} : { links: state.tie.links }),
    ...(relation === null ? {} : { relation }),
    ...(state.unlisted.length === 0 ? {} : { unlisted: state.unlisted }),
  };
}
