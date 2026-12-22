/**
 * commands/spaced-fence.ts — one home for the three spaced-opening-fence helpers shared by
 * `sync` and `link`/`unlink`: the refusal, the bundle warning, and the by-id lookup.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type BundleGraph, walkMarkdown } from "../core/bundle";
import { hasSpacedOpeningFence, idFromPath } from "../core/concept";
import { okfCapabilities } from "../core/okf-version";
import { DOCS_DIR } from "../core/scaffold";
import { LoreError, type WarningCollector } from "../errors";

/** The validation refusal for a page whose opening `---` line has a space after it (OKF 0.3). */
export function spacedFenceError(displayPath: string): LoreError {
  return new LoreError(
    "validation",
    `frontmatter in ${displayPath} has a space after the opening \`---\` line`,
    "remove the space after the opening `---` on line 1, then run the command again",
    { path: displayPath, line: 1 },
  );
}

/**
 * Warn about every non-concept markdown page whose opening `---` line has a space after it. Only
 * OKF 0.3 (exact fences) reaches the warning; `consequence` names what the calling command does
 * with the page, so the warning never claims more than is true for that page.
 */
export function warnSpacedFencePages(
  docsRoot: string,
  graph: BundleGraph,
  advisories: WarningCollector,
  consequence: (rel: string, raw: string) => string,
): void {
  const caps = okfCapabilities(graph.state.okfVersion);
  if (!caps.exactFences) return;
  for (const rel of walkMarkdown(docsRoot, undefined, caps.dotPathsAreBundle)) {
    if (graph.concepts.has(idFromPath(rel))) continue;
    let raw: string;
    try {
      raw = readFileSync(join(docsRoot, rel), "utf8");
    } catch {
      continue;
    }
    if (!hasSpacedOpeningFence(raw)) continue;
    advisories.add(
      `${DOCS_DIR}/${rel}: the opening \`---\` line has a space after it; an OKF 0.3 page opens with exactly \`---\`, ${consequence(rel, raw)}`,
    );
  }
}

/** The spaced-fence refusal for an id that did not resolve, when its file on disk has the space. */
export function spacedFenceTargetError(docsRoot: string, id: string): LoreError | null {
  const display = `${DOCS_DIR}/${id}.md`;
  try {
    const raw = readFileSync(join(docsRoot, `${id}.md`), "utf8");
    return hasSpacedOpeningFence(raw) ? spacedFenceError(display) : null;
  } catch {
    return null;
  }
}
