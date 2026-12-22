/**
 * okf-old-bundles-output.test.ts — old bundles print what 2e83685 printed.
 *
 * `golden.json` pins the bytes old bundles are written with. This pins the command output too:
 * stdout, stderr, JSON and exit code of sync (twice), sync --dry-run, sync --fail-on-drop, link and
 * unlink on OKF 0.1/0.2/versionless bundles, and on 0.2 bundles with rewritten or shallow history.
 * The recording was taken with the source of 2e83685 and any difference is a changed behaviour.
 */

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  OLD_BUNDLE_OUTPUT_COMMANDS,
  OLD_BUNDLE_OUTPUT_SCENARIOS,
  type RecordedOldBundleOutputs,
  recordOldBundleOutputs,
} from "./support/okf-old-bundles-output";

const GOLDEN_PATH = join(import.meta.dir, "fixtures", "okf-old-bundles", "output-golden.json");

describe("okf-old-bundles output", () => {
  test("sync, link and unlink print the output recorded with the base source", async () => {
    const golden = JSON.parse(readFileSync(GOLDEN_PATH, "utf8")) as RecordedOldBundleOutputs;
    const actual = await recordOldBundleOutputs();
    expect(Object.keys(golden)).toEqual([...OLD_BUNDLE_OUTPUT_SCENARIOS]);
    for (const scenario of OLD_BUNDLE_OUTPUT_SCENARIOS) {
      expect(Object.keys(golden[scenario])).toEqual([...OLD_BUNDLE_OUTPUT_COMMANDS]);
    }
    expect(actual).toEqual(golden);
  }, 120_000);
});
