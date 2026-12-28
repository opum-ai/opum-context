#!/usr/bin/env node
"use strict";

/**
 * bin/opum-context.cjs — the published package's `bin` entry (ADR-0001 §"Distribution", LORE-9).
 *
 * This is the ONLY file that runs under plain Node rather than Bun: it is what makes
 * `npx @opum-ai/context` / a global `npm install -g` work for a user who has Node
 * but not Bun. Its entire job is to locate the compiled binary for the current
 * platform (installed as one of the package's `optionalDependencies`, gated by npm's
 * `os`/`cpu` fields so only the matching one lands in `node_modules`) and exec it,
 * forwarding argv/stdio/exit code verbatim.
 *
 * This is the active `bin` target since the `0.1.0` release. It resolves only
 * published platform packages, so source contributors should use `bun run lore`
 * when exercising an unpublished platform addition; see
 * docs/runbooks/release-publishing.md.
 *
 * Kept deliberately tiny and dependency-free plain CommonJS (`.cjs`, so it runs as
 * CJS regardless of the package's own `"type": "module"`) — per ADR-0001, "the
 * launcher must stay plain, dependency-light, Node-compatible CJS: it cannot use
 * Bun-only APIs." All of lore's actual logic lives in the compiled binary; this file
 * never imports `src/`.
 */

const { spawn } = require("node:child_process");
const os = require("node:os");
const { isatty } = require("node:tty");
const path = require("node:path");

/** The compiled binary's name inside its platform package (`.exe` on Windows). */
const BINARY_NAME = process.platform === "win32" ? "opum-context.exe" : "opum-context";

/**
 * The marker the `@opum-ai/lore` alias launcher prepends as the first argument.
 * MUST equal `LEGACY_ALIAS_MARKER` in `src/core/legacy-alias.ts`, which this plain-CJS
 * launcher cannot import; `test/octx958-command-name.test.ts` pins the equality.
 */
const LEGACY_ALIAS_MARKER = "--opum-context-legacy-alias=lore";

/** The name this process was started under: the legacy alias marker is the only signal. */
const STARTED_NAME = process.argv[2] === LEGACY_ALIAS_MARKER ? "lore" : "opum-context";

/**
 * The `optionalDependencies` package name for the current platform, matching
 * `process.platform`/`process.arch` directly (`darwin-arm64`, `linux-x64`, …) so the
 * mapping needs no lookup table — it must stay byte-identical to the `npm/<name>/`
 * directories this repo publishes from and to `package.json`'s `optionalDependencies`.
 */
function platformPackageName() {
  return `@opum-ai/context-${process.platform}-${process.arch}`;
}

/**
 * Resolve the absolute path to the current platform's compiled binary, or `null` when its
 * optional package genuinely never installed (npm skips `optionalDependencies` whose `os`/`cpu`
 * don't match the host). Only `require.resolve`'s own `MODULE_NOT_FOUND` is treated as "not
 * installed" — any other thrown error (a permission error reading the package directory, a
 * corrupted install, `ERR_PACKAGE_PATH_NOT_EXPORTED`, …) propagates to the caller instead of
 * being silently folded into the same "unsupported platform" message, which would misdirect a
 * user with a real, fixable install problem.
 */
function resolveBinaryPath() {
  const pkgName = platformPackageName();
  let pkgJsonPath;
  try {
    pkgJsonPath = require.resolve(`${pkgName}/package.json`);
  } catch (/** @type {any} */ err) {
    if (err && err.code === "MODULE_NOT_FOUND") {
      return null;
    }
    throw err;
  }
  return path.join(path.dirname(pkgJsonPath), "bin", BINARY_NAME);
}

/**
 * The environment the program is started with. The programs send no crash reports: the two settings
 * that control this are set here, over any value the caller has, on Windows under any spelling.
 *
 * @param {Record<string, string>} extra further settings of this launcher
 */
function programEnvironment(extra) {
  const env = { ...process.env };
  for (const name of Object.keys(env)) {
    const key = process.platform === "win32" ? name.toUpperCase() : name;
    if (key === "BUN_ENABLE_CRASH_REPORTING" || key === "BUN_CRASH_REPORT_URL") delete env[name];
  }
  return { ...env, BUN_ENABLE_CRASH_REPORTING: "0", ...extra };
}

/**
 * The exit code to forward for a child that reports no exit `status` (i.e. it was terminated by a
 * signal, `signal` set). Uses the conventional `128 + signal number`
 * (matching a POSIX shell) so a caller inspecting `$?` — e.g. to tell a user's Ctrl-C (SIGINT,
 * conventionally 130) apart from a genuine tool failure — sees the real signal, not a generic 1.
 * Falls back to `1` only if the signal name is somehow unrecognized (`os.constants.signals` has
 * no entry for it), which should not happen for any signal Node itself can report.
 */
