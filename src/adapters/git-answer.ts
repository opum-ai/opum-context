/**
 * adapters/git-answer.ts — the ONE judgement of a finished git child's answer (OCTX-970).
 *
 * A git child that ended well (exit 0) but answered nothing, and a git child ended by a signal,
 * must never be read as an answer: "no commits", "not ignored", "a clean tree" and "no HEAD" are
 * real answers git gives, and a lost one silently turns each into a false success — an ignored
 * file walked into committed output, a run without its check/sync lock, a published history
 * pinned to an empty sha (OCTX-964 found the killed case; OCTX-965 the empty one). Every git
 * question touched by this change is judged HERE, once, so the two conditions cannot drift apart
 * between callers:
 *
 * - a child ended by a signal is never an answer, whatever the question asks;
 * - an empty answer with exit 0 is legitimate only where the question says so — an exit-code
 *   question (tracked? unborn?), or a question whose emptiness IS a real answer (the
 *   ignored-files list, a clean diff);
 * - a non-zero exit is NOT judged here: the caller reads it exactly as it did before ("not a
 *   repository", "untracked", the unborn-branch fallback).
 *
 * The judgement throws {@link GitAnswerError}, a `drift` error (exit 6), before the caller can
 * read the lost answer as data, so a command that was silently succeeding now stops with the same
 * code and `error_type` a real git failure would have given it.
 */

import type { ChildAnswer } from "./child-answer";
import { LoreError } from "../errors";

/**
 * The `drift` error a git answer that cannot be trusted raises: the same named error a failing git
 * gives, never a silent default answer (OCTX-964, OCTX-970).
 */
export class GitAnswerError extends LoreError {
  constructor(
    /** The question as the user sees it, e.g. `` `git rev-parse HEAD` ``. */
    readonly question: string,
    /** How the answer was lost: the child was killed, or it ended well but said nothing. */
    failure: { readonly kind: "signal"; readonly signal: string } | { readonly kind: "empty" },
    /** What a lost answer would have silently broken, e.g. "could not resolve the repository's history". */
    consequence: string,
    /** The actionable hint attached to the error. */
    hint: string,
    /** Structured context for the `--json` envelope. */
    input: Record<string, unknown> = {},
  ) {
    const message =
      failure.kind === "signal"
        ? `\`${question}\` was terminated by ${failure.signal}: ${consequence}`
        : `\`${question}\` ended well but gave no answer: ${consequence}`;
    super("drift", message, hint, {
      ...input,
      ...(failure.kind === "signal" ? { signal: failure.signal } : {}),
    });
  }
}

/** Everything one git question's judgement needs. */
export interface GitAnswerSpec {
  /** The question as the user sees it, e.g. "git rev-parse HEAD". */
  readonly command: string;
  /** What a lost answer would have silently broken. */
  readonly consequence: string;
  /** The actionable hint attached to the error. */
  readonly hint: string;
  /** Whether an empty answer with exit 0 is a real answer for this question. */
  readonly emptyIsLegitimate: boolean;
  /** Structured context for the `--json` envelope. */
  readonly input?: Record<string, unknown>;
}

/** The signal that ended `proc`, or `null` when the child exited on its own. */
export function signalThatEnded(proc: ChildAnswer): string | null {
  if (proc.signal !== null) return proc.signal;
  return proc.exitCode === null ? "a signal" : null;
}

/**
 * Judge one finished child answer. Returns the child's stdout text; throws {@link GitAnswerError}
 * for a child ended by a signal (never an answer, whatever the question) or for an empty answer
 * with exit 0 on a question where empty is not a real answer. A non-zero exit is the caller's to
 * read, exactly as before.
 */
export function judgeGitAnswer(proc: ChildAnswer, spec: GitAnswerSpec): string {
  const signal = signalThatEnded(proc);
  if (signal !== null) {
    throw new GitAnswerError(spec.command, { kind: "signal", signal }, spec.consequence, spec.hint, spec.input);
  }
  const output = proc.stdout.toString("utf8");
  if (proc.exitCode === 0 && output.trim() === "" && !spec.emptyIsLegitimate) {
    throw new GitAnswerError(spec.command, { kind: "empty" }, spec.consequence, spec.hint, spec.input);
  }
  return output;
}

/**
 * The judgement applied to an advisory-lock {@link GitResult}-shaped answer: the real transport
 * records the finished child answer alongside its stdout, so the answer is judged; an injected
 * test seam (no recorded answer) passes its stdout through unchanged, keeping the seam's contract
 * that a non-zero status is carried, not thrown.
 */
export function judgedGitOutput(
  result: { readonly stdout: string; readonly answer?: ChildAnswer },
  spec: GitAnswerSpec,
): string {
  return result.answer === undefined ? result.stdout : judgeGitAnswer(result.answer, spec);
}
