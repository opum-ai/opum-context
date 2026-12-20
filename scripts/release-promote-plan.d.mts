// Types for the credential-free release-promote plan logic (OCTX-865), so test/ can import it
// under strict tsc.
export interface NpmResult {
  status: number;
  stdout?: string;
  stderr?: string;
}
export type NpmRunner = (args: string[]) => NpmResult;
export interface RecordPackage {
  name: string;
  priorLatest: string;
  restore: string;
}
export interface PromotionRecord {
  schemaVersion: number;
  kind: string;
  phase: string;
  version: string;
  launcherVersion: string;
  candidateRunId: number;
  candidateSha: string;
  recordedAt: string;
  packages: RecordPackage[];
}
export interface PromotionPlanOk {
  ok: true;
  stageNeeded: boolean;
  platformIntegrities: string;
  priorLatestLines: string;
  restoreLines: string[];
  record: PromotionRecord;
  outputs: Record<string, string>;
}
export interface ProblemsResult {
  ok: false;
  problems: string[];
}
export type PromotionPlan = PromotionPlanOk | ProblemsResult;
export interface BindOk {
  ok: true;
  tarballPath: string;
  tarballBasename: string;
  tarballSha512: string;
  targetName: string;
  expectedIntegrity: string;
}
export type BindResult = BindOk | ProblemsResult;
export type ViewFieldResult =
  | { ok: true; present: boolean; value?: string }
  | { ok: false; reason: string };
export type LatestTagResult = { ok: true; value: string } | { ok: false; reason: string };
export type VersionIntegrityResult =
  | { ok: true; present: boolean; integrity?: string }
  | { ok: false; reason: string };
export const RECORD_KIND: string;
export const PACKAGE_NAMES: readonly string[];
export const OUTPUT_DELIMITER: string;
export function restoreLine(name: string, priorLatest: string): string;
export function restoreLinesFor(packages: Array<{ name: string; priorLatest: string }>): string[];
export function npmViewArgs(spec: string, field: string): string[];
export function defaultRunNpm(args: string[]): NpmResult;
export function readViewField(spec: string, field: string, run?: NpmRunner): ViewFieldResult;
export function readLatestTag(name: string, run?: NpmRunner): LatestTagResult;
export function readVersionIntegrity(name: string, version: string, run?: NpmRunner): VersionIntegrityResult;
export function launcherVisibilityProblems(input?: {
  version?: unknown;
  launcherIntegrity?: unknown;
  run?: NpmRunner;
}): string[];
export function verifyStoredCandidateProblems(receipt: unknown, input?: Record<string, unknown>): string[];
export function buildPromotionPlan(input?: {
  phase?: unknown;
  version?: unknown;
  receipt?: unknown;
  launcherIntegrity?: unknown;
  aliasIntegrity?: unknown;
  run?: NpmRunner;
  now?: () => Date;
}): PromotionPlan;
export function bindTarball(input?: {
  phase?: unknown;
  version?: unknown;
  receipt?: unknown;
  dir?: unknown;
  aliasIntegrity?: unknown;
  launcherIntegrity?: unknown;
}): BindResult;
export function formatOutput(name: string, value: unknown): string;
