/**
 * okf-old-bundles.test.ts — replay the recorded bytes old OKF bundles are written with.
 *
 * A committed golden (`test/fixtures/okf-old-bundles/golden.json`) records what `sync`, `rename`,
 * `supersede`, `link` and `new` write on OKF 0.2, OKF 0.1 and versionless bundles. Any difference
 * means the behaviour for an old bundle changed and needs a decision, not a new recording.
 */

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  OKF_OLD_BUNDLES,
  OKF_OLD_COMMANDS,
  type OkfOldBundle,
  type OkfOldCommand,
  type RecordedFiles,
  recordOkfOldBundle,
} from "./support/okf-old-bundles";

type Golden = Record<OkfOldBundle, Record<OkfOldCommand, RecordedFiles>>;

const GOLDEN_PATH = join(import.meta.dir, "fixtures", "okf-old-bundles", "golden.json");
const golden = JSON.parse(readFileSync(GOLDEN_PATH, "utf8")) as Golden;

describe("okf-old-bundles", () => {
  for (const bundle of OKF_OLD_BUNDLES) {
    for (const command of OKF_OLD_COMMANDS) {
      test(`${command} on ${bundle} writes the recorded bytes`, async () => {
        const actual = await recordOkfOldBundle(bundle, command);
        expect(actual).toEqual(golden[bundle][command]);
      });
    }
  }

  test("the recording covers 3 bundles and 5 commands and no case is empty", () => {
    expect(OKF_OLD_BUNDLES).toHaveLength(3);
    expect(OKF_OLD_COMMANDS).toHaveLength(5);
    expect(Object.keys(golden)).toEqual([...OKF_OLD_BUNDLES]);
    for (const bundle of OKF_OLD_BUNDLES) {
      expect(Object.keys(golden[bundle])).toEqual([...OKF_OLD_COMMANDS]);
      for (const command of OKF_OLD_COMMANDS) {
        expect(Object.keys(golden[bundle][command]).length).toBeGreaterThan(0);
      }
    }
  });
});
