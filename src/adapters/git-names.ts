/**
 * How git compares a file name read from the disk with the name it reports. On macOS, with
 * `core.precomposeunicode` true, git composes names; everywhere else two spellings are two files.
 * Shared by the ignored-files question (commands/discover) and the Backlog migration (core/migrate).
 */

/** Whether git composes names here. `setting` answers a boolean git setting and is asked on macOS only. */
export function composesNames(setting: (key: string) => boolean): boolean {
  // Only git on macOS composes names; elsewhere it ignores the setting.
  return process.platform === "darwin" && setting("core.precomposeunicode");
}

/** The form in which git reads `path` from disk. */
export function gitComposed(path: string, composes: boolean): string {
  return composes ? path.normalize("NFC") : path;
}

/** Whether composing could change how `path` compares: it has a character outside ASCII. */
export function hasNonAscii(path: string): boolean {
  return /[\u0080-\uffff]/.test(path);
}

/** The files and folders git ignores, keyed as `walkFiles` keys them. */
export interface IgnoredEntries {
  /** Whether git ignores the file (or link) at `rel`. */
  readonly ignoresFile: (rel: string) => boolean;
  /** Whether git ignores the folder at `rel` as a whole. */
  readonly ignoresFolder: (rel: string) => boolean;
}

/** `entries` are git's names: a file as its path, a wholly-ignored folder as `<path>/`. */
export function ignoredEntries(entries: Iterable<string>, composes: boolean): IgnoredEntries {
  const known = new Set<string>();
  for (const entry of entries) known.add(gitComposed(entry, composes));
  const ignores = (path: string): boolean => known.has(gitComposed(path, composes));
  return {
    ignoresFile: ignores,
    ignoresFolder: (rel) => ignores(`${rel}/`),
  };
}
