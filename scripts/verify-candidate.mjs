#!/usr/bin/env node
// OCTX-901 (DEC-317 Q11 item 4, and (a13) Q2 A): stage the STORED candidate bytes instead of
// re-packing them. A candidate run uploads `candidate-tarballs` (the packed bytes) and
// `candidate-receipt` (candidate-receipt.json, whose sha512 was recomputed from the bytes it
// uploaded, and whose every tarball row names the signed build attestation the run created).
//
// This script is the release side of that contract. It re-reads the receipt, binds every field
// that identifies the run and the bytes, RECOMPUTES the sha512 of every stored tarball, requires
// the candidate's commit S to EQUAL the staging run's commit M (DEC-317 (a47): the release run
// head M MUST EQUAL the candidate commit S, and S != M is refused by name) and M to be reachable
// from a FRESH origin/main, and only then copies the SIX staged bytes into the release output
// directory. Nothing downstream can stage bytes this script did not hash, and no packer runs
// here: the only file operations are read, copy and hash.
//
// The staged set is derived from the receipt, never from a glob: DEC-317 (a17) stages the six
// platform packages at X under release-candidate. The launcher @opum-ai/context@X and the alias
// @opum-ai/lore@X stay in the receipt and the artifact, exactly as packed, for P8c's publish at
// latest; this script neither stages nor re-versions them.
//
// The second binding, the signed attestation, is checked by `gh attestation verify` in the
// workflow step that runs this script: the attestation must be signed by release.yml, for the
// ref and SHA the receipt names, over these bytes, and its certificate must name the candidate
// run id and attempt. `attestationProblems` below is the exact predicate the workflow's jq runs,
// exercised against a real `gh attestation verify --format json` fixture.
//
// Exit codes: 0 verified and staged, 1 refuse, 2 usage.
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";

import { expectedCandidateTarballs, sha512Integrity } from "./candidate-receipt.mjs";
import { isMain } from "./is-main.mjs";

/** The candidate producer: the file release.yml packs a candidate from (never a display name). */
export const CANDIDATE_WORKFLOW_PATH = ".github/workflows/release.yml";
/** The launcher and the alias, in the candidate contract's terms. */
export const LAUNCHER = "@opum-ai/context";
export const ALIAS = "@opum-ai/lore";
const SHA = /^[0-9a-f]{40}$/;
const REPOSITORY = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
// biome-ignore lint/suspicious/noControlCharactersInRegex: refusing control characters is the point.
const BRANCH = /^refs\/heads\/[^\s\x00-\x1f\x7f]+$/;
const COUNT = /^[1-9][0-9]{0,17}$/;
const INTEGRITY = /^sha512-[A-Za-z0-9+/]{86}==$/;
const ATTESTATION_ID = /^[0-9A-Za-z-]{1,100}$/;
const RECEIPT_KEYS = ["repository", "workflow", "run_id", "run_attempt", "ref", "sha", "rc", "tarballs"];
const TARBALL_KEYS = ["name", "version", "filename", "integrity", "attestation_id"];

const str = (value) => (typeof value === "string" ? value : "");
const messageOf = (error) => (error instanceof Error ? error.message : String(error));

/** Escape text for the DATA part of a workflow command (`::error::<data>`), per GitHub. */
function workflowCommandData(text) {
  return String(text).replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
}

/** The exact tarball rows the receipt must carry, in its contract order. */
function expectedEntries({ version, platforms }) {
  const list = Array.isArray(platforms)
    ? platforms
    : String(platforms ?? "")
        .trim()
        .split(/\s+/)
        .filter(Boolean);
  return expectedCandidateTarballs({ version, platforms: list });
}

/**
 * The rows this path stages, derived from the receipt: the six platform packages at X. The
 * launcher @opum-ai/context@X and the alias @opum-ai/lore@X are carried for P8c's latest
 * publish (DEC-317 (a17)) and are never staged or re-versioned here.
 */
export function stagedEntries(receipt) {
  const tarballs = Array.isArray(receipt?.tarballs) ? receipt.tarballs : [];
  return tarballs.filter((entry) => str(entry?.name).startsWith(`${LAUNCHER}-`));
}

/**
 * Every reason the stored candidate is not this release's bytes; empty means it is.
 * `dir` must hold EXACTLY the receipt's tarballs and nothing else, and each file must hash to
 * the receipt's integrity. The staged set is a subset derived from the receipt, not a glob.
 */