function exitCodeForSignal(signal) {
  const signalNumber = os.constants.signals[signal];
  return signalNumber === undefined ? 1 : 128 + signalNumber;
}

/**
 * Windows Bun executables can lose output when they inherit a redirected file
 * handle through Node. Give a redirected stdout/stderr a real Node-owned pipe
 * and stream it to the launcher's own stream, without imposing spawnSync's
 * maxBuffer limit. A terminal is not a redirected file handle, so inherit it
 * there and the program still sees it is interactive (OCTX-771). Each stream
 * is decided on its own.
 */
function spawnWindowsBinary(binaryPath) {
  const child = spawn(binaryPath, process.argv.slice(2), {
    stdio: ["inherit", isatty(1) ? "inherit" : "pipe", isatty(2) ? "inherit" : "pipe"],
    env: programEnvironment({}),
  });
  if (child.stdout) child.stdout.pipe(process.stdout);
  if (child.stderr) child.stderr.pipe(process.stderr);

  let spawnFailed = false;
  child.once("error", (err) => {
    spawnFailed = true;
    process.stderr.write(`${STARTED_NAME}: failed to run the compiled binary at ${binaryPath}: ${err.message}\n`);
    process.exitCode = 1;
  });
  child.once("close", (status, signal) => {
    if (!spawnFailed) process.exitCode = status === null ? exitCodeForSignal(signal) : status;
  });
}

/**
 * POSIX path (LCLI-797, DEC-282 item 7 and (a2)): run the binary asynchronously so the event loop
 * stays free to relay signals, and never let the child, or anything it spawned, outlive this
 * wrapper. A caller that times out and kills only this wrapper (a status daemon, `timeout`, a
 * harness) used to leave the native binary running, because a blocking `spawnSync` registers no
 * handler and nothing tore the child down. This is the same shape as `bin/quest.cjs` (QCLI-567).
 *
 * When none of fds 0, 1 and 2 is a terminal (every daemon and supervisor caller) the child gets its
 * own session and process group (`detached`), so a forwarded signal goes to the whole group
 * (`-pid`) and the wrapper sweeps the group when it is done (SIGTERM, up to 2 s of grace, then SIGKILL, DEC-282 (a4)), which also reaps a
 * grandchild that ignored the signal (the native lore spawns quest, git, gh, backlog and jira). When
 * ANY of the three is a terminal (DEC-282 (a3): `cat x | lore` with output on a terminal counts) the
 * child stays in the caller's group, so Ctrl-C, Ctrl-\\, Ctrl-Z and /dev/tty prompts (an ssh
 * passphrase during lore's `git fetch`) keep working; there a signal sent to the wrapper alone
 * reaches only the direct child, not what it spawned. A job started from a shell with `&` is in the
 * caller's group too, where the caller's own group kill already reaches it.
 *
 * SIGTERM, SIGINT and SIGHUP are forwarded. When the child dies of a signal the wrapper dies of the
 * same one (listeners dropped, then raised on itself, as foreground-child and tini do), so a caller
 * sees death by that signal and a shell loop still breaks on Ctrl-C; except SIGPIPE and SIGXFSZ
 * (Node ignores them) and SIGUSR1 (a self-kill would open Node's inspector), which give exit
 * `128 + signal`. Otherwise it exits with the child's own status. The `exit` handler sweeps on an
 * uncaught exception and `process.exit`. A fatal signal that is not forwarded (SIGQUIT, SIGALRM,
 * SIGUSR2, ...) kills Node without running it. A repeated SIGINT is possible on a terminal Ctrl-C
 * (the tty signals the whole foreground group, then this forwards it again).
 *
 * Caller remedy for a runaway lore: send SIGTERM to the wrapper (or to a group you created for
 * it), wait MORE than 2 s plus the child's own exit time (the sweep's grace, below), then SIGKILL:
 * a SIGKILL inside that window stops the sweep before its own SIGKILL leg and can orphan a member
 * that ignores SIGTERM. A plain SIGTERM is fully handled within lore's own group; for a nested quest
 * see the stated residual below.
 *
 * Stated residual (DEC-282 (a4), until quest's lifeline QCLI-571 ships): native lore spawns quest's
 * npm wrapper with piped output, so off a terminal that wrapper puts native quest in its OWN group,
 * outside this sweep. The TERM-then-KILL sweep lets the quest wrapper forward and sweep its own group,
 * which closes the uncaught-exception path and most of the SIGTERM race; a SIGKILL or OOM kill of
 * native lore itself, where nothing sweeps, can still leave native quest running, and so
 * "grandchildren die with it" does not hold for quest. The lifeline (native quest exits when its
 * wrapper's pipe closes) closes it.
 *
 * Lifeline (OCTX-799, DEC-282 (a2) item 2, (a20), (a21)), darwin and linux: the child's fd 3 is the
 * read end of a pipe whose write end this wrapper holds and never closes. When the wrapper dies by
 * ANY signal, SIGKILL included, and when a caller's group-wide SIGKILL reaches only the wrapper,
 * the native reads EOF and freezes then kills its own descendants (in both modes, so a detached
 * child is reached), its group in own mode, and itself (src/core/lifeline.ts). It is armed only
 * through OPUM_CONTEXT_LIFELINE="<wrapper pid>:<own|shared>" matched against the native's launch
 * parent. Residual on win32 (a separate path, below): the lifeline is not armed, since win32 has
 * no process groups and no killpg, so a native process can outlive a wrapper that is killed.
 *
 * Not covered: the residuals stated in src/core/lifeline.ts (pid reuse, a double-forked daemon in
 * shared mode, a spawn at import time). The group sweep names a process group id that could in principle be
 * reused once every member is gone; the window is the time between the child's exit and the sweep.
 */
