// OCTX-883: the pack-only candidate's receipt (DEC-317 Q11 and (a13)).
//
// A candidate is the packed tarball set from a named commit, and its identity is
// the integrity set, never the version. This script writes `candidate-receipt.json`
// beside the tarballs that the same workflow run uploads, and it RECOMPUTES every
// tarball's sha512 itself: the integrity recorded is the hash of the bytes in the
// directory that is uploaded, and a value it cannot verify is a refusal, never a
// pass. `--verify` re-hashes the same bytes against a written receipt, so a file
// that changed between the receipt and its upload refuses the run.
//
// The receipt's keys are fixed by the candidate contract: repository, workflow,
// run_id, run_attempt, ref (github.ref), sha (40 lowercase hex), rc (the candidate
// label N) and tarballs[], each tarball carrying name, version, filename, integrity
// and attestation_id. Integrity is `sha512-<base64>`, the exact form of npm's
// dist.integrity. `workflow` is the workflow FILE PATH, derived from
// GITHUB_WORKFLOW_REF — never the display name.
//
// The version is not the candidate's identity. X comes from the committed
// package.json; N is the dispatch input (opum-context's `launcher_rc`) and is
// never committed. EVERY package in a candidate is packed at X — the six
// platforms, the launcher and the alias — so no candidate package carries an rc
// version (DEC-317 a13 Q1). N identifies a candidate through its run and receipt,
// never a package version.
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";

import { isMain } from "./is-main.mjs";

const SHA = /^[0-9a-f]{40}$/;
/** A named branch ref, never a tag: the whole point of a candidate dispatch. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: refusing control characters is the point.
const BRANCH = /^refs\/heads\/[^\s\x00-\x1f\x7f]+$/;
const REPOSITORY = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
/** The workflow is the FILE PATH Actions derives from GITHUB_WORKFLOW_REF. */
const WORKFLOW = /^\.github\/workflows\/[^/]+\.ya?ml$/;
const COUNT = /^[1-9][0-9]{0,17}$/;
const STABLE = /^[0-9]+\.[0-9]+\.[0-9]+$/;
const PLATFORM = /^[a-z0-9]+-[a-z0-9]+$/;
const SCOPED = /^@[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]*$/;
/** actions/attest-build-provenance's `attestation-id` output: an opaque, non-empty id. */
const ATTESTATION_ID = /^[0-9A-Za-z-]{1,100}$/;

/** `sha512-<base64>` exactly as npm writes dist.integrity. */
export function sha512Integrity(bytes) {
  return `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
}

/** The tarball filename `npm pack` gives `<scope>/<name>@<version>`. */
export function candidateFilename(name, version) {
  return `${name.replace(/^@/, "").replace("/", "-")}-${version}.tgz`;
}

const TAR_BLOCK = 512;
const TAR_SPACE = 0x20;

const fieldOf = (block, start, length) => block.subarray(start, start + length);

/** The bytes before the first NUL, or the whole field when it has none. */
function untilNul(bytes) {
  const nul = bytes.indexOf(0);
  return nul === -1 ? bytes : bytes.subarray(0, nul);
}

const tarString = (block, start, length) => untilNul(fieldOf(block, start, length)).toString("utf8");

/**
 * A BYTE-CANONICAL numeric field (OCTX-907, the opum-core canonical-header finding): ASCII octal
 * digits followed by at least one space or NUL WITHIN the field's own width, and nothing but
 * terminators after that. This is node-tar's own padOctal output. `allowAllNul` is for the fields
 * a real `npm pack` leaves as all-NUL (mode, uid, gid, mtime, devmaj, devmin, and the atime/ctime
 * pair when the 130-byte prefix branch is taken), which node-tar decodes as undefined and
 * tolerates; SIZE and the CHECKSUM must carry digits, so a lenient 12-byte checksum read or a
 * trimmed "\xA0" cannot disagree with us.
 */
function canonicalOctal(block, start, length, label, allowAllNul = false) {
  const bytes = fieldOf(block, start, length);
  if (allowAllNul && bytes.every((byte) => byte === 0)) return 0;
  let end = 0;
  while (end < length && bytes[end] >= 0x30 && bytes[end] <= 0x37) end += 1;
  if (end === 0) fail(`the tarball header's ${label} has no octal digits`);
  if (end === length) fail(`the tarball header's ${label} has no terminator within its ${length}-byte field`);
  const terminator = bytes[end];
  if (terminator !== 0 && terminator !== TAR_SPACE) {
    fail(`the tarball header's ${label} is not terminated by a space or NUL`);
  }
  for (let index = end; index < length; index += 1) {
    const byte = bytes[index];
    if (byte !== 0 && byte !== TAR_SPACE) {
      fail(`the tarball header's ${label} carries a byte after its terminator that is not a space or NUL`);
    }
  }
  // At most 11 octal digits (a field is at most 12 bytes, with a terminator) is at most
  // 8^11 - 1, far under Number.MAX_SAFE_INTEGER, so no safe-integer branch is reachable here.
  return Number.parseInt(bytes.subarray(0, end).toString("latin1"), 8);
}

