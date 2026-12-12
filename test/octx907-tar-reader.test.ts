import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { gzipSync } from "node:zlib";

import { readPackedManifest } from "../scripts/candidate-receipt.mjs";

/**
 * OCTX-907: the tar reader must prove the manifest npm will actually use. opum-tasks' equivalent
 * reader was found to accept three crafted shapes that pass a receipt check as X while npm
 * publishes or installs a DIFFERENT package.json:
 *
 *   1. pacote extracts with strip: 1 and the LAST package.json wins, so a later `x/package.json`
 *      can carry X-rc.N behind a first `package/package.json` at X;
 *   2. node-tar ends only at the SECOND zero block, so a reader that stops at the first misses a
 *      later member after a zero block;
 *   3. node-tar skips a bad-checksum header by 512 bytes and parses the body as the next header.
 *
 * The opum-doc common rule: refuse any tarball where the strict reader and npm's reading could
 * differ -- more than one package.json entry, more than one first path component, a bad-checksum
 * header, or data after the first end-of-archive block. Every refusal below is a real crafted
 * gzip/ustar archive; the accept case is a REAL `npm pack` of `npm/lore-alias`.
 *
 * The real fixture: `npm pack --ignore-scripts --pack-destination <dir> ./npm/lore-alias`
 * (npm 11.6.2, 2026-12-12), producing `opum-ai-lore-1.0.0.tgz` with exactly four regular files
 * under `package/` and no pax/longname/prefix members.
 */

const PLATFORM = "@opum-ai/lore";

/** One ustar header. The checksum is computed over the header with its own field as spaces. */
function header({
  name,
  body,
  typeflag = "0",
  prefix = "",
  size = body.length,
  corruptMtime = false,
}: {
  name: string;
  body: Buffer;
  typeflag?: string;
  prefix?: string;
  size?: number;
  corruptMtime?: boolean;
}): Buffer {
  const block = Buffer.alloc(512);
  block.write(name, 0, 100, "utf8");
  block.write("0000644\0", 100, "utf8");
  block.write("0000000\0", 108, "utf8");
  block.write("0000000\0", 116, "utf8");
  block.write(`${size.toString(8).padStart(11, "0")}\0`, 124, "utf8");
  block.write("00000000000\0", 136, "utf8");
  block.write("        ", 148, "utf8");
  block.write(typeflag, 156, "utf8");
  block.write("ustar\0", 257, "utf8");
  block.write("00", 263, "utf8");
  block.write(prefix, 345, 155, "utf8");
  let sum = 0;
  for (const byte of block) sum += byte;
  block.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, "utf8");
  if (corruptMtime) {
    // A valid name and body, a header the checksum no longer covers: node-tar's lenient skip
    // would still read it, so the strict reader must refuse it.
    block[136] = 0x31;
  }
  return block;
}

type Member =
  | { zero: true }
  | { name: string; body: Buffer; typeflag?: string; prefix?: string; size?: number; corruptMtime?: boolean };

/** A real gzipped ustar archive; `end` controls the end-of-archive blocks. */
function archive(members: Member[], { end = "double" }: { end?: "double" | "single" | "none" } = {}): Buffer {
  const parts: Buffer[] = [];
  for (const member of members) {
    if ("zero" in member) {
      parts.push(Buffer.alloc(512));
      continue;
    }
    parts.push(header(member));
    parts.push(member.body);
    const pad = (512 - (member.body.length % 512)) % 512;
    if (pad > 0) parts.push(Buffer.alloc(pad));
  }
  if (end === "double") parts.push(Buffer.alloc(1024));
  else if (end === "single") parts.push(Buffer.alloc(512));
  return gzipSync(Buffer.concat(parts));
}

const manifest = (version = "1.0.0") => Buffer.from(JSON.stringify({ name: PLATFORM, version }));

test("accepts a REAL npm pack of npm/lore-alias, read from its own package.json", () => {
  const bytes = readFileSync(join(import.meta.dir, "fixtures/real-npm-pack-opum-ai-lore-1.0.0.tgz"));
  const parsed = readPackedManifest(bytes);
  expect(parsed.name).toBe(PLATFORM);
  expect(parsed.version).toBe("1.0.0");
});

test("refuses a later member whose first path component is not package/ (strip:1 last-wins)", () => {
  // pacote strips the first component, so `x/package.json` lands as package.json AFTER the real
  // one; npm would install X-rc.3 while a reader counting only `package/package.json` sees X.
  const bytes = archive([
    { name: "package/package.json", body: manifest("1.0.0") },
    { name: "x/package.json", body: manifest("1.0.0-rc.3") },
  ]);
  expect(() => readPackedManifest(bytes)).toThrow(/first path component other than package/);
});

test("refuses data after the first end-of-archive block (node-tar ends at the SECOND)", () => {
  const bytes = archive([
    { name: "package/package.json", body: manifest("1.0.0") },
    { zero: true },
    { name: "package/package.json", body: manifest("1.0.0-rc.3") },
  ]);
  expect(() => readPackedManifest(bytes)).toThrow(/data after the first end-of-archive block/);
});

test("refuses a header whose checksum does not match its bytes", () => {
  const bytes = archive([{ name: "package/package.json", body: manifest("1.0.0"), corruptMtime: true }]);
  expect(() => readPackedManifest(bytes)).toThrow(/checksum .* is not its computed/);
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
    const bytes = archive([{ name, body: manifest("1.0.0") }]);
    expect(() => readPackedManifest(bytes), name).toThrow(/empty, \. or \.\. path segment/);
  }
});

test("refuses a non-regular typeflag (a pax, longname or directory header)", () => {
  for (const typeflag of ["x", "L", "5"]) {
    const bytes = archive([{ name: "package/package.json", body: manifest("1.0.0"), typeflag }]);
    expect(() => readPackedManifest(bytes), typeflag).toThrow(/only regular files are accepted/);
  }
});

test("refuses a non-empty ustar prefix", () => {
  const bytes = archive([{ name: "package/package.json", body: manifest("1.0.0"), prefix: "decoy" }]);
  expect(() => readPackedManifest(bytes)).toThrow(/carries a ustar prefix/);
});

test("refuses a non-octal size and a body that runs past the archive end", () => {
  const nonOctal = archive([{ name: "package/package.json", body: manifest("1.0.0"), size: Number.NaN }]);
  // `size: NaN` writes "NaN" into the octal field, which the strict parse refuses.
  expect(() => readPackedManifest(nonOctal)).toThrow(/not an octal number/);
  // An uncompressed tar whose body is cut: the header still names the full size.
  const body = manifest("1.0.0");
  const truncated = gzipSync(Buffer.concat([header({ name: "package/package.json", body }), body.subarray(0, 10)]));
  expect(() => readPackedManifest(truncated)).toThrow(/truncated/);
});

test("refuses an archive that does not end with two zero blocks", () => {
  for (const end of ["single", "none"] as const) {
    const bytes = archive([{ name: "package/package.json", body: manifest("1.0.0") }], { end });
    expect(() => readPackedManifest(bytes), end).toThrow(/does not end with two zero blocks/);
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
  const bytes = archive([{ name: "package/LICENSE", body: Buffer.from("license") }]);
  expect(() => readPackedManifest(bytes)).toThrow(/exactly one package\/package\.json \(found 0\)/);
});