export function candidateStagingProblems(receipt, input) {
  const { dir, repository, runId, version, platforms } = input ?? {};
  if (receipt === null || typeof receipt !== "object" || Array.isArray(receipt))
    return ["the candidate receipt is not an object; an unreadable receipt is not a proven candidate"];
  const problems = [];
  if (Object.keys(receipt).sort().join() !== RECEIPT_KEYS.slice().sort().join())
    problems.push(`the receipt keys [${Object.keys(receipt)}] are not exactly [${RECEIPT_KEYS}]`);
  if (!REPOSITORY.test(str(repository)))
    problems.push(`the repository ${JSON.stringify(repository)} is not owner/name`);
  else if (receipt.repository !== repository)
    problems.push(`the receipt belongs to '${str(receipt.repository)}', not '${repository}'; refusing`);
  if (receipt.workflow !== CANDIDATE_WORKFLOW_PATH)
    problems.push(
      `the receipt's workflow is ${JSON.stringify(receipt.workflow)}, not ${JSON.stringify(CANDIDATE_WORKFLOW_PATH)}; it was not packed by release.yml`,
    );
  if (!COUNT.test(str(runId)))
    problems.push(`the candidate run id ${JSON.stringify(runId)} is not a plain positive integer`);
  else if (receipt.run_id !== Number(runId))
    problems.push(`the receipt is run ${JSON.stringify(receipt.run_id)}, not the requested ${runId}`);
  if (!Number.isSafeInteger(receipt.run_attempt) || receipt.run_attempt < 1)
    problems.push(`the receipt's run_attempt ${JSON.stringify(receipt.run_attempt)} is not a positive integer`);
  if (!Number.isSafeInteger(receipt.rc) || receipt.rc < 1)
    problems.push(`the receipt's rc ${JSON.stringify(receipt.rc)} is not a positive integer (the candidate label N)`);
  if (!BRANCH.test(str(receipt.ref)))
    problems.push(`the receipt's ref ${JSON.stringify(receipt.ref)} is not a named branch ref (refs/heads/<name>)`);
  if (!SHA.test(str(receipt.sha)))
    problems.push(`the receipt's sha ${JSON.stringify(receipt.sha)} is not 40 lowercase hex characters`);

  let expected;
  try {
    expected = expectedEntries({ version, platforms });
  } catch (error) {
    problems.push(`the expected candidate set could not be derived: ${messageOf(error)}`);
    return problems;
  }
  const tarballs = receipt.tarballs;
  if (!Array.isArray(tarballs) || tarballs.length !== expected.length) {
    problems.push(
      `the receipt carries ${Array.isArray(tarballs) ? tarballs.length : 0} tarballs, expected exactly ${expected.length}`,
    );
    return problems;
  }
  const byName = new Map();
  for (const [index, entry] of tarballs.entries()) {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
      problems.push(`the receipt's tarball row ${index + 1} is not an object`);
      continue;
    }
    if (Object.keys(entry).sort().join() !== TARBALL_KEYS.slice().sort().join())
      problems.push(`the tarball row ${index + 1} keys [${Object.keys(entry)}] are not exactly [${TARBALL_KEYS}]`);
    if (byName.has(entry.name)) problems.push(`the receipt names ${JSON.stringify(entry.name)} more than once`);
    byName.set(entry.name, entry);
    if (!INTEGRITY.test(str(entry.integrity)))
      problems.push(
        `the row for ${JSON.stringify(entry.name)} carries integrity ${JSON.stringify(entry.integrity)}, not sha512-<base64>`,
      );
    if (!ATTESTATION_ID.test(str(entry.attestation_id)))
      problems.push(
        `the row for ${JSON.stringify(entry.name)} carries attestation_id ${JSON.stringify(entry.attestation_id)}, not a GitHub attestation id`,
      );
  }
  for (const want of expected) {
    const entry = byName.get(want.name);
    if (entry === undefined) {
      problems.push(`the receipt does not carry ${want.name}`);
      continue;
    }
    if (entry.version !== want.version)
      problems.push(
        `the receipt's ${want.name} is ${JSON.stringify(entry.version)}, not the candidate version ${JSON.stringify(want.version)}`,
      );
    if (entry.filename !== want.filename)
      problems.push(
        `the receipt's ${want.name} filename is ${JSON.stringify(entry.filename)}, not ${JSON.stringify(want.filename)}`,
      );
  }
  const attestations = new Set(tarballs.map((entry) => str(entry?.attestation_id)));
  if (attestations.size !== 1)
    problems.push(
      `the receipt carries ${attestations.size} attestation ids; one attestation covers the whole candidate set`,
    );
  if (problems.length) return problems;

  // The directory holds the receipt's exact set; an extra or missing file is not a candidate.
  let actual;
  try {
    actual = readdirSync(dir).sort();
  } catch (error) {
    return [`the candidate directory ${JSON.stringify(dir)} is unreadable: ${messageOf(error)}`];
  }
  const wanted = tarballs.map((entry) => entry.filename).sort();
  const missing = wanted.filter((filename) => !actual.includes(filename));
  const extra = actual.filter((filename) => !wanted.includes(filename));
  if (missing.length > 0 || extra.length > 0) {
    problems.push(
      `the candidate directory ${JSON.stringify(dir)} does not hold exactly the receipt's ${wanted.length} tarballs` +
        `${missing.length > 0 ? `; missing ${missing.join(", ")}` : ""}` +
        `${extra.length > 0 ? `; unexpected ${extra.join(", ")}` : ""}`,
    );
    return problems;
  }
  for (const entry of tarballs) {
    let bytes;
    try {
      bytes = readFileSync(join(dir, entry.filename));
    } catch (error) {
      problems.push(`the stored tarball ${entry.filename} is unreadable: ${messageOf(error)}`);
      continue;
    }
    const computed = sha512Integrity(bytes);
    if (computed !== entry.integrity)
      problems.push(
        `the stored tarball ${entry.filename} hashes to ${computed}, not the receipt's integrity (${entry.integrity}); refusing`,
      );
  }
  return problems;
}

