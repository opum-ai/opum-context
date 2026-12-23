/**
 * The two readings of a bundle root index's declared version, and the refusal of a writing command
 * when they disagree about OKF 0.3 (OCTX-954). `check` reads the declaration leniently; writers read
 * it by the declared version's own rules, so a file that one reads as 0.3 and the other as legacy
 * would be rewritten by rules `check` does not judge it by. Only writing commands call the refusal,
 * before their first write; a reading command never does.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { loadBundleState } from "../core/bundle";
import { tryReadFrontmatter, visibleOkfVersion } from "../core/concept";
import {
  type BundleState,
  type BundleVersionIssue,
  declaresOkfPaths,
  okfCapabilities,
  resolveBundleState,
} from "../core/okf-version";
import { DOCS_DIR } from "../core/scaffold";
import { LoreError } from "../errors";
import { declaredVersionOf, isSymlink } from "./bundle-of";

/** What `check` takes a bundle root's version to be. */
export interface CheckReading {
  readonly state: BundleState;
  readonly issues: readonly BundleVersionIssue[];
  /** The frontmatter could not be parsed, and the version is the one visible in its text. */
  readonly unparsed: boolean;
}

/**
 * `check`'s reading of the root index of the bundle at `absRoot`. `raw` is the text of a regular
 * `index.md`, or `undefined` when the walk found none.
 *
 * @throws whatever the parse or the state load throws for an index `check` cannot take a version from.
 */
export function readVersionAsCheck(absRoot: string, raw: string | undefined): CheckReading {
  if (raw === undefined) {
    if (isSymlink(join(absRoot, "index.md")) && declaresOkfPaths(declaredVersionOf(absRoot))) {
      // The walk skips symlinks; a symlinked root index.md that declares 0.3 is still read by
      // loadBundleState, which refuses a link out of the bundle. Older versions stay unread here.
      return { state: loadBundleState(absRoot), issues: [], unparsed: false };
    }
    return { ...resolveBundleState(null), unparsed: false };
  }
  try {
    return { ...resolveBundleState(tryReadFrontmatter("index.md", raw)), unparsed: false };
  } catch (err) {
    const version = visibleOkfVersion(raw);
    if (!declaresOkfPaths(version)) throw err;
    // The page scan reports the fault itself.
    return { ...resolveBundleState({ okf_version: version }), unparsed: true };
  }
}

/**
 * Refuse to write in the bundle at `docsRoot` when the writer would use another OKF version than
 * `check` does and one of the two is 0.3 or newer.
 *
 * `legacyOnParseError` is for a writer that goes on with the legacy version when the root index
 * cannot be read. Every other writer fails on such an index with its own error, which stands.
 *
 * @throws LoreError `validation` (exit 6).
 */
export function assertWriterSeesCheckVersion(
  docsRoot: string,
  options: { readonly legacyOnParseError?: boolean } = {},
): void {
  const path = join(docsRoot, "index.md");
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch {
    return; // no version to compare with: the writer's own handling of the index applies
  }
  let check: CheckReading;
  try {
    check = readVersionAsCheck(docsRoot, isSymlink(path) ? undefined : raw);
  } catch {
    // `check` fails on this index, so it takes no version from it. One declared 0.3 or newer between
    // the fences must still not be written by the legacy rules.
    const declared = declaredBetweenFences(raw);
    if (!declaresOkfPaths(declared)) return;
    check = { ...resolveBundleState({ okf_version: declared }), unparsed: false };
  }
  let writer: BundleState["okfVersion"];
  try {
    writer = loadBundleState(docsRoot).okfVersion;
  } catch (err) {
    if (!(err instanceof LoreError) || (check.unparsed && options.legacyOnParseError !== true)) return;
    writer = resolveBundleState(null).state.okfVersion;
  }
  const seen = check.state.okfVersion;
  if (writer === seen || !(okfCapabilities(writer).exactFences || okfCapabilities(seen).exactFences)) return;

  const display = `${DOCS_DIR}/index.md`;
  const line = faultyLine(raw);
  throw new LoreError(
    "validation",
    `${display}: its first lines hide the declared version (\`check\` reads OKF ${seen}, this command would use ${writer})`,
    `${display} must begin with \`---\`, without a blank line, a space or an indent before or after it` +
      (line === undefined ? "" : ` (see line ${line})`),
    { path: display, ...(line === undefined ? {} : { line }) },
  );
}

/** The version declared between the first two `---` lines, however they are spaced. */
function declaredBetweenFences(raw: string): string | undefined {
  const block = raw.replace(/^\uFEFF+/, "").split(/^[ \t]*---[ \t]*\r?$/m)[1];
  return block === undefined ? undefined : visibleOkfVersion(`---\n${block.trim()}\n---\n`);
}

/** The line to name in the refusal: a first line that is no fence, else an inexact closing fence. */
function faultyLine(raw: string): number | undefined {
  const lines = raw.replace(/^\uFEFF+/, "").split(/\r\n?|\n/);
  if (lines[0] !== "---") return 1;
  const closing = lines.findIndex((text, index) => index > 0 && text.trim() === "---");
  return closing > 0 && lines[closing] !== "---" ? closing + 1 : undefined;
}
