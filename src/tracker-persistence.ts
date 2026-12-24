/**
 * tracker-persistence.ts — the backend-owned repository persistence seam (LCLI-333.1).
 *
 * `state.ts` owns HOW lore commits Backlog storage (`commitBacklogFiles` per-write,
 * `commitBacklogIfDirty` sweep; ADR-0012). This module owns WHETHER repository persistence
 * happens at all for a command run, keyed off the single selected tracker backend:
 *
 * - `tracker=backlog`: delegate unchanged to the state.ts primitives — byte-for-byte compatible
 *   behavior (same messages, `:(literal)` pathspecs, {@link BacklogCommitResult} shapes, renderer
 *   lines).
 * - any other backend (quest today): Quest owns its own storage; lore performs ZERO `git`
 *   invocations and never touches `backlog/`. A non-null repo file reported by such a backend is
 *   `drift` (never silently dropped); a path outside the backend's commit domain is likewise
 *   refused.
 *
 * Selection is single-valued: commands call {@link resolveSelectedBackend} exactly once per run;
 * there is no fallback, no dual write, no ambiguous backend (LCLI-333.1 AC#5).
 */

import { judgedGitOutput } from "./adapters/git-answer";
import { startRefusal } from "./adapters/start-program";
import type { TrackerBackend } from "./config";
import { deriveMessage, LoreError, stderrHint } from "./errors";
import {
  type BacklogCommitResult,
  backlogPorcelainPaths,
  bunGitSpawn,
  commitBacklogFiles,
  commitBacklogIfDirty,
  type GitSpawn,
  type PorcelainPaths,
} from "./state";
import { resolveTrackerSelection } from "./tracker-selection";

/** One tracker-side edit a command made, with the backend-reported repo file (`null` when the backend has none). */
export interface TrackerWriteRef {
  /** The task id whose record was edited (diagnostic only). */
  readonly taskId: string;
  /**
   * The repo-relative task file the backend reported, or `null` when the backend keeps its records
   * outside this repository (e.g. quest) or reported no usable path.
   */
  readonly file: string | null;
}

/** The shared nothing-committed result, used verbatim by reports so envelopes stay byte-compatible. */
export const NO_COMMIT: BacklogCommitResult = { committed: false, files: [] };

/**
 * Resolve the run's tracker backend exactly once. An explicit test/CI override wins; otherwise
 * {@link resolveTrackerSelection} decides (explicit config > legacy `backlog/` presence > quest),
 * throwing on ambiguous legacy bundles exactly like `createConfiguredTrackerAdapter`.
 */
export function resolveSelectedBackend(root: string, explicit?: TrackerBackend): TrackerBackend {
  return explicit ?? resolveTrackerSelection(root).backend;
}

/**
 * Persist one command run's tracker-side effects, owned by the selected backend.
 *
 * `backlog`: delegates to {@link commitBacklogFiles} with the normalized non-null files — the
 * unchanged ADR-0012 per-write path. Any other backend must observe ONLY null files: a non-null
 * repo file under a backend whose storage is not this repository's git tree is a hard `drift`
 * refusal before anything is committed. Empty refs are a git-free no-op for every backend.
 *
 * A captured git-side failure rides in the result's `error`/`hint` fields exactly as
 * {@link commitBacklogFiles} does, so callers keep emitting their per-task report before exiting.
 */
export async function persistTrackerWrites(
  backend: TrackerBackend,
  refs: readonly TrackerWriteRef[],
  opts: { readonly root: string; readonly message: string; readonly gitSpawn?: GitSpawn },
): Promise<BacklogCommitResult> {
  if (backend === "backlog") {
    const files = refs.flatMap((ref) => (ref.file ? [ref.file] : []));
    return commitBacklogFiles(files, { root: opts.root, gitSpawn: opts.gitSpawn }, opts.message);
  }
  for (const ref of refs) {
    if (ref.file !== null) {
      throw new LoreError(
        "drift",
        `tracker "${backend}" reported repository file "${ref.file}" for task "${ref.taskId}" — non-backlog trackers do not own paths in this repository`,
        "this is a bug — a backend leaked a storage path through the adapter contract; report it",
        { backend, taskId: ref.taskId, file: ref.file },
      );
    }
  }
  // Quest (and any future out-of-repo backend) persists its own records; lore commits nothing.
  return NO_COMMIT;
}

/** The not-a-work-tree refusal shared by both the nonzero-exit and `false`-worktree paths. */
function notAWorkTree(root: string): LoreError {
  return new LoreError(
    "drift",
    `cannot commit backlog/ changes in ${root}: it is not inside a git work tree, so lore could not commit the change`,
    "run this command from inside the repository's git work tree, or run `git init` there first",
    { root },
  );
}

