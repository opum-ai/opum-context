/**
 * record-okf-old-answers.ts — regenerate the committed golden recording what `lore` answers and
 * writes for old OKF bundles (`test/fixtures/okf-old-bundles/answers.json`).
 *
 * Run manually:
 *
 * ```sh
 * bun run test/support/record-okf-old-answers.ts
 * ```
 *
 * A difference from the committed golden means behaviour for an old bundle changed; that needs a
 * decision, not a new recording. Pass an output path to write somewhere else (used to record from
 * the base source in a temporary checkout).
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  OKF_OLD_ANSWER_BUNDLES,
  OKF_OLD_ANSWER_CASES,
  OKF_UNREADABLE_CASES,
  OKF_UNREADABLE_ROOTS,
  type OkfOldAnswerBundle,
  type OkfOldAnswerCase,
  type OkfUnreadableCase,
  type OkfUnreadableRoot,
  type RecordedAnswer,
  recordOkfOldAnswer,
  recordOkfUnreadableAnswer,
} from "./okf-old-answers";

/** The golden shape: bundle variant or unreadable root -> command case -> recorded answer. */
export type OkfOldAnswersGolden = Record<OkfOldAnswerBundle, Record<OkfOldAnswerCase, RecordedAnswer>> &
  Record<OkfUnreadableRoot, Record<OkfUnreadableCase, RecordedAnswer>>;

/** Canonical golden bytes: 2-space JSON with one final newline. */
export function canonicalAnswerGoldenJson(golden: OkfOldAnswersGolden): string {
  return `${JSON.stringify(golden, null, 2)}\n`;
}

async function recordBundle(bundle: OkfOldAnswerBundle): Promise<Record<OkfOldAnswerCase, RecordedAnswer>> {
  const entries: [OkfOldAnswerCase, RecordedAnswer][] = [];
  for (const commandCase of OKF_OLD_ANSWER_CASES) {
    entries.push([commandCase, await recordOkfOldAnswer(bundle, commandCase)]);
  }
  return Object.fromEntries(entries) as Record<OkfOldAnswerCase, RecordedAnswer>;
}

async function recordUnreadable(variant: OkfUnreadableRoot): Promise<Record<OkfUnreadableCase, RecordedAnswer>> {
  const entries: [OkfUnreadableCase, RecordedAnswer][] = [];
  for (const commandCase of OKF_UNREADABLE_CASES) {
    entries.push([commandCase, await recordOkfUnreadableAnswer(variant, commandCase)]);
  }
  return Object.fromEntries(entries) as Record<OkfUnreadableCase, RecordedAnswer>;
}

async function main(): Promise<void> {
  const entries: [string, Record<string, RecordedAnswer>][] = [];
  for (const bundle of OKF_OLD_ANSWER_BUNDLES) {
    entries.push([bundle, await recordBundle(bundle)]);
    console.log(`recorded ${bundle}`);
  }
  for (const variant of OKF_UNREADABLE_ROOTS) {
    entries.push([variant, await recordUnreadable(variant)]);
    console.log(`recorded ${variant}`);
  }
  const golden = Object.fromEntries(entries) as OkfOldAnswersGolden;
  const outputPath = process.argv[2] ?? join(import.meta.dir, "..", "fixtures", "okf-old-bundles", "answers.json");
  mkdirSync(join(outputPath, ".."), { recursive: true });
  writeFileSync(outputPath, canonicalAnswerGoldenJson(golden));
  console.log(`wrote ${outputPath}`);
}

if (import.meta.main) {
  await main();
}
