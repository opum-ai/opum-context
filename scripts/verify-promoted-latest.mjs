#!/usr/bin/env node
// OCTX-867: finalize's registry verification that the promoted release is what `latest` serves.
//
// On the stored-candidate route the promote and alias jobs move `latest` and stage the launcher
// and alias at X. Before finalize creates the tag vX at S and cuts the GitHub Release, this script
// proves, against the anonymous public registry and the release run's candidate receipt, that:
//   - `dist-tags.latest` on ALL EIGHT packages reads X (six platforms, the launcher and
//     @opum-ai/lore), and
//   - the served `dist.integrity` of each package at X equals the candidate receipt's tarball
//     integrity for that package.
//
// It uses node built-ins only (release-provenance.mjs's sparse-checkout sibling constraint) and
// anonymous `npm view` reads: an empty userconfig (so no ~/.npmrc token is sent) and both explicit
// registry pins (so a configured mirror or scope registry cannot answer). Any absent, E404,
// malformed or unreadable answer is a FAILURE, never a pass; a check that read zero packages fails.
// Bounded retry absorbs npm read lag: one read per package per attempt, `--wait-seconds` window,
// default delay 15 seconds (mirrors scripts/promote-latest.mjs readLagAttempts/verifyTags).
//
// Exit codes: 0 pass; 1 verification failure; 2 usage; 3 this script crashed.

import { spawnSync } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import { devNull } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const LAUNCHER_PACKAGE = "@opum-ai/context";
export const ALIAS_PACKAGE = "@opum-ai/lore";
export const PUBLIC_REGISTRY = "https://registry.npmjs.org/";
export const REGISTRY_PINS = Object.freeze([`--registry=${PUBLIC_REGISTRY}`, `--@opum-ai:registry=${PUBLIC_REGISTRY}`]);
/** Anonymous argv tail: no userconfig credential, both public registry pins. */
export const ANONYMOUS = Object.freeze([`--userconfig=${devNull}`, ...REGISTRY_PINS]);
export const VERIFY_DELAY_MS = 15_000;

const STABLE_VERSION = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/;
const SHA = /^[0-9a-f]{40}$/;
const REPOSITORY = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const INTEGRITY = /^sha512-[A-Za-z0-9+/]{86}==$/;
const COUNT = /^[1-9][0-9]{0,17}$/;
const WAIT_SECONDS_GRAMMAR = /^(0|[1-9][0-9]{0,8})$/;
const PLATFORM_PACKAGE = /^@opum-ai\/context-[a-z0-9]+-[a-z0-9]+$/;
const ATTESTATION_ID = /^[0-9A-Za-z-]{1,100}$/;
const BRANCH = /^refs\/heads\/\S+$/;
const WORKFLOW = ".github/workflows/release.yml";
const RECEIPT_KEYS = ["repository", "workflow", "run_id", "run_attempt", "ref", "sha", "rc", "tarballs"];
const TARBALL_KEYS = ["name", "version", "filename", "integrity", "attestation_id"];
const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const PACKAGE_JSON = join(SCRIPT_DIR, "..", "package.json");
const USAGE =
  "usage: node scripts/verify-promoted-latest.mjs --receipt <candidate-receipt.json> --version <X.Y.Z> --repository <owner/name> --expect-sha <40-hex> --launcher-rc <N> [--wait-seconds N]";

