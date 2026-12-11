// OCTX-870 (fleet finding 8). This file deliberately does NOT import test/preload-symlink-guard.ts:
// it proves the preload was installed BEFORE test modules load by reading the marker the preload
// sets, and that bunfig.toml still lists it. A preload that silently fails to run is RED here,
// which is the one thing a test file that imports the preload's helpers cannot prove.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// Captured at MODULE TOP, before any test in this file runs: a marker set later (by another test
// module) cannot satisfy this capture, so it proves the preload ran before test modules loaded.
const markerAtModuleLoad = (globalThis as any)[Symbol.for("octx.preload-guard")];

describe("the global test preload is installed before any test module", () => {
  test("the preload's globalThis marker was already set at module load", () => {
    expect(markerAtModuleLoad).toBe(true);
    expect((globalThis as any)[Symbol.for("octx.preload-guard")]).toBe(true);
  });

  test("bunfig.toml lists test/preload-symlink-guard.ts in [test] preload", () => {
    const bunfig = readFileSync(join(import.meta.dir, "..", "bunfig.toml"), "utf8");
    expect(bunfig).toMatch(/^\s*preload\s*=\s*\[[^\]]*"\.\/test\/preload-symlink-guard\.ts"[^\]]*\]/m);
  });
});