/** Every byte after the first NUL must be NUL; a full field with no NUL is allowed. */
function nulTail(bytes, label) {
  const first = bytes.indexOf(0);
  if (first === -1) return;
  for (let index = first + 1; index < bytes.length; index += 1) {
    if (bytes[index] !== 0) fail(`the tarball header's ${label} carries a non-NUL byte after its first NUL`);
  }
}

/**
 * A printable-ASCII path field: no control or high bytes, and NULs only as trailing padding. This
 * closes a NUL followed by a newline (node-tar's decString stops at a newline) and every UTF-8 or
 * case-folding trick a case-insensitive filesystem would resolve to the same file.
 */
function asciiTextField(bytes, label) {
  const first = bytes.indexOf(0);
  const end = first === -1 ? bytes.length : first;
  for (let index = 0; index < end; index += 1) {
    const byte = bytes[index];
    if (byte < 0x20 || byte > 0x7e) fail(`the tarball header's ${label} is not printable ASCII`);
  }
  nulTail(bytes, label);
  return bytes.subarray(0, end).toString("latin1");
}

/** The ustar checksum: the sum of every header byte, with the 8 checksum bytes counted as spaces. */
function tarChecksum(block) {
  let sum = 0;
  for (let index = 0; index < TAR_BLOCK; index += 1) sum += index >= 148 && index < 156 ? TAR_SPACE : block[index];
  return sum;
}

/**
 * OCTX-911: the gunzip output ceiling and the measured platform tarballs it is guarded against.
 *
 * `readTarEntries` caps the decompressed output so a gzip bomb is a refusal, not memory
 * exhaustion (OCTX-907 review N9). Each platform tarball carries the compiled binary, so the
 * ceiling is measured against the largest REAL platform tarball.
 *
 * MEASURED 2026-12-16T04:29Z from the latest real release artifact in this repository: release
 * run 48909340295 (workflow_dispatch of release.yml, 2026-12-12, head
 * 6a71fc3e096e0310670298e5178b11060eb00242 on fix/OCTX-898-repoint-peers). No candidate run has
 * been dispatched, so the six `ladybug-package-qualification-<platform>-48909340295` artifacts
 * are the latest real packed platform tarballs (packed before that job failed later in its
 * qualification step). Uncompressed size is the gunzip output, the quantity the ceiling bounds:
 *
 *   platform      tgz bytes   uncompressed bytes   MiB     sha256 of the .tgz
 *   linux-x64     46644758    125146112            119.35  24ac4f24cf8a3f48e9324d99a67034bd9434137ea7d225e19839c64cae14d3ca
 *   linux-arm64   46423665    122663936            116.98  cc674bf591ab8818b543148a437444081deaea246ab673a2a0ad3a46c1aa2dab
 *   win32-x64     39515003    100170752             95.53  c71c4f3a96985d688d7953efb01e9f8ff5367934c99373655a00b0e9f74da3ee
 *   win32-arm64   38467870     96997376             92.50  9c37176243578c5f3636b8c344282015d3187e3fea57745a98fc7f0dc8f51cfa
 *   darwin-x64    33270110     92507136             88.22  b4c848fe5f35dd37815d8be86aacaef1e3049759845f2baa68e0eb4aa8e4d89e
 *   darwin-arm64  30756728     85872128             81.89  8ae7410dce83d6aea2aa9801f6a5622021ee68535f2b9f666ba3674e283b9fef
 *
 * The largest is linux-x64 at 125,146,112 bytes (119.35 MiB), 2.145x under the 256 MiB ceiling;
 * 2x it is 238.70 MiB, and 128 MiB (half the ceiling) is the headroom limit. The guard in
 * test/octx911-gunzip-ceiling.test.ts fails when the recorded largest is within 2x of the
 * ceiling (above 128 MiB) or when the ceiling is below 2x the measurement. Re-measure from a new
 * candidate or release artifact when the compiled binary grows; never widen the guard to pass.
 */