function spawnPosixBinary(binaryPath) {
  const ownGroup = ![0, 1, 2].some((fd) => isatty(fd));
  /** @type {import("node:child_process").ChildProcess | undefined} */
  let child;
  let spawnFailed = false;
  let swept = false;

  const childRunning = () => child !== undefined && child.exitCode === null && child.signalCode === null;

  /** @param {NodeJS.Signals} signal */
  function signalChild(signal) {
    if (child === undefined || !childRunning()) return;
    try {
      if (ownGroup && typeof child.pid === "number") process.kill(-child.pid, signal);
      else child.kill(signal);
    } catch {
      // The child is already gone.
    }
  }

  /** True while any process is left in the child's group (signal 0 probes without delivering). */
  function groupAlive(/** @type {number} */ pgid) {
    try {
      process.kill(-pgid, 0);
      return true;
    } catch (/** @type {any} */ err) {
      return err.code === "EPERM"; // ESRCH is the normal answer for an empty group
    }
  }

  /**
   * End whatever is left, at most once (after the first sweep the group is empty, so a second one
   * could only ever hit a reused group id). Off a terminal the group gets SIGTERM first, then up to
   * SWEEP_GRACE_MS for its members to leave on their own (a nested quest wrapper forwards the signal
   * and sweeps the group it made for its native child, which a SIGKILL would strand, DEC-282 (a4)),
   * then SIGKILL for whatever remains. On the close path an empty group costs nothing: Node has already reaped the child, so the first
   * probe finds the group gone. On the exit-handler path (an uncaught exception) the child is still
   * the wrapper's unreaped child, so a group holding only it can use the whole grace. The
   * wait is synchronous because this also runs from the `exit` handler, where no timer can fire. On
   * a terminal the child shares the caller's group, so only the child itself is killed, at once.
   */
  function sweep() {
    if (swept || child === undefined) return;
    swept = true;
    try {
      if (ownGroup && typeof child.pid === "number") {
        const pgid = child.pid;
        process.kill(-pgid, "SIGTERM");
        const deadline = Date.now() + SWEEP_GRACE_MS;
        while (groupAlive(pgid) && Date.now() < deadline) Atomics.wait(SLEEP, 0, 0, 20);
        if (groupAlive(pgid)) process.kill(-pgid, "SIGKILL");
      } else if (childRunning()) child.kill("SIGKILL");
    } catch {
      // Nothing left to kill (ESRCH is the normal answer for an empty group).
    }
  }

  // Registered BEFORE the spawn, which is what closes the window in which a signal would take its
  // default action while the child is already running (a handler cannot run inside the synchronous
  // tick that holds spawn(), so no "signal arrived before the child existed" case remains).
  for (const signal of FORWARDED_SIGNALS) process.on(signal, () => signalChild(signal));
  process.on("exit", () => {
    if (!spawnFailed) sweep();
  });

  function failed(/** @type {Error} */ err) {
    spawnFailed = true;
    process.stderr.write(`${STARTED_NAME}: failed to run the compiled binary at ${binaryPath}: ${err.message}\n`);
    process.exit(1);
  }
  try {
    // Node throws from spawn() itself for errors outside EACCES/EAGAIN/EMFILE/ENFILE/ENOENT (E2BIG
    // on a very long argv is the realistic one); the old spawnSync path reported all of them cleanly.
    child = spawn(binaryPath, process.argv.slice(2), {
      stdio: ["inherit", "inherit", "inherit", "pipe"],
      detached: ownGroup,
      env: programEnvironment({ OPUM_CONTEXT_LIFELINE: `${process.pid}:${ownGroup ? "own" : "shared"}` }),
    });
  } catch (/** @type {any} */ err) {
    failed(err);
    return;
  }
  // Held for this wrapper's lifetime and never closed by it: the native reads EOF on fd 3 only when
  // this process dies, by any signal including SIGKILL (OCTX-799).
  const lifeline = child.stdio[3];
  if (lifeline) {
    lifeline.on("error", () => {});
    // 'close' waits for every stdio stream, and a grandchild that inherited fd 3 holds the pipe
    // open; end our side once the child itself has exited.
    child.on("exit", () => lifeline.destroy());
  }
  child.once("error", failed);

  child.once("close", (status, signal) => {
    if (spawnFailed) return;
    if (status !== null) process.exit(status);
    sweep(); // dying by a signal skips the exit handler, so reap the group first
    reraise(signal);
  });
}

