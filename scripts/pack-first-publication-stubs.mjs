// OCTX-922 (DEC-325 option A): the seven reservation stubs that give the first
// 1.0.0 promotion a plain prior `latest`.
//
// A package's FIRST publish sets `latest` whatever dist-tag is used, so staging
// 1.0.0-rc.N onto a name with no prior release leaves an rc on `latest`;
// promotion then refuses that prior, because a promotion records a plain X.Y.Z
// release. Publishing 0.0.0 first leaves `latest` on a plain release, and the
// existing promotion path needs no change (DEC-325).
//
// This script packages the committed stub sources and prints the operator's
// commands. It publishes nothing: every publish is tier 3, run first-party by
// the operator. It also writes nothing into the repository; tarballs are build
// artefacts and are never committed.
//
// Two assertions make the printed hash a statement about the reviewed bytes:
// the reservation is checked before packing (name, version 0.0.0, no
// dependencies, no `scripts` key at all, so nothing can run at install time),
// and every pack's own file list must be exactly the stub's expected files. A
// `postinstall` or an extra file is refused rather than hashed. Each stub is
// then packed TWICE and the two tarballs compared.
//
// The reservation covers every name in this module's release set: the launcher
// and its six platform packages (DEC-325 (a2)). The platform list and registry
// pins come from scripts/pair-receipt.mjs, where RELEASE_PACKAGES is declared.
// `@opum-ai/lore` (the alias) already holds a plain `latest` and is not stubbed.
//
// Usage:
//   node scripts/pack-first-publication-stubs.mjs               # fresh temp dir
//   node scripts/pack-first-publication-stubs.mjs --out <dir>   # keep the tarballs
//
// The procedure the operator follows on 18 December is
// docs/runbooks/first-publication-stubs-for-the-opum-context-npm-names.md.

import { execFile as execFileCallback } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { isMain } from "./is-main.mjs";
import { PLATFORMS, REGISTRY_PINS, LAUNCHER as RELEASE_LAUNCHER } from "./pair-receipt.mjs";

const execFile = promisify(execFileCallback);
const root = dirname(dirname(fileURLToPath(import.meta.url)));
const stubsRoot = join(root, "release", "first-publication", "stubs");

export const LAUNCHER = RELEASE_LAUNCHER;
export const LAUNCHER_DIRECTORY = "context";
export const RESERVED_VERSION = "0.0.0";
export const LAUNCHER_BIN = "opum-context";
export const LAUNCHER_BIN_PATH = "bin/opum-context.cjs";
export const LAUNCHER_NOTICE = "not released yet; install @opum-ai/lore";
export const PLATFORM_NOTICE = "not released yet; not installable on its own - install @opum-ai/lore";

/** Platforms, then the launcher: the order scripts/publish-release.sh stages in. */
export const STUB_DIRECTORIES = Object.freeze([
  ...PLATFORMS.map((platform) => `${LAUNCHER_DIRECTORY}-${platform}`),
  LAUNCHER_DIRECTORY,
]);

const SHA512_BASE64 = /^[A-Za-z0-9+/]{86}==$/;

/**
 * The ONLY files a stub tarball may contain. Anything npm adds beyond this is
 * refused, so a stray file cannot ride a reservation to the registry.
 */
const EXPECTED_FILES = Object.freeze({
  platform: Object.freeze(["README.md", "package.json"]),
  launcher: Object.freeze(["README.md", LAUNCHER_BIN_PATH, "package.json"]),
});

