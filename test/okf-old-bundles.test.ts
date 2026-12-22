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
import { OKF_OLD_CHECK_CASES, type OkfOldCheckGolden, recordOkfOldCheck } from "./support/okf-old-check";

const CHECK_PATH = join(import.meta.dir, "fixtures", "okf-old-bundles", "check.json");
const checkGolden = JSON.parse(readFileSync(CHECK_PATH, "utf8")) as OkfOldCheckGolden;

describe("okf-old-bundles: check", () => {
  for (const bundle of OKF_OLD_BUNDLES) {
    for (const kind of OKF_OLD_CHECK_CASES) {
      // Creating a symbolic link needs a privilege on Windows.
      test.skipIf(kind === "symlinked-root-index" && process.platform === "win32")(
        `check on ${bundle}, ${kind}: text, exit code and JSON are as recorded`,
        async () => {
          expect(await recordOkfOldCheck(bundle, kind)).toEqual(checkGolden[bundle][kind]);
        },
      );
    }
  }

  test("the recording covers every case of every bundle", () => {
    expect(OKF_OLD_CHECK_CASES).toHaveLength(6);
    expect(Object.keys(checkGolden)).toEqual([...OKF_OLD_BUNDLES]);
    for (const bundle of OKF_OLD_BUNDLES) {
      expect(Object.keys(checkGolden[bundle])).toEqual([...OKF_OLD_CHECK_CASES]);
    }
  });
});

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

  test("the recording shows rename leaving sources alone on 0.1 and none, and rewriting it on 0.2", () => {
    const sourcesOf = (bundle: OkfOldBundle): string => {
      const story = golden[bundle].rename["stories/bulk.md"];
      expect(typeof story).toBe("string");
      const match = (story as string).match(/^sources:\n(?:[ ].*\n)*/m);
      expect(match).not.toBeNull();
      return (match as RegExpMatchArray)[0];
    };
    for (const bundle of ["0.1", "none"] as const) {
      const sources = sourcesOf(bundle);
      expect(sources).toContain("  - resource: ../reference/orders.md\n");
      expect(sources).not.toContain("sales-orders");
    }
    const sources02 = sourcesOf("0.2");
    expect(sources02).toContain("  - resource: reference/sales-orders\n");
    expect(sources02).not.toContain("../reference/orders.md");
  });

  test("the recording shows supersede rewriting a link on every bundle", () => {
    for (const bundle of OKF_OLD_BUNDLES) {
      const orders = golden[bundle].supersede["reference/orders.md"];
      expect(typeof orders).toBe("string");
      expect(orders as string).toContain("[the old decision](../adr/0002-new.md)");
      expect(orders as string).not.toContain("../adr/0001-old.md");
    }
  });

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
