import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { gzipSync } from "node:zlib";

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
 * refusals are crafted gzip/ustar archives. The node-tar ORACLE (pinned 7.5.22 by this
 * repository's package.json and lockfile, not by an assertion about what npm bundles) is the
 * second half of every proof: it runs under the probed REAL Node (test/fixtures/octx907-tar-oracle.cjs),
 * reads the accepted archives exactly as the strict reader does, and reads the hidden manifest out
 * of each attack archive that the strict reader refuses.
 */

const PLATFORM = "@opum-ai/lore";
const HIDDEN_VERSION = "9.9.9-rc.7";
const ROOT = resolve(import.meta.dir, "..");
const ORACLE_FIXTURE = join(import.meta.dir, "fixtures/octx907-tar-oracle.cjs");
const NODE = Bun.which("node");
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
  /** Exact bytes for the 8-byte mode field (e.g. a byte after its terminator). */
  modeBytes?: Buffer;
  unterminatedChecksum?: boolean;
  sizeBytes?: Buffer;
  checksumBytes?: Buffer;
  /** One high-bit byte at the start of a numeric field, applied BEFORE the checksum. */
  badField?: { start: number; value: number };
  /** Exact bytes for a string field (to put a non-NUL byte after its first NUL). */
  rawFields?: { name?: Buffer; prefix?: Buffer; uname?: Buffer; gname?: Buffer };
  /** Canonical octal atime/ctime (read by node-tar only when byte 475 is 0). */
  atimeBytes?: Buffer;
  ctimeBytes?: Buffer;
  /** The all-NUL allowance a real npm pack needs. */
  allNulMode?: boolean;
  allNulMtime?: boolean;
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
    modeBytes,
    unterminatedChecksum = false,
    sizeBytes,
    checksumBytes,
    badField,
    rawFields,
    atimeBytes,
    ctimeBytes,
    allNulMode = false,
    allNulMtime = false,
  } = options;
  const block = Buffer.alloc(512);
  if (rawFields?.name) rawFields.name.copy(block, 0);
  else block.write(name, 0, 100, "latin1");
  if (modeBytes) modeBytes.copy(block, 100);
  else if (badMode) block[100] = 0x81;
  else if (!allNulMode) block.write("0000644\0", 100, "latin1");
  block.write("0000000\0", 108, "latin1");
  block.write("0000000\0", 116, "latin1");
  if (sizeBytes) sizeBytes.copy(block, 124);
  else block.write(`${size.toString(8).padStart(11, "0")}\0`, 124, "latin1");
  if (!allNulMtime) block.write("00000000000\0", 136, "latin1");
  block.write("        ", 148, "latin1");
  block.write(typeflag, 156, "latin1");
  if (linkname) block.write(linkname, 157, 100, "latin1");
  block.write("ustar\0", 257, "latin1");
  block.write("00", 263, "latin1");
  if (rawFields?.uname) rawFields.uname.copy(block, 265);
  if (rawFields?.gname) rawFields.gname.copy(block, 297);
  if (rawFields?.prefix) rawFields.prefix.copy(block, 345);
  else block.write(prefix, 345, 155, "latin1");
  if (atimeBytes) atimeBytes.copy(block, 476);
  if (ctimeBytes) ctimeBytes.copy(block, 488);
  if (badField) block[badField.start] = badField.value;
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

interface OracleResult {
  entries: { path: string; size: number }[];
  warnings: string[];
}

/**
 * The node-tar oracle, run out-of-process in the probed REAL Node (review B1). Under `bun test`,
 * importing `tar` runs node-tar on Bun's Buffer and zlib, so an in-process verdict would not come
 * from Node at all. The fixture prints JSON and this helper asserts, on EVERY call, that the
 * runtime was not Bun and the loaded tar is the pinned 7.5.22. `strict` is true for the ACCEPTED
 * set (a warning rejects, so the reader must not be more permissive than npm); false for the
 * attack archives, where the expected warning is the point and the parser must continue to the
 * hidden manifest.
 */
