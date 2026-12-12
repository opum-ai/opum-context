#!/usr/bin/env node
// OCTX-901 (DEC-317 Q11 item 4 / (a13) Q2 A), the declaration cross-check for release-verify.
//
// The operator declares a candidate-staged release by passing candidate_run_id to release-verify,
// and that declaration alone decides whether the tag is the candidate's commit S or the staging
// run's commit M. A declaration trusted on the input alone would let a candidate-staged release be
// tagged M by omitting it, so the staging run's OWN jobs payload is the witness: the stage-candidate
// job's conclusion is `success` when a candidate was staged and `skipped` when one was not, and
// that record does not expire. Both directions are refused when they disagree.
//
// The job, not a step inside it: the stored-candidate verification is the whole stage-candidate
// job in release.yml, so its job-level conclusion is the record that cannot be renamed out from
// under this check while the job still runs.
//
// A RESUME re-runs a subset of jobs. The API's filter=latest returns only the latest attempt's
// jobs (measured: a three-attempt CI run lists 14 jobs under latest and 42 under filter=all);
// whether a resumed run's stage-candidate job reads `skipped` there rather than its earlier
// record was not separately measured. The payload is therefore read with filter=all (the step
// paginates) and resolved across attempts: the MOST RECENT attempt whose stage-candidate
// conclusion is not `skipped` is the one that ran. Declared iff that is `success`; not declared
// iff EVERY attempt is `skipped`; anything else (failure, cancelled, timed_out, in progress, a
// missing job, a duplicate in one attempt, a truncated read) refuses.
//
// The run's own `run_attempt` and `status` are read too, closing the not-yet-created-attempt gap:
// while the run is not completed, the highest stage-candidate attempt listed must equal the run's
// current attempt, because a re-run may not have created its stage-candidate job yet; a completed
// run is accepted even when it is read before its jobs list has created every attempt up to its
// run_attempt.
//
// Exit codes: 0 agreed (prints "declared" or "not-declared"), 1 refuse, 2 usage.
import { readFileSync } from "node:fs";

import { isMain } from "./is-main.mjs";

/**
 * The stage-candidate job in release.yml. Pinned by test/candidate-workflow-scan.ts against the
 * parsed workflow's own job name, so a rename goes red before this check can silently see zero
 * matches.
 */
export const CANDIDATE_STAGE_JOB_NAME = "stage from a stored candidate (verify; no credential)";
const RUN_ID = /^[1-9][0-9]{0,17}$/;

const str = (value) => (typeof value === "string" ? value : "");
const messageOf = (error) => (error instanceof Error ? error.message : String(error));

/** Escape text for the DATA part of a workflow command (`::error::<data>`), per GitHub. */
function workflowCommandData(text) {
  return String(text).replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
}

/**
 * Every reason the declaration and the run's own record disagree; empty means they agree and
 * `declared` says which path to take.
 */