export const GUNZIP_CEILING_BYTES = 256 * 2 ** 20;

/**
 * The measured uncompressed sizes (gunzip output bytes) of the six platform tarballs from the
 * 2026-12-12 release artifact named above, keyed by platform (win32 included).
 */
export const PLATFORM_TARBALL_UNCOMPRESSED_BYTES = Object.freeze({
  "linux-x64": 125_146_112,
  "linux-arm64": 122_663_936,
  "win32-x64": 100_170_752,
  "win32-arm64": 96_997_376,
  "darwin-x64": 92_507_136,
  "darwin-arm64": 85_872_128,
});

/** The largest measured platform tarball (linux-x64, 125,146,112 bytes); the headroom guard's input. */
export const LARGEST_PLATFORM_TARBALL_UNCOMPRESSED_BYTES = 125_146_112;

/**
 * The validated entries of a gzipped ustar archive (OCTX-883 B1, OCTX-907).
 *
 * A receipt binds the name and version read from the tarball's OWN package.json, so this reader
 * refuses every archive where its reading and npm's (node-tar + pacote, which extracts with
 * strip: 1 and takes the LAST package.json) could differ. Beyond the path shapes (one `package/`
 * first component, no `.`/`..`/empty segment, no trailing dot or space, one case-insensitive
 * name), it requires a BYTE-CANONICAL header on every member: canonical octal fields (or an
 * all-NUL field where npm emits one), an empty linkname, an empty ustar prefix, printable-ASCII
 * name/prefix/uname/gname with NULs only as tail padding, a checksum whose terminator is inside
 * the 8-byte field, only regular typeflags, two end-of-archive zero blocks and no data after the
 * first. Any other shape is refused, never imitated (the opum-doc common rule and the opum-core
 * canonical-header finding).
 *
 * @returns {{ path: string, size: number, data: Buffer }[]}
 */
