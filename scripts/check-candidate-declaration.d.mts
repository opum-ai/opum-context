// Types for the candidate declaration cross-check (OCTX-901, DEC-317 Q11 item 4 / (a13) Q2 A).
export const CANDIDATE_STAGE_STEP_NAME: string;
export const PACKAGE_JOB_NAME: string;
export function declarationProblems(
  jobs: unknown,
  input?: { candidateRunId?: unknown },
): { problems: string[]; declared: boolean };
