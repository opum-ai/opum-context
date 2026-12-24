/**
 * adapters/child-answer.ts — the one synchronous child seam (OCTX-965).
 *
 * Bun 1.3.14 on macOS under load sometimes ends a synchronous child process with
 * exit code 0 while the parent reads an EMPTY or CUT answer through a pipe
 * (measured: 48 empty in 691,219 calls, and 5 of 115,098 1 MB answers cut short).
 * This module never uses a pipe: stdout and stderr are files created directly in
 * `os.tmpdir()`, unlinked before the child starts, and read by position from 0
 * through the same descriptor after the child ends. An input, when given, is a
 * file written completely before the child starts, with its own read-only
 * descriptor at offset 0.
 *
 * Nothing here is ever retried. A temp-file failure (including a full disk that
 * the child failed to report) is a `denied` `LoreError` naming the folder and the
 * system's reason, which callers must let reach the user rather than swallowing
 * it as "git could not be started".
 */

import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { closeSync, fstatSync, ftruncateSync, openSync, readSync, unlinkSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { errnoCode, LoreError } from "../errors";
import { planStart } from "./start-program";

/** One synchronous child's answer: the exit code, signal, both streams as Buffers, and the child's pid. */
export interface ChildAnswer {
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stdout: Buffer;
  readonly stderr: Buffer;
  readonly pid: number;
}

/** What the full-disk check writes and truncates; injectable for tests. */
export type ChildAnswerAfterWrite = (fd: number, size: number) => void;

/** Reads bytes by position from a stream file; injectable for tests. */
export type ChildAnswerRead = (fd: number, buffer: Buffer, offset: number, length: number, position: number) => number;

export interface ChildAnswerOptions {
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
  /** Text or bytes delivered to the child's stdin through a file, never a pipe. */
  readonly input?: string | Buffer;
  /** The most this function will accept on either stream; a larger answer is an ENOBUFS error. No limit when omitted. */
  readonly maxBuffer?: number;
  /** Test seam: the write at the end of stdout that proves the temp file can still take bytes. */
  readonly afterWrite?: ChildAnswerAfterWrite;
  /** Test seam: the positioned read that loads each stream's bytes. */
  readonly read?: ChildAnswerRead;
}

/**
 * Whether a stream of `size` bytes exceeds a caller's limit. A call with no `maxBuffer` has no
 * limit, as synchronous `Bun.spawnSync` had none.
 */
export function exceedsMaxBuffer(size: number, maxBuffer: number | undefined): boolean {
  return maxBuffer !== undefined && size > maxBuffer;
}

/** Bytes written past the end of stdout to notice a full disk a child (ps) did not report. */
const AFTER_WRITE_BYTES = 8192;

const TEMP_PREFIX = "opum-context-";

/**
 * Write {@link AFTER_WRITE_BYTES} bytes at the end of the stdout file by position, then cut the
 * file back to its former size. A full disk often shows up here even when the child exited 0.
 */
export function writeAfterChild(fd: number, size: number): void {
  const probe = Buffer.alloc(AFTER_WRITE_BYTES);
  let written = 0;
  while (written < probe.length) {
    const count = writeSync(fd, probe, written, probe.length - written, size + written);
    if (count <= 0) {
      throw new Error("could not write to the temporary stdout file");
    }
    written += count;
  }
  ftruncateSync(fd, size);
}

/** The `denied` (exit 4) error a temp-folder failure raises, naming the folder and the system's reason. */
export class TempFolderError extends LoreError {
  constructor(folder: string, cause: unknown) {
    const reason = cause instanceof Error ? cause.message : String(cause);
    const code = errnoCode(cause);
    super(
      "denied",
      `cannot write a temporary file in ${folder}: ${reason}`,
      "check that the temporary directory exists and is writable, or set TMPDIR to a writable folder",
      { tmpdir: folder, ...(code === undefined ? {} : { code }) },
    );
  }
}

/** Run file work on our own temp files: whatever it throws is a {@link TempFolderError}. */
function ownFileWork<T>(folder: string, work: () => T): T {
  try {
    return work();
  } catch (cause) {
    throw cause instanceof TempFolderError ? cause : new TempFolderError(folder, cause);
  }
}

/** The error Node's `spawnSync` raises when either stream passes `maxBuffer`. */
function maxBufferError(command: string): NodeJS.ErrnoException {
  const error = new Error(
    `spawnSync ${command} ENOBUFS (stdout or stderr buffer reached maxBuffer size limit)`,
  ) as NodeJS.ErrnoException;
  error.name = "SystemError";
  error.code = "ENOBUFS";
  return error;
}

/** Write every byte to a descriptor, looping over short writes. */
function writeAll(fd: number, bytes: Buffer): void {
  let offset = 0;
  while (offset < bytes.length) {
    const count = writeSync(fd, bytes, offset, bytes.length - offset);
    if (count <= 0) {
      throw new Error("could not write all bytes to the temporary input file");
    }
    offset += count;
  }
}

/** Read `size` bytes from position 0 of `fd`, never from the shared current offset. */
function readByPosition(fd: number, size: number, folder: string, read: ChildAnswerRead): Buffer {
  const buffer = Buffer.allocUnsafe(size);
  let offset = 0;
  while (offset < size) {
    const count = read(fd, buffer, offset, size - offset, offset);
    if (count <= 0) {
      throw new TempFolderError(folder, new Error(`the file ended at ${offset} of ${size} bytes`));
    }
    offset += count;
  }
  return buffer;
}

interface TempHandle {
  readonly path: string;
  readonly fd: number;
}

/**
 * Run one synchronous child with no pipe at all: stdout and stderr land in temp files directly in
 * `os.tmpdir()`, unlinked before the child starts (deferred to after close where an open file
 * cannot be unlinked, as Windows may refuse). Returns the child's exit code, signal, Buffers and
 * pid. Throws for a child that could not be started or a stream over `maxBuffer`; every failure of
 * the temp-file work, before, during or after the child, throws a {@link TempFolderError}.
 */
export function childAnswer(command: string, args: readonly string[], options: ChildAnswerOptions = {}): ChildAnswer {
  const folder = tmpdir();
  const fds = new Set<number>();
  const cleanupPaths = new Set<string>();
  let stdoutHandle: TempHandle | undefined;
  let stderrHandle: TempHandle | undefined;
  let inputReadFd: number | undefined;

  const openTemp = (): TempHandle => {
    const path = join(folder, `${TEMP_PREFIX}${randomUUID()}`);
    const fd = openSync(path, "wx+", 0o600);
    fds.add(fd);
    cleanupPaths.add(path);
    return { path, fd };
  };

  const unlinkBeforeChild = (handle: TempHandle): void => {
    try {
      unlinkSync(handle.path);
    } catch {
      // Windows can refuse to unlink an open file; cleanupPaths removes it after close.
    }
  };

  try {
    ownFileWork(folder, () => {
      stdoutHandle = openTemp();
      stderrHandle = openTemp();
      if (options.input !== undefined) {
        const bytes = typeof options.input === "string" ? Buffer.from(options.input, "utf8") : options.input;
        const inputHandle = openTemp();
        writeAll(inputHandle.fd, bytes);
        inputReadFd = openSync(inputHandle.path, "r");
        fds.add(inputReadFd);
        closeSync(inputHandle.fd);
        fds.delete(inputHandle.fd);
        unlinkBeforeChild(inputHandle);
      }
      unlinkBeforeChild(stdoutHandle);
      unlinkBeforeChild(stderrHandle);
    });
    const stdoutFd = (stdoutHandle as unknown as TempHandle).fd;
    const stderrFd = (stderrHandle as unknown as TempHandle).fd;

    const stdin: "ignore" | number = inputReadFd ?? "ignore";
    const plan = planStart(command, args, options.env, { cwd: options.cwd });
    const result = spawnSync(plan.argv[0] ?? "", [...plan.argv.slice(1)], {
      ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
      env: plan.env,
      ...(plan.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
      stdio: [stdin, stdoutFd, stderrFd],
    });
    if (result.error !== undefined) {
      throw result.error;
    }

    const { stdoutSize, stderrSize } = ownFileWork(folder, () => {
      const size = fstatSync(stdoutFd).size;
      (options.afterWrite ?? writeAfterChild)(stdoutFd, size);
      return { stdoutSize: size, stderrSize: fstatSync(stderrFd).size };
    });
    const maxBuffer = options.maxBuffer;
    if (exceedsMaxBuffer(stdoutSize, maxBuffer) || exceedsMaxBuffer(stderrSize, maxBuffer)) {
      throw maxBufferError(command);
    }

    const read: ChildAnswerRead =
      options.read ?? ((fd, buffer, offset, length, position) => readSync(fd, buffer, offset, length, position));
    const stdout = ownFileWork(folder, () => readByPosition(stdoutFd, stdoutSize, folder, read));
    const stderr = ownFileWork(folder, () => readByPosition(stderrFd, stderrSize, folder, read));
    return {
      exitCode: result.status,
      signal: result.signal,
      stdout,
      stderr,
      pid: result.pid,
    };
  } finally {
    for (const fd of fds) {
      try {
        closeSync(fd);
      } catch {
        // Closing is cleanup; the answer or the first error already decides the outcome.
      }
    }
    fds.clear();
    for (const path of cleanupPaths) {
      try {
        unlinkSync(path);
      } catch {
        // Already unlinked before the child started, or removed here where unlink was deferred.
      }
    }
    cleanupPaths.clear();
  }
}
