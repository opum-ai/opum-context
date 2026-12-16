import { afterAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { readPackedManifest } from "../scripts/candidate-receipt.mjs";

/**
 * OCTX-907 addendum 2: the strict reader must run on REAL `npm pack` output in the per-PR gate,
 * not only over a synthesised fixture, so a long-name or pax shape in real output is caught
 * before candidate time. The root and the alias are the two real packages whose published file
 * list exists in a source checkout (the platform packages' bin/ is built at release and is not
 * committed, so there is nothing here to pack for them).
 */

const made: string[] = [];
afterAll(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
});

function pack(directory: string): string {
  const out = mkdtempSync(join(tmpdir(), "octx907-real-pack-"));
  // A live npm writes its cache under ~/.npm; the OCTX-870 preload fails the CI test run if
  // ~/.npm changes during it. Point the cache at a temp dir outside the repository (never a
  // TMPDIR inside it: `npm prefix` walks up to the package root).
  const cache = mkdtempSync(join(tmpdir(), "octx907-real-pack-cache-"));
  made.push(out, cache);
  const npm = process.platform === "win32" ? "npm.cmd" : "npm";
  const run = spawnSync(npm, ["pack", "--ignore-scripts", "--pack-destination", out, directory], {
    encoding: "utf8",
    shell: process.platform === "win32",
    env: { ...process.env, npm_config_cache: cache },
  });
  expect(run.status, `${run.stdout}\n${run.stderr}`).toBe(0);
  const tarballs = readdirSync(out).filter((file) => file.endsWith(".tgz"));
  expect(tarballs).toHaveLength(1);
  return join(out, tarballs[0] as string);
}

test("the strict reader accepts the REAL npm pack of the root launcher", () => {
  const manifest = readPackedManifest(readFileSync(pack(".")));
  expect(manifest.name).toBe("@opum-ai/context");
  expect(manifest.version).toBe(JSON.parse(readFileSync(join(import.meta.dir, "..", "package.json"), "utf8")).version);
});

test("the strict reader accepts the REAL npm pack of the alias", () => {
  // `./npm/lore-alias`, never `npm/lore-alias`: a bare `owner/repo` is a GitHub shorthand to
  // npm pack and fails EALLOWGIT (the release workflow carries the same warning).
  const manifest = readPackedManifest(readFileSync(pack("./npm/lore-alias")));
  expect(manifest.name).toBe("@opum-ai/lore");
  expect(manifest.version).toBe(JSON.parse(readFileSync(join(import.meta.dir, "..", "package.json"), "utf8")).version);
});