export function readTarEntries(bytes) {
  let tar;
  try {
    // The 256 MiB ceiling on the decompressed output so a gzip bomb is a refusal, not memory
    // exhaustion (OCTX-907 review N9); OCTX-911 records the measured platform tarballs beside it.
    tar = gunzipSync(bytes, { maxOutputLength: GUNZIP_CEILING_BYTES });
  } catch (error) {
    fail(`the tarball is not a gzipped archive: ${messageOf(error)}`);
  }
  const entries = [];
  const folded = new Set();
  let manifestEntries = 0;
  let zeroBlocks = 0;
  let offset = 0;
  while (offset + TAR_BLOCK <= tar.length) {
    const header = tar.subarray(offset, offset + TAR_BLOCK);
    if (header.every((byte) => byte === 0)) {
      zeroBlocks += 1;
      offset += TAR_BLOCK;
      continue;
    }
    // node-tar ends only at the SECOND zero block; data after the first is a different archive.
    if (zeroBlocks > 0) fail("the tarball carries data after the first end-of-archive block");
    // The checksum is the 8-byte field. node-tar reads 12 bytes, so the terminator must be
    // INSIDE the 8 (B2a) and the computed value is over the whole header.
    const stored = canonicalOctal(header, 148, 8, "checksum");
    const computed = tarChecksum(header);
    if (stored !== computed) {
      fail(`the tarball header's checksum ${stored} is not its computed ${computed}; refusing an unverified header`);
    }
    // Byte-canonical numeric fields (B1a), with the all-NUL fields a real npm pack emits.
    canonicalOctal(header, 100, 8, "mode", true);
    canonicalOctal(header, 108, 8, "uid", true);
    canonicalOctal(header, 116, 8, "gid", true);
    const size = canonicalOctal(header, 124, 12, "size");
    canonicalOctal(header, 136, 12, "mtime", true);
    canonicalOctal(header, 329, 8, "devmajor", true);
    canonicalOctal(header, 337, 8, "devminor", true);
    if (header[475] === 0) {
      canonicalOctal(header, 476, 12, "atime", true);
      canonicalOctal(header, 488, 12, "ctime", true);
    }
    // A non-empty linkname on a regular-file header is a node-tar "linkpath forbidden" refusa
    // (B1b), after which node-tar parses the body as headers.
    if (header.subarray(157, 257).some((byte) => byte !== 0)) {
      fail(`the tarball member ${JSON.stringify(tarString(header, 0, 100))} carries a linkname; refusing`);
    }
    const typeflag = header[156] ?? 0;
    if (typeflag !== 0 && typeflag !== 0x30) {
      fail(
        `the tarball member ${JSON.stringify(tarString(header, 0, 100))} has typeflag ${JSON.stringify(String.fromCharCode(typeflag))}; only regular files are accepted`,
      );
    }
    const name = asciiTextField(header.subarray(0, 100), "name");
    if (name.includes("\\") || name.includes(":")) {
      fail(`the tarball member ${JSON.stringify(name)} carries a backslash or colon in its name; refusing`);
    }
    // node-tar reads a 130-byte prefix when byte 475 is 0 (atime/ctime live at 476-500 and are
    // parsed then), and the 155-byte prefix only when byte 475 is set (header.js:120-127).
    const prefix = asciiTextField(header.subarray(345, header[475] === 0 ? 475 : 500), "prefix");
    asciiTextField(header.subarray(265, 297), "uname");
    asciiTextField(header.subarray(297, 329), "gname");
    if (prefix !== "") fail(`the tarball member ${JSON.stringify(name)} carries a ustar prefix; refusing`);
    const segments = name.split("/");
    if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) {
      fail(`the tarball member ${JSON.stringify(name)} has an empty, . or .. path segment`);
    }
    if (segments.some((segment) => segment.endsWith(".") || segment.endsWith(" "))) {
      fail(`the tarball member ${JSON.stringify(name)} has a segment ending in . or space; a filesystem alias`);
    }
    if (segments.length < 2 || segments[0] !== "package") {
      fail(
        `the tarball member ${JSON.stringify(name)} is not under package/; refusing a first path component other than package`,
      );
    }
    if (name === "package/package.json") {
      manifestEntries += 1;
      if (manifestEntries > 1) fail("the tarball carries more than one package/package.json");
    }
    const foldedName = name.toLowerCase();
    if (folded.has(foldedName)) {
      fail(
        `the tarball has two names that differ only by case (${JSON.stringify(name)}); a case-insensitive filesystem alias`,
      );
    }
    folded.add(foldedName);
    const start = offset + TAR_BLOCK;
    const end = start + size;
    if (end > tar.length) fail(`the tarball is truncated at ${JSON.stringify(name)}`);
    entries.push({ path: name, size, data: tar.subarray(start, end) });
    offset = start + Math.ceil(size / TAR_BLOCK) * TAR_BLOCK;
  }
  if (offset !== tar.length) {
    const rest = tar.subarray(offset);
    if (!rest.every((byte) => byte === 0)) fail("the tarball has a partial or non-zero trailing block");
  }
  if (zeroBlocks < 2) fail("the tarball does not end with two zero blocks");
  return entries;
}

/**
 * The parsed `package/package.json` of a gzipped npm tarball. Exactly one entry may carry that
 * path; a second is a refusal. The manifest is that entry's own bytes.
 */
export function readPackedManifest(bytes) {
  const entries = readTarEntries(bytes);
  const manifests = entries.filter((entry) => entry.path === "package/package.json");
  if (manifests.length !== 1) {
    fail(`the tarball does not carry exactly one package/package.json (found ${manifests.length})`);
  }
  const manifestEntry = manifests[0];
  if (manifestEntry === undefined) fail("the tarball does not carry a package/package.json");
  let manifest;
  try {
    manifest = JSON.parse(manifestEntry.data.toString("utf8"));
  } catch (error) {
    fail(`the tarball's package/package.json is not JSON: ${messageOf(error)}`);
  }
  if (manifest === null || typeof manifest !== "object" || Array.isArray(manifest)) {
    fail("the tarball's package/package.json is not an object");
  }
  return manifest;
}

/** @type {(message: string) => never} */
const fail = (message) => {
  throw new Error(message);
};