const str = (/** @type {unknown} */ value) => (typeof value === "string" ? value : "");
const messageOf = (/** @type {unknown} */ error) => (error instanceof Error ? error.message : String(error));
const isObject = (/** @type {unknown} */ value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const sameKeySet = (/** @type {Record<string, unknown>} */ value, /** @type {string[]} */ keys) =>
  Object.keys(value).sort().join(",") === [...keys].sort().join(",");
const defaultSleep = (/** @type {number} */ ms) => new Promise((resolve) => setTimeout(resolve, ms));
function workflowCommandData(/** @type {string} */ text) {
  return String(text).replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
}

/** The one argv a package's `latest` dist-tag is read with, anonymously. @param {string} name */
export function latestReadArgs(name) {
  return ["view", name, "dist-tags.latest", "--prefer-online", ...ANONYMOUS];
}

/** The one argv one version's registry metadata is read with, anonymously. @param {string} spec */
export function versionReadArgs(spec) {
  return ["view", spec, "--json", "--prefer-online", ...ANONYMOUS];
}

/** The default npm runner: spawnSync, never a shell. Tests inject their own runner. @param {string[]} args */
export function defaultRunNpm(args) {
  const result = spawnSync("npm", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  return {
    status: typeof result.status === "number" ? result.status : 1,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

/** How many reads fit a wait window at delayMs apart: one at the start, then one per delay. */
export function readLagAttempts(windowSeconds, delayMs = VERIFY_DELAY_MS) {
  const reads = Math.floor((Number(windowSeconds) * 1000) / delayMs) + 1;
  return Number.isFinite(reads) && reads >= 1 ? reads : 1;
}

/**
 * The exact eight-package set a promoted release serves at X: the six platform packages from the
 * manifest's optionalDependencies, the launcher, and the @opum-ai/lore alias.
 * @param {{version: string, platforms: string[]}} input
 * @returns {{name: string, version: string, filename: string}[]}
 */
export function expectedPackageRows({ version, platforms }) {
  if (typeof version !== "string" || !STABLE_VERSION.test(version)) {
    throw new Error(`version ${JSON.stringify(version)} is not an X.Y.Z release`);
  }
  if (!Array.isArray(platforms) || platforms.length === 0) throw new Error("platforms is empty");
  const seen = new Set();
  for (const name of platforms) {
    if (typeof name !== "string" || !PLATFORM_PACKAGE.test(name)) {
      throw new Error(`platform package ${JSON.stringify(name)} is not a declared @opum-ai/context-<os>-<cpu> name`);
    }
    if (seen.has(name)) throw new Error(`platform package ${JSON.stringify(name)} is listed twice`);
    seen.add(name);
  }
  const names = [...platforms, LAUNCHER_PACKAGE, ALIAS_PACKAGE];
  return names.map((name) => ({
    name,
    version,
    filename: `${name.replace(/^@/, "").replace("/", "-")}-${version}.tgz`,
  }));
}

/**
 * Every problem that makes the candidate receipt unusable for the promoted verification. Requires
 * the candidate receipt contract shape and EXACTLY the eight expected rows at X, with no missing,
 * extra or duplicate row.
 * @param {any} receipt
 * @param {{version?: string, repository?: string, expectSha?: string, launcherRc?: string, platforms?: string[]}} input
 * @returns {string[]}
 */
export function receiptProblems(receipt, input = {}) {
  const { version, repository, expectSha, launcherRc, platforms } = input;
  if (!isObject(receipt)) {
    return ["the candidate receipt is not an object; an unreadable receipt is not a proven candidate"];
  }
  const problems = [];
  if (!sameKeySet(receipt, RECEIPT_KEYS)) {
    problems.push(`the receipt keys [${Object.keys(receipt)}] are not exactly [${RECEIPT_KEYS}]`);
  }
  if (!REPOSITORY.test(str(repository)))
    problems.push(`the repository ${JSON.stringify(repository)} is not owner/name`);
  if (receipt.repository !== repository) {
    problems.push(`the receipt belongs to ${JSON.stringify(receipt.repository)}, not ${JSON.stringify(repository)}`);
  }
  if (receipt.workflow !== WORKFLOW) {
    problems.push(
      `the receipt workflow is ${JSON.stringify(receipt.workflow)}, not ${JSON.stringify(WORKFLOW)}; it was not packed by release.yml`,
    );
  }
  if (!Number.isSafeInteger(receipt.run_id) || receipt.run_id < 1) {
    problems.push(`the receipt run_id ${JSON.stringify(receipt.run_id)} is not a positive integer`);
  }
  if (!Number.isSafeInteger(receipt.run_attempt) || receipt.run_attempt < 1) {
    problems.push(`the receipt run_attempt ${JSON.stringify(receipt.run_attempt)} is not a positive integer`);
  }
  if (!BRANCH.test(str(receipt.ref))) {
    problems.push(`the receipt ref ${JSON.stringify(receipt.ref)} is not a named branch ref (refs/heads/<name>)`);
  }
  if (!SHA.test(str(receipt.sha))) {
    problems.push(`the receipt sha ${JSON.stringify(receipt.sha)} is not 40 lowercase hex characters`);
  } else if (receipt.sha !== expectSha) {
    problems.push(
      `the receipt sha ${JSON.stringify(receipt.sha)} is not the expected candidate sha S ${JSON.stringify(expectSha)}`,
    );
  }
  if (!Number.isSafeInteger(receipt.rc) || receipt.rc < 1) {
    problems.push(`the receipt rc ${JSON.stringify(receipt.rc)} is not a positive integer (the candidate label N)`);
  } else if (String(receipt.rc) !== String(launcherRc)) {
    problems.push(
      `the receipt rc ${JSON.stringify(receipt.rc)} is not the dispatch launcher_rc ${JSON.stringify(launcherRc)}`,
    );
  }
  let expected;
  try {
    expected = expectedPackageRows({ version: str(version), platforms: platforms ?? [] });
  } catch (error) {
    problems.push(`the expected promoted package set could not be derived: ${messageOf(error)}`);
    return [...new Set(problems)];
  }
  if (expected.length !== 8) {
    problems.push(`the expected promoted set names ${expected.length} package(s), not exactly eight`);
  }
  const rows = receipt.tarballs;
  if (!Array.isArray(rows)) {
    problems.push("the receipt tarballs is not an array");
    return [...new Set(problems)];
  }
  if (rows.length !== expected.length) {
    problems.push(
      `the receipt carries ${rows.length} tarballs, expected exactly ${expected.length} (the eight packages at ${version})`,
    );
  }
  /** @type {Map<string, any>} */
  const byName = new Map();
  for (const [index, entry] of rows.entries()) {
    if (!isObject(entry)) {
      problems.push(`the receipt tarball row ${index + 1} is not an object`);
      continue;
    }
    if (!sameKeySet(entry, TARBALL_KEYS)) {
      problems.push(
        `the receipt tarball row ${index + 1} keys [${Object.keys(entry)}] are not exactly [${TARBALL_KEYS}]`,
      );
    }
    const name = str(entry.name);
    if (byName.has(name)) problems.push(`the receipt names ${JSON.stringify(entry.name)} more than once`);
    byName.set(name, entry);
    if (!INTEGRITY.test(str(entry.integrity))) {
      problems.push(
        `the row for ${JSON.stringify(entry.name)} carries integrity ${JSON.stringify(entry.integrity)}, not sha512-<base64>`,
      );
    }
    if (!ATTESTATION_ID.test(str(entry.attestation_id))) {
      problems.push(
        `the row for ${JSON.stringify(entry.name)} carries attestation_id ${JSON.stringify(entry.attestation_id)}, not a GitHub attestation id`,
      );
    }
  }
  const wanted = new Map(expected.map((row) => [row.name, row]));
  for (const [name, want] of wanted) {
    const entry = byName.get(name);
    if (entry === undefined) {
      problems.push(`the receipt does not carry ${name}`);
      continue;
    }
    if (entry.version !== want.version) {
      problems.push(
        `the receipt's ${name} is ${JSON.stringify(entry.version)}, not the candidate version ${JSON.stringify(want.version)}`,
      );
    }
    if (entry.filename !== want.filename) {
      problems.push(
        `the receipt's ${name} filename is ${JSON.stringify(entry.filename)}, not ${JSON.stringify(want.filename)}`,
      );
    }
  }
  for (const name of byName.keys()) {
    if (!wanted.has(name)) problems.push(`the receipt carries unexpected package ${JSON.stringify(name)}`);
  }
  return [...new Set(problems)];
}

/**
 * Read one package's `latest` dist-tag. Absent, E404, a non-zero exit, empty output or a malformed
 * answer is a FAILURE (never a pass).
 * @param {string} name
 * @param {(args: string[]) => {status?: number, stdout?: string, stderr?: string}} [run]
 * @returns {{ok: boolean, value?: string, reason?: string}}
 */
export function readLatest(name, run = defaultRunNpm) {
  let result;
  try {
    result = run(latestReadArgs(name));
  } catch (error) {
    return { ok: false, reason: `could not read ${name} dist-tags.latest (${messageOf(error)})` };
  }
  if (!isObject(result)) return { ok: false, reason: `could not read ${name} dist-tags.latest (no result)` };
  const stdout = str(result.stdout).trim();
  if (result.status !== 0) {
    return { ok: false, reason: `npm view ${name} dist-tags.latest exited ${String(result.status)}` };
  }
  if (stdout === "") return { ok: false, reason: `${name} dist-tags.latest is absent (empty output)` };
  let value = stdout;
  if (value.startsWith('"')) {
    try {
      const parsed = JSON.parse(value);
      if (typeof parsed !== "string") return { ok: false, reason: `${name} dist-tags.latest is not a string` };
      value = parsed;
    } catch {
      return { ok: false, reason: `${name} dist-tags.latest is malformed (${JSON.stringify(stdout)})` };
    }
  }
  if (/[\r\n]/.test(value) || value === "") {
    return { ok: false, reason: `${name} dist-tags.latest is not a single value (${JSON.stringify(stdout)})` };
  }
  return { ok: true, value };
}

/**
 * Read the served `dist.integrity` of `name@version` from the version document. npm 12 may wrap
 * the object in a one-element array (as scripts/pair-receipt.mjs viewVersion handles). Absent,
 * E404, malformed or missing integrity is a FAILURE.
 * @param {string} name
 * @param {string} version
 * @param {(args: string[]) => {status?: number, stdout?: string, stderr?: string}} [run]
 * @returns {{ok: boolean, value?: string, reason?: string}}
 */
export function readServedIntegrity(name, version, run = defaultRunNpm) {
  let result;
  try {
    result = run(versionReadArgs(`${name}@${version}`));
  } catch (error) {
    return { ok: false, reason: `could not read ${name}@${version} (${messageOf(error)})` };
  }
  if (!isObject(result)) return { ok: false, reason: `could not read ${name}@${version} (no result)` };
  if (result.status !== 0) {
    return { ok: false, reason: `npm view ${name}@${version} exited ${String(result.status)}` };
  }
  let parsed;
  try {
    parsed = JSON.parse(str(result.stdout));
  } catch (error) {
    return { ok: false, reason: `${name}@${version} metadata was not JSON (${messageOf(error)})` };
  }
  const view = Array.isArray(parsed) ? (parsed.length === 1 ? parsed[0] : null) : parsed;
  if (!isObject(view)) return { ok: false, reason: `${name}@${version} metadata is not a single object` };
  const integrity = isObject(view.dist) ? view.dist.integrity : undefined;
  if (typeof integrity !== "string" || !INTEGRITY.test(integrity)) {
    return { ok: false, reason: `${name}@${version} carries no readable dist.integrity` };
  }
  return { ok: true, value: integrity };
}

/**
 * Verify all eight packages across a bounded retry window. `expected` carries each package's
 * name, version and the candidate receipt integrity its served dist.integrity must equal.
 * @param {{expected: {name: string, version: string, integrity: string}[], version?: string, windowSeconds?: number, delayMs?: number, run?: (args: string[]) => {status?: number, stdout?: string, stderr?: string}, sleep?: (ms: number) => Promise<void>, log?: (line: string) => void}} input
 */
export async function verifyPromotedLatest(
  {
    expected,
    version = expected?.[0]?.version ?? "",
    windowSeconds = 0,
    delayMs = VERIFY_DELAY_MS,
    run = defaultRunNpm,
    sleep = defaultSleep,
    log = () => {},
  } = /** @type {any} */ ({}),
) {
  if (!Array.isArray(expected) || expected.length === 0) {
    return {
      ok: false,
      attempts: 0,
      attemptsAllowed: 0,
      readCount: 0,
      rows: [],
      problems: ["the expected promoted set is empty; a check that read zero packages is not a pass"],
    };
  }
  const attemptsAllowed = readLagAttempts(windowSeconds, delayMs);
  let rows = [];
  let problems = [];
  let readCount = 0;
  for (let attempt = 1; attempt <= attemptsAllowed; attempt++) {
    rows = [];
    readCount = 0;
    for (const row of expected) {
      const latest = readLatest(row.name, run);
      readCount += 1;
      const served = readServedIntegrity(row.name, row.version, run);
      readCount += 1;
      const rowProblems = [];
      let latestValue = null;
      let servedValue = null;
      if (!latest.ok) rowProblems.push(latest.reason ?? "latest could not be read");
      else {
        latestValue = latest.value ?? null;
        if (latest.value !== row.version) {
          rowProblems.push(
            `latest reads ${JSON.stringify(latest.value)}, expected ${row.version}; a version that is only staged leaves latest unmoved until the operator approves it on npmjs.com`,
          );
        }
      }
      if (!served.ok) rowProblems.push(served.reason ?? "metadata could not be read");
      else {
        servedValue = served.value ?? null;
        if (served.value !== row.integrity) {
          rowProblems.push(
            `served dist.integrity ${JSON.stringify(served.value)} is not the candidate receipt integrity ${JSON.stringify(row.integrity)}`,
          );
        }
      }
      rows.push({
        name: row.name,
        version: row.version,
        expectedIntegrity: row.integrity,
        latest: latestValue,
        servedIntegrity: servedValue,
        ok: rowProblems.length === 0,
        problems: rowProblems,
      });
    }
    if (readCount === 0) {
      return {
        ok: false,
        attempts: attempt,
        attemptsAllowed,
        readCount,
        rows,
        problems: ["the check read zero packages; not a pass"],
      };
    }
    problems = rows.flatMap((row) => row.problems.map((problem) => `${row.name}@${row.version}: ${problem}`));
    if (problems.length === 0) return { ok: true, attempts: attempt, attemptsAllowed, readCount, rows, problems };
    if (attempt < attemptsAllowed) {
      log(
        `attempt ${attempt}/${attemptsAllowed}: ${problems.length} mismatch(es) at ${version}; retrying in ${Math.round(delayMs / 1000)}s`,
      );
      await sleep(delayMs);
    }
  }
  return { ok: false, attempts: attemptsAllowed, attemptsAllowed, readCount, rows, problems };
}

/**
 * Parse the CLI arguments. Throws on any usage error (the caller exits 2).
 * @param {string[]} argv
 */
export function parseArgs(argv) {
  /** @type {{receipt: string, version: string, repository: string, expectSha: string, launcherRc: string, waitSeconds: number}} */
  const options = { receipt: "", version: "", repository: "", expectSha: "", launcherRc: "", waitSeconds: 0 };
  const seen = new Set();
  const once = (/** @type {string} */ key, /** @type {string} */ flag) => {
    if (seen.has(key)) throw new Error(`${flag} was given twice`);
    seen.add(key);
  };
  const value = (/** @type {number} */ index, /** @type {string} */ flag) => {
    const raw = argv[index + 1];
    if (raw === undefined || raw === "") throw new Error(`${flag} needs a value`);
    return raw;
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--receipt") {
      once("receipt", arg);
      options.receipt = value(i++, arg);
    } else if (arg === "--version") {
      once("version", arg);
      const raw = value(i++, arg);
      if (!STABLE_VERSION.test(raw)) throw new Error(`--version must be an X.Y.Z release; got ${JSON.stringify(raw)}`);
      options.version = raw;
    } else if (arg === "--repository") {
      once("repository", arg);
      const raw = value(i++, arg);
      if (!REPOSITORY.test(raw)) {
        throw new Error(`--repository must be an owner/name repository slug; got ${JSON.stringify(raw)}`);
      }
      options.repository = raw;
    } else if (arg === "--expect-sha") {
      once("expect-sha", arg);
      const raw = value(i++, arg);
      if (!SHA.test(raw)) {
        throw new Error(`--expect-sha must be a 40-character lowercase hex commit SHA; got ${JSON.stringify(raw)}`);
      }
      options.expectSha = raw;
    } else if (arg === "--launcher-rc") {
      once("launcher-rc", arg);
      const raw = value(i++, arg);
      if (!COUNT.test(raw)) {
        throw new Error(`--launcher-rc must be a positive integer with no leading zero; got ${JSON.stringify(raw)}`);
      }
      options.launcherRc = raw;
    } else if (arg === "--wait-seconds") {
      once("wait-seconds", arg);
      const raw = value(i++, arg);
      if (!WAIT_SECONDS_GRAMMAR.test(raw)) {
        throw new Error(
          `--wait-seconds must be a whole number of seconds (0 to 999999999, no leading zero); got ${JSON.stringify(raw)}`,
        );
      }
      options.waitSeconds = Number(raw);
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  if (options.receipt === "") throw new Error("--receipt is required");
  if (options.version === "") throw new Error("--version is required");
  if (options.repository === "") throw new Error("--repository is required");
  if (options.expectSha === "") throw new Error("--expect-sha is required");
  if (options.launcherRc === "") throw new Error("--launcher-rc is required");
  return options;
}

async function main(argv) {
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    console.error(`::error::${workflowCommandData(messageOf(error))}`);
    console.error(USAGE);
    return 2;
  }
  if (process.env.VERIFY_PROMOTED_LATEST_SELFTEST_THROW) {
    throw new TypeError("selftest: simulated defect inside verify-promoted-latest.mjs");
  }
  let receipt;
  try {
    receipt = JSON.parse(readFileSync(options.receipt, "utf8"));
  } catch (error) {
    console.error(
      `::error::could not read the candidate receipt ${JSON.stringify(options.receipt)}: ${workflowCommandData(messageOf(error))}. Refusing. Nothing was finalized.`,
    );
    return 1;
  }
  const manifest = JSON.parse(readFileSync(PACKAGE_JSON, "utf8"));
  const platforms = Object.keys(manifest?.optionalDependencies ?? {});
  const problems = receiptProblems(receipt, {
    version: options.version,
    repository: options.repository,
    expectSha: options.expectSha,
    launcherRc: options.launcherRc,
    platforms,
  });
  if (problems.length > 0) {
    for (const problem of problems) console.error(`::error::${workflowCommandData(problem)}`);
    console.error(
      "::error::the candidate receipt is not the promoted release's contract; refusing. Nothing was finalized.",
    );
    return 1;
  }
  const expected = expectedPackageRows({ version: options.version, platforms }).map((row) => ({
    ...row,
    integrity: receipt.tarballs.find((/** @type {any} */ entry) => entry?.name === row.name).integrity,
  }));
  const result = await verifyPromotedLatest({
    expected,
    version: options.version,
    windowSeconds: options.waitSeconds,
    log: (line) => console.log(`       ${line}`),
  });
  for (const row of result.rows) {
    const status = row.ok ? "ok  " : "FAIL";
    const latest = row.latest === null ? "(unread)" : JSON.stringify(row.latest);
    const served = row.servedIntegrity === null ? "(unread)" : row.servedIntegrity;
    console.log(
      `${status} ${row.name}@${row.version} latest=${latest} dist.integrity=${served}${row.ok ? "" : ` -- ${row.problems.join("; ")}`}`,
    );
  }
  if (!result.ok) {
    for (const problem of result.problems) console.error(`::error::${workflowCommandData(problem)}`);
    console.error(
      `::error::verify-promoted-latest refused: ${result.rows.length} package(s) read over ${result.attempts} attempt(s) at ${options.version}. Refusing. Nothing was finalized.`,
    );
    return 1;
  }
  console.log(
    `verify-promoted-latest: all ${result.rows.length} package(s) at ${options.version} serve latest == ${options.version} and the candidate receipt's dist.integrity (attempt ${result.attempts} of ${result.attemptsAllowed})`,
  );
  return 0;
}

function isEntryPoint() {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isEntryPoint()) {
  main(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error) => {
      console.error(
        `::error::verify-promoted-latest CRASHED — this is a defect in scripts/verify-promoted-latest.mjs, not a finding about any package. Nothing was verified. ${messageOf(error)}`,
      );
      if (error instanceof Error && error.stack) console.error(error.stack);
      process.exitCode = 3;
    });
}