/** How long the exit sweep waits after SIGTERM before SIGKILL (DEC-282 (a4) item 3). */
const SWEEP_GRACE_MS = 2000;
/** A cell nothing ever writes, so Atomics.wait on it is a synchronous sleep. */
const SLEEP = new Int32Array(new SharedArrayBuffer(4));

/** The signals forwarded to the child; also the handlers dropped when the wrapper dies of one. */
const FORWARDED_SIGNALS = /** @type {NodeJS.Signals[]} */ (["SIGTERM", "SIGINT", "SIGHUP"]);

/**
 * Signals Node leaves at, or reserves from, their default action: SIGPIPE and SIGXFSZ are ignored by
 * Node, and SIGUSR1 starts its inspector (a debugger on 127.0.0.1:9229). Raising one of these on
 * ourselves would do nothing or open the inspector, so the wrapper exits `128 + signal` instead.
 */
const NOT_RERAISED = new Set(["SIGPIPE", "SIGXFSZ", "SIGUSR1"]);

/**
 * Die of `signal` ourselves, as the child did (foreground-child and tini do the same): drop every
 * forwarded-signal handler so the default disposition is back, then raise it on this process. The
 * exit code is set first, so a signal that is ignored in this process (inherited SIG_IGN) leaves the
 * event loop to drain and the wrapper to exit with the conventional `128 + signal`.
 */
function reraise(signal) {
  if (signal === null || os.constants.signals[signal] === undefined) {
    process.exitCode = 1;
    return;
  }
  process.exitCode = exitCodeForSignal(signal);
  if (NOT_RERAISED.has(signal)) return;
  for (const forwarded of FORWARDED_SIGNALS) process.removeAllListeners(forwarded);
  process.removeAllListeners(signal);
  process.kill(process.pid, signal);
}

function main() {
  // OCTX-953: materialise stderr now, while the terminal is still alive. When the lifeline pipe
  // (stdio[3], below) closes, Node's net Socket._destroy reads process.stderr; on a terminal its
  // getter lazily creates the tty stream, and uv_tty_init opens the terminal's device again. macOS
  // blocks that open when the terminal's other end is already gone, which left the launcher asleep
  // for ever after its native program had ended. Reading stderr here, before the spawn, does the
  // open while the terminal exists. Node does not touch stdin or stdout there.
  if (process.platform !== "win32" && isatty(2)) void process.stderr;

  let binaryPath;
  try {
    binaryPath = resolveBinaryPath();
  } catch (/** @type {any} */ err) {
    process.stderr.write(
      `${STARTED_NAME}: unexpected error resolving the compiled binary for ${platformPackageName()}: ${err.message}\n`,
    );
    process.exit(1);
  }
  if (binaryPath === null) {
    process.stderr.write(
      `${STARTED_NAME}: no compiled binary found for this platform (${process.platform}-${process.arch}).\n` +
        `Expected the optional dependency "${platformPackageName()}" to be installed alongside\n` +
        `@opum-ai/context, but it is missing. If your platform/architecture is one ${STARTED_NAME}\n` +
        "ships (macOS x64/arm64, Linux x64/arm64, Windows x64/arm64), try reinstalling with npm;\n" +
        "otherwise this platform is not yet supported.\n",
    );
    process.exit(1);
  }

  if (process.platform === "win32") {
    spawnWindowsBinary(binaryPath);
    return;
  }

  spawnPosixBinary(binaryPath);
}

main();