const string = (value, name) => {
  if (typeof value !== "string" || value === "") fail(`${name} is empty or not a string`);
  return value;
};

const messageOf = (error) => (error instanceof Error ? error.message : String(error));

/** The directory's entries, sorted; an unreadable directory is a refusal, never an empty list. */
const entries = (dir) => {
  try {
    return readdirSync(dir).sort();
  } catch (error) {
    throw new Error(`could not read the tarball directory ${JSON.stringify(dir)}: ${messageOf(error)}`);
  }
};

/** The file's bytes; an unreadable file is a refusal, never empty bytes. */
const bytesOf = (path) => {
  try {
    return readFileSync(path);
  } catch (error) {
    throw new Error(`could not read ${JSON.stringify(path)}: ${messageOf(error)}`);
  }
};

/**
 * GITHUB_WORKFLOW_REF is `<owner>/<repo>/.github/workflows/<file>@refs/...`. Strip the
 * repository prefix and the ref suffix, and refuse anything that is not a workflow FILE
 * PATH. The display name (e.g. "Release") never has this shape, so it is refused rather
 * than silently recorded.
 */
export function deriveWorkflowPath(workflowRef, repository) {
  const ref = string(workflowRef, "workflow_ref");
  const repo = string(repository, "repository");
  const prefix = `${repo}/`;
  if (!ref.startsWith(prefix)) {
    fail(`workflow_ref ${JSON.stringify(ref)} does not start with ${JSON.stringify(prefix)}`);
  }
  const match = /^(\.github\/workflows\/[^/]+\.ya?ml)@refs\/.*$/.exec(ref.slice(prefix.length));
  if (match === null) {
    fail(
      `workflow_ref ${JSON.stringify(ref)} does not name a workflow file path followed by @refs/...; refusing the display name or any other form`,
    );
  }
  const path = match[1];
  if (path === undefined) fail(`workflow_ref ${JSON.stringify(ref)} names no workflow file path`);
  if (!WORKFLOW.test(path)) fail(`workflow ${JSON.stringify(path)} is not a .github/workflows file path`);
  return path;
}

/**
 * The exact eight-tarball candidate set, in the contract's order (platforms first). DEC-317
 * (a13) Q1: the QUALIFYING candidate packs at the exact release version X, so every entry is at
 * X — the launcher and the alias included. N identifies a candidate only through its run id and
 * receipt; no package carries an rc version, because rc bytes could never ship as X.
 */
export function expectedCandidateTarballs({ version, platforms }) {
  const x = string(version, "version");
  if (!STABLE.test(x)) fail(`version ${JSON.stringify(x)} is not a stable X.Y.Z`);
  if (x === "0.0.0") fail("version 0.0.0 is the pre-release placeholder, not a candidate's X");
  if (!Array.isArray(platforms) || platforms.length === 0) fail("platforms is empty");
  const seen = new Set();
  for (const platform of platforms) {
    if (typeof platform !== "string" || !PLATFORM.test(platform)) {
      fail(`platform ${JSON.stringify(platform)} is not <os>-<cpu>`);
    }
    if (seen.has(platform)) fail(`platform ${JSON.stringify(platform)} is listed twice`);
    seen.add(platform);
  }
  const list = [];
  for (const platform of platforms) list.push({ name: `@opum-ai/context-${platform}`, version: x });
  // The launcher and the alias are packed at X too: these are the bytes that ship.
  list.push({ name: "@opum-ai/context", version: x });
  list.push({ name: "@opum-ai/lore", version: x });
  return list.map((entry) => {
    if (!SCOPED.test(entry.name)) fail(`candidate package name ${JSON.stringify(entry.name)} is not scoped`);
    return { ...entry, filename: candidateFilename(entry.name, entry.version) };
  });
}

/**
 * Validate every receipt input, recompute each tarball's integrity from the bytes in
 * `dir`, and return the receipt object. `dir` must hold EXACTLY the candidate's eight
 * tarballs and nothing else, so the artifact cannot carry an extra or a missing file.
 * Every tarball carries the same `attestation_id`: one actions/attest-build-provenance
 * call attests the whole subject set, and its id is what the release run verifies.
 */
