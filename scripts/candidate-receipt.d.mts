// Types for the pack-only candidate receipt (OCTX-883, DEC-317 Q11 and (a13)).
export interface CandidateTarball {
  name: string;
  version: string;
  filename: string;
  integrity: string;
  attestation_id: string;
}
export interface CandidateReceipt {
  repository: string;
  workflow: string;
  run_id: number;
  run_attempt: number;
  ref: string;
  sha: string;
  rc: number;
  tarballs: CandidateTarball[];
}
export interface CandidateTarballIdentity {
  name: string;
  version: string;
  filename: string;
}
export interface TarEntry {
  path: string;
  size: number;
  data: Uint8Array;
}
export function sha512Integrity(bytes: Uint8Array | string): string;
export function readTarEntries(bytes: Uint8Array | string): TarEntry[];
export function readPackedManifest(bytes: Uint8Array | string): Record<string, unknown>;
export function candidateFilename(name: string, version: string): string;
export function deriveWorkflowPath(workflowRef: string, repository: string): string;
export function expectedCandidateTarballs(input: { version: unknown; platforms: unknown }): CandidateTarballIdentity[];
export function buildCandidateReceipt(input: {
  repository?: unknown;
  workflowRef?: unknown;
  runId?: unknown;
  runAttempt?: unknown;
  ref?: unknown;
  sha?: unknown;
  rc?: unknown;
  version?: unknown;
  attestationId?: unknown;
  platforms?: unknown;
  dir?: unknown;
}): CandidateReceipt;
export function verifyCandidateReceipt(input: {
  repository?: unknown;
  workflowRef?: unknown;
  runId?: unknown;
  runAttempt?: unknown;
  ref?: unknown;
  sha?: unknown;
  rc?: unknown;
  version?: unknown;
  attestationId?: unknown;
  platforms?: unknown;
  dir?: unknown;
  receiptPath?: unknown;
}): CandidateReceipt;
