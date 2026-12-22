/**
 * bin-lore.test.ts — `bin/opum-context.cjs`, the published package's launcher (LORE-9, ADR-0001).
 *
 * `bin/opum-context.cjs` is plain Node CommonJS, not part of the `src/` TypeScript program, so it
 * is exercised here as a real subprocess rather than imported. `NODE_PATH` points Node's
 * module resolution at a scratch directory shaped like an installed platform package
 * (`@opum-ai/context-<platform>-<arch>/{package.json,bin/opum-context}`) — the same resolution
 * mechanism `require.resolve` uses for a real npm install, without needing an actual
 * compiled binary or a real `npm install`. POSIX-only: the stub "binary" here is a
 * shebang script, which Windows cannot exec directly the way the launcher execs a real
 * `opum-context.exe` (see the module docstring's win32 handling) — the real end-to-end proof for
 * every platform, including Windows, is `.github/workflows/release.yml`'s install-sanity
 * step (a real `npm pack` + `npm install` + run).
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { constants as osConstants, tmpdir } from "node:os";
import { join } from "node:path";
import { LEGACY_ALIAS_MARKER } from "../src/core/legacy-alias.ts";

const LAUNCHER = join(import.meta.dir, "..", "bin", "opum-context.cjs");
const PKG_NAME = `@opum-ai/context-${process.platform}-${process.arch}`;

let nodePathDir: string;

beforeEach(() => {
  nodePathDir = mkdtempSync(join(tmpdir(), "lore-launcher-"));
});
afterEach(() => {
  rmSync(nodePathDir, { recursive: true, force: true });
});

/** Install a fake platform package under `nodePathDir` with the given stub "binary" script. */
function installFakePlatformPackage(binaryScript: string): void {
  const pkgDir = join(nodePathDir, PKG_NAME);
  mkdirSync(join(pkgDir, "bin"), { recursive: true });
  writeFileSync(join(pkgDir, "package.json"), JSON.stringify({ name: PKG_NAME, version: "0.0.0" }));
  const binPath = join(pkgDir, "bin", "opum-context");
  writeFileSync(binPath, binaryScript);
  chmodSync(binPath, 0o755);
}

/**
 * Install a fake platform package whose `package.json` declares an `exports` map that does NOT
 * include `./package.json` — `require.resolve("<pkg>/package.json")` then throws
 * `ERR_PACKAGE_PATH_NOT_EXPORTED`, a real, distinct-from-`MODULE_NOT_FOUND` resolution failure
 * (verified interactively), standing in for "the package is installed but something else is
 * wrong" (a permission error, a corrupted install, …).
 */
function installFakePackageWithRestrictedExports(): void {
  const pkgDir = join(nodePathDir, PKG_NAME);
  mkdirSync(pkgDir, { recursive: true });
  writeFileSync(join(pkgDir, "package.json"), JSON.stringify({ name: PKG_NAME, version: "0.0.0", exports: {} }));
}

/**
 * Run the launcher with `NODE_PATH` pointed at `nodePathDir`, returning its stdout/stderr/exit
 * code. Spawns the literal `"node"` on `PATH` — NOT `process.execPath`, which under `bun test`
 * *is* the Bun executable, not Node (`bun -e 'console.log(process.execPath)'` prints the bun
 * binary). `bin/opum-context.cjs` is "the ONLY file that runs under plain Node rather than Bun"; spawning
 * it via `process.execPath` would silently test it under Bun's own CJS/`NODE_PATH`/`spawnSync`
 * semantics instead, which could diverge from real Node's without this suite ever noticing. CI
 * (`ci.yml`) runs on GitHub-hosted runners, which ship Node preinstalled on `PATH`.
 */
