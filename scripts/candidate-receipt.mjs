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
const tarString = (block, start, length) => {
  const slice = block.subarray(start, start + length);
  const nul = slice.indexOf(0);
  return slice.subarray(0, nul === -1 ? length : nul).toString("utf8");
};

/**
 * Strict octal: trailing NUL/space padding only, and every remaining byte must be 0-7. A sign,
 * a digit after a NUL, or any junk is a refusal. node-tar's own parser is lenient; a receipt
 * must be stricter than the reader whose reading it is proving.
 */
function tarOctal(block, start, length, label) {
  const slice = block.subarray(start, start + length);
  let end = slice.length;
  while (end > 0 && (slice[end - 1] === 0 || slice[end - 1] === 0x20)) end -= 1;
  const text = slice.subarray(0, end).toString("utf8");
  if (!/^[0-7]+$/.test(text)) {
    fail(`the tarball header's ${label} ${JSON.stringify(text)} is not an octal number`);
  }
  const value = Number.parseInt(text, 8);
  if (!Number.isSafeInteger(value)) fail(`the tarball header's ${label} is not a safe integer`);
  return value;
}

/** The ustar checksum: the sum of every header byte, with the 8 checksum bytes counted as spaces. */
function tarChecksum(block) {
  let sum = 0;
  for (let index = 0; index < TAR_BLOCK; index += 1) sum += index >= 148 && index < 156 ? 0x20 : block[index];
  return sum;
}

/**
 * The parsed `package/package.json` of a gzipped npm tarball (OCTX-883 B1, OCTX-907).
 *
 * A receipt binds the name and version read from the tarball's OWN package.json, so this reader
 * refuses every archive where its reading and npm's (node-tar + pacote, which extracts with
 * strip: 1 and takes the LAST package.json) could differ: more than one package.json entry, any
 * first path component other than `package`, any `.`/`..`/empty segment, a ustar prefix, a
 * non-regular typeflag, a bad header checksum, or data after the first end-of-archive block. It
 * also requires two zero blocks and a strict octal size. Ambiguous shapes are refused, never
 * imitated (the opum-doc common rule recorded on OCTX-907).
 */
export function readPackedManifest(bytes) {
  let tar;
  try {
    tar = gunzipSync(bytes);
  } catch (error) {
    fail(`the tarball is not a gzipped archive: ${messageOf(error)}`);
  }
  let offset = 0;
  let manifest;
  let found = 0;
  let zeroBlocks = 0;
  while (offset + TAR_BLOCK <= tar.length) {
    const header = tar.subarray(offset, offset + TAR_BLOCK);
    if (header.every((byte) => byte === 0)) {
      zeroBlocks += 1;
      offset += TAR_BLOCK;
      continue;
    }
    // node-tar ends only at the SECOND zero block; data after the first is a different archive.
    if (zeroBlocks > 0) fail("the tarball carries data after the first end-of-archive block");
    const stored = tarOctal(header, 148, 8, "checksum");
    const computed = tarChecksum(header);
    if (stored !== computed) {
      fail(`the tarball header's checksum ${stored} is not its computed ${computed}; refusing an unverified header`);
    }
    const typeflag = header[156] ?? 0;
    if (typeflag !== 0 && typeflag !== 0x30) {
      fail(
        `the tarball member ${JSON.stringify(tarString(header, 0, 100))} has typeflag ${JSON.stringify(String.fromCharCode(typeflag))}; only regular files are accepted`,
      );
    }
    const prefix = tarString(header, 345, 155);
    const name = tarString(header, 0, 100);
    if (prefix !== "") fail(`the tarball member ${JSON.stringify(name)} carries a ustar prefix; refusing`);
    const segments = name.split("/");
    if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) {
      fail(`the tarball member ${JSON.stringify(name)} has an empty, . or .. path segment`);
    }
    if (segments.length < 2 || segments[0] !== "package") {
      fail(
        `the tarball member ${JSON.stringify(name)} is not under package/; refusing a first path component other than package`,
      );
    }
    const size = tarOctal(header, 124, 12, "size");
    const start = offset + TAR_BLOCK;
    const end = start + size;
    if (end > tar.length) fail(`the tarball is truncated at ${JSON.stringify(name)}`);
    if (name === "package/package.json") {
      found += 1;
      if (found > 1) fail("the tarball carries more than one package/package.json");
      try {
        manifest = JSON.parse(tar.subarray(start, end).toString("utf8"));
      } catch (error) {
        fail(`the tarball's package/package.json is not JSON: ${messageOf(error)}`);
      }
    }
    offset = start + Math.ceil(size / TAR_BLOCK) * TAR_BLOCK;
  }
  if (offset !== tar.length) {
    const rest = tar.subarray(offset);
    if (!rest.every((byte) => byte === 0)) fail("the tarball has a partial or non-zero trailing block");
  }
  if (zeroBlocks < 2) fail("the tarball does not end with two zero blocks");
  if (found !== 1) fail(`the tarball does not carry exactly one package/package.json (found ${found})`);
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