/** The missing-git refusal shared by the preflight's rev-parse and status spawns. */
function missingGit(cause: unknown): LoreError {
  const refusal = startRefusal(cause);
  if (refusal !== null) return new LoreError("not_found", refusal);
  return new LoreError(
    "not_found",
    "could not run `git`: the binary is not installed or not on PATH",
    "install git and rerun the command",
    { cause: deriveMessage(cause) },
  );
}

/** Evidence a {@link preflightTrackerPersistence} run already read and its sweep may reuse. */
export interface TrackerPersistenceTicket {
  /** For `backlog`, the `--show-prefix` value read before the write; absent for other backends. */
  readonly gitPrefix?: string;
  /** For `backlog`, the `backlog/` status read before the write so the sweep reuses it without a second call. */
  readonly gitPorcelain?: PorcelainPaths;
}

/**
 * Verify the selected backend's repository-persistence step can run before a command writes any
 * page (OCTX-961). `backlog`'s sweep starts with `git rev-parse --show-prefix` and reads `git status`;
 * outside a git work tree (or when git refuses either read) the sweep would fail only AFTER the docs
 * writes had landed. Running the same reads first makes that refusal leave the repository unchanged,
 * and the ticket carries both results so the sweep reuses them. Every other backend persists nothing
 * through git, so this is a no-op for them.
 */
export async function preflightTrackerPersistence(
  backend: TrackerBackend,
  opts: { readonly root: string; readonly gitSpawn?: GitSpawn },
): Promise<TrackerPersistenceTicket> {
  if (backend !== "backlog") return {};
  const gitSpawn = opts.gitSpawn ?? bunGitSpawn(opts.root);
  let result: { readonly exitCode: number; readonly stdout: string; readonly stderr: string };
  try {
    result = await gitSpawn(["rev-parse", "--is-inside-work-tree", "--show-prefix"]);
  } catch (cause) {
    if (cause instanceof LoreError) throw cause;
    throw missingGit(cause);
  }
  // The question always answers two lines, so an exit-0 empty answer is a lost one, never "the top
  // level" or "not a work tree" (OCTX-970); a child ended by a signal is never an answer at all.
  const stdout = judgedGitOutput(result, {
    command: "git rev-parse --is-inside-work-tree --show-prefix",
    consequence: "lore could not commit backlog/ changes",
    hint:
      stderrHint(result.stderr) ?? "check the repository's git state (a dirty index, a rejected pre-commit hook, …)",
    emptyIsLegitimate: false,
  });
  if (result.exitCode !== 0) {
    if (/not a git repository/i.test(result.stderr)) {
      throw notAWorkTree(opts.root);
    }
    throw new LoreError(
      "drift",
      `\`git rev-parse --is-inside-work-tree --show-prefix\` exited ${result.exitCode}: lore could not commit backlog/ changes`,
      stderrHint(result.stderr) ?? "check the repository's git state (a dirty index, a rejected pre-commit hook, …)",
      { exitCode: result.exitCode },
    );
  }
  const out = stdout.replace(/\r?\n$/, "");
  const newline = out.indexOf("\n");
  const workTree = (newline === -1 ? out : out.slice(0, newline)).replace(/\r$/, "");
  const gitPrefix = newline === -1 ? "" : out.slice(newline + 1);
  if (workTree !== "true") {
    throw notAWorkTree(opts.root);
  }
  let gitPorcelain: PorcelainPaths;
  try {
    gitPorcelain = await backlogPorcelainPaths(gitSpawn, gitPrefix);
  } catch (cause) {
    if (cause instanceof LoreError) throw cause;
    throw missingGit(cause);
  }
  return { gitPrefix, gitPorcelain };
}

/**
 * The catch-all post-run sweep policy: `backlog` runs {@link commitBacklogIfDirty}'s `backlog/`
 * sweep (sync's historical behavior, unchanged); every other backend is a no-op that never invokes
 * `git` at all — quest storage dirt is quest's own concern, not a lore-authored commit. The prefix
 * and status already read by {@link preflightTrackerPersistence} are reused instead of spawning
 * second reads.
 */
export async function sweepTrackerStorage(
  backend: TrackerBackend,
  opts: {
    readonly root: string;
    readonly gitSpawn?: GitSpawn;
    readonly gitPrefix?: string;
    readonly gitPorcelain?: PorcelainPaths;
  },
): Promise<BacklogCommitResult> {
  if (backend !== "backlog") {
    return NO_COMMIT;
  }
  return commitBacklogIfDirty(
    opts.gitSpawn ?? bunGitSpawn(opts.root),
    undefined,
    undefined,
    opts.gitPrefix,
    opts.gitPorcelain,
  );
}