/**
 * The candidate's OWN run record, read from the API by the workflow. A run id and a receipt that
 * name the same run prove nothing about who produced the bytes (any run in the repository can
 * upload artifacts under those names), so the record must be this repository's release.yml,
 * dispatched from a named branch, successful, at the receipt's SHA, ref and attempt.
 */
export function candidateRunProblems(run, input) {
  const { repository, receipt } = input ?? {};
  if (run === null || typeof run !== "object" || Array.isArray(run))
    return ["the candidate run record is not an object; a run that was not read is not a proven candidate"];
  const problems = [];
  const name = (value) => (value && typeof value === "object" ? value.full_name : undefined);
  if (!Number.isSafeInteger(run.id) || run.id < 1)
    problems.push(`the candidate run record's id ${JSON.stringify(run.id)} is not a positive integer`);
  else if (receipt !== null && typeof receipt === "object" && run.id !== receipt.run_id)
    problems.push(`the candidate run record is run ${run.id}, not the receipt's run ${JSON.stringify(receipt.run_id)}`);
  if (run.path !== CANDIDATE_WORKFLOW_PATH)
    problems.push(
      `the candidate run's workflow path is ${JSON.stringify(run.path)}, not ${JSON.stringify(CANDIDATE_WORKFLOW_PATH)}`,
    );
  if (name(run.repository) !== repository)
    problems.push(
      `the candidate run belongs to ${JSON.stringify(name(run.repository))}, not ${JSON.stringify(repository)}`,
    );
  if (name(run.head_repository) !== repository)
    problems.push(
      `the candidate run's head repository is ${JSON.stringify(name(run.head_repository))}, not ${JSON.stringify(repository)}`,
    );
  if (run.event !== "workflow_dispatch")
    problems.push(`the candidate run was triggered by ${JSON.stringify(run.event)}, not workflow_dispatch`);
  if (run.status !== "completed" || run.conclusion !== "success")
    problems.push(
      `the candidate run is ${JSON.stringify(run.status)}/${JSON.stringify(run.conclusion)}, not completed/success`,
    );
  if (run.head_sha !== receipt?.sha)
    problems.push(
      `the candidate run's head_sha ${JSON.stringify(run.head_sha)} is not the receipt's sha ${JSON.stringify(receipt?.sha)}`,
    );
  const branch =
    typeof receipt?.ref === "string" && receipt.ref.startsWith("refs/heads/")
      ? receipt.ref.slice("refs/heads/".length)
      : undefined;
  if (run.head_branch !== branch)
    problems.push(
      `the candidate run's head_branch ${JSON.stringify(run.head_branch)} is not the receipt's ref branch ${JSON.stringify(branch)}`,
    );
  if (run.run_attempt !== receipt?.run_attempt)
    problems.push(
      `the candidate run's attempt ${JSON.stringify(run.run_attempt)} is not the receipt's run_attempt ${JSON.stringify(receipt?.run_attempt)}`,
    );
  return problems;
}

