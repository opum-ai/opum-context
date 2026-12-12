import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import * as tar from "tar";

import { readPackedManifest, readTarEntries } from "../scripts/candidate-receipt.mjs";

/**
 * OCTX-907: the tar reader must prove the manifest npm will actually use.
 *
 * The first class: pacote extracts with strip: 1 and the LAST package.json wins, so a later
 * `x/package.json` can carry X-rc.N behind a first `package/package.json` at X; node-tar ends
 * only at the SECOND zero block; and node-tar skips a bad-checksum header by 512 bytes and
 * parses the body as the next header.
 *
 * The deeper class (the opum-core canonical-header finding): node-tar invalidates a header from
 * fields a strict reader may never read (mode, uid, gid, mtime, devmaj, devmin and linkname), or
 * decodes differently (a 12-byte checksum read; \xA0 under trim()), then skips 512 bytes and
 * parses the body as a header. A hidden rc manifest inside an ordinary entry's body gets through
 * with NO bad checksum. So this reader requires a BYTE-CANONICAL header on every member.
 *
 * The common rule: refuse any tarball where the strict reader and npm's reading could differ. The
 * accept cases are a REAL `npm pack` of `npm/lore-alias` and handcrafted canonical archives; the
 * refusals are crafted gzip/ustar archives. The node-tar ORACLE (pinned 7.5.22, the version npm
 * 12.2.3 bundles) is the second half of every proof: it reads the accepted archives exactly as
 * the strict reader does, and it reads the hidden manifest out of each attack archive that the
 * strict reader refuses.
 */

const PLATFORM = "@opum-ai/lore";
const HIDDEN_VERSION = "9.9.9-rc.7";
const require = createRequire(import.meta.url);
const TAR_VERSION = (require("tar/package.json") as { version: string }).version;

const manifest = (version = "1.0.0") => Buffer.from(JSON.stringify({ name: PLATFORM, version }));

interface HeaderOptions {
  name: string;
  body: Buffer;
  typeflag?: string;
  prefix?: string;
  size?: number;
  corruptMtime?: boolean;
  linkname?: string;
  badMode?: boolean;
  unterminatedChecksum?: boolean;
  sizeBytes?: Buffer;
  checksumBytes?: Buffer;
}

/** One ustar header. The checksum is computed over the header with its own field as spaces. */
function header(options: HeaderOptions): Buffer {
  const {
    name,
    body,
    typeflag = "0",
    prefix = "",
    size = body.length,
    corruptMtime = false,
    linkname = "",
    badMode = false,
    unterminatedChecksum = false,
    sizeBytes,
    checksumBytes,
  } = options;
  const block = Buffer.alloc(512);
  block.write(name, 0, 100, "latin1");
  if (badMode) block[100] = 0x81;
  else block.write("0000644\0", 100, "latin1");
  block.write("0000000\0", 108, "latin1");
  block.write("0000000\0", 116, "latin1");
  if (sizeBytes) sizeBytes.copy(block, 124);
  else block.write(`${size.toString(8).padStart(11, "0")}\0`, 124, "latin1");
  block.write("00000000000\0", 136, "latin1");
  block.write("        ", 148, "latin1");
  block.write(typeflag, 156, "latin1");
  if (linkname) block.write(linkname, 157, 100, "latin1");
  block.write("ustar\0", 257, "latin1");
  block.write("00", 263, "latin1");
  block.write(prefix, 345, 155, "latin1");
  if (checksumBytes) {
    checksumBytes.copy(block, 148);
  } else {
    let sum = 0;
    for (const byte of block) sum += byte;
    if (unterminatedChecksum) block.write(sum.toString(8).padStart(8, "0"), 148, "latin1");
    else block.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, "latin1");
  }
  if (corruptMtime) block[136] = 0x31;
  return block;
}

function member(options: HeaderOptions): Buffer {
  const body = options.body;
  const pad = (512 - (body.length % 512)) % 512;
  return Buffer.concat([header(options), body, Buffer.alloc(pad)]);
}

/** A real gzipped ustar archive; `end` controls the end-of-archive blocks. */
function archive(members: HeaderOptions[], { end = "double" }: { end?: "double" | "single" | "none" } = {}): Buffer {
  const parts = members.map(member);
  if (end === "double") parts.push(Buffer.alloc(1024));
  else if (end === "single") parts.push(Buffer.alloc(512));
  return gzipSync(Buffer.concat(parts));
}

const realPack = () => readFileSync(join(import.meta.dir, "fixtures/real-npm-pack-opum-ai-lore-1.0.0.tgz"));

/**
 * The node-tar oracle: parse an archive the way npm's reader does, with `strict: false` so a
 * warning is collected and the parser continues exactly as it does in pacote. Returns the
 * (path, size) list and the warnings.
 */
