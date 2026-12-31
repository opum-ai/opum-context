/**
 * commands/page-guard.ts — the shared check that a page still holds the raw bytes a command read
 * before it computes and writes new ones (OCTX-1013).
 *
 * `sync`, `link`, `unlink` and `rename` read pages, may wait on a tracker or git, then write bytes
 * computed from what they read. Comparing the raw bytes immediately before the first write keeps a
 * concurrent edit from being overwritten: a difference is a `conflict` (exit 5) and nothing is
 * written. Raw bytes, not decoded text, so a change that decodes to the same string is still seen.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join, posix } from "node:path";
import { DOCS_DIR } from "../core/scaffold";
import { LoreError } from "../errors";

/** The RAW bytes at `abs`, or `undefined` when the file is absent (including below a non-folder path). */
export function rawBytesIfPresent(abs: string): Buffer | undefined {
  try {
    return readFileSync(abs);
  } catch (cause) {
    const code = (cause as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return undefined;
    throw cause;
  }
}

/** An entry in the same folder whose name differs from `path`'s only in case, if one exists. */
function caseTwin(docsRoot: string, path: string): string | undefined {
  const dir = posix.dirname(path);
  const base = posix.basename(path);
  const absDir = dir === "." ? docsRoot : join(docsRoot, dir);
  let names: string[];
  try {
    names = readdirSync(absDir);
  } catch {
    return undefined;
  }
  const lower = base.toLowerCase();
  const twin = names.find((name) => name !== base && name.toLowerCase() === lower);
  if (twin === undefined) return undefined;
  return dir === "." ? twin : `${dir}/${twin}`;
}

/**
 * Refuse a page whose raw bytes are not valid UTF-8 text, before a text rewrite replaces the
 * undecodable sequences with U+FFFD. `bytes` is `undefined` for a page that does not exist yet.
 */
export function assertPageIsUtf8Text(rel: string, bytes: Buffer | undefined, command: string): void {
  if (bytes === undefined || Buffer.from(bytes.toString("utf8"), "utf8").equals(bytes)) return;
  const hint = `save ${rel} as UTF-8 in your editor, then run ${command} again`;
  throw new LoreError("validation", `${rel} isn't UTF-8 text; nothing was written — ${hint}.`, hint, { path: rel });
}

/** Characters a page path can carry in a printed command without quoting. */
const PLAIN_PATH = /^[A-Za-z0-9_./:@%+,=-]+$/u;
/**
 * Characters that cannot be shown safely inside single quotes in both plain and JSON output:
 * single quotes end the quoting, double quotes and backslashes are escaped by JSON, and control
 * characters cannot be copied. A path holding one gets the rename sentence and no command.
 */
const UNPRINTABLE_PATH = /['\u2018-\u201B"\\`\p{Cc}]/u;

/**
 * The next step printed when a page stands in the place of another: a `git mv` command, with a
 * path in single quotes unless it holds only plain characters, or the sentence `rename <from> to
 * <to>` when a path holds a character that cannot be quoted safely in both plain and JSON text.
 * `command` is null in the latter case.
 */
export function renameStep(from: string, to: string): { readonly command: string | null; readonly text: string } {
  if (UNPRINTABLE_PATH.test(from) || UNPRINTABLE_PATH.test(to)) {
    return { command: null, text: `rename ${from} to ${to}` };
  }
  const quote = (path: string): string => (PLAIN_PATH.test(path) ? path : `'${path}'`);
  const command = `git mv ${quote(from)} ${quote(to)}`;
  return { command, text: `run \`${command}\`` };
}

/**
 * Compare each bundle-relative `path` with the raw `bytes` it was computed from (`undefined` when it
 * was absent). On a difference, throw a `conflict` naming the page, before anything is written.
 */
export function assertPagesUnchanged(
  docsRoot: string,
  expected: ReadonlyMap<string, Buffer | undefined>,
  command: string,
): void {
  for (const [path, bytes] of expected) {
    const rel = `${DOCS_DIR}/${path}`;
    const current = rawBytesIfPresent(join(docsRoot, path));
    const unchanged = bytes === undefined ? current === undefined : current?.equals(bytes) === true;
    if (unchanged) continue;
    if (bytes === undefined && current !== undefined) {
      const twin = caseTwin(docsRoot, path);
      if (twin !== undefined) {
        const twinRel = `${DOCS_DIR}/${twin}`;
        const base = posix.basename(path);
        const remedy = renameStep(twinRel, rel);
        throw new LoreError(
          "conflict",
          `${twinRel} stands in the place of ${base} on this disk (${rel}); nothing was written — ${remedy.text}, then run ${command} again.`,
          `${remedy.text}, then run ${command} again`,
          { path: rel },
        );
      }
    }
    throw new LoreError(
      "conflict",
      `${rel} changed while ${command} was running; nothing was written — run ${command} again.`,
      `run ${command} again`,
      { path: rel },
    );
  }
}