/**
 * DEC-317 (a47), superseding (a44)'s proper-ancestor allowance: the release run head M MUST EQUAL
 * the candidate receipt's commit S. S != M is refused BY NAME -- whether M is ahead of S (S a
 * proper ancestor), behind S, or diverged -- and malformed or missing inputs fail closed.
 */
export function candidateShaProblems(candidateSha, stagingSha) {
  if (!SHA.test(str(candidateSha)))
    return [
      `the candidate receipt's sha ${JSON.stringify(candidateSha)} is not 40 lowercase hex characters; DEC-317 (a47) requires M == S, which cannot be proved`,
    ];
  if (!SHA.test(str(stagingSha)))
    return [
      `the staging head M ${JSON.stringify(stagingSha)} is not 40 lowercase hex characters; DEC-317 (a47) requires M == S, which cannot be proved`,
    ];
  if (candidateSha !== stagingSha)
    return [
      `S != M: the candidate receipt's sha ${candidateSha} is not the staging head M ${stagingSha}. DEC-317 (a47): the release run head M MUST EQUAL the candidate commit S; between a module's candidate and its stage its main gets no promotion except the one that brings main to S itself, and any change that must ship means a new candidate. Refusing`,
    ];
  return [];
}

/**
 * `git merge-base --is-ancestor <sha> <ref>` over the checkout: the staging head M must be
 * reachable from a FRESH origin/main (DEC-317 (a13) Q2 A, (a47)). `run` throws on a non-ancestor;
 * tests inject it. This is refused SEPARATELY from the M == S check, so a log says which failed.
 */
export function reachableProblems(
  sha,
  ref,
  run = (a, b) => spawnSync("git", ["merge-base", "--is-ancestor", a, b], { stdio: "ignore" }),
  label = "the staging head M",
) {
  if (typeof ref !== "string" || ref === "") return ["no reachability ref was given; the commit cannot be checked"];
  if (!SHA.test(str(sha))) return [`${label} ${JSON.stringify(sha)} is not 40 lowercase hex characters`];
  let result;
  try {
    result = run(sha, ref);
  } catch (error) {
    return [`could not check whether ${sha} is reachable from ${ref}: ${messageOf(error)}`];
  }
  // Fail closed: an undefined or unreadable result proves nothing.
  if (result === undefined || result === null)
    return [`the reachability check for ${sha} against ${ref} returned no result; refusing`];
  const status = typeof result === "number" ? result : result.status;
  if (status !== 0)
    return [
      `${label} ${sha} is not reachable from ${ref}; the staging head M must be on main (DEC-317 (a47), (a13) Q2 A)`,
    ];
  return [];
}

/**
 * The exact predicate the workflow's jq runs over `gh attestation verify --format json`: at
 * least one attested artifact, and SOME result's certificate `runInvocationURI` names this
 * candidate run and attempt. Anything else is a refusal: an attestation signed by another run
 * of the same workflow over the same bytes is not this candidate's proof.
 */
export function attestationProblems(results, input) {
  const { repository, runId, runAttempt } = input ?? {};
  if (!Array.isArray(results) || results.length < 1)
    return ["the attestation output carries no results; an unread attestation proves nothing"];
  if (!REPOSITORY.test(str(repository))) return [`the repository ${JSON.stringify(repository)} is not owner/name`];
  if (!COUNT.test(str(runId))) return [`the candidate run id ${JSON.stringify(runId)} is not a plain positive integer`];
  if (!COUNT.test(str(runAttempt)))
    return [`the candidate run attempt ${JSON.stringify(runAttempt)} is not a plain positive integer`];
  const expected = `https://github.com/${repository}/actions/runs/${runId}/attempts/${runAttempt}`;
  const matched = results.some(
    (result) => result?.verificationResult?.signature?.certificate?.runInvocationURI === expected,
  );
  if (!matched)
    return [
      `the attestation's certificate does not name the candidate run ${runId} attempt ${runAttempt} (${expected}); refusing`,
    ];
  return [];
}