function runLauncher(
  args: readonly string[],
  nodeArgs: readonly string[] = [],
): {
  stdout: string;
  stderr: string;
  code: number;
  signal: string | null;
} {
  // Run a COPY of the launcher from inside the fixture directory, not the repository's own
  // bin/opum-context.cjs (LCLI-369). NODE_PATH is only a FALLBACK: Node first walks up from the script's
  // own location looking for node_modules, and the repository is an ancestor of bin/opum-context.cjs.
  // Since lore lists its platform packages as optionalDependencies at the version under
  // development, publishing 0.3.5 caused `bun install` to place lore's own compiled binary at
  // <repo>/node_modules/@opum-ai/context-darwin-arm64 -- which then wins the ancestor walk and
  // shadows the fixture these tests install. Before the publish that directory did not exist, so
  // NODE_PATH won by default and these tests passed BY ACCIDENT.
  //
  // Copying the launcher into nodePathDir puts the fixture's node_modules on the ancestor path,
  // so resolution finds the stub for the same reason a real install finds the real package.
  const launcher = join(nodePathDir, "lore.cjs");
  copyFileSync(LAUNCHER, launcher);
  const result = Bun.spawnSync(["node", ...nodeArgs, launcher, ...args], {
    env: { ...process.env, NODE_PATH: nodePathDir },
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    stdout: result.stdout.toString("utf8"),
    stderr: result.stderr.toString("utf8"),
    code: result.exitCode,
    signal: result.signalCode ?? null,
  };
}

describe.skipIf(process.platform === "win32")("bin/opum-context.cjs — resolves and execs the platform binary", () => {
  test("forwards argv to the resolved binary", () => {
    installFakePlatformPackage("#!/usr/bin/env node\nconsole.log(JSON.stringify(process.argv.slice(2)));\n");
    const { stdout, code } = runLauncher(["check", "--plain", "--tag", "a b"]);
    expect(JSON.parse(stdout.trim())).toEqual(["check", "--plain", "--tag", "a b"]);
    expect(code).toBe(0);
  });

  test("forwards the binary's exit code verbatim", () => {
    installFakePlatformPackage("#!/usr/bin/env node\nprocess.exit(6);\n");
    expect(runLauncher([]).code).toBe(6);
  });

  test("forwards the binary's stdout/stderr (stdio: inherit)", () => {
    installFakePlatformPackage(
      '#!/usr/bin/env node\nprocess.stdout.write("out-line\\n");\nprocess.stderr.write("err-line\\n");\n',
    );
    const { stdout, stderr } = runLauncher([]);
    expect(stdout).toContain("out-line");
    expect(stderr).toContain("err-line");
  });

  test("a signal-terminated binary makes the wrapper die by that same signal, not exit 128+n or a generic 1", () => {
    // DEC-282 (a2) item 5 (it replaced the earlier 128+signal convention): a caller sees death by
    // SIGTERM, so a shell loop breaks on Ctrl-C and Python reports -15. The binary sends itself
    // SIGTERM and then busy-waits, so it is the signal, not a self-inflicted process.exit, that ends it.
    installFakePlatformPackage(
      "#!/usr/bin/env node\nprocess.kill(process.pid, 'SIGTERM');\nconst start = Date.now();\nwhile (Date.now() - start < 5000) {}\n",
    );
    expect(runLauncher([]).signal).toBe("SIGTERM");
  });
});

describe("bin/opum-context.cjs — missing platform package", () => {
  test("exits 1 with an actionable stderr message naming the expected package", () => {
    const { stdout, stderr, code } = runLauncher(["--version"]);
    expect(code).toBe(1);
    expect(stdout).toBe("");
    expect(stderr).toContain(PKG_NAME);
    expect(stderr).toContain(`${process.platform}-${process.arch}`);
    expect(stderr).toContain("Windows x64/arm64");
  });

  test("names itself by the marker it was started with in its error lines", () => {
    const direct = runLauncher(["--version"]);
    expect(direct.stderr).toMatch(/^opum-context: no compiled binary found/);
    const legacy = runLauncher([LEGACY_ALIAS_MARKER, "--version"]);
    expect(legacy.stderr).toMatch(/^lore: no compiled binary found/);
  });
});

describe('bin/opum-context.cjs — a resolution error that is NOT "package missing"', () => {
  test("surfaces distinctly from the missing-package message, not folded into 'unsupported platform'", () => {
    installFakePackageWithRestrictedExports();
    const { stdout, stderr, code } = runLauncher(["--version"]);
    expect(code).toBe(1);
    expect(stdout).toBe("");
    expect(stderr).toContain("unexpected error");
    expect(stderr).not.toContain("not yet supported");
  });
});

// LCLI-797 (DEC-282 item 7, (a2)): the wrapper must never orphan the native child or what it spawns,
// and a caller must see the child's death by signal as the wrapper's own. POSIX-only: Windows
// delivers process.kill(pid, "SIGTERM") as an unconditional TerminateProcess to the wrapper with no
// handler run, so this proof cannot be made there; the Windows path is a recorded residual on
// LCLI-797, not covered by this test.
describe.skipIf(process.platform === "win32")(
  "bin/opum-context.cjs — never orphans the native child (LCLI-797)",
  () => {
    /** True while `pid` is a live process (signal 0 probes without delivering anything). */
    function alive(pid: number): boolean {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    }

    async function waitFor(predicate: () => boolean, timeoutMs: number): Promise<boolean> {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (predicate()) return true;
        await Bun.sleep(25);
      }
      return predicate();
    }

    /** The process group id of `pid`, read with ps (the group relationship is what is under test). */
    function pgidOf(pid: number): number {
      const out = Bun.spawnSync(["ps", "-o", "pgid=", "-p", String(pid)])
        .stdout.toString()
        .trim();
      return Number(out);
    }

    const spawned: number[] = [];
    /** Stop tracking a pid once it is confirmed dead, so the cleanup can never SIGKILL a reused pid. */
    function forget(pid: number): void {
      const at = spawned.indexOf(pid);
      if (at >= 0) spawned.splice(at, 1);
    }
    afterEach(() => {
      // An unpatched launcher leaves the stub running for its full timer; never leak it from a test.
      for (const pid of spawned.splice(0)) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {}
      }
    });

    /**
     * The stub "binary": records its own pid, then spawns a GRANDCHILD that ignores SIGTERM, SIGINT
     * and SIGHUP (so only a group sweep can end it) and records that pid too, then idles. The stub IS
     * the long-running process (a node script, not a shell wrapping a sleep).
     */
    function stubScript(pidFile: string): string {
      const grandchild =
        'for (const s of ["SIGTERM","SIGINT","SIGHUP"]) process.on(s, () => {}); setInterval(() => {}, 1000);';
      return [
        "#!/usr/bin/env node",
        'const fs = require("node:fs");',
        'const { spawn } = require("node:child_process");',
        `const gc = spawn(process.execPath, ["-e", ${JSON.stringify(grandchild)}], { stdio: "ignore" });`,
        `fs.writeFileSync(${JSON.stringify(pidFile)}, process.pid + "\\n" + gc.pid + "\\n");`,
        "setInterval(() => {}, 1000);",
        "",
      ].join("\n");
    }

    /**
     * Start the launcher over the stub, with stdin NOT a terminal (so the wrapper puts the child in its
     * own group). Returns once both the child and its grandchild are recorded and live.
     */
    async function startLauncher(nodeArgs: readonly string[] = [], expectLive = true) {
      const pidFile = join(nodePathDir, "child.pid");
      installFakePlatformPackage(stubScript(pidFile));
      const launcher = join(nodePathDir, "lore.cjs");
      copyFileSync(LAUNCHER, launcher);
      const wrapper = Bun.spawn(["node", ...nodeArgs, launcher], {
        env: { ...process.env, NODE_PATH: nodePathDir },
        stdin: "ignore",
        stdout: "ignore",
        stderr: "ignore",
      });
      try {
        const ready = () =>
          existsSync(pidFile) && readFileSync(pidFile, "utf8").split("\n").filter(Boolean).length === 2;
        expect(await waitFor(ready, 15000)).toBe(true);
        const [childPid, grandchildPid] = readFileSync(pidFile, "utf8").split("\n").filter(Boolean).map(Number) as [
          number,
          number,
        ];
        spawned.push(childPid, grandchildPid);
        // The exit-path test reaps everything the instant it starts, so it cannot assert liveness here;
        // the pid file proves the stub ran.
        if (expectLive) {
          expect(alive(childPid)).toBe(true);
          expect(alive(grandchildPid)).toBe(true);
        }
        return { wrapper, childPid, grandchildPid };
      } catch (error) {
        wrapper.kill("SIGKILL"); // never leave the wrapper behind when the fixture itself failed
        throw error;
      }
    }

    test("positive control: the liveness detector reports a killed child as dead", async () => {
      const { wrapper, childPid, grandchildPid } = await startLauncher();
      process.kill(childPid, "SIGKILL");
      expect(await waitFor(() => !alive(childPid), 15000)).toBe(true);
      forget(childPid);
      await wrapper.exited;
      // The wrapper's exit sweeps the child's group, which takes the grandchild with it.
      expect(await waitFor(() => !alive(grandchildPid), 15000)).toBe(true);
      forget(grandchildPid);
    }, 60000);

    // Off a terminal the child runs in its own group, so forwarding reaches it AND the sweep after it
    // exits reaps a grandchild that ignores the signal. The wrapper then DIES BY the signal (item 5):
    // a caller sees signalCode, not exit 128+n.
    for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) {
      test(`${signal} to the wrapper reaps the child and its signal-ignoring grandchild, and the wrapper dies by ${signal}`, async () => {
        const { wrapper, childPid, grandchildPid } = await startLauncher();
        process.kill(wrapper.pid, signal); // the WRAPPER's pid, never a group: a group kill would hide the bug
        await wrapper.exited; // judge the others only once the wrapper is gone
        expect(await waitFor(() => !alive(childPid) && !alive(grandchildPid), 15000)).toBe(true);
        forget(childPid);
        forget(grandchildPid);
        expect(wrapper.signalCode).toBe(signal);
      }, 60000);
    }

    // The wrapper's own `exit` handler: the one path no forwarded signal reaches. A preload makes the
    // wrapper die of an uncaught exception once the child is up, with no signal sent at all, so only the
    // exit-time sweep can reap them. A mutant removing just that handler leaves the grandchild alive.
    test("an uncaught exception in the wrapper leaves no surviving child or grandchild (the exit-time sweep)", async () => {
      const preload = join(nodePathDir, "boom.cjs");
      writeFileSync(
        preload,
        `const fs = require("node:fs");\nconst pidFile = ${JSON.stringify(join(nodePathDir, "child.pid"))};\nconst t = setInterval(() => { if (fs.existsSync(pidFile) && fs.readFileSync(pidFile, "utf8").split("\\n").filter(Boolean).length === 2) { clearInterval(t); throw new Error("boom"); } }, 10);\n`,
      );
      const { wrapper, childPid, grandchildPid } = await startLauncher(["--require", preload], false);
      await wrapper.exited;
      expect(wrapper.exitCode).not.toBe(0);
      expect(await waitFor(() => !alive(childPid) && !alive(grandchildPid), 15000)).toBe(true);
      forget(childPid);
      forget(grandchildPid);
    }, 60000);

    // (a3) item 2: the child stays in the caller's group when ANY of fds 0, 1 or 2 is a terminal, not
    // only stdin, so `cat x | lore` on a terminal keeps Ctrl-\\, Ctrl-Z and /dev/tty prompts working.
    // A pty is needed for the terminal fd, so python3's pty module provides one; the property asserted
    // is the group relationship itself. Under CI a missing python3 FAILS the test rather than skipping.
    const hasPython = Bun.spawnSync(["python3", "-c", "import pty"]).exitCode === 0;
    /** Run the wrapper with exactly `ttyFd` (0, 1, 2, or null for none) on a pty and the others piped. */
    async function groupsWith(ttyFd: 0 | 1 | 2 | null) {
      const pidFile = join(nodePathDir, "child.pid");
      installFakePlatformPackage(stubScript(pidFile));
      const launcher = join(nodePathDir, "lore.cjs");
      copyFileSync(LAUNCHER, launcher);
      const helper = [
        "import os, pty, subprocess, sys",
        "master, slave = pty.openpty()",
        "tty = None if sys.argv[2] == 'none' else int(sys.argv[2])",
        "fd = lambda n, quiet: slave if tty == n else (subprocess.PIPE if n == 0 else subprocess.DEVNULL)",
        "p = subprocess.Popen(['node', sys.argv[1]], stdin=fd(0, 0), stdout=fd(1, 1), stderr=fd(2, 1))",
        "print(p.pid, flush=True)",
        "p.wait()",
      ].join("\n");
      const holder = Bun.spawn(["python3", "-c", helper, launcher, ttyFd === null ? "none" : String(ttyFd)], {
        env: { ...process.env, NODE_PATH: nodePathDir },
        stdout: "pipe",
        stderr: "ignore",
      });
      let wrapperPid = 0;
      try {
        const reader = holder.stdout.getReader();
        const first = await reader.read();
        wrapperPid = Number(new TextDecoder().decode(first.value).trim());
        expect(wrapperPid).toBeGreaterThan(0);
        const ready = () =>
          existsSync(pidFile) && readFileSync(pidFile, "utf8").split("\n").filter(Boolean).length === 2;
        expect(await waitFor(ready, 15000)).toBe(true);
        const [childPid, grandchildPid] = readFileSync(pidFile, "utf8").split("\n").filter(Boolean).map(Number) as [
          number,
          number,
        ];
        spawned.push(childPid, grandchildPid);
        const child = pgidOf(childPid);
        const wrapper = pgidOf(wrapperPid);
        expect(child).toBeGreaterThan(0); // a vanished process would read 0 and pass on 0 === 0
        expect(wrapper).toBeGreaterThan(0);
        return { child, wrapper };
      } finally {
        if (wrapperPid > 0) {
          try {
            process.kill(wrapperPid, "SIGKILL");
          } catch {}
        }
        holder.kill("SIGKILL");
      }
    }
    const runPty = test.skipIf(!hasPython && !process.env.CI);
    for (const fd of [0, 1, 2] as const) {
      runPty(
        `with fd ${fd} on a terminal the child stays in the wrapper's own process group`,
        async () => {
          const { child, wrapper } = await groupsWith(fd);
          expect(child).toBe(wrapper);
        },
        60000,
      );
    }
    runPty(
      "with no fd on a terminal the child gets its own process group",
      async () => {
        const { child, wrapper } = await groupsWith(null);
        expect(child).not.toBe(wrapper);
      },
      60000,
    );

    // DEC-282 (a2) round 4. A child that dies of a signal Node leaves at its default (or reserves)
    // must not be re-raised on the wrapper: SIGUSR1 would start Node's inspector (a debugger on
    // 127.0.0.1:9229) and SIGPIPE is ignored by Node. The wrapper exits 128+n instead.
    test("a child dying of SIGUSR1 gives exit 128+SIGUSR1 and never starts the wrapper's inspector", () => {
      installFakePlatformPackage("#!/bin/sh\nkill -USR1 $$\nsleep 5\n");
      const { code, signal, stderr } = runLauncher([]);
      expect(signal).toBeNull();
      expect(code).toBe(128 + osConstants.signals.SIGUSR1);
      expect(stderr).not.toContain("Debugger listening");
    });

    test("a child dying of SIGPIPE gives exit 128+SIGPIPE", () => {
      installFakePlatformPackage("#!/bin/sh\nkill -PIPE $$\nsleep 5\n");
      const { code, signal } = runLauncher([]);
      expect(signal).toBeNull();
      expect(code).toBe(128 + osConstants.signals.SIGPIPE);
    });

    // The group is swept at most once. A second SIGKILL to the same group id, sent after the first
    // swept it empty, can only ever hit a reused id. A preload records every negative-pid kill.
    test("the child's group is swept exactly once on a path that does not kill the wrapper", () => {
      installFakePlatformPackage("#!/bin/sh\nkill -PIPE $$\nsleep 5\n");
      const log = join(nodePathDir, "kills.log");
      const preload = join(nodePathDir, "kills.cjs");
      writeFileSync(
        preload,
        `const fs = require("node:fs");\nconst real = process.kill.bind(process);\nprocess.kill = (pid, sig) => { if (pid < 0) fs.appendFileSync(${JSON.stringify(log)}, pid + " " + sig + "\\n"); return real(pid, sig); };\n`,
      );
      runLauncher([], ["--require", preload]);
      // TERM first, then KILL only if the group outlives the grace. Here `kill -PIPE $$` ends the shell
      // before `sleep` runs, so the group is already empty: the TERM throws ESRCH (it is logged because
      // the preload records before delegating) and the KILL is never sent. At most one of each.
      const lines = readFileSync(log, "utf8").split("\n");
      expect(lines.filter((line) => line.endsWith(" SIGTERM"))).toHaveLength(1);
      expect(lines.filter((line) => line.endsWith(" SIGKILL")).length).toBeLessThanOrEqual(1);
    });

    // DEC-282 (a4) item 3. lore's launcher spawns quest's npm wrapper, which off a terminal puts native
    // quest in its OWN group, so a SIGKILL of lore's group reaches the wrapper but strands native quest.
    // The fake quest wrapper mimics that shape: it is a member of the child's group, it makes a detached
    // native, and it forwards SIGTERM to the native's group then exits, as bin/quest.cjs does. An
    // uncaught exception in the launcher fires only the exit-time sweep, so only a TERM-then-KILL sweep
    // leaves no native behind. Against a SIGKILL-only sweep the wrapper dies unable to forward.
    test("an exit sweep with a quest child in flight leaves no surviving native quest (DEC-282 (a4))", async () => {
      const questPids = join(nodePathDir, "quest.pid");
      const native = "setInterval(() => {}, 1000);";
      const wrapperSrc = [
        'const fs = require("node:fs");',
        'const { spawn } = require("node:child_process");',
        `const nat = spawn(process.execPath, ["-e", ${JSON.stringify(native)}], { stdio: "ignore", detached: true });`,
        'process.on("SIGTERM", () => { try { process.kill(-nat.pid, "SIGTERM"); } catch {} process.exit(143); });',
        `fs.writeFileSync(${JSON.stringify(questPids)}, process.pid + "\\n" + nat.pid + "\\n");`,
        "setInterval(() => {}, 1000);",
      ].join("\n");
      const pidFile = join(nodePathDir, "child.pid");
      installFakePlatformPackage(
        [
          "#!/usr/bin/env node",
          'const fs = require("node:fs");',
          'const { spawn } = require("node:child_process");',
          `const q = spawn(process.execPath, ["-e", ${JSON.stringify(wrapperSrc)}], { stdio: "ignore" });`,
          `fs.writeFileSync(${JSON.stringify(pidFile)}, process.pid + "\\n" + q.pid + "\\n");`,
          "setInterval(() => {}, 1000);",
          "",
        ].join("\n"),
      );
      const launcher = join(nodePathDir, "lore.cjs");
      copyFileSync(LAUNCHER, launcher);
      const preload = join(nodePathDir, "boom.cjs");
      writeFileSync(
        preload,
        `const fs = require("node:fs");\nconst f = ${JSON.stringify(questPids)};\nconst t = setInterval(() => { if (fs.existsSync(f) && fs.readFileSync(f, "utf8").split("\\n").filter(Boolean).length === 2) { clearInterval(t); throw new Error("boom"); } }, 10);\n`,
      );
      const wrapper = Bun.spawn(["node", "--require", preload, launcher], {
        env: { ...process.env, NODE_PATH: nodePathDir },
        stdin: "ignore",
        stdout: "ignore",
        stderr: "ignore",
      });
      try {
        expect(
          await waitFor(
            () => existsSync(questPids) && readFileSync(questPids, "utf8").split("\n").filter(Boolean).length === 2,
            15000,
          ),
        ).toBe(true);
        const [questWrapperPid, nativePid] = readFileSync(questPids, "utf8")
          .split("\n")
          .filter(Boolean)
          .map(Number) as [number, number];
        // The native-lore stub wrote its own pid before it spawned the quest wrapper's node; track it so
        // a red run cannot leak it, and assert the sweep took it too.
        // The stub's pid file lists the native lore pid first (the grandchild's pid, if any, follows).
        const [lorePid] = readFileSync(pidFile, "utf8").split("\n").filter(Boolean).map(Number) as [number];
        expect(lorePid).toBeGreaterThan(0);
        spawned.push(questWrapperPid, nativePid, lorePid);
        await wrapper.exited;
        expect(wrapper.exitCode).not.toBe(0);
        expect(await waitFor(() => !alive(questWrapperPid) && !alive(nativePid) && !alive(lorePid), 15000)).toBe(true);
        forget(questWrapperPid);
        forget(nativePid);
        forget(lorePid);
      } finally {
        wrapper.kill("SIGKILL");
      }
    }, 60000);

    // A synchronous throw from spawn() (E2BIG on a long argv is the realistic one) used to reach the
    // caller as an uncaught stack trace; it now takes the same "failed to run" message and exit 1.
    test("a spawn() that throws synchronously is reported as 'failed to run' with exit 1", () => {
      installFakePlatformPackage("#!/bin/sh\nexit 0\n");
      const preload = join(nodePathDir, "throwing-spawn.cjs");
      writeFileSync(
        preload,
        'const cp = require("node:child_process");\ncp.spawn = () => { throw Object.assign(new Error("spawn E2BIG"), { code: "E2BIG" }); };\n',
      );
      const { code, stderr } = runLauncher([], ["--require", preload]);
      expect(code).toBe(1);
      expect(stderr).toContain("opum-context: failed to run the compiled binary");
      expect(stderr).toContain("E2BIG");
    });

    test("a binary that cannot be executed (mode 0644) is reported as 'failed to run' with exit 1", () => {
      installFakePlatformPackage("#!/bin/sh\nexit 0\n");
      chmodSync(join(nodePathDir, PKG_NAME, "bin", "opum-context"), 0o644);
      const { code, stderr } = runLauncher([]);
      expect(code).toBe(1);
      expect(stderr).toContain("opum-context: failed to run the compiled binary");
    });
  },
);