export function buildCandidateReceipt(input) {
  const repository = string(input.repository, "repository");
  if (!REPOSITORY.test(repository)) fail(`repository ${JSON.stringify(repository)} is not owner/name`);
  const workflow = deriveWorkflowPath(input.workflowRef, repository);
  const runId = string(input.runId, "run_id");
  if (!COUNT.test(runId) || !Number.isSafeInteger(Number(runId)))
    fail(`run_id ${JSON.stringify(runId)} is not a positive integer`);
  const runAttempt = string(input.runAttempt, "run_attempt");
  if (!COUNT.test(runAttempt) || !Number.isSafeInteger(Number(runAttempt))) {
    fail(`run_attempt ${JSON.stringify(runAttempt)} is not a positive integer`);
  }
  const ref = string(input.ref, "ref");
  if (ref === "refs/tags" || ref.startsWith("refs/tags/")) {
    fail(`ref ${JSON.stringify(ref)} is a tag; a candidate is dispatched from a named branch ref`);
  }
  if (!BRANCH.test(ref)) fail(`ref ${JSON.stringify(ref)} is not a named branch ref (refs/heads/<name>)`);
  const sha = string(input.sha, "sha");
  if (!SHA.test(sha)) fail(`sha ${JSON.stringify(sha)} is not 40 lowercase hex characters`);
  // DEC-317 (a13) Q1 execution ruling: N identifies a candidate only through its run id and
  // receipt, so the receipt carries it as `rc` — a number, never a package version.
  const rc = string(input.rc, "rc");
  if (!COUNT.test(rc) || !Number.isSafeInteger(Number(rc))) fail(`rc ${JSON.stringify(rc)} is not a positive integer`);
  const attestationId = string(input.attestationId, "attestation_id");
  if (!ATTESTATION_ID.test(attestationId)) {
    fail(`attestation_id ${JSON.stringify(attestationId)} is not a non-empty attestation id`);
  }
  const dir = string(input.dir, "dir");
  const platforms = String(input.platforms ?? "")
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  const expected = expectedCandidateTarballs({ version: input.version, platforms });

  const actual = entries(dir);
  const wanted = expected.map((entry) => entry.filename).sort();
  const missing = wanted.filter((filename) => !actual.includes(filename));
  const extra = actual.filter((filename) => !wanted.includes(filename));
  if (missing.length > 0 || extra.length > 0) {
    fail(
      `the tarball directory ${JSON.stringify(dir)} does not hold exactly the candidate's ${wanted.length} tarballs` +
        `${missing.length > 0 ? `; missing ${missing.join(", ")}` : ""}` +
        `${extra.length > 0 ? `; unexpected ${extra.join(", ")}` : ""}`,
    );
  }

  const tarballs = expected.map((entry) => {
    const bytes = bytesOf(join(dir, entry.filename));
    // The name and version come from the BYTES, not the filename: an rc manifest inside an
    // X-named file, or a wrong name, is a different artifact and refuses (review B1).
    const manifest = readPackedManifest(bytes);
    if (manifest.name !== entry.name || manifest.version !== entry.version) {
      fail(
        `the tarball ${JSON.stringify(entry.filename)} carries ${JSON.stringify(manifest.name)}@${JSON.stringify(manifest.version)}, not ${entry.name}@${entry.version}; a candidate carries X and its packed manifest must agree`,
      );
    }
    return {
      name: entry.name,
      version: entry.version,
      filename: entry.filename,
      integrity: sha512Integrity(bytes),
      attestation_id: attestationId,
    };
  });

  return {
    repository,
    workflow,
    run_id: Number(runId),
    run_attempt: Number(runAttempt),
    ref,
    sha,
    rc: Number(rc),
    tarballs,
  };
}

/** Key-order-insensitive equality, so a reordered but otherwise identical receipt still matches. */
const canonical = (value) => {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object") {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
};

/**
 * Re-derive the receipt from the identity inputs and the bytes in `dir`, and refuse unless it
 * equals the stored receipt at `receiptPath`. This proves BOTH directions: the bytes are the
 * receipt's (every sha512 recomputed) and the receipt names THIS candidate (repository, workflow,
 * run, ref, sha, X, attestation id and the exact expected tarball set). Used as the step
 * immediately before the artifact upload.
 */