async function oracle(bytes: Buffer, { strict = true }: { strict?: boolean } = {}): Promise<OracleResult> {
  const node = NODE;
  if (node === null) throw new Error("the tar oracle needs a real node on PATH");
  const dir = mkdtempSync(join(tmpdir(), "octx907-tar-"));
  const file = join(dir, "archive.tgz");
  writeFileSync(file, bytes);
  try {
    const run = spawnSync(node, [ORACLE_FIXTURE, file, strict ? "1" : "0"], {
      cwd: ROOT,
      encoding: "utf8",
    });
    if (run.status !== 0) {
      throw new Error(`the tar oracle fixture failed (status ${run.status}): ${run.stderr}`);
    }
    const info = JSON.parse(String(run.stdout).trim()) as OracleResult & {
      node: string;
      execPath: string;
      bun?: string;
      tar: string;
    };
    // On every call: a real Node ran node-tar, and it is the pinned 7.5.22.
    expect(info.node).toMatch(/^v\d+\./);
    expect(info.bun).toBeUndefined();
    expect(info.tar).toBe("7.5.22");
    return { entries: info.entries, warnings: info.warnings };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const ours = (bytes: Buffer) => readTarEntries(bytes).map(({ path, size }) => ({ path, size }));

test("the probed node is a real node running node-tar 7.5.22 (not Bun)", () => {
  // Under `bun test`, process.version is Bun's EMULATED value, not the Node that runs node-tar.
  // A probe in the real Node must report ITS OWN process.version, execPath and loaded tar version.
  // The oracle fixture (test/fixtures/octx907-tar-oracle.cjs) is spawned by this same probed node.
  const node = Bun.which("node");
  expect(node).not.toBeNull();
  const probe = spawnSync(
    String(node),
    [
      "-e",
      "const p=require.resolve('tar/package.json'); const t=require(p); console.log(JSON.stringify({node:process.version, execPath:process.execPath, tar:t.version, tarPath:p, bun:process.versions.bun}))",
    ],
    { cwd: ROOT, encoding: "utf8" },
  );
  expect(probe.status, `${probe.stdout}\n${probe.stderr}`).toBe(0);
  const info = JSON.parse(String(probe.stdout).trim()) as {
    node: string;
    execPath: string;
    tar: string;
    tarPath: string;
    bun?: string;
  };
  console.log(`node ${info.node} (${info.execPath}); node-tar ${info.tar}`);
  expect(info.node).toMatch(/^v\d+\./);
  // A `node` on PATH that is really Bun reports process.versions.bun; real Node does not.
  expect(info.bun).toBeUndefined();
  // NOT a host pin: the probe's realpath must be the node the test resolved, and its major must
  // meet node-tar 7.5.22's engines floor (>=18). CI's runner version differs from this host's.
  // A version-manager shim (volta/asdf/mise) can make the two realpaths differ while still handing
  // the probe to the same binary; that is a host-dependence of the assertion, not of the oracle.
  expect(realpathSync(info.execPath)).toBe(realpathSync(String(node)));
  expect(Number(info.node.slice(1).split(".")[0])).toBeGreaterThanOrEqual(18);
  expect(info.tar).toBe("7.5.22");
  expect(TAR_VERSION).toBe("7.5.22");
  // The tar the probe loaded is the one node_modules serves to the oracle's import.
  expect(info.tarPath).toContain(join("node_modules", "tar", "package.json"));
});

test("STRICT control: a hidden-manifest case in strict mode fails (a warning rejects)", async () => {
  const bytes = hiddenArchive({ name: "package/README.md", body: hiddenSection, badMode: true });
  const strict = await oracle(bytes); // strict: true
  // strict makes the warning a throw; the lenient run reads the hidden manifest without one.
  expect(strict.warnings.some((warning) => warning.startsWith("THROW"))).toBe(true);
  const lenient = await oracle(bytes, { strict: false });
  expect(lenient.warnings.some((warning) => warning.startsWith("THROW"))).toBe(false);
  expect(lenient.entries).toContainEqual({ path: "package/package.json", size: hiddenBody.length });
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
  // N3: a NUL typeflag is a regular file, same as "0".
  const nulTypeflag = archive([{ name: "package/package.json", body: manifest(), typeflag: "\0" }]);
  // N4: with byte 475 === 0 the prefix field is 130 bytes and atime/ctime (476-500) are parsed by
  // node-tar; canonical octal there must be accepted, not read as part of a prefix.
  const canonicalTimes = archive([
    {
      name: "package/package.json",
      body: manifest(),
      atimeBytes: Buffer.from("00000000000\0", "latin1"),
      ctimeBytes: Buffer.from("00000000000\0", "latin1"),
    },
  ]);
  const accepted = [
    archive([{ name: "package/package.json", body: manifest() }]),
    archive([
      { name: "package/README.md", body: Buffer.from("# readme") },
      { name: "package/LICENSE", body: Buffer.from("license") },
      { name: "package/package.json", body: manifest() },
    ]),
    nulTypeflag,
    canonicalTimes,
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
        { name: "package/read\u00a0me", body: Buffer.from("x") },
        { name: "package/package.json", body: manifest() },
      ]),
    ),
  ).toThrow(/not printable ASCII/);
});

test("refuses a backslash or colon in a member name", () => {
  for (const name of ["package/a\\b", "package/a:b"]) {
    expect(() => readPackedManifest(archive([{ name, body: Buffer.from("x") }])), name).toThrow(/backslash or colon/);
  }
});