export function declarationProblems(jobs, input) {
  const candidateRunId = input?.candidateRunId;
  if (jobs === null || typeof jobs !== "object" || Array.isArray(jobs))
    return { problems: ["the jobs payload is not an object; a declaration cannot be cross-checked"], declared: false };
  const list = Array.isArray(jobs.jobs) ? jobs.jobs : null;
  if (list === null)
    return {
      problems: ["the jobs payload carries no jobs array; a declaration cannot be cross-checked"],
      declared: false,
    };
  const declared = str(candidateRunId) !== "";
  if (declared && !RUN_ID.test(str(candidateRunId)))
    return {
      problems: [`the declared candidate run id ${JSON.stringify(candidateRunId)} is not a plain positive integer`],
      declared,
    };
  // The short-read guard: filter=all multiplies the jobs by the attempt count, so a truncated
  // pagination would hide the attempt that proves or refuses the declaration.
  if (!Number.isSafeInteger(jobs.total_count) || jobs.total_count !== list.length) {
    return {
      problems: [
        `the jobs payload reports ${JSON.stringify(jobs.total_count)} jobs but carries ${list.length}; a truncated read cannot be cross-checked`,
      ],
      declared,
    };
  }
  const stageJobs = list.filter(
    (job) => job !== null && typeof job === "object" && job.name === CANDIDATE_STAGE_JOB_NAME,
  );
  if (stageJobs.length === 0)
    return {
      problems: [
        `the jobs payload carries no ${JSON.stringify(CANDIDATE_STAGE_JOB_NAME)} job; the declaration cannot be cross-checked`,
      ],
      declared,
    };
  const byAttempt = new Map();
  for (const job of stageJobs) {
    const attempt = job.run_attempt;
    if (!Number.isSafeInteger(attempt) || attempt < 1)
      return {
        problems: [
          `a stage-candidate job carries no readable run_attempt (${JSON.stringify(attempt)}); the declaration cannot be cross-checked`,
        ],
        declared,
      };
    if (byAttempt.has(attempt))
      return {
        problems: [`attempt ${attempt} carries two stage-candidate jobs; the declaration cannot be cross-checked`],
        declared,
      };
    byAttempt.set(attempt, job);
  }
  // A resume re-runs a subset of jobs. The API's filter=latest returns only the latest attempt's
  // jobs (measured: a three-attempt CI run lists 14 jobs under latest and 42 under filter=all);
  // whether a resumed run's stage-candidate job reads `skipped` there rather than its earlier
  // record was not separately measured. Resolve across attempts anyway: the MOST RECENT attempt
  // whose stage-candidate conclusion is not `skipped` is the one that ran.
  const attempts = [...byAttempt.keys()].sort((left, right) => right - left);
  const highest = attempts[0];
  // The not-yet-created-attempt gap: while a re-run is not finished, the new attempt may not have
  // created its stage-candidate job yet, so the highest listed attempt is stale. Accept a running
  // run only when its current attempt is already listed; a completed run is accepted even when it
  // is read before its jobs list has created every attempt up to its run_attempt.
  const run = input?.run;
  if (run === null || typeof run !== "object" || Array.isArray(run))
    return { problems: ["the run record is unreadable; the declaration cannot be cross-checked"], declared };
  const currentAttempt = run.run_attempt;
  if (!Number.isSafeInteger(currentAttempt) || currentAttempt < 1)
    return {
      problems: [
        `the run record's run_attempt ${JSON.stringify(currentAttempt)} is not a positive integer; the declaration cannot be cross-checked`,
      ],
      declared,
    };
  if (typeof run.status !== "string" || run.status === "")
    return {
      problems: [
        `the run record has no readable status (${JSON.stringify(run.status)}); the declaration cannot be cross-checked`,
      ],
      declared,
    };
  if (run.status !== "completed" && highest !== currentAttempt)
    return {
      problems: [
        `the run is ${JSON.stringify(run.status)} at attempt ${currentAttempt}, but the highest stage-candidate attempt listed is ${highest}; the current attempt has not created its stage-candidate job yet, so the declaration cannot be cross-checked`,
      ],
      declared,
    };
  const ran = attempts.filter((attempt) => str(byAttempt.get(attempt).conclusion) !== "skipped");
  if (ran.length === 0) {
    // Every attempt skipped: an ordinary release, unless the operator declared a candidate.
    if (declared)
      return {
        problems: [
          `candidate_run_id ${candidateRunId} was declared but every attempt's stage-candidate job is skipped; no candidate was staged`,
        ],
        declared,
      };
    return { problems: [], declared };
  }
  const attempt = ran[0];
  const conclusion = str(byAttempt.get(attempt).conclusion);
  const shown =
    conclusion === "" ? "is still in progress (no conclusion yet)" : `concluded ${JSON.stringify(conclusion)}`;
  if (declared) {
    if (conclusion !== "success")
      return {
        problems: [
          `candidate_run_id ${candidateRunId} was declared but the most recent non-skipped stage-candidate attempt (attempt ${attempt}) ${shown}, not success`,
        ],
        declared,
      };
    return { problems: [], declared };
  }
  return {
    problems: [
      `the staging run staged a stored candidate (attempt ${attempt} ${shown}) but no candidate_run_id was declared; refusing to tag the staging run's commit`,
    ],
    declared,
  };
}

function main(argv) {
  const flag = (name) => {
    const at = argv.indexOf(`--${name}`);
    return at === -1 ? undefined : argv[at + 1];
  };
  const known = new Set(["--jobs-json", "--run-json", "--candidate-run-id"]);
  const stray = argv.filter((arg, index) => !known.has(arg) && !known.has(argv[index - 1] ?? ""));
  if (stray.length || !flag("jobs-json") || !flag("run-json") || flag("candidate-run-id") === undefined) {
    console.error(
      "usage: check-candidate-declaration.mjs --jobs-json <file> --run-json <file> --candidate-run-id <digits or empty>",
    );
    return 2;
  }
  let jobs;
  try {
    jobs = JSON.parse(readFileSync(flag("jobs-json"), "utf8"));
  } catch (error) {
    console.error(`::error::${workflowCommandData(`the jobs payload is unreadable: ${messageOf(error)}`)}`);
    return 1;
  }
  let run;
  try {
    run = JSON.parse(readFileSync(flag("run-json"), "utf8"));
  } catch (error) {
    console.error(`::error::${workflowCommandData(`the run record is unreadable: ${messageOf(error)}`)}`);
    return 1;
  }
  const { problems, declared } = declarationProblems(jobs, {
    candidateRunId: flag("candidate-run-id"),
    run,
  });
  if (problems.length) {
    for (const problem of problems) console.error(`::error::${workflowCommandData(problem)}`);
    return 1;
  }
  console.log(declared ? "declared" : "not-declared");
  return 0;
}

if (isMain(import.meta.url)) process.exitCode = main(process.argv.slice(2));
