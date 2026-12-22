/**
 * record-okf-old-bundles.ts — regenerate the committed golden that records how old OKF bundles
 * are written (`test/fixtures/okf-old-bundles/golden.json`).
 *
 * Run manually:
 *
 * ```sh
 * bun run test/support/record-okf-old-bundles.ts
 * ```
 *
 * It runs each of the five commands against the three old-bundle variants in fresh temporary
 * directories and writes the changed files as 2-space JSON with keys in a fixed order and one
 * final newline. A difference from the committed golden means behaviour for an old bundle
 * changed; that needs a decision, not a new recording.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  OKF_OLD_BUNDLES,
  OKF_OLD_COMMANDS,
  type OkfOldBundle,
  type OkfOldCommand,
  type RecordedFiles,
  recordOkfOldBundle,
} from "./okf-old-bundles";

/** The golden shape: bundle variant -> command -> changed docs/ files. */
export type OkfOldBundlesGolden = Record<OkfOldBundle, Record<OkfOldCommand, RecordedFiles>>;

/** Canonical golden bytes: 2-space JSON with one final newline. */
export function canonicalGoldenJson(golden: OkfOldBundlesGolden): string {
  return `${JSON.stringify(golden, null, 2)}\n`;
}

async function recordBundle(bundle: OkfOldBundle): Promise<Record<OkfOldCommand, RecordedFiles>> {
  const entries: [OkfOldCommand, RecordedFiles][] = [];
  for (const command of OKF_OLD_COMMANDS) {
    entries.push([command, await recordOkfOldBundle(bundle, command)]);
  }
  return Object.fromEntries(entries) as Record<OkfOldCommand, RecordedFiles>;
}

async function main(): Promise<void> {
  const entries: [OkfOldBundle, Record<OkfOldCommand, RecordedFiles>][] = [];
  for (const bundle of OKF_OLD_BUNDLES) {
    entries.push([bundle, await recordBundle(bundle)]);
    console.log(`recorded ${bundle}`);
  }
  const golden = Object.fromEntries(entries) as OkfOldBundlesGolden;
  const fixturesDir = join(import.meta.dir, "..", "fixtures", "okf-old-bundles");
  mkdirSync(fixturesDir, { recursive: true });
  const goldenPath = join(fixturesDir, "golden.json");
  writeFileSync(goldenPath, canonicalGoldenJson(golden));
  console.log(`wrote ${goldenPath}`);
}

if (import.meta.main) {
  await main();
}