/** A shell word, quoted only when it needs to be. */
function shellWord(value) {
  return /^[A-Za-z0-9_./:=@+-]+$/.test(value) ? value : `'${value.replaceAll("'", `'\\''`)}'`;
}

/**
 * Renders one npm command for the operator to read. This is a PRINTER, not a
 * spawn: the only npm process this script starts is the `npm pack` in pack().
 */
function npmCommand(args) {
  return ["npm", ...args.map(shellWord)].join(" ");
}

export function publishArgs(tarball) {
  return ["publish", tarball, "--access", "public", "--tag", "latest", ...REGISTRY_PINS];
}

export function deprecateArgs(name, notice) {
  return ["deprecate", `${name}@${RESERVED_VERSION}`, notice, ...REGISTRY_PINS];
}

/**
 * Reads one stub's package.json and refuses anything a reserved name must not
 * carry: a different version, dependencies that would pull other packages in,
 * a `scripts` key of any kind (a lifecycle hook would run on the operator's
 * machine), or a name that is not the one its directory is meant to reserve.
 */
export async function readStub(directory, { stubRoot = stubsRoot } = {}) {
  const path = join(stubRoot, directory, "package.json");
  const manifest = JSON.parse(await readFile(path, "utf8"));
  const launcher = directory === LAUNCHER_DIRECTORY;
  const expected = launcher ? LAUNCHER : `@opum-ai/${directory}`;
  if (manifest.name !== expected)
    throw new Error(
      `${directory}: package name is ${JSON.stringify(manifest.name)}, expected ${JSON.stringify(expected)}`,
    );
  if (manifest.version !== RESERVED_VERSION)
    throw new Error(
      `${directory}: version is ${JSON.stringify(manifest.version)}, expected ${JSON.stringify(RESERVED_VERSION)}`,
    );
  for (const field of ["dependencies", "optionalDependencies", "scripts"])
    if (manifest[field] !== undefined)
      throw new Error(
        `${directory}: ${field} must be absent on a reservation stub, found ${JSON.stringify(manifest[field])}`,
      );
  if (launcher) {
    const bin = manifest.bin?.[LAUNCHER_BIN];
    if (typeof bin !== "string") throw new Error(`${directory}: no ${LAUNCHER_BIN} bin is declared`);
    if (!existsSync(join(stubRoot, directory, bin)))
      throw new Error(`${directory}: declared bin ${bin} does not exist`);
  }
  return {
    directory,
    path: join(stubRoot, directory),
    name: manifest.name,
    version: manifest.version,
    notice: launcher ? LAUNCHER_NOTICE : PLATFORM_NOTICE,
    expectedFiles: launcher ? EXPECTED_FILES.launcher : EXPECTED_FILES.platform,
  };
}

/**
 * Packs one stub into `destination`, refusing a tarball whose file list is not
 * exactly the stub's expected files. Returns the tarball, npm's own digest and
 * the file list it was checked against.
 */
export async function pack(stub, destination) {
  // `npm pack` of the working directory, with no positional: every word after
  // the subcommand is a flag, so this can never name a package spec that
  // fetches from the registry. On Windows `npm` is `npm.cmd` and needs a shell.
  const { stdout } = await execFile("npm", ["pack", "--pack-destination", destination, "--ignore-scripts", "--json"], {
    cwd: stub.path,
    maxBuffer: 8 * 1024 * 1024,
    shell: process.platform === "win32",
  });
  const parsed = JSON.parse(stdout);
  if (parsed?.error) throw new Error(`${stub.name}: npm pack failed: ${parsed.error.summary ?? parsed.error.code}`);
  // npm 12 answers with an object keyed by package name; older versions with
  // an array. Accept both rather than assume the version.
  const entries = Array.isArray(parsed) ? parsed : Object.values(parsed ?? {});
  const entry = entries.find((candidate) => candidate?.name === stub.name) ?? entries[0];
  if (!entry?.filename) throw new Error(`${stub.name}: npm pack reported no filename`);
  const files = (entry.files ?? []).map((file) => file?.path);
  assertFileList(stub, files);
  // mkdtemp can hand back a symlinked path, and a tarball written through it
  // must be read back through the same resolved root.
  const tarball = join(await realpath(destination), entry.filename);
  if (!existsSync(tarball))
    throw new Error(`${stub.name}: npm pack reported ${entry.filename} but no tarball is at ${tarball}`);
  return { tarball, integrity: entry.integrity, files };
}

/** The packed file list must be exactly the stub's expected files. */
export function assertFileList(stub, files) {
  const actual = [...files].sort();
  const expected = [...stub.expectedFiles].sort();
  if (JSON.stringify(actual) !== JSON.stringify(expected))
    throw new Error(
      `${stub.name}: the tarball holds ${JSON.stringify(actual)}, expected exactly ${JSON.stringify(expected)}`,
    );
}

async function sha512(tarball) {
  const digest = createHash("sha512")
    .update(await readFile(tarball))
    .digest();
  return {
    hex: digest.toString("hex"),
    integrity: `sha512-${digest.toString("base64")}`,
  };
}

/** The npm version the hashes were measured with, from the running npm or the binary on PATH. */
async function readNpmVersion() {
  const fromAgent = process.env.npm_config_user_agent?.match(/npm\/(\S+)/)?.[1];
  if (fromAgent) return fromAgent;
  try {
    const { stdout } = await execFile("npm", ["--version"], { shell: process.platform === "win32" });
    return stdout.trim() || null;
  } catch {
    return null;
  }
}

async function main() {
  const outFlag = process.argv.indexOf("--out");
  const requestedOut = outFlag === -1 ? null : process.argv[outFlag + 1];
  if (outFlag !== -1 && !requestedOut) {
    process.stderr.write("--out needs a directory\n");
    return 1;
  }

  const stubs = [];
  for (const directory of STUB_DIRECTORIES) stubs.push(await readStub(directory));

  const scratch = await mkdtemp(join(tmpdir(), "opum-context-first-publication-"));
  const out = requestedOut ? resolve(root, requestedOut) : join(scratch, "tarballs");
  await mkdir(out, { recursive: true });
  const first = await mkdtemp(join(scratch, "pack-a-"));
  const second = await mkdtemp(join(scratch, "pack-b-"));

  const packed = [];
  const problems = [];
  try {
    for (const stub of stubs) {
      const runA = await pack(stub, first);
      const runB = await pack(stub, second);
      const digestA = await sha512(runA.tarball);
      const digestB = await sha512(runB.tarball);
      if (!SHA512_BASE64.test(digestA.integrity.slice("sha512-".length)))
        problems.push(`${stub.name}: ${digestA.integrity} is not a sha512 integrity`);
      // The hash this script computes and the hash npm reports must name the
      // same bytes; a disagreement means one of them read something else.
      if (digestA.integrity !== runA.integrity)
        problems.push(`${stub.name}: computed ${digestA.integrity} but npm reported ${runA.integrity}`);
      if (digestA.integrity !== digestB.integrity)
        problems.push(
          `${stub.name}: two packs disagreed (${digestA.integrity} vs ${digestB.integrity}); the tarball is not reproducible`,
        );
      const destination = join(out, basename(runA.tarball));
      packed.push({
        ...stub,
        tarball: destination,
        source: runA.tarball,
        ...digestA,
      });
    }

    if (problems.length > 0) {
      process.stderr.write(`${problems.join("\n")}\n`);
      return 1;
    }

    // Copy each verified tarball to its destination before printing it.
    for (const entry of packed) await copyFile(entry.source, entry.tarball);

    // The hashes are a statement about this toolchain: `npm run` exports the version,
    // and a bare `node scripts/...` reads it from the same npm binary `pack()` used.
    const npmVersion = await readNpmVersion();
    process.stdout.write(
      [
        `Packed ${packed.length} reservation stubs; two runs agree on every sha512.`,
        `Measured with node ${process.version}${npmVersion ? ` and npm ${npmVersion}` : ""}.`,
        "",
        ...packed.map((entry) => `${entry.name}@${entry.version}  ${entry.integrity}  ${entry.tarball}`),
        "",
        "# Operator commands. Every publish is tier 3: run them first-party.",
        "# The seven names are confirmed by DEC-325 (a2).",
        "",
        ...packed.map((entry) => npmCommand(publishArgs(entry.tarball))),
        "",
        "# After each publish, compare the integrity npm prints with the hash above",
        "# before running the next one. Then deprecate every reserved version.",
        "",
        ...packed.map((entry) => npmCommand(deprecateArgs(entry.name, entry.notice))),
        "",
        "# Verify anonymously: every name must read latest 0.0.0, and the",
        "# published bytes must be the reviewed bytes.",
        ...packed.map(
          (entry) => `curl -fsS 'https://registry.npmjs.org/-/package/${entry.name.replace("/", "%2f")}/dist-tags'`,
        ),
        ...packed.map((entry) =>
          npmCommand(["view", `${entry.name}@${entry.version}`, "dist.integrity", ...REGISTRY_PINS]),
        ),
        "",
      ].join("\n"),
    );
    return 0;
  } finally {
    // The duplicate pack directories go; the tarballs the commands name are
    // the output and stay where the operator can reach them.
    await rm(first, { recursive: true, force: true });
    await rm(second, { recursive: true, force: true });
    if (requestedOut) await rm(scratch, { recursive: true, force: true });
  }
}

if (isMain(import.meta.url)) process.exitCode = await main();
