/**
 * concept-summary.ts — the one rule for the frontmatter key that holds a concept's one-line summary.
 *
 * OKF 0.3 names the key `description` (§4.1), while `summary` is Lore's older key and is only read
 * as a 0.3 fallback, never written. Both values go through {@link frontmatterText} with the bundle
 * version, so on 0.3 a value that is not text is absent rather than shown as converted text.
 */

import { frontmatterText } from "./bundle";
import { type OkfVersion, okfCapabilities } from "./okf-version";

/** A concept's one-line summary for `version`: `description` then `summary` on 0.3, else `summary`. */
export function conceptSummary(frontmatter: Record<string, unknown>, version: OkfVersion): string | undefined {
  const summary = frontmatterText(frontmatter.summary, version);
  return okfCapabilities(version).summaryKey === "description"
    ? (frontmatterText(frontmatter.description, version) ?? summary)
    : summary;
}
