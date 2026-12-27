// OCTX-865: the credential-free `plan` job's logic for release-promote.yml (DEC-331 (a2),
// DEC-317 (a38)/(a47)). Promotion moves `latest` from CI, and the job that holds the npm
// credential runs NO checkout and NO repository code: every decision that needs the tree, the
// candidate receipt, the registry reads or the prior `latest` record is made here, in the
// credential-free plan job at the candidate sha S, and handed to the `promote`/`alias` jobs
// through validated needs outputs and one artifact.
//
// WHAT THIS SCRIPT DECIDES:
//   verify  -- the release run's candidate receipt and the eight candidate tarballs are the
//              gate's stored candidate: repository, workflow, candidate run id, ref, sha S,
//              rc N, the exact eight tarballs at X (re-hashed from the bytes), and the gate's
//              launcher/alias integrities agree with the receipt's @opum-ai/context and
//              @opum-ai/lore rows. M == S is re-checked by name (DEC-317 (a47)).
//   plan    -- promote: each of the six platforms at X answers with its receipt
//              dist.integrity BEFORE any dist-tag move (the credential job re-checks it too);
//              every one of the eight packages has a plain prior `latest` recorded BEFORE the
//              first move; the record is the promotion-record.json artifact a human restores
//              from (no automatic rollback, nothing is ever unpublished). alias: a consumer-side
//              read must confirm @opum-ai/context@X resolves -- version X, the receipt's
//              dist.integrity, and latest == X -- or the alias is never staged. A version X/alias
//              already on the registry is refused (a held version is never a resume).
//   bind    -- the one tarball the credential job stages (launcher X for promote, alias X for
//              alias) is re-hashed from the downloaded bytes and bound to the candidate receipt
//              row AND the gate output (launcher_integrity / alias_integrity). AC1's
//              "alias_sha256" predates the stored-candidate route: the real binding is the
//              candidate receipt's @opum-ai/lore npm sha512 integrity, which the gate exposes as
//              needs.gate.outputs.alias_integrity and the alias job re-checks before staging.
//
// Every registry read is an explicit `npm view ... --registry=... --@opum-ai:registry=...`; the
// runner is injectable so tests never touch the network.
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { candidateFilename, sha512Integrity } from "./candidate-receipt.mjs";
import { isMain } from "./is-main.mjs";
import { ALIAS_NAME } from "./lore-alias-package.mjs";
import { LAUNCHER, PLATFORMS, REGISTRY_PINS } from "./pair-receipt.mjs";
import { candidateStagingProblems } from "./verify-candidate.mjs";

/** The record artifact's kind. Eight packages: six platforms, the launcher and the alias. */
export const RECORD_KIND = "opum-context.release-promote-record.v1";
/** The eight names a promotion records a prior `latest` for, in the candidate contract's order. */
export const PACKAGE_NAMES = Object.freeze([
  ...PLATFORMS.map((platform) => `${LAUNCHER}-${platform}`),
  LAUNCHER,
  ALIAS_NAME,
]);
/** Output-code delimiter for the multiline step output prior_latest_lines. */
export const OUTPUT_DELIMITER = "OCTX865_PRIOR_LATEST_EOF";

const SHA = /^[0-9a-f]{40}$/;
const STABLE = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/;
const COUNT = /^[1-9][0-9]{0,17}$/;
const INTEGRITY = /^sha512-[A-Za-z0-9+/]{86}==$/;

/** @typedef {(args: string[]) => { status: number, stdout: string, stderr: string }} NpmRunner */

const str = (value) => (typeof value === "string" ? value : "");
const messageOf = (error) => (error instanceof Error ? error.message : String(error));
const isObject = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);

/** Escape text for the DATA part of a workflow command (`::error::<data>`), per GitHub's rules. */
function workflowCommandData(text) {
  return String(text).replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
}

/**
 * The exact restore line printed for a human: a forward dist-tag move back to the recorded prior
 * `latest`. It carries both registry flags (an npmrc @opum-ai:registry= could otherwise redirect
 * the call). It is only ever PRINTED, never executed: DEC-331 (a2) has no automatic rollback.
 */