test("refuses a NUL followed by a newline in a name (node-tar stops at the newline)", () => {
  expect(() => readPackedManifest(archive([{ name: "package/README.md\0\n", body: Buffer.from("x") }]))).toThrow(
    /non-NUL byte after its first NUL/,
  );
});

test("refuses a PREFIX with a non-NUL byte after its first NUL (addendum 3's string-prefix case)", async () => {
  // byte 475 is 0 here (the field is zero-filled after the 12 bytes written), so node-tar reads
  // atime/ctime as all-NUL; the prefix is "package\0\n/sub" and the name "package.json".
  const prefix = Buffer.from("package\0\n/sub", "latin1");
  const body = Buffer.from("hidden\n");
  const bytes = archive([{ name: "package.json", body, rawFields: { prefix } }]);
  // Our reader refuses the NUL tail (and would refuse the non-empty prefix next).
  expect(() => readTarEntries(bytes)).toThrow(/prefix carries a non-NUL byte after its first NUL/);
  // node-tar's decString stops /.*/ at the newline, so it reads "package\n/sub..." (the NULs after
  // the newline survive); a reader that trims at the FIRST NUL would read "package/package.json".
  const { entries } = await oracle(bytes, { strict: false });
  const entry = entries.find((candidate) => candidate.path.endsWith("/package.json"));
  expect(entry?.path.startsWith("package\n/sub")).toBe(true);
  expect(entry?.path).not.toBe("package/package.json");
});

