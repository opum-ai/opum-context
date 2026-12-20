// Types for scripts/verify-promoted-latest.mjs (OCTX-867), so test/ can import it under strict tsc.
export interface NpmResult {
  status?: number;
  stdout?: string;
  stderr?: string;
}
export type NpmRunner = (args: string[]) => NpmResult;
export interface PromotedPackageRow {
  name: string;
  version: string;
  filename: string;
}
export interface PromotedExpectedRow extends PromotedPackageRow {
  integrity: string;
}
export interface ReadValueResult {
  ok: boolean;
  value?: string;
  reason?: string;
}
export interface VerifiedRow {
  name: string;
  version: string;
  expectedIntegrity: string;
  latest: string | null;
  servedIntegrity: string | null;
  ok: boolean;
  problems: string[];
}
export interface VerifyPromotedLatestResult {
  ok: boolean;
  attempts: number;
  attemptsAllowed: number;
  readCount: number;
  rows: VerifiedRow[];
  problems: string[];
}
export interface VerifyPromotedLatestInput {
  expected?: PromotedExpectedRow[];
  version?: string;
  windowSeconds?: number;
  delayMs?: number;
  run?: NpmRunner;
  sleep?: (ms: number) => Promise<void>;
  log?: (line: string) => void;
}
export interface ParsedArgs {
  receipt: string;
  version: string;
  repository: string;
  expectSha: string;
  launcherRc: string;
  waitSeconds: number;
}
export const LAUNCHER_PACKAGE: string;
export const ALIAS_PACKAGE: string;
export const PUBLIC_REGISTRY: string;
export const REGISTRY_PINS: readonly string[];
export const ANONYMOUS: readonly string[];
export const VERIFY_DELAY_MS: number;
export function latestReadArgs(name: string): string[];
export function versionReadArgs(spec: string): string[];
export function defaultRunNpm(args: string[]): { status: number; stdout: string; stderr: string };
export function readLagAttempts(windowSeconds: number | string, delayMs?: number): number;
export function expectedPackageRows(input: { version: string; platforms: string[] }): PromotedPackageRow[];
export function receiptProblems(
  receipt: unknown,
  input?: {
    version?: string;
    repository?: string;
    expectSha?: string;
    launcherRc?: string;
    platforms?: string[];
  },
): string[];
export function readLatest(name: string, run?: NpmRunner): ReadValueResult;
export function readServedIntegrity(name: string, version: string, run?: NpmRunner): ReadValueResult;
export function verifyPromotedLatest(input?: VerifyPromotedLatestInput): Promise<VerifyPromotedLatestResult>;
export function parseArgs(argv: string[]): ParsedArgs;
