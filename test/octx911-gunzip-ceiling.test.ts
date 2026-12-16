import { expect, test } from "bun:test";

import {
  GUNZIP_CEILING_BYTES,
  LARGEST_PLATFORM_TARBALL_UNCOMPRESSED_BYTES,
  PLATFORM_TARBALL_UNCOMPRESSED_BYTES,
} from "../scripts/candidate-receipt.mjs";

/**
 * OCTX-911: the 256 MiB gunzip ceiling in scripts/candidate-receipt.mjs must keep at least 2x
 * headroom over the largest measured real platform tarball. The measurement (release run
 * 48909340295, 2026-12-12; see the comment beside GUNZIP_CEILING_BYTES) is recorded in the script,
 * and this test is the guard:
 *
 * - it fails when the recorded largest platform tarball comes within 2x of the ceiling (above
 *   128 MiB for the 256 MiB ceiling); and
 * - it fails when the ceiling is no longer at least 2x that measurement.
 *
 * Both failure arms were mutated and observed red (largest 134,217,729; ceiling 250,292,223).
 */

const MIB = 2 ** 20;
/** Half the 256 MiB ceiling: a measurement above this leaves less than 2x headroom. */
const TWO_X_LIMIT_BYTES = 128 * MIB;
const RELEASE_PLATFORMS = ["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64", "win32-arm64", "win32-x64"];

test("OCTX-911: all six release platforms, win32 included, carry a recorded measured size", () => {
  expect(Object.keys(PLATFORM_TARBALL_UNCOMPRESSED_BYTES).sort()).toEqual(RELEASE_PLATFORMS);
  for (const platform of RELEASE_PLATFORMS) {
    const bytes = PLATFORM_TARBALL_UNCOMPRESSED_BYTES[platform];
    expect(Number.isSafeInteger(bytes), platform).toBe(true);
    expect(bytes, platform).toBeGreaterThan(0);
  }
  expect(Math.max(...Object.values(PLATFORM_TARBALL_UNCOMPRESSED_BYTES))).toBe(
    LARGEST_PLATFORM_TARBALL_UNCOMPRESSED_BYTES,
  );
  expect(PLATFORM_TARBALL_UNCOMPRESSED_BYTES["linux-x64"]).toBe(LARGEST_PLATFORM_TARBALL_UNCOMPRESSED_BYTES);
});

test("OCTX-911: the largest measured platform tarball keeps 2x headroom under the gunzip ceiling", () => {
  const largest = LARGEST_PLATFORM_TARBALL_UNCOMPRESSED_BYTES;
  // Failure arm 1: within 2x of the 256 MiB ceiling means above 128 MiB.
  expect(largest).toBeLessThanOrEqual(TWO_X_LIMIT_BYTES);
  // Failure arm 2: the ceiling must stay at least 2x the measurement.
  expect(GUNZIP_CEILING_BYTES).toBeGreaterThanOrEqual(2 * largest);
});