async function oracle(bytes: Buffer): Promise<{ entries: { path: string; size: number }[]; warnings: string[] }> {
  const dir = mkdtempSync(join(tmpdir(), "octx907-tar-"));
  const file = join(dir, "archive.tgz");
  writeFileSync(file, bytes);
  const entries: { path: string; size: number }[] = [];
  const warnings: string[] = [];
  try {
    await tar.t({
      file,
      strict: false,
      onwarn: (code, message) => warnings.push(`${code}: ${message}`),
      onentry: (entry) => {
        if (typeof entry.path === "string" && entry.path !== "")
          entries.push({ path: entry.path, size: entry.size ?? 0 });
      },
    });
  } catch (error) {
    warnings.push(`THROW: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  return { entries, warnings };
}

const ours = (bytes: Buffer) => readTarEntries(bytes).map(({ path, size }) => ({ path, size }));

test("the oracle is the node-tar 7.5.22 npm 12.2.3 bundles", () => {
  expect(TAR_VERSION).toBe("7.5.22");
});

test("accepts a REAL npm pack of npm/lore-alias, and node-tar reads it identically", async () => {
  const bytes = realPack();
  const parsed = readPackedManifest(bytes);
  expect(parsed.name).toBe(PLATFORM);
  expect(parsed.version).toBe("1.0.0");
  const { entries, warnings } = await oracle(bytes);
  expect(warnings).toEqual([]);
  expect(entries).toEqual(ours(bytes));
});

test("the accept control: handcrafted canonical archives read identically by both", async () => {
  const accepted = [
    archive([{ name: "package/package.json", body: manifest() }]),
    archive([
      { name: "package/README.md", body: Buffer.from("# readme") },
      { name: "package/LICENSE", body: Buffer.from("license") },
      { name: "package/package.json", body: manifest() },
    ]),
  ];
  for (const bytes of accepted) {
    const { entries, warnings } = await oracle(bytes);
    expect(warnings).toEqual([]);
    expect(entries).toEqual(ours(bytes));
  }
});

test("refuses a later member whose first path component is not package/ (strip:1 last-wins)", () => {
  const bytes = archive([
    { name: "package/package.json", body: manifest("1.0.0") },
    { name: "x/package.json", body: manifest("1.0.0-rc.3") },
  ]);
  expect(() => readPackedManifest(bytes)).toThrow(/first path component other than package/);
});

test("refuses data after the first end-of-archive block (node-tar ends at the SECOND)", () => {
  const first = member({ name: "package/package.json", body: manifest("1.0.0") });
  const second = member({ name: "package/package.json", body: manifest("1.0.0-rc.3") });
  expect(() =>
    readPackedManifest(gzipSync(Buffer.concat([first, Buffer.alloc(512), second, Buffer.alloc(1024)]))),
  ).toThrow(/data after the first end-of-archive block/);
});

test("refuses a header whose checksum does not match its bytes", () => {
  expect(() =>
    readPackedManifest(archive([{ name: "package/package.json", body: manifest(), corruptMtime: true }])),
  ).toThrow(/checksum .* is not its computed/);
});

test("refuses more than one package/package.json entry", () => {
  const bytes = archive([
    { name: "package/package.json", body: manifest("1.0.0") },
    { name: "package/package.json", body: manifest("1.0.0-rc.3") },
  ]);
  expect(() => readPackedManifest(bytes)).toThrow(/more than one package\/package\.json/);
});

test("refuses a `.`, `..` or empty path segment", () => {
  for (const name of ["package/../package.json", "package/./package.json", "package//package.json"]) {
    expect(() => readPackedManifest(archive([{ name, body: manifest() }])), name).toThrow(
      /empty, \. or \.\. path segment/,
    );
  }
});

test("refuses filesystem aliases: case-fold duplicates, trailing dot/space, non-ASCII", () => {
  expect(() =>
    readPackedManifest(
      archive([
        { name: "package/README.md", body: Buffer.from("a") },
        { name: "package/readme.md", body: Buffer.from("b") },
        { name: "package/package.json", body: manifest() },
      ]),
    ),
  ).toThrow(/differ only by case/);
  for (const name of ["package/package.json.", "package/package.json "]) {
    expect(() => readPackedManifest(archive([{ name, body: manifest() }])), name).toThrow(
      /segment ending in \. or space/,
    );
  }
  expect(() =>
    readPackedManifest(
      archive([
        { name: "package/read me", body: Buffer.from("x") },
        { name: "package/package.json", body: manifest() },
      ]),
    ),
  ).toThrow(/not printable ASCII/);
});

test("refuses a NUL followed by a newline in a name (node-tar stops at the newline)", () => {
  expect(() => readPackedManifest(archive([{ name: "package/README.md\0\n", body: Buffer.from("x") }]))).toThrow(
    /non-NUL byte after its first NUL/,
  );
});

test("refuses a non-regular typeflag (a pax, longname or directory header)", () => {
  for (const typeflag of ["x", "L", "5"]) {
    expect(
      () => readPackedManifest(archive([{ name: "package/package.json", body: manifest(), typeflag }])),
      typeflag,
    ).toThrow(/only regular files are accepted/);
  }
});

test("refuses a non-empty linkname on a regular-file header (node-tar linkpath forbidden)", () => {
  expect(() =>
    readPackedManifest(archive([{ name: "package/package.json", body: manifest(), linkname: "x" }])),
  ).toThrow(/carries a linkname/);
});

test("refuses a non-empty ustar prefix", () => {
  expect(() =>
    readPackedManifest(archive([{ name: "package/package.json", body: manifest(), prefix: "decoy" }])),
  ).toThrow(/carries a ustar prefix/);
});

test("refuses a non-octal size, a size with no terminator, and a body past the archive end", () => {
  const nonOctal = archive([{ name: "package/package.json", body: manifest(), size: Number.NaN }]);
  expect(() => readPackedManifest(nonOctal)).toThrow(/not terminated by a space or NUL/);
  const body = manifest();
  const truncated = gzipSync(Buffer.concat([header({ name: "package/package.json", body }), body.subarray(0, 10)]));
  expect(() => readPackedManifest(truncated)).toThrow(/truncated/);
});

test("refuses an archive that does not end with two zero blocks", () => {
  for (const end of ["single", "none"] as const) {
    expect(
      () => readPackedManifest(archive([{ name: "package/package.json", body: manifest() }], { end })),
      end,
    ).toThrow(/does not end with two zero blocks/);
  }
});

test("refuses a non-JSON manifest and a non-object manifest", () => {
  expect(() => readPackedManifest(archive([{ name: "package/package.json", body: Buffer.from("not json") }]))).toThrow(
    /not JSON/,
  );
  expect(() => readPackedManifest(archive([{ name: "package/package.json", body: Buffer.from("[]") }]))).toThrow(
    /not an object/,
  );
});

test("refuses a tarball with no package/package.json at all", () => {
  expect(() => readPackedManifest(archive([{ name: "package/LICENSE", body: Buffer.from("license") }]))).toThrow(
    /exactly one package\/package\.json \(found 0\)/,
  );
});

// --- the canonical-header attacks: node-tar skips the header and reads the hidden manifest ------

const hiddenBody = manifest(HIDDEN_VERSION);
const hiddenSection = member({ name: "package/package.json", body: hiddenBody });
const hiddenArchive = (outer: HeaderOptions) => {
  const outerHeader = header({ ...outer, body: hiddenSection });
  return gzipSync(Buffer.concat([outerHeader, hiddenSection, Buffer.alloc(1024)]));
};

test("refuses a header node-tar invalidates from mode 0x81, and node-tar reads the hidden manifest", async () => {
  const bytes = hiddenArchive({ name: "package/README.md", body: hiddenSection, badMode: true });
  expect(() => readPackedManifest(bytes)).toThrow(/mode has no octal digits/);
  const { entries } = await oracle(bytes);
  expect(entries).toContainEqual({ path: "package/package.json", size: hiddenBody.length });
});

test("refuses a header node-tar invalidates from a linkname, and node-tar reads the hidden manifest", async () => {
  const bytes = hiddenArchive({ name: "package/README.md", body: hiddenSection, linkname: "x" });
  expect(() => readPackedManifest(bytes)).toThrow(/carries a linkname/);
  const { entries } = await oracle(bytes);
  expect(entries).toContainEqual({ path: "package/package.json", size: hiddenBody.length });
});

test("refuses an unterminated 8-digit checksum (node-tar's 12-byte read), and node-tar reads the hidden manifest", async () => {
  const bytes = hiddenArchive({ name: "package/README.md", body: hiddenSection, unterminatedChecksum: true });
  expect(() => readPackedManifest(bytes)).toThrow(/checksum has no terminator within its 8-byte field/);
  const { entries } = await oracle(bytes);
  expect(entries).toContainEqual({ path: "package/package.json", size: hiddenBody.length });
});

test("refuses a \\xA0-trimmed size and checksum, and node-tar reads the hidden manifest", async () => {
  const sizeBytes = Buffer.from("  0000001750", "latin1");
  const sizeAttack = hiddenArchive({ name: "package/README.md", body: hiddenSection, sizeBytes });
  expect(() => readPackedManifest(sizeAttack)).toThrow(/size has no octal digits/);
  expect((await oracle(sizeAttack)).entries).toContainEqual({ path: "package/package.json", size: hiddenBody.length });

  const checksumBytes = Buffer.from("  000000", "latin1");
  const checksumAttack = hiddenArchive({ name: "package/README.md", body: hiddenSection, checksumBytes });
  expect(() => readPackedManifest(checksumAttack)).toThrow(/checksum has no octal digits/);
  expect((await oracle(checksumAttack)).entries).toContainEqual({
    path: "package/package.json",
    size: hiddenBody.length,
  });
});
