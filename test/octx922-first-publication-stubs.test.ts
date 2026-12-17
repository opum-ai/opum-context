import { afterAll, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  assertFileList,
  LAUNCHER_BIN_PATH,
  LAUNCHER_NOTICE,
  pack,
  readStub,
  STUB_DIRECTORIES,
  type Stub,
} from "../scripts/pack-first-publication-stubs.mjs";
import { PLATFORMS } from "../scripts/pair-receipt.mjs";

/**
 * Fleet finding 9: pack() runs a real host `npm pack`, which inherits the
 * environment, and nothing in this file names npm, so a string sweep misses
 * it. Point the child npm at a cache under tmpdir rather than ~/.npm, and put
 * the environment back afterwards.
 */
const npmCache = mkdtempSync(join(tmpdir(), "octx922-npm-cache-"));
const priorNpmCache = process.env.npm_config_cache;
const priorNotifier = process.env.npm_config_update_notifier;
process.env.npm_config_cache = npmCache;
process.env.npm_config_update_notifier = "false";
afterAll(async () => {
  if (priorNpmCache === undefined) delete process.env.npm_config_cache;
  else process.env.npm_config_cache = priorNpmCache;
  if (priorNotifier === undefined) delete process.env.npm_config_update_notifier;
  else process.env.npm_config_update_notifier = priorNotifier;
  await rm(npmCache, { recursive: true, force: true });
});

/**
 * OCTX-922, from the Opus security review of opum-ai/opum-tasks#28 (F2) and the
 * shape of the opum-context release set (DEC-325 (a2)): the packer must refuse
 * a stub that carries a lifecycle `scripts` hook, dependencies or a file the
 * reservation does not name, so the hash it prints describes the reviewed bytes
 * and nothing else. The control cases below go RED on purpose; the committed
 * stubs must stay GREEN.
 */

const ROOT = join(import.meta.dir, "..");
const STUBS_ROOT = join(ROOT, "release", "first-publication", "stubs");

/** Writes one fixture stub root and returns it. */
async function fixtureRoot(directory: string, files: Record<string, string>): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "opum-context-stub-fixture-"));
  await mkdir(join(root, directory), { recursive: true });
  for (const [name, contents] of Object.entries(files)) await writeFile(join(root, directory, name), contents);
  return root;
}

const PLATFORM_MANIFEST = JSON.stringify({
  name: "@opum-ai/context-linux-x64",
  version: "0.0.0",
});

test("STUB_DIRECTORIES is the seven DEC-325 (a2) names, platforms first, launcher last", () => {
  expect(STUB_DIRECTORIES).toEqual([...PLATFORMS.map((platform) => `context-${platform}`), "context"]);
  expect([...PLATFORMS].sort()).toEqual([
    "darwin-arm64",
    "darwin-x64",
    "linux-arm64",
    "linux-x64",
    "win32-arm64",
    "win32-x64",
  ]);
  expect(STUB_DIRECTORIES).toHaveLength(7);
});

test("the committed stubs pass the reservation checks and pack to exactly their expected files", async () => {
  const destination = await mkdtemp(join(tmpdir(), "opum-context-stub-green-"));
  try {
    for (const directory of STUB_DIRECTORIES) {
      const stub = await readStub(directory);
      const packed = await pack(stub, destination);
      expect([...packed.files].sort()).toEqual([...stub.expectedFiles].sort());
      expect(packed.integrity.startsWith("sha512-")).toBe(true);
    }
  } finally {
    await rm(destination, { recursive: true, force: true });
  }
}, 180_000);

test("the launcher stub bin prints the DEC-325 not-released line and exits 1", () => {
  const bin = join(STUBS_ROOT, "context", LAUNCHER_BIN_PATH);
  const result = Bun.spawnSync(["node", bin], { stdout: "pipe", stderr: "pipe" });
  expect(result.exitCode).toBe(1);
  expect(result.stdout.toString("utf8")).toBe("");
  expect(result.stderr.toString("utf8")).toBe(`${LAUNCHER_NOTICE}\n`);
  expect(LAUNCHER_NOTICE).toBe("not released yet; install @opum-ai/lore");
});

test("a stub declaring a lifecycle script is refused before anything is packed", async () => {
  const root = await fixtureRoot("context-linux-x64", {
    "package.json": JSON.stringify({
      name: "@opum-ai/context-linux-x64",
      version: "0.0.0",
      scripts: { postinstall: "echo not-a-stub" },
    }),
    "README.md": "# fixture\n",
  });
  try {
    await expect(readStub("context-linux-x64", { stubRoot: root })).rejects.toThrow(/scripts must be absent/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("an empty scripts object is refused too: the key itself is the defect", async () => {
  const root = await fixtureRoot("context-linux-x64", {
    "package.json": JSON.stringify({
      name: "@opum-ai/context-linux-x64",
      version: "0.0.0",
      scripts: {},
    }),
    "README.md": "# fixture\n",
  });
  try {
    await expect(readStub("context-linux-x64", { stubRoot: root })).rejects.toThrow(/scripts must be absent/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a launcher declaring dependencies or optionalDependencies is refused", async () => {
  for (const field of ["dependencies", "optionalDependencies"] as const) {
    const root = await fixtureRoot("context", {
      "package.json": JSON.stringify({
        name: "@opum-ai/context",
        version: "0.0.0",
        [field]: { "@opum-ai/lore": "1.0.0" },
      }),
      "README.md": "# fixture\n",
    });
    try {
      await expect(readStub("context", { stubRoot: root })).rejects.toThrow(new RegExp(`${field} must be absent`));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
});

test("a stub carrying an extra file is refused when it is packed", async () => {
  const root = await fixtureRoot("context-linux-x64", {
    "package.json": PLATFORM_MANIFEST,
    "README.md": "# fixture\n",
    "extra.txt": "must not ship\n",
  });
  const destination = await mkdtemp(join(tmpdir(), "opum-context-stub-red-"));
  try {
    const stub = await readStub("context-linux-x64", { stubRoot: root });
    await expect(pack(stub, destination)).rejects.toThrow(/expected exactly/);
  } finally {
    await rm(destination, { recursive: true, force: true });
    await rm(root, { recursive: true, force: true });
  }
}, 60_000);

test("the file-list assertion names the file it did not expect", () => {
  const stub: Stub = {
    directory: "context-linux-x64",
    path: "/fixture",
    name: "@opum-ai/context-linux-x64",
    version: "0.0.0",
    notice: "not released yet",
    expectedFiles: ["README.md", "package.json"],
  };
  expect(() => assertFileList(stub, ["README.md", "package.json", "extra.txt"])).toThrow(/extra\.txt/);
});