export function verifyCandidateReceipt(input) {
  const dir = string(input.dir, "dir");
  const receiptPath = string(input.receiptPath, "receipt");
  let stored;
  try {
    stored = JSON.parse(readFileSync(receiptPath, "utf8"));
  } catch (error) {
    fail(`could not read the candidate receipt ${JSON.stringify(receiptPath)}: ${messageOf(error)}`);
  }
  const recomputed = buildCandidateReceipt({
    repository: input.repository,
    workflowRef: input.workflowRef,
    runId: input.runId,
    runAttempt: input.runAttempt,
    ref: input.ref,
    sha: input.sha,
    rc: input.rc,
    version: input.version,
    attestationId: input.attestationId,
    platforms: input.platforms,
    dir,
  });
  if (canonical(stored) !== canonical(recomputed)) {
    fail(
      `the stored candidate receipt is not the receipt these inputs and bytes produce: its set, a field, an integrity or the attestation id disagrees (${JSON.stringify(receiptPath)})`,
    );
  }
  return recomputed;
}

const USAGE =
  'usage: candidate-receipt.mjs --repository <owner/name> --workflow-ref <GITHUB_WORKFLOW_REF> --run-id <id> --run-attempt <n> --ref <refs/heads/...> --sha <40-hex> --rc <N> --version <X> --attestation-id <id> --platforms "<p1 p2 ...>" --dir <tarball dir> --out <file>\n' +
  "       candidate-receipt.mjs --verify --repository ... --workflow-ref ... --run-id ... --run-attempt ... --ref ... --sha ... --rc <N> --version ... --attestation-id ... --platforms ... --dir <tarball dir> --receipt <file>";

function main(argv) {
  const flag = (name) => {
    const at = argv.indexOf(`--${name}`);
    return at === -1 ? undefined : argv[at + 1];
  };
  try {
    if (argv.includes("--verify")) {
      const required = [
        "repository",
        "workflow-ref",
        "run-id",
        "run-attempt",
        "ref",
        "sha",
        "rc",
        "version",
        "attestation-id",
        "platforms",
        "dir",
        "receipt",
      ];
      if (required.some((name) => flag(name) === undefined || flag(name) === "")) {
        console.error(USAGE);
        return 2;
      }
      const verified = verifyCandidateReceipt({
        repository: flag("repository"),
        workflowRef: flag("workflow-ref"),
        runId: flag("run-id"),
        runAttempt: flag("run-attempt"),
        ref: flag("ref"),
        sha: flag("sha"),
        rc: flag("rc"),
        version: flag("version"),
        attestationId: flag("attestation-id"),
        platforms: flag("platforms"),
        dir: flag("dir"),
        receiptPath: flag("receipt"),
      });
      console.log(
        `candidate receipt verified: ${verified.tarballs.length} tarballs, ${verified.sha} at ${verified.ref} (${verified.workflow})`,
      );
      return 0;
    }
    const out = flag("out");
    if (out === undefined || out === "") {
      console.error(USAGE);
      return 2;
    }
    const receipt = buildCandidateReceipt({
      repository: flag("repository"),
      workflowRef: flag("workflow-ref"),
      runId: flag("run-id"),
      runAttempt: flag("run-attempt"),
      ref: flag("ref"),
      sha: flag("sha"),
      rc: flag("rc"),
      version: flag("version"),
      attestationId: flag("attestation-id"),
      platforms: flag("platforms"),
      dir: flag("dir"),
    });
    writeFileSync(out, `${JSON.stringify(receipt, null, 2)}\n`);
    console.log(
      `candidate receipt: ${receipt.tarballs.length} tarballs at ${receipt.ref} ${receipt.sha} (${receipt.workflow})`,
    );
    return 0;
  } catch (error) {
    console.error(`::error::${workflowCommandData(error instanceof Error ? error.message : String(error))}`);
    return 1;
  }
}

/**
 * Escape text for the DATA part of a workflow command (`::error::<data>`), per GitHub's
 * rules: `%` -> `%25`, CR -> `%0D`, LF -> `%0A`. `%` goes first, or the `%` the other
 * two introduce would itself be escaped. The runner reads the log line by line BEFORE
 * it parses a command, so an unescaped interior line break would end this command and
 * print whatever follows as a new one (LCLI-636).
 * @param {string} text
 */
function workflowCommandData(text) {
  return String(text).replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
}

if (isMain(import.meta.url)) process.exitCode = main(process.argv.slice(2));
