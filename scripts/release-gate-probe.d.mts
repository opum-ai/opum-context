// Types for scripts/release-gate-probe.mjs (LCLI-738, re-based by LCLI-751), so test/ can import it under strict tsc.

export type Expectation = "present" | "absent";

/** The fields of child_process.spawnSync's result this script reads. */
export interface SpawnResult {
  status: number | null;
  signal?: string | null;
  stdout?: string | Buffer | null;
  stderr?: string | Buffer | null;
  error?: Error;
}

/** The child_process.spawnSync seam, injectable so every arm is testable everywhere. */
export type SpawnLike = (binary: string, args: string[], options: { cwd?: string; env?: Record<string, string | undefined> }) => SpawnResult;

export interface ProbeArgs {
  binary: string;
  expect: Expectation;
  freshBinary: string | null;
}

export interface ProbeOptions {
  binary: string;
  expect: Expectation;
  /** The binary that writes CLAUDE.md; defaults to `binary`. Required in practice for `absent`. */
  freshBinary?: string | null;
  spawn?: SpawnLike;
  /** The seam for `git init` in the scratch repositories. */
  git?: SpawnLike;
  makeDir?: () => string;
  removeDir?: (dir: string) => void;
}

export interface ProbeResult {
  ok: boolean;
  kind: "ran" | "spawn-error" | "git-error" | "no-status" | "fixture-error" | "old-build" | "control-failed";
  exitCode: number | null;
  /** The signal that ended the process, when `kind` is "no-status". */
  signal?: string | null;
  signature: boolean;
  output: string;
  detail?: string;
}

export const ABSENT_SIGNATURE: string;

/** The rule in both scratch Constitutions. */
export const MARKER_RULE: string;

export const STALE_CONTROL_GUIDANCE: string;

/** opum-context's release tag pattern (DEC-317 (a23)): `v<X.Y.Z>`, regex source. */
export const RELEASE_TAG_PATTERN: string;

/** The DEC-325 (a1) reservation stub's version (OCTX-933). */
export const RESERVATION_VERSION: string;

/** The exact deprecation notice on the @opum-ai/context reservation stub (OCTX-933). */
export const RESERVATION_DEPRECATION: string;

export type RegistryView =
  | { kind: "version"; version: string }
  | { kind: "reservation" }
  | { kind: "e404" }
  | { kind: "failed"; message: string };

export type PreviousDecision =
  | { kind: "previous"; version: string }
  | { kind: "first-publish"; reason: "e404" | "reservation" }
  | { kind: "failed"; message: string };

export interface RegistryViewInput {
  status: number | null;
  stdout?: string | null;
  stderr?: string | null;
}

export interface PreviousDecisionInput {
  npmStatus: number | null;
  npmStdout?: string | null;
  npmStderr?: string | null;
  tagsStatus?: number | null;
  tagsStdout?: string | null;
  tagsStderr?: string | null;
  tagPattern?: string;
}

export function classifyRegistryView(input: RegistryViewInput): RegistryView;

export function releaseTagsIn(refsText: string, pattern?: string): string[];

export function decidePreviousRelease(input: PreviousDecisionInput): PreviousDecision;

export function parseArgs(argv: string[]): ProbeArgs;

export function runProbe(options: ProbeOptions): ProbeResult;

export function main(
  argv: string[],
  io?: {
    out?: (line: string) => void;
    err?: (line: string) => void;
    spawn?: SpawnLike;
    git?: SpawnLike;
    makeDir?: () => string;
    removeDir?: (dir: string) => void;
    read?: (path: string) => string;
  },
): number;