/** Copy the staged rows into `out`, refusing to overwrite anything already there. */
export function stageCandidate(receipt, input) {
  const { dir, out } = input ?? {};
  const staged = stagedEntries(receipt);
  try {
    mkdirSync(out, { recursive: true });
  } catch (error) {
    return {
      code: 1,
      problems: [`could not create the stage directory ${JSON.stringify(out)}: ${messageOf(error)}`],
      staged: [],
    };
  }
  const problems = [];
  const results = [];
  for (const entry of staged) {
    const from = join(dir, entry.filename);
    const to = join(out, basename(entry.filename));
    if (existsSync(to)) {
      problems.push(`${to} already exists; refusing to overwrite it`);
      continue;
    }
    try {
      copyFileSync(from, to);
      const stagedIntegrity = sha512Integrity(readFileSync(to));
      if (stagedIntegrity !== entry.integrity) {
        problems.push(
          `the staged copy of ${entry.filename} hashes to ${stagedIntegrity}, not the receipt's integrity (${entry.integrity}); refusing`,
        );
        continue;
      }
      results.push({ filename: entry.filename, name: entry.name, version: entry.version, integrity: stagedIntegrity });
    } catch (error) {
      problems.push(`could not stage ${entry.filename}: ${messageOf(error)}`);
    }
  }
  if (problems.length) return { code: 1, problems, staged: [] };
  return { code: 0, problems: [], staged: results };
}

function main(argv) {
  const flag = (name) => {
    const at = argv.indexOf(`--${name}`);
    return at === -1 ? undefined : argv[at + 1];
  };
  const known = new Set([
    "--receipt",
    "--run-json",
    "--dir",
    "--repository",
    "--run-id",
    "--version",
    "--platforms",
    "--sha",
    "--head-reachable-from",
    "--out",
  ]);
  const stray = argv.filter((arg, index) => !known.has(arg) && !known.has(argv[index - 1] ?? ""));
  if (
    stray.length ||
    [
      "receipt",
      "run-json",
      "dir",
      "repository",
      "run-id",
      "version",
      "platforms",
      "sha",
      "head-reachable-from",
      "out",
    ].some((name) => !flag(name))
  ) {
    console.error(
      'usage: verify-candidate.mjs --receipt <file> --run-json <file> --dir <candidate tarballs> --repository <owner/name> --run-id <digits> --version <X> --platforms "<p1 p2 ...>" --sha <the staging head M> --head-reachable-from <fresh origin/main> --out <dir>',
    );
    return 2;
  }
  let receipt;
  try {
    receipt = JSON.parse(readFileSync(flag("receipt"), "utf8"));
  } catch (error) {
    console.error(`::error::${workflowCommandData(`the candidate receipt is unreadable: ${messageOf(error)}`)}`);
    return 1;
  }
  let run;
  try {
    run = JSON.parse(readFileSync(flag("run-json"), "utf8"));
  } catch (error) {
    console.error(`::error::${workflowCommandData(`the candidate run record is unreadable: ${messageOf(error)}`)}`);
    return 1;
  }
  const problems = candidateStagingProblems(receipt, {
    dir: flag("dir"),
    repository: flag("repository"),
    runId: flag("run-id"),
    version: flag("version"),
    platforms: flag("platforms"),
  });
  problems.push(...candidateRunProblems(run, { repository: flag("repository"), receipt }));
  // (i) S == M (DEC-317 (a47): the release run head M MUST EQUAL the candidate commit S), and
  // (ii) M is on a fresh read of main.
  problems.push(...candidateShaProblems(receipt?.sha, flag("sha")));
  problems.push(...reachableProblems(flag("sha"), flag("head-reachable-from"), undefined, "M, the staging head,"));
  if (problems.length) {
    for (const problem of problems) console.error(`::error::${workflowCommandData(problem)}`);
    return 1;
  }
  const { code, problems: stageProblems, staged } = stageCandidate(receipt, { dir: flag("dir"), out: flag("out") });
  if (code !== 0) {
    for (const problem of stageProblems) console.error(`::error::${workflowCommandData(problem)}`);
    return 1;
  }
  console.log(`candidate_run_id=${receipt.run_id}`);
  console.log(`candidate_run_attempt=${receipt.run_attempt}`);
  console.log(`candidate_sha=${receipt.sha}`);
  console.log(`candidate_ref=${receipt.ref}`);
  console.log(`staged_count=${staged.length}`);
  for (const entry of staged) console.log(`staged ${entry.filename} ${entry.integrity}`);
  return 0;
}

if (isMain(import.meta.url)) process.exitCode = main(process.argv.slice(2));