test("refuses a non-regular typeflag (pax, longname, directory, links, global, longlink, contiguous)", () => {
  // "1" and "2" are symlink and hardlink, both with an empty linkname; the rest are pax,
  // longname, directory, global pax, GNU longlink and contiguous-file headers.
  for (const typeflag of ["x", "L", "5", "1", "2", "g", "K", "7"]) {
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
  // N5: a full 12-digit octal size has no terminator inside its field.
  const sizeNoTerminator = archive([
    { name: "package/package.json", body: manifest(), sizeBytes: Buffer.from("000000017500", "latin1") },
  ]);
  expect(() => readPackedManifest(sizeNoTerminator)).toThrow(/size has no terminator within its 12-byte field/);
  const body = manifest();
  const truncated = gzipSync(Buffer.concat([header({ name: "package/package.json", body }), body.subarray(0, 10)]));
  expect(() => readPackedManifest(truncated)).toThrow(/truncated/);
});

test("refuses a byte after a numeric field's terminator", () => {
  // 8-byte mode field: six octal digits, a NUL terminator, then a non-space, non-NUL byte.
  const modeBytes = Buffer.from("000064\u00001", "latin1");
  expect(() => readPackedManifest(archive([{ name: "package/package.json", body: manifest(), modeBytes }]))).toThrow(
    /mode carries a byte after its terminator that is not a space or NUL/,
  );
});

test("refuses a partial or non-zero trailing block after the end-of-archive blocks", () => {
  const bytes = gzipSync(
    Buffer.concat([
      member({ name: "package/package.json", body: manifest() }),
      Buffer.alloc(1024),
      Buffer.alloc(100, 0x61),
    ]),
  );
  expect(() => readTarEntries(bytes)).toThrow(/partial or non-zero trailing block/);
});

test("refuses a gzip payload whose decompressed output exceeds the 256 MiB ceiling", () => {
  const bomb = gzipSync(Buffer.alloc(257 * 2 ** 20));
  expect(() => readTarEntries(bomb)).toThrow(
    /not a gzipped archive: .*Cannot create a Buffer larger than 268435456 bytes/,
  );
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

// --- addendum 2: per-field and per-string checks (defence in depth; the bypass proofs are the
// hidden-header archives below, where node-tar actually reads a different manifest) --------------

test("refuses a high-bit byte at the start of EACH numeric field (defence in depth)", () => {
  const fields: Array<[string, number]> = [
    ["mode", 100],
    ["uid", 108],
    ["gid", 116],
    ["size", 124],
    ["mtime", 136],
    ["devmajor", 329],
    ["devminor", 337],
    ["atime", 476],
    ["ctime", 488],
  ];
  for (const [label, start] of fields) {
    const bytes = archive([{ name: "package/package.json", body: manifest(), badField: { start, value: 0x81 } }]);
    expect(() => readPackedManifest(bytes), label).toThrow(new RegExp(`${label} has no octal digits`));
  }
  const checksumBytes = Buffer.alloc(8);
  checksumBytes[0] = 0x81;
  expect(() =>
    readPackedManifest(archive([{ name: "package/package.json", body: manifest(), checksumBytes }])),
  ).toThrow(/checksum has no octal digits/);
});

test("refuses a non-NUL byte after the first NUL in name, prefix, uname and gname (defence in depth)", () => {
  const cases: Array<[string, HeaderOptions["rawFields"], RegExp]> = [
    ["name", { name: Buffer.from("package/README.md\0\n", "latin1") }, /name carries a non-NUL byte/],
    ["prefix", { prefix: Buffer.from("decoy\0\n", "latin1") }, /prefix carries a non-NUL byte/],
    ["uname", { uname: Buffer.from("u\0\n", "latin1") }, /uname carries a non-NUL byte/],
    ["gname", { gname: Buffer.from("g\0\n", "latin1") }, /gname carries a non-NUL byte/],
  ];
  for (const [label, rawFields, re] of cases) {
    const bytes = archive([{ name: "package/package.json", body: manifest(), rawFields }]);
    expect(() => readPackedManifest(bytes), label).toThrow(re);
  }
});

test("the oracle accept set covers an all-NUL mode and mtime, and a 100-byte name with no NUL", async () => {
  const allNul = archive([{ name: "package/package.json", body: manifest(), allNulMode: true, allNulMtime: true }]);
  // Exactly 100 bytes, no NUL: node-tar keeps the whole field as the name.
  const longName = `package/${"a".repeat(92)}`;
  expect(Buffer.byteLength(longName, "latin1")).toBe(100);
  const long = archive([
    { name: longName, body: Buffer.from("x") },
    { name: "package/package.json", body: manifest() },
  ]);
  for (const bytes of [allNul, long]) {
    const { entries, warnings } = await oracle(bytes);
    expect(warnings).toEqual([]);
    expect(entries).toEqual(ours(bytes));
  }
});

test("refuses a non-empty prefix even when byte 475 is set (the atime/ctime branch is skipped)", () => {
  // OCTX-907's common rule requires an EMPTY ustar prefix; the oracle's long-name acceptance in
  // opum-core does not transfer to this reader. The refusal is the accepted behaviour here.
  const prefix = Buffer.alloc(155, 0x61);
  const bytes = archive([{ name: "package/package.json", body: manifest(), rawFields: { prefix } }]);
  expect(() => readPackedManifest(bytes)).toThrow(/carries a ustar prefix/);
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
  const { entries } = await oracle(bytes, { strict: false });
  expect(entries).toContainEqual({ path: "package/package.json", size: hiddenBody.length });
});

test("refuses a header node-tar invalidates from a linkname, and node-tar reads the hidden manifest", async () => {
  const bytes = hiddenArchive({ name: "package/README.md", body: hiddenSection, linkname: "x" });
  expect(() => readPackedManifest(bytes)).toThrow(/carries a linkname/);
  const { entries } = await oracle(bytes, { strict: false });
  expect(entries).toContainEqual({ path: "package/package.json", size: hiddenBody.length });
});

test("refuses an unterminated 8-digit checksum (node-tar's 12-byte read), and node-tar reads the hidden manifest", async () => {
  const bytes = hiddenArchive({ name: "package/README.md", body: hiddenSection, unterminatedChecksum: true });
  expect(() => readPackedManifest(bytes)).toThrow(/checksum has no terminator within its 8-byte field/);
  const { entries } = await oracle(bytes, { strict: false });
  expect(entries).toContainEqual({ path: "package/package.json", size: hiddenBody.length });
});

test("refuses a type-0 name ending in / (node-tar re-types it as a directory) and reads the hidden manifest", async () => {
  const bytes = hiddenArchive({ name: "package/README.md/", body: hiddenSection });
  expect(() => readPackedManifest(bytes)).toThrow(/empty, \. or \.\. path segment/);
  const { entries } = await oracle(bytes, { strict: false });
  expect(entries).toContainEqual({ path: "package/package.json", size: hiddenBody.length });
});

test("refuses a \\xA0-trimmed size and checksum, and node-tar reads the hidden manifest", async () => {
  const sizeBytes = Buffer.from("  0000001750", "latin1");
  const sizeAttack = hiddenArchive({ name: "package/README.md", body: hiddenSection, sizeBytes });
  expect(() => readPackedManifest(sizeAttack)).toThrow(/size has no octal digits/);
  expect((await oracle(sizeAttack, { strict: false })).entries).toContainEqual({
    path: "package/package.json",
    size: hiddenBody.length,
  });

  const checksumBytes = Buffer.from("  000000", "latin1");
  const checksumAttack = hiddenArchive({ name: "package/README.md", body: hiddenSection, checksumBytes });
  expect(() => readPackedManifest(checksumAttack)).toThrow(/checksum has no octal digits/);
  expect((await oracle(checksumAttack, { strict: false })).entries).toContainEqual({
    path: "package/package.json",
    size: hiddenBody.length,
  });
});
