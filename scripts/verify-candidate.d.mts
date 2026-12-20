// Types for the stage-from-candidate verifier (OCTX-901, DEC-317 Q11 item 4 / (a13) Q2 A).
export const CANDIDATE_WORKFLOW_PATH: string;
export const LAUNCHER: string;
export const ALIAS: string;
export interface StagedTarball {
  filename: string;
  name: string;
  version: string;
  integrity: string;
}
export function stagedEntries(receipt: unknown): Array<Record<string, unknown>>;
export function candidateStagingProblems(
  receipt: unknown,
  input?: { dir?: unknown; repository?: unknown; runId?: unknown; version?: unknown; platforms?: unknown },
): string[];
export function candidateRunProblems(run: unknown, input?: { repository?: unknown; receipt?: unknown }): string[];
export function candidateShaProblems(candidateSha: unknown, stagingSha: unknown): string[];
export function reachableProblems(sha: unknown, ref: unknown, run?: unknown, label?: unknown): string[];
export function attestationProblems(results: unknown, input?: { repository?: unknown; runId?: unknown; runAttempt?: unknown }): string[];
export function stageCandidate(receipt: unknown, input?: { dir?: unknown; out?: unknown }): {
  code: number;
  problems: string[];
  staged: StagedTarball[];
};