export function restoreLine(name, priorLatest) {
  return `npm dist-tag add "${name}@${priorLatest}" latest ${REGISTRY_PINS.join(" ")}`;
}

export function restoreLinesFor(packages) {
  return packages.map((entry) => restoreLine(entry.name, entry.priorLatest));
}

export function npmViewArgs(spec, field) {
  return ["view", spec, field, ...REGISTRY_PINS];
}

/** The default npm runner: node's spawnSync, never a shell. Tests inject their own runner. */
export function defaultRunNpm(args) {
  const result = spawnSync("npm", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  return {
    status: typeof result.status === "number" ? result.status : 1,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

/**
 * One `npm view <spec> <field>` read. `present: false` is npm's absent answer (exit 0 with empty
 * output, or npm's E404/No match found); anything else that is not a clean single-line answer is
 * an unreadable registry, which always refuses.
 */
export function readViewField(spec, field, run = defaultRunNpm) {
  let result;
  try {
    result = run(npmViewArgs(spec, field));
  } catch (error) {
    return { ok: false, reason: `could not read ${spec} ${field} (${messageOf(error)})` };
  }
  if (!isObject(result)) return { ok: false, reason: `could not read ${spec} ${field} (no result)` };
  const stdout = str(result.stdout).trim();
  const combined = `${str(result.stdout)}\n${str(result.stderr)}`;
  if (result.status === 0) {
    if (stdout === "") return { ok: true, present: false };
    if (/[\r\n]/.test(stdout)) {
      return { ok: false, reason: `${spec} ${field} is not a single value (${JSON.stringify(stdout)})` };
    }
    return { ok: true, present: true, value: stdout };
  }
  if (/E404|No match found/i.test(combined)) return { ok: true, present: false };
  return { ok: false, reason: `npm view ${spec} ${field} exited ${String(result.status)}` };
}

/** A package's `dist-tags.latest`, required present and single-line. */
export function readLatestTag(name, run = defaultRunNpm) {
  const read = readViewField(name, "dist-tags.latest", run);
  if (!read.ok) return { ok: false, reason: `could not read ${name}'s latest: ${read.reason}` };
  if (!read.present) return { ok: false, reason: `${name} has no readable latest dist-tag` };
  return { ok: true, value: str(read.value) };
}

/** A package@version's `dist.integrity`: present with a sha512 integrity, absent, or unreadable. */
export function readVersionIntegrity(name, version, run = defaultRunNpm) {
  const spec = `${name}@${version}`;
  const read = readViewField(spec, "dist.integrity", run);
  if (!read.ok) return { ok: false, reason: read.reason };
  if (!read.present) return { ok: true, present: false };
  const value = str(read.value);
  if (!INTEGRITY.test(value)) {
    return { ok: false, reason: `${spec} dist.integrity ${JSON.stringify(value)} is not a sha512 npm integrity` };
  }
  return { ok: true, present: true, integrity: value };
}

/**
 * The consumer-side read for the alias phase (DEC-331 (a1)(2)): @opum-ai/context@X must RESOLVE
 * for a consumer -- version X, the candidate receipt's dist.integrity, and latest == X. Only then
 * may the alias, which pins @opum-ai/context at exactly X, be staged.
 */
/**
 * @param {{ version?: any, launcherIntegrity?: any, run?: NpmRunner }} [input]
 */
export function launcherVisibilityProblems({ version, launcherIntegrity, run = defaultRunNpm } = {}) {
  const problems = [];
  if (!STABLE.test(str(version))) return [`the alias phase version ${JSON.stringify(version)} is not an X.Y.Z release`];
  if (!INTEGRITY.test(str(launcherIntegrity))) {
    return [`the gate launcher_integrity ${JSON.stringify(launcherIntegrity)} is not a sha512 npm integrity`];
  }
  const versionRead = readViewField(`${LAUNCHER}@${version}`, "version", run);
  if (!versionRead.ok) {
    problems.push(`the consumer-side read of ${LAUNCHER}@${version} failed: ${versionRead.reason}`);
  } else if (!versionRead.present) {
    problems.push(
      `${LAUNCHER}@${version} does not resolve for a consumer (npm view version found no such version); a version that is only staged reads like this, and the operator approves it on npmjs.com first`,
    );
  } else if (versionRead.value !== version) {
    problems.push(
      `${LAUNCHER}@${version} does not resolve for a consumer (npm view version returned ${JSON.stringify(versionRead.value)})`,
    );
  }
  const integrityRead = readViewField(`${LAUNCHER}@${version}`, "dist.integrity", run);
  if (!integrityRead.ok) {
    problems.push(`the consumer-side read of ${LAUNCHER}@${version} dist.integrity failed: ${integrityRead.reason}`);
  } else if (!integrityRead.present) {
    problems.push(`${LAUNCHER}@${version} serves no dist.integrity for a consumer`);
  } else if (integrityRead.value !== launcherIntegrity) {
    problems.push(
      `${LAUNCHER}@${version} serves dist.integrity ${JSON.stringify(integrityRead.value)}, not the candidate receipt's ${JSON.stringify(launcherIntegrity)}; the launcher X does not resolve to the qualified bytes for a consumer`,
    );
  }
  const latestRead = readLatestTag(LAUNCHER, run);
  if (!latestRead.ok) {
    problems.push(`the consumer-side read of ${LAUNCHER} latest failed: ${latestRead.reason}`);
  } else if (latestRead.value !== version) {
    problems.push(
      `${LAUNCHER}'s latest is ${JSON.stringify(latestRead.value)}, not ${JSON.stringify(version)}; the launcher X does not resolve at latest for a consumer`,
    );
  }
  return problems;
}

/**
 * Re-check the stored candidate and the dispatch identity against the gate's outputs. The gate's
 * refusals are the same; this repeats them on the bytes and receipt the plan job downloaded, so
 * the plan never plans a move for a receipt the gate did not bind.
 */
export function verifyStoredCandidateProblems(receipt, input = {}) {
  const {
    dir,
    repository,
    version,
    launcherVersion,
    candidateRunId,
    gateSha,
    releaseSha,
    launcherRc,
    aliasIntegrity,
    launcherIntegrity,
  } = input;
  const problems = [];
  if (!STABLE.test(str(version))) problems.push(`the gate version ${JSON.stringify(version)} is not an X.Y.Z release`);
  if (!STABLE.test(str(launcherVersion))) {
    problems.push(`the gate launcher_version ${JSON.stringify(launcherVersion)} is not an X.Y.Z release`);
  }
  if (launcherVersion !== version) {
    problems.push(
      `the gate launcher_version ${JSON.stringify(launcherVersion)} is not the gate version ${JSON.stringify(version)}; the stored-candidate route has no X-rc.N launcher`,
    );
  }
  if (!SHA.test(str(gateSha)))
    problems.push(`the gate sha ${JSON.stringify(gateSha)} is not 40 lowercase hex characters`);
  if (!SHA.test(str(releaseSha))) {
    problems.push(`the gate release_sha ${JSON.stringify(releaseSha)} is not 40 lowercase hex characters`);
  } else if (releaseSha !== gateSha) {
    problems.push(
      `the gate release_sha ${JSON.stringify(releaseSha)} is not the gate sha ${JSON.stringify(gateSha)} (DEC-317 (a47): M MUST EQUAL S)`,
    );
  }
  if (!COUNT.test(str(candidateRunId))) {
    problems.push(`the gate candidate_run_id ${JSON.stringify(candidateRunId)} is not a plain positive integer`);
  }
  if (!COUNT.test(str(launcherRc))) {
    problems.push(
      `the dispatch launcher_rc ${JSON.stringify(launcherRc)} is not a positive integer with no leading zero`,
    );
  }
  if (!INTEGRITY.test(str(aliasIntegrity))) {
    problems.push(`the gate alias_integrity ${JSON.stringify(aliasIntegrity)} is not a sha512 npm integrity`);
  }
  if (!INTEGRITY.test(str(launcherIntegrity))) {
    problems.push(`the gate launcher_integrity ${JSON.stringify(launcherIntegrity)} is not a sha512 npm integrity`);
  }
  problems.push(
    ...candidateStagingProblems(receipt, { dir, repository, runId: candidateRunId, version, platforms: PLATFORMS }),
  );
  if (isObject(receipt)) {
    if (typeof receipt.sha === "string" && receipt.sha !== gateSha) {
      problems.push(
        `the candidate receipt's sha ${JSON.stringify(receipt.sha)} is not the gate sha ${JSON.stringify(gateSha)}`,
      );
    }
    if (Number.isSafeInteger(receipt.run_id) && String(receipt.run_id) !== str(candidateRunId)) {
      problems.push(
        `the candidate receipt's run_id ${JSON.stringify(receipt.run_id)} is not the gate candidate_run_id ${JSON.stringify(candidateRunId)}`,
      );
    }
    if (Number.isSafeInteger(receipt.rc) && String(receipt.rc) !== str(launcherRc)) {
      problems.push(
        `the candidate receipt's rc ${JSON.stringify(receipt.rc)} is not the dispatch launcher_rc ${JSON.stringify(launcherRc)}`,
      );
    }
    const rows = Array.isArray(receipt.tarballs) ? receipt.tarballs : [];
    const aliasRow = rows.find((row) => row?.name === ALIAS_NAME);
    const launcherRow = rows.find((row) => row?.name === LAUNCHER);
    if (aliasRow !== undefined && aliasRow.integrity !== aliasIntegrity) {
      problems.push(
        `the candidate receipt ${ALIAS_NAME} integrity ${JSON.stringify(aliasRow.integrity)} is not the gate alias_integrity ${JSON.stringify(aliasIntegrity)}`,
      );
    }
    if (launcherRow !== undefined && launcherRow.integrity !== launcherIntegrity) {
      problems.push(
        `the candidate receipt ${LAUNCHER} integrity ${JSON.stringify(launcherRow.integrity)} is not the gate launcher_integrity ${JSON.stringify(launcherIntegrity)}`,
      );
    }
  }
  return [...new Set(problems)];
}

/**
 * The promotion record and plan outputs. Pure once `run` and `now` are injected: the caller
 * (or a test) supplies the registry reads and the clock.
 */
/**
 * @param {{ phase?: any, version?: any, receipt?: any, launcherIntegrity?: any,
 *   aliasIntegrity?: any, run?: NpmRunner, now?: () => Date }} [input]
 * @returns {any}
 */
export function buildPromotionPlan({
  phase,
  version,
  receipt,
  launcherIntegrity,
  aliasIntegrity,
  run = defaultRunNpm,
  now = () => new Date(),
} = {}) {
  const problems = [];
  if (phase !== "promote" && phase !== "alias") {
    return { ok: false, problems: [`phase ${JSON.stringify(phase)} is not promote or alias`] };
  }
  if (!STABLE.test(str(version)))
    return { ok: false, problems: [`version ${JSON.stringify(version)} is not an X.Y.Z release`] };
  if (!isObject(receipt)) return { ok: false, problems: ["the candidate receipt is not an object"] };
  const rows = new Map(Array.isArray(receipt.tarballs) ? receipt.tarballs.map((row) => [row?.name, row]) : []);
  const recordedAt = now().toISOString();

  if (phase === "promote") {
    for (const platform of PLATFORMS) {
      const name = `${LAUNCHER}-${platform}`;
      const row = rows.get(name);
      if (!isObject(row) || !INTEGRITY.test(str(row.integrity))) {
        problems.push(
          `the candidate receipt carries no readable integrity for ${name}; refusing before any dist-tag move`,
        );
        continue;
      }
      const read = readVersionIntegrity(name, version, run);
      if (!read.ok) {
        problems.push(`could not read ${name}@${version} from the registry: ${read.reason}`);
      } else if (!read.present) {
        problems.push(
          `${name}@${version} is not live on the registry; it must be staged under release-candidate, and the operator approves it on npmjs.com first; refusing before any dist-tag move`,
        );
      } else if (read.integrity !== row.integrity) {
        problems.push(
          `${name}@${version} registry dist.integrity ${JSON.stringify(read.integrity)} is not the candidate receipt integrity ${JSON.stringify(row.integrity)}; refusing before any dist-tag move`,
        );
      }
    }
    const packages = [];
    for (const name of PACKAGE_NAMES) {
      const read = readLatestTag(name, run);
      if (!read.ok) {
        problems.push(`${name}: ${read.reason}`);
        continue;
      }
      const latest = str(read.value);
      if (!STABLE.test(latest)) {
        problems.push(
          `${name}: latest ${JSON.stringify(latest)} is not a plain X.Y.Z release to record as the prior value`,
        );
        continue;
      }
      if (latest === version) {
        problems.push(
          `${name}: latest already reads ${version}; a fresh record would store the release itself as the prior value and a restore would restore nothing`,
        );
        continue;
      }
      packages.push({ name, priorLatest: latest });
    }
    const launcherProbe = readVersionIntegrity(LAUNCHER, version, run);
    const stageNeeded = true;
    if (!launcherProbe.ok) {
      problems.push(`could not read ${LAUNCHER}@${version} from the registry: ${launcherProbe.reason}`);
    } else if (launcherProbe.present) {
      problems.push(
        `${LAUNCHER}@${version} is already on the registry (${JSON.stringify(launcherProbe.integrity)}); npm versions are immutable and a held version is never a resume`,
      );
    }
    if (problems.length > 0) return { ok: false, problems };
    const platformIntegrities = PLATFORMS.map(
      (platform) => `${LAUNCHER}-${platform}=${rows.get(`${LAUNCHER}-${platform}`).integrity}`,
    ).join(" ");
    const priorLatestLines = packages.map((entry) => `${entry.name}\t${entry.priorLatest}`).join("\n");
    const record = {
      schemaVersion: 1,
      kind: RECORD_KIND,
      phase,
      version,
      launcherVersion: version,
      candidateRunId: Number(receipt.run_id),
      candidateSha: receipt.sha,
      recordedAt,
      packages: packages.map((entry) => ({
        name: entry.name,
        priorLatest: entry.priorLatest,
        restore: restoreLine(entry.name, entry.priorLatest),
      })),
    };
    return {
      ok: true,
      stageNeeded,
      platformIntegrities,
      priorLatestLines,
      restoreLines: restoreLinesFor(packages),
      record,
      outputs: {
        stage_needed: String(stageNeeded),
        platform_integrities: platformIntegrities,
        prior_latest_lines: priorLatestLines,
      },
    };
  }

  // phase === "alias"
  problems.push(...launcherVisibilityProblems({ version, launcherIntegrity, run }));
  const aliasRow = rows.get(ALIAS_NAME);
  if (!isObject(aliasRow) || aliasRow.integrity !== aliasIntegrity) {
    problems.push(
      `the candidate receipt ${ALIAS_NAME} integrity ${JSON.stringify(isObject(aliasRow) ? aliasRow.integrity : undefined)} is not the gate alias_integrity ${JSON.stringify(aliasIntegrity)}`,
    );
  }
  const aliasLatest = readLatestTag(ALIAS_NAME, run);
  let priorLatest = null;
  if (!aliasLatest.ok) {
    problems.push(`${ALIAS_NAME}: ${aliasLatest.reason}`);
  } else if (!STABLE.test(aliasLatest.value ?? "")) {
    problems.push(
      `${ALIAS_NAME}: latest ${JSON.stringify(aliasLatest.value)} is not a plain X.Y.Z release to record as the prior value`,
    );
  } else if (aliasLatest.value === version) {
    problems.push(
      `${ALIAS_NAME}: latest already reads ${version}; a fresh record would store the release itself as the prior value and a restore would restore nothing`,
    );
  } else {
    priorLatest = str(aliasLatest.value);
  }
  const aliasProbe = readVersionIntegrity(ALIAS_NAME, version, run);
  const stageNeeded = true;
  if (!aliasProbe.ok) {
    problems.push(`could not read ${ALIAS_NAME}@${version} from the registry: ${aliasProbe.reason}`);
  } else if (aliasProbe.present) {
    problems.push(
      `${ALIAS_NAME}@${version} is already on the registry (${JSON.stringify(aliasProbe.integrity)}); npm versions are immutable and a held version is never a resume`,
    );
  }
  if (problems.length > 0 || priorLatest === null) {
    return { ok: false, problems: problems.length > 0 ? problems : ["the alias prior latest could not be recorded"] };
  }
  const packages = [{ name: ALIAS_NAME, priorLatest }];
  const priorLatestLines = `${ALIAS_NAME}\t${priorLatest}`;
  const record = {
    schemaVersion: 1,
    kind: RECORD_KIND,
    phase,
    version,
    launcherVersion: version,
    candidateRunId: Number(receipt.run_id),
    candidateSha: receipt.sha,
    recordedAt,
    packages: packages.map((entry) => ({
      name: entry.name,
      priorLatest: entry.priorLatest,
      restore: restoreLine(entry.name, entry.priorLatest),
    })),
  };
  return {
    ok: true,
    stageNeeded,
    platformIntegrities: "",
    priorLatestLines,
    restoreLines: restoreLinesFor(packages),
    record,
    outputs: {
      stage_needed: String(stageNeeded),
      platform_integrities: "",
      prior_latest_lines: priorLatestLines,
    },
  };
}

/**
 * Re-hash the one tarball the credential job stages and bind it to the candidate receipt row AND
 * the gate output (launcher_integrity for promote, alias_integrity for alias). AC1's
 * "alias_sha256" predates the stored-candidate route; the alias binding is the receipt's
 * @opum-ai/lore sha512 integrity that the gate exposes as alias_integrity.
 */
/**
 * @param {{ phase?: any, version?: any, receipt?: any, dir?: any,
 *   aliasIntegrity?: any, launcherIntegrity?: any }} [input]
 * @returns {any}
 */
export function bindTarball({ phase, version, receipt, dir, aliasIntegrity, launcherIntegrity } = {}) {
  if (phase !== "promote" && phase !== "alias") {
    return { ok: false, problems: [`phase ${JSON.stringify(phase)} is not promote or alias`] };
  }
  const problems = [];
  if (!STABLE.test(str(version))) problems.push(`version ${JSON.stringify(version)} is not an X.Y.Z release`);
  if (!isObject(receipt)) return { ok: false, problems: [...problems, "the candidate receipt is not an object"] };
  const targetName = phase === "promote" ? LAUNCHER : ALIAS_NAME;
  const expectedIntegrity = phase === "promote" ? launcherIntegrity : aliasIntegrity;
  if (!INTEGRITY.test(str(expectedIntegrity))) {
    problems.push(
      `the gate ${phase === "promote" ? "launcher_integrity" : "alias_integrity"} ${JSON.stringify(expectedIntegrity)} is not a sha512 npm integrity`,
    );
  }
  const rows = Array.isArray(receipt.tarballs) ? receipt.tarballs : [];
  const row = rows.find((entry) => entry?.name === targetName);
  const expectedFilename = candidateFilename(targetName, version);
  if (!isObject(row)) {
    problems.push(`the candidate receipt carries no ${targetName} row to bind the staged tarball to`);
  } else {
    if (row.version !== version) {
      problems.push(
        `the candidate receipt ${targetName} is at version ${JSON.stringify(row.version)}, not ${JSON.stringify(version)}`,
      );
    }
    if (row.filename !== expectedFilename) {
      problems.push(
        `the candidate receipt ${targetName} filename is ${JSON.stringify(row.filename)}, not ${JSON.stringify(expectedFilename)}`,
      );
    }
    if (row.integrity !== expectedIntegrity) {
      problems.push(
        `the candidate receipt ${targetName} integrity ${JSON.stringify(row.integrity)} is not the gate ${phase === "promote" ? "launcher_integrity" : "alias_integrity"} ${JSON.stringify(expectedIntegrity)}`,
      );
    }
  }
  const tarballPath = join(str(dir), expectedFilename);
  let computed = null;
  try {
    computed = sha512Integrity(readFileSync(tarballPath));
  } catch (error) {
    problems.push(`could not read the candidate tarball ${JSON.stringify(tarballPath)}: ${messageOf(error)}`);
  }
  if (computed !== null) {
    if (computed !== expectedIntegrity) {
      problems.push(
        `the tarball ${expectedFilename} hashes to ${computed}, not the gate ${phase === "promote" ? "launcher_integrity" : "alias_integrity"} ${JSON.stringify(expectedIntegrity)}; refusing`,
      );
    }
    if (isObject(row) && computed !== row.integrity) {
      problems.push(
        `the tarball ${expectedFilename} hashes to ${computed}, not the candidate receipt ${targetName} integrity ${JSON.stringify(row.integrity)}; refusing`,
      );
    }
  }
  if (problems.length > 0 || computed === null) return { ok: false, problems };
  return {
    ok: true,
    tarballPath,
    tarballBasename: expectedFilename,
    tarballSha512: computed,
    targetName,
    expectedIntegrity,
  };
}

/** Format one GitHub Actions multiline output; the delimiter must not appear in the value. */
export function formatOutput(name, value) {
  const text = String(value);
  if (!text.includes("\n")) return `${name}=${text}\n`;
  if (text.includes(OUTPUT_DELIMITER)) {
    throw new Error(`output ${name} contains the fixed delimiter ${OUTPUT_DELIMITER}`);
  }
  return `${name}<<${OUTPUT_DELIMITER}\n${text}\n${OUTPUT_DELIMITER}\n`;
}

function writeOutputs(path, outputs) {
  const text = Object.entries(outputs)
    .map(([name, value]) => formatOutput(name, value))
    .join("");
  writeFileSync(path, text, { flag: "a" });
}

function flag(argv, name) {
  const at = argv.indexOf(`--${name}`);
  return at === -1 ? undefined : argv[at + 1];
}

function readJsonFile(path, label) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new Error(`could not read the ${label} ${JSON.stringify(path)}: ${messageOf(error)}`);
  }
}

function report(problems) {
  for (const problem of problems) console.error(`::error::${workflowCommandData(problem)}`);
}

const USAGE =
  "usage: release-promote-plan.mjs verify --receipt <file> --dir <tarballs> --repository <owner/name> --version <X> --launcher-version <X> --candidate-run-id <id> --gate-sha <40-hex> --release-sha <40-hex> --launcher-rc <N> --alias-integrity <sha512> --launcher-integrity <sha512>\n" +
  "       release-promote-plan.mjs plan --phase <promote|alias> --version <X> --launcher-version <X> --receipt <file> --alias-integrity <sha512> --launcher-integrity <sha512> --record <file>\n" +
  "       release-promote-plan.mjs bind --phase <promote|alias> --version <X> --receipt <file> --dir <tarballs> --alias-integrity <sha512> --launcher-integrity <sha512>";

function main(argv) {
  const command = argv[0];
  const githubOutput = flag(argv, "github-output") ?? process.env.GITHUB_OUTPUT;
  try {
    if (command === "verify") {
      const required = [
        "receipt",
        "dir",
        "repository",
        "version",
        "launcher-version",
        "candidate-run-id",
        "gate-sha",
        "release-sha",
        "launcher-rc",
        "alias-integrity",
        "launcher-integrity",
      ];
      if (required.some((name) => !flag(argv, name))) {
        console.error(USAGE);
        return 2;
      }
      const receipt = readJsonFile(flag(argv, "receipt"), "candidate receipt");
      const problems = verifyStoredCandidateProblems(receipt, {
        dir: flag(argv, "dir"),
        repository: flag(argv, "repository"),
        version: flag(argv, "version"),
        launcherVersion: flag(argv, "launcher-version"),
        candidateRunId: flag(argv, "candidate-run-id"),
        gateSha: flag(argv, "gate-sha"),
        releaseSha: flag(argv, "release-sha"),
        launcherRc: flag(argv, "launcher-rc"),
        aliasIntegrity: flag(argv, "alias-integrity"),
        launcherIntegrity: flag(argv, "launcher-integrity"),
      });
      if (problems.length > 0) {
        report(problems);
        return 1;
      }
      console.log(
        `stored candidate ${receipt.sha} (run ${receipt.run_id}, rc ${receipt.rc}) verified: eight tarballs re-hashed; M == S; gate integrities bound`,
      );
      return 0;
    }
    if (command === "plan") {
      const required = ["phase", "version", "launcher-version", "receipt", "alias-integrity", "launcher-integrity"];
      if (required.some((name) => !flag(argv, name))) {
        console.error(USAGE);
        return 2;
      }
      const version = flag(argv, "version");
      const launcherVersion = flag(argv, "launcher-version");
      if (launcherVersion !== version) {
        report([
          `gate launcher_version ${JSON.stringify(launcherVersion)} is not the gate version ${JSON.stringify(version)}; the stored-candidate route has no X-rc.N launcher`,
        ]);
        return 1;
      }
      const receipt = readJsonFile(flag(argv, "receipt"), "candidate receipt");
      const plan = buildPromotionPlan({
        phase: flag(argv, "phase"),
        version,
        receipt,
        launcherIntegrity: flag(argv, "launcher-integrity"),
        aliasIntegrity: flag(argv, "alias-integrity"),
      });
      if (!plan.ok) {
        report(plan.problems);
        return 1;
      }
      const record = plan.record;
      const outputs = plan.outputs;
      if (!record || !outputs) {
        report(["the plan produced no promotion record or outputs"]);
        return 1;
      }
      const recordPath = flag(argv, "record");
      if (recordPath) writeFileSync(recordPath, `${JSON.stringify(record, null, 2)}\n`);
      if (githubOutput) writeOutputs(githubOutput, outputs);
      console.log("Restore lines for a human (never run automatically; never unpublish):");
      for (const line of plan.restoreLines) console.log(line);
      console.log(
        `phase ${record.phase}: stage_needed=${outputs.stage_needed}; prior latest recorded for ${record.packages.length} package(s)`,
      );
      return 0;
    }
    if (command === "bind") {
      const required = ["phase", "version", "receipt", "dir", "alias-integrity", "launcher-integrity"];
      if (required.some((name) => !flag(argv, name))) {
        console.error(USAGE);
        return 2;
      }
      const receipt = readJsonFile(flag(argv, "receipt"), "candidate receipt");
      const bound = bindTarball({
        phase: flag(argv, "phase"),
        version: flag(argv, "version"),
        receipt,
        dir: flag(argv, "dir"),
        aliasIntegrity: flag(argv, "alias-integrity"),
        launcherIntegrity: flag(argv, "launcher-integrity"),
      });
      if (!bound.ok) {
        report(bound.problems);
        return 1;
      }
      if (githubOutput) {
        writeOutputs(githubOutput, {
          tarball_basename: bound.tarballBasename,
          tarball_sha512: bound.tarballSha512,
          tarball_path: bound.tarballPath,
        });
      }
      console.log(
        `bound ${bound.tarballBasename} ${bound.tarballSha512} to the candidate receipt and the gate integrity`,
      );
      return 0;
    }
    console.error(USAGE);
    return 2;
  } catch (error) {
    console.error(`::error::${workflowCommandData(messageOf(error))}`);
    return 1;
  }
}

if (isMain(import.meta.url)) process.exitCode = main(process.argv.slice(2));