/**
 * DEC-282 (a2) item 2 and (a4): SIGKILL is the one death no handler runs for, so the lifeline pipe
 * is what takes the tree down. The fixtures below run the real `armLifeline` module in bun stubs,
 * not a copy of its logic: the wrapper spawns a stub "native lore" that arms the lifeline and
 * spawns a stub "quest wrapper" with its own pipe, which spawns a stub "native quest". Both SIGKILL
 * shapes are covered — the wrapper, and native lore itself — each with a lifeline-off control in
 * the same harness, so a passing test cannot be the harness doing the killing.
 *
 * The quest wrapper stub has the shape of the shipped launcher (OCTX-953): node, forwards the signals,
 * and arms no lifeline itself. A wrapper that arms one is a shape nobody ships; it can leave native
 * quest stopped, which is the known gap in test/octx953-lifeline.test.ts. Native quest ignores
 * SIGTERM, the harder case: the TERM that lore's sweep sends, and the wrapper forwards, does not end
 * it, so only its lifeline can.
 */
describe.skipIf(process.platform === "win32")(
  "bin/opum-context.cjs — SIGKILL leaves no native lore and no native quest (DEC-282 (a2) item 2, (a4))",
  () => {
    const LIFELINE_MODULE = join(import.meta.dir, "..", "src", "core", "lifeline.ts");

    function alive(pid: number): boolean {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    }

    async function waitFor(predicate: () => boolean, timeoutMs: number): Promise<boolean> {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (predicate()) return true;
        await Bun.sleep(25);
      }
      return predicate();
    }

    const spawned: number[] = [];
    function forget(pid: number): void {
      const at = spawned.indexOf(pid);
      if (at >= 0) spawned.splice(at, 1);
    }
    afterEach(() => {
      for (const pid of spawned.splice(0)) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {}
      }
    });

    /**
     * Write the three stub scripts. The two natives record `{pid, armed}` so a reader can see whether
     * the lifeline actually armed, rather than inferring it from the outcome under test.
     */
    function writeStubs(): void {
      const loreStub = join(nodePathDir, "stub-lore.ts");
      const questWrapperStub = join(nodePathDir, "stub-quest-wrapper.cjs");
      const nativeQuestStub = join(nodePathDir, "stub-native-quest.ts");
      writeFileSync(
        loreStub,
        [
          `import { armLifeline } from ${JSON.stringify(LIFELINE_MODULE)};`,
          'import { spawn } from "node:child_process";',
          'import { writeFileSync } from "node:fs";',
          `const armed = process.env.LORE_TEST_LIFELINE_OFF === "1" ? false : armLifeline();`,
          `writeFileSync(${JSON.stringify(join(nodePathDir, "lore.pid"))}, JSON.stringify({ pid: process.pid, armed }));`,
          // NOT detached: quest.cjs stays in native lore's group (only its own native detaches),
          // which is what lore's group sweep reaches.
          `spawn("node", [${JSON.stringify(questWrapperStub)}], { stdio: "ignore" });`,
          "setInterval(() => {}, 1000);",
          "",
        ].join("\n"),
      );
      writeFileSync(
        questWrapperStub,
        [
          'const { spawn } = require("node:child_process");',
          "let child;",
          "const signalGroup = (signal) => { try { process.kill(-child.pid, signal); } catch {} };",
          'for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) process.on(signal, () => {',
          "  if (child && child.exitCode === null && child.signalCode === null) signalGroup(signal);",
          "});",
          'process.on("exit", () => signalGroup("SIGKILL"));',
          `child = spawn(${JSON.stringify(process.execPath)}, [${JSON.stringify(nativeQuestStub)}], {`,
          '  stdio: ["inherit", "inherit", "inherit", "pipe"],',
          "  detached: true,",
          "  env: { ...process.env, OPUM_CONTEXT_LIFELINE: `${process.pid}:own` },",
          "});",
          "const lifeline = child.stdio[3];",
          'lifeline.on("error", () => {});',
          'child.on("exit", () => lifeline.destroy());',
          'child.once("close", (status) => process.exit(status ?? 1));',
          `require("node:fs").writeFileSync(${JSON.stringify(join(nodePathDir, "quest-wrapper.pid"))}, JSON.stringify({ pid: process.pid }));`,
          "",
        ].join("\n"),
      );
      writeFileSync(
        nativeQuestStub,
        [
          `import { armLifeline } from ${JSON.stringify(LIFELINE_MODULE)};`,
          'import { writeFileSync } from "node:fs";',
          'process.on("SIGTERM", () => {});',
          `const armed = process.env.LORE_TEST_QUEST_LIFELINE_OFF === "1" ? false : armLifeline();`,
          `writeFileSync(${JSON.stringify(join(nodePathDir, "quest-native.pid"))}, JSON.stringify({ pid: process.pid, armed }));`,
          "setInterval(() => {}, 1000);",
          "",
        ].join("\n"),
      );
      installFakePlatformPackage(`#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(loreStub)}\n`);
    }

    function pids(): { lore: number; questWrapper: number; nativeQuest: number } | undefined {
      const read = (name: string): number | undefined => {
        try {
          return Number(JSON.parse(readFileSync(join(nodePathDir, name), "utf8")).pid);
        } catch {
          return undefined;
        }
      };
      const lore = read("lore.pid");
      const questWrapper = read("quest-wrapper.pid");
      const nativeQuest = read("quest-native.pid");
      if (lore === undefined || questWrapper === undefined || nativeQuest === undefined) return undefined;
      return { lore, questWrapper, nativeQuest };
    }

    /** Start the real wrapper over the stub chain, returning once all three pids are live. */
    async function startChain(env: Record<string, string> = {}) {
      writeStubs();
      const launcher = join(nodePathDir, "lore.cjs");
      copyFileSync(LAUNCHER, launcher);
      const wrapper = Bun.spawn(["node", launcher], {
        env: { ...process.env, NODE_PATH: nodePathDir, ...env },
        stdin: "ignore",
        stdout: "ignore",
        stderr: "ignore",
      });
      try {
        expect(await waitFor(() => pids() !== undefined, 15000)).toBe(true);
        const all = pids()!;
        spawned.push(all.lore, all.questWrapper, all.nativeQuest);
        expect(await waitFor(() => alive(all.lore) && alive(all.questWrapper) && alive(all.nativeQuest), 15000)).toBe(
          true,
        );
        return { wrapper, ...all };
      } catch (error) {
        wrapper.kill("SIGKILL");
        throw error;
      }
    }

    test("SIGKILL of the wrapper leaves no native lore and no native quest", async () => {
      const { wrapper, lore, questWrapper, nativeQuest } = await startChain();
      process.kill(wrapper.pid, "SIGKILL"); // the wrapper only: a group kill would hide the bug
      expect(await waitFor(() => !alive(lore) && !alive(questWrapper) && !alive(nativeQuest), 15000)).toBe(true);
      forget(lore);
      forget(questWrapper);
      forget(nativeQuest);
    }, 60000);

    test("control: with the lifeline off, the same SIGKILL leaves native lore and native quest alive", async () => {
      const { wrapper, lore, nativeQuest } = await startChain({ LORE_TEST_LIFELINE_OFF: "1" });
      process.kill(wrapper.pid, "SIGKILL");
      await Bun.sleep(1500);
      // The harness itself is not the killer: nothing else ends these.
      expect(alive(lore)).toBe(true);
      expect(alive(nativeQuest)).toBe(true);
    }, 60000);

    test("SIGKILL of native lore leaves no native quest", async () => {
      const { lore, questWrapper, nativeQuest } = await startChain();
      process.kill(lore, "SIGKILL");
      expect(await waitFor(() => !alive(questWrapper) && !alive(nativeQuest), 15000)).toBe(true);
      forget(lore);
      forget(questWrapper);
      forget(nativeQuest);
    }, 60000);

    test("control: with the quest lifeline off, native quest outlives a SIGKILLed native lore", async () => {
      const { lore, questWrapper, nativeQuest } = await startChain({ LORE_TEST_QUEST_LIFELINE_OFF: "1" });
      process.kill(lore, "SIGKILL");
      expect(await waitFor(() => !alive(questWrapper), 15000)).toBe(true);
      forget(questWrapper);
      await Bun.sleep(1500);
      expect(alive(nativeQuest)).toBe(true);
    }, 60000);
  },
);
