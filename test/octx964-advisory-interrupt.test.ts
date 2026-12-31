/**
 * OCTX-964: an interrupted `check`/`sync` releases its advisory lock, and a wait longer than 2
 * seconds says once on stderr what it waits for, in JSON mode too.
 *
 * The unit cases drive the mechanism's clock/sleep seams; the real-process cases run the actual
 * CLI (`src/cli.ts`) against a 3,000-page repository, and one case drives the published launcher
 * (`bin/opum-context.cjs`) through a real pty (`Bun.spawn` with `terminal`).
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import {
  ADVISORY_MAX_WAIT_MS,
  ADVISORY_PID_GONE_FLOOR_MS,
  ADVISORY_WAIT_NOTICE_MS,
  type AdvisoryNotice,
  advisoryDir,
  advisoryLockPath,
  advisoryResultPath,
  resolveGitCommonDir,
  withAdvisoryResult,
} from "../src/core/advisory-lock";

const REPO_ROOT = join(import.meta.dir, "..");
const CLI = join(REPO_ROOT, "src", "cli.ts");
const LAUNCHER = join(REPO_ROOT, "bin", "opum-context.cjs");
const MODULE_URL = new URL("../src/core/advisory-lock.ts", import.meta.url).href;
const posix = process.platform !== "win32";
const WAIT_MARKER = "waiting for another run that holds";
const HAS_PTY = posix && Bun.spawnSync(["python3", "-c", "import pty; pty.openpty()"]).exitCode === 0;

function git(cwd: string, ...args: string[]) {
  return Bun.spawnSync(["git", "-c", "user.email=test@example.com", "-c", "user.name=Test", ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
  });
}

/** A repository with `pages` Reference documents; check exits 0 with no findings or warnings. */
function makeRepo(dir: string, pages: number): void {
  mkdirSync(join(dir, "docs"), { recursive: true });
  writeFileSync(join(dir, "README.md"), "hello\n");
  writeFileSync(join(dir, "docs", "index.md"), "# Docs\n\nRoot.\n");
  for (let i = 0; i < pages; i++) {
    const id = String(i).padStart(5, "0");
    writeFileSync(
      join(dir, "docs", `page-${id}.md`),
      `---\ntype: Reference\ntitle: Page ${id}\ndescription: Page ${id} for measurement\nsummary: Page ${id} for measurement\n---\n\nBody ${id}.\n`,
    );
  }
  expect(git(dir, "init", "--initial-branch=main").exitCode).toBe(0);
  expect(git(dir, "config", "core.autocrlf", "false").exitCode).toBe(0);
  expect(git(dir, "add", "-A").exitCode).toBe(0);
  expect(git(dir, "commit", "-m", "init").exitCode).toBe(0);
}

function commonDirOf(root: string): string {
  const dir = resolveGitCommonDir(root);
  if (dir === null) throw new Error(`no git common dir for ${root}`);
  return dir;
}

function lockPathOf(root: string): string {
  return advisoryLockPath(commonDirOf(root), "check-sync");
}

function rmAdvisory(root: string): void {
  rmSync(advisoryDir(commonDirOf(root)), { recursive: true, force: true });
}

async function waitFor(what: string, predicate: () => boolean, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(2);
  }
}

interface Running {
  readonly proc: ReturnType<typeof Bun.spawn>;
  readonly stdout: Promise<string>;
  readonly stderr: Promise<string>;
}

function spawnProcess(argv: readonly string[], cwd: string, env?: Record<string, string | undefined>): Running {
  const proc = Bun.spawn([...argv], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    ...(env === undefined ? {} : { env }),
  });
  const stdout = proc.stdout ? new Response(proc.stdout).text() : Promise.resolve("");
  const stderr = proc.stderr ? new Response(proc.stderr).text() : Promise.resolve("");
  return { proc, stdout, stderr };
}

function spawnCli(root: string, args: readonly string[]): Running {
  return spawnProcess([process.execPath, CLI, ...args], root);
}

function spawnCliWithPath(root: string, args: readonly string[], bin: string): Running {
  return spawnProcess([process.execPath, CLI, ...args], root, {
    ...process.env,
    PATH: `${bin}:${process.env.PATH ?? ""}`,
  });
}

async function waitExit(proc: ReturnType<typeof Bun.spawn>, what: string, timeoutMs = 15_000): Promise<void> {
  const exited = await Promise.race([proc.exited.then(() => true), Bun.sleep(timeoutMs).then(() => false)]);
  if (!exited) {
    try {
      proc.kill("SIGKILL");
    } catch {}
    await proc.exited;
    throw new Error(`timed out waiting for ${what}`);
  }
}

/** Wait until `proc` has created the shared lock; throws naming its output if it exited first. */
async function waitLock(root: string, running: Running, what: string): Promise<void> {
  const lockPath = lockPathOf(root);
  const deadline = Date.now() + 15_000;
  while (!existsSync(lockPath)) {
    if (running.proc.exitCode !== null || running.proc.signalCode !== null) {
      const [out, err] = await Promise.all([running.stdout, running.stderr]);
      throw new Error(
        `${what} exited before taking the lock; stdout: ${JSON.stringify(out)}; stderr: ${JSON.stringify(err)}`,
      );
    }
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what} to take the lock`);
    await Bun.sleep(1);
  }
}

function recordFor(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schema: 1,
    owner: "seeded-owner",
    pid: process.pid,
    hostname: hostname(),
    processStartIdentity: null,
    acquiredAt: 1_000_000,
    updatedAt: 1_000_000,
    ...over,
  };
}

function seedLock(commonDir: string, record: Record<string, unknown>): string {
  mkdirSync(advisoryDir(commonDir), { recursive: true });
  const path = advisoryLockPath(commonDir, "check-sync");
  writeFileSync(path, JSON.stringify(record));
  return path;
}

describe("the waiting line after ADVISORY_WAIT_NOTICE_MS", () => {
  test("a live holder: one line names the path, pid, acquisition time and the hard wait limit", async () => {
    const commonDir = mkdtempSync(join(tmpdir(), "octx964-unit-"));
    try {
      seedLock(commonDir, recordFor({ owner: "live-holder", pid: process.pid, acquiredAt: 1_000_000 }));
      const notices: AdvisoryNotice[] = [];
      let elapsed = 0;
      const lockPath = advisoryLockPath(commonDir, "check-sync");
      const outcome = await withAdvisoryResult({
        commonDir,
        lockName: "check-sync",
        resultName: "check",
        inputHash: null,
        reusable: false,
        now: () => 1_000_000,
        isProcessAlive: () => true,
        elapsed: () => elapsed,
        sleep: async (ms) => {
          elapsed += 1000;
          if (ms > 0 && elapsed >= 3000) rmSync(lockPath, { force: true });
        },
        onNotice: (notice) => notices.push(notice),
        compute: () => "computed",
      });
      expect(outcome.value).toBe("computed");
      const waiting = notices.filter((notice) => notice.kind === "waiting");
      expect(waiting).toHaveLength(1);
      expect(waiting[0]?.message).toContain(WAIT_MARKER);
      expect(waiting[0]?.message).toContain(lockPath);
      expect(waiting[0]?.message).toContain(`pid ${process.pid}`);
      expect(waiting[0]?.message).toContain(`since ${new Date(1_000_000).toISOString()}`);
      expect(waiting[0]?.message).toContain(`waiting at most ${Math.round(ADVISORY_MAX_WAIT_MS / 1000)}s`);
    } finally {
      rmSync(commonDir, { recursive: true, force: true });
    }
  });

  test("a dead same-host owner: the line names the rest of its 30 seconds", async () => {
    const commonDir = mkdtempSync(join(tmpdir(), "octx964-unit-"));
    try {
      const deadPid = 2_147_483_000;
      seedLock(
        commonDir,
        recordFor({
          owner: "dead-holder",
          pid: deadPid,
          acquiredAt: 1_000_000 - 5_000,
          updatedAt: 1_000_000 - 5_000,
        }),
      );
      const notices: AdvisoryNotice[] = [];
      let elapsed = 0;
      const lockPath = advisoryLockPath(commonDir, "check-sync");
      const outcome = await withAdvisoryResult({
        commonDir,
        lockName: "check-sync",
        resultName: "check",
        inputHash: null,
        reusable: false,
        // Wall clock advances with the wait, as it does in reality.
        now: () => 1_000_000 + elapsed,
        isProcessAlive: () => false,
        elapsed: () => elapsed,
        sleep: async () => {
          elapsed += 1000;
          if (elapsed >= 3000) rmSync(lockPath, { force: true });
        },
        onNotice: (notice) => notices.push(notice),
        compute: () => "computed",
      });
      expect(outcome.value).toBe("computed");
      const waiting = notices.filter((notice) => notice.kind === "waiting");
      expect(waiting).toHaveLength(1);
      // Seed is 5s old; notice fires 2s later, so 7s of the 30s dead-pid floor have passed.
      expect(waiting[0]?.message).toContain(
        `waiting at most ${Math.round((ADVISORY_PID_GONE_FLOOR_MS - 7_000) / 1000)}s`,
      );
      expect(waiting[0]?.message).not.toContain(`waiting at most ${Math.round(ADVISORY_MAX_WAIT_MS / 1000)}s`);
    } finally {
      rmSync(commonDir, { recursive: true, force: true });
    }
  });

  test("a wait that ends before the notice prints nothing", async () => {
    const commonDir = mkdtempSync(join(tmpdir(), "octx964-unit-"));
    try {
      const lockPath = seedLock(commonDir, recordFor({ owner: "short-holder", pid: process.pid }));
      const notices: AdvisoryNotice[] = [];
      let elapsed = 0;
      await withAdvisoryResult({
        commonDir,
        lockName: "check-sync",
        resultName: "check",
        inputHash: null,
        reusable: false,
        now: () => 1_000_000,
        isProcessAlive: () => true,
        elapsed: () => elapsed,
        sleep: async () => {
          elapsed += ADVISORY_WAIT_NOTICE_MS - 1000;
          if (elapsed >= ADVISORY_WAIT_NOTICE_MS - 1000) rmSync(lockPath, { force: true });
        },
        onNotice: (notice) => notices.push(notice),
        compute: () => "computed",
      });
      expect(notices).toEqual([]);
    } finally {
      rmSync(commonDir, { recursive: true, force: true });
    }
  });
});

/** The helper child: holds the shared lock, signals a ready file, then sleeps or hangs. */
function writeHolderScript(dir: string, commonDir: string, readyPath: string, hold: number | "forever"): string {
  const script = join(dir, "holder.ts");
  const compute = hold === "forever" ? "await new Promise(() => {});" : `await Bun.sleep(${JSON.stringify(hold)});`;
  writeFileSync(
    script,
    `import { writeFileSync } from "node:fs";
import { withAdvisoryResult } from ${JSON.stringify(MODULE_URL)};
await withAdvisoryResult({
  commonDir: ${JSON.stringify(commonDir)},
  lockName: "check-sync",
  resultName: "check",
  inputHash: null,
  reusable: false,
  compute: async () => {
    writeFileSync(${JSON.stringify(readyPath)}, "ready\\n");
    ${compute}
    return 0;
  },
});
`,
  );
  return script;
}

describe.skipIf(!posix)("real processes", () => {
  let bigRoot: string;

  beforeAll(() => {
    bigRoot = mkdtempSync(join(tmpdir(), "octx964-big-"));
    makeRepo(bigRoot, 3000);
  });

  afterAll(() => {
    if (bigRoot !== undefined) rmSync(bigRoot, { recursive: true, force: true });
  });

  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
    for (const command of ["check", "sync"] as const) {
      test(`${signal} during ${command}: no lock is left, it ends by ${signal}, and the next command starts at once`, async () => {
        rmAdvisory(bigRoot);
        rmSync(join(bigRoot, "docs", "log.md"), { force: true });
        writeFileSync(join(bigRoot, "docs", "index.md"), "# Docs\n\nRoot.\n");
        writeFileSync(join(bigRoot, "README.md"), `hello ${signal} ${command} ${Date.now()}\n`);
        const running = spawnCli(bigRoot, [command, "--plain"]);
        try {
          await waitLock(bigRoot, running, `${command} holder`);
          const lockPath = lockPathOf(bigRoot);
          // Let the holder install its handlers before delivering the signal.
          await Bun.sleep(15);
          expect(running.proc.exitCode === null && running.proc.signalCode === null).toBe(true);
          process.kill(running.proc.pid, signal);
          await waitExit(running.proc, `${command} after ${signal}`);
          expect(running.proc.signalCode).toBe(signal);
          await Promise.all([running.stdout, running.stderr]);
          expect(existsSync(lockPath)).toBe(false);

          const next = spawnCli(bigRoot, ["check", "--plain"]);
          const started = performance.now();
          await waitExit(next.proc, "the command after the signal", 10_000);
          const [out, err] = await Promise.all([next.stdout, next.stderr]);
          expect(next.proc.exitCode).toBe(0);
          expect(out).toContain("0 errors");
          expect(err).not.toContain(WAIT_MARKER);
          expect(performance.now() - started).toBeLessThan(8_000);
        } finally {
          if (running.proc.exitCode === null && running.proc.signalCode === null) {
            try {
              running.proc.kill("SIGKILL");
            } catch {}
            await running.proc.exited;
          }
          rmAdvisory(bigRoot);
          rmSync(join(bigRoot, "docs", "log.md"), { force: true });
          writeFileSync(join(bigRoot, "docs", "index.md"), "# Docs\n\nRoot.\n");
        }
      }, 60_000);
    }
  }

  test("SIGKILL leaves the lock: the next command prints the line once, then gets the normal result", async () => {
    rmAdvisory(bigRoot);
    writeFileSync(join(bigRoot, "README.md"), `hello sigkill ${Date.now()}\n`);
    const holder = spawnCli(bigRoot, ["check", "--plain"]);
    try {
      await waitLock(bigRoot, holder, "check holder");
      const lockPath = lockPathOf(bigRoot);
      const record = JSON.parse(readFileSync(lockPath, "utf8")) as Record<string, unknown>;
      const holderPid = holder.proc.pid;
      holder.proc.kill("SIGKILL");
      await waitExit(holder.proc, "SIGKILLed holder");
      expect(existsSync(lockPath)).toBe(true);
      // Fast-forward the dead-pid floor so the test sees the line at 2s and recovery shortly after.
      writeFileSync(lockPath, JSON.stringify({ ...record, updatedAt: Date.now() - 26_500 }));
      const waiter = spawnCli(bigRoot, ["check", "--plain"]);
      await waitExit(waiter.proc, "the waiter after SIGKILL", 15_000);
      const [out, err] = await Promise.all([waiter.stdout, waiter.stderr]);
      expect(waiter.proc.exitCode).toBe(0);
      expect(out).toContain("0 errors");
      const lines = err.split("\n").filter((line) => line !== "");
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain(WAIT_MARKER);
      expect(lines[0]).toContain(lockPath);
      expect(lines[0]).toContain(`pid ${holderPid}`);
      expect(lines[0]).toContain("since ");
      expect(lines[0]).toMatch(/waiting at most [0-9]+s/);
      expect(existsSync(lockPath)).toBe(false);
    } finally {
      if (holder.proc.exitCode === null && holder.proc.signalCode === null) {
        holder.proc.kill("SIGKILL");
        await holder.proc.exited;
      }
      rmAdvisory(bigRoot);
    }
  }, 60_000);

  test("a frozen owner: the line appears after 2s, once, and the test stops there", async () => {
    rmAdvisory(bigRoot);
    writeFileSync(join(bigRoot, "README.md"), `hello frozen ${Date.now()}\n`);
    const holder = spawnCli(bigRoot, ["check", "--plain"]);
    const dir = mkdtempSync(join(tmpdir(), "octx964-frozen-"));
    let waiter: Running | undefined;
    try {
      await waitLock(bigRoot, holder, "check holder");
      const holderPid = holder.proc.pid;
      process.kill(holderPid, "SIGSTOP");
      const waiterProc = Bun.spawn([process.execPath, CLI, "check", "--plain"], {
        cwd: bigRoot,
        stdout: "pipe",
        stderr: "pipe",
      });
      const stdoutPromise = waiterProc.stdout ? new Response(waiterProc.stdout).text() : Promise.resolve("");
      const reader = waiterProc.stderr?.getReader();
      if (reader === undefined) throw new Error("waiter stderr was not piped");
      waiter = { proc: waiterProc, stdout: stdoutPromise, stderr: Promise.resolve("") };
      const started = performance.now();
      const decoder = new TextDecoder();
      let err = "";
      let lineAt: number | undefined;
      for (;;) {
        const next = await Promise.race([reader.read(), Bun.sleep(6_000).then(() => ({ timeout: true as const }))]);
        if ("timeout" in next) throw new Error(`no waiting line after 6s; stderr so far: ${JSON.stringify(err)}`);
        if (next.done) break;
        err += decoder.decode(next.value, { stream: true });
        if (lineAt === undefined && err.includes(WAIT_MARKER)) lineAt = performance.now();
        if (lineAt !== undefined) break;
      }
      reader.releaseLock();
      expect(lineAt).toBeDefined();
      const elapsedToLine = (lineAt as number) - started;
      expect(elapsedToLine).toBeGreaterThanOrEqual(1_900);
      expect(elapsedToLine).toBeLessThan(5_000);
      const lines = err.split("\n").filter((line) => line !== "");
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain(lockPathOf(bigRoot));
      expect(lines[0]).toContain(`pid ${holderPid}`);
      expect(lines[0]).toMatch(/since \d{4}-\d{2}-\d{2}T/);
      expect(lines[0]).toContain(`waiting at most ${Math.round(ADVISORY_MAX_WAIT_MS / 1000)}s`);
      // Stop the test here: kill the waiter and the frozen holder.
      waiter.proc.kill("SIGKILL");
      await waitExit(waiter.proc, "waiter cleanup");
      process.kill(holderPid, "SIGKILL");
      await waitExit(holder.proc, "frozen holder cleanup");
    } finally {
      if (waiter !== undefined && waiter.proc.exitCode === null && waiter.proc.signalCode === null) {
        waiter.proc.kill("SIGKILL");
        await waiter.proc.exited;
      }
      if (holder.proc.exitCode === null && holder.proc.signalCode === null) {
        try {
          process.kill(holder.proc.pid, "SIGCONT");
        } catch {}
        holder.proc.kill("SIGKILL");
        await holder.proc.exited;
      }
      rmSync(dir, { recursive: true, force: true });
      rmAdvisory(bigRoot);
    }
  }, 30_000);

  test("a waiter that gets the lock within 2 seconds prints nothing", async () => {
    const root = mkdtempSync(join(tmpdir(), "octx964-shortwait-"));
    try {
      makeRepo(root, 5);
      const commonDir = commonDirOf(root);
      const dir = mkdtempSync(join(tmpdir(), "octx964-holder-"));
      const ready = join(dir, "ready");
      const script = writeHolderScript(dir, commonDir, ready, 1_200);
      const holder = spawnProcess([process.execPath, script], dir);
      try {
        await waitFor("holder ready", () => existsSync(ready));
        const waiter = spawnCli(root, ["check", "--plain"]);
        await waitExit(waiter.proc, "waiter");
        const [out, err] = await Promise.all([waiter.stdout, waiter.stderr]);
        expect(waiter.proc.exitCode).toBe(0);
        expect(out).toContain("0 errors");
        expect(err).not.toContain(WAIT_MARKER);
        expect(err).toBe("");
      } finally {
        await waitExit(holder.proc, "short holder");
      }
      rmSync(dir, { recursive: true, force: true });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);

  test("a lock taken over by another process is not removed by our handler", async () => {
    const root = mkdtempSync(join(tmpdir(), "octx964-foreign-"));
    try {
      makeRepo(root, 2);
      const commonDir = commonDirOf(root);
      const dir = mkdtempSync(join(tmpdir(), "octx964-holder-"));
      const ready = join(dir, "ready");
      const script = writeHolderScript(dir, commonDir, ready, "forever");
      const holder = spawnProcess([process.execPath, script], dir);
      try {
        await waitFor("holder ready", () => existsSync(ready));
        const lockPath = advisoryLockPath(commonDir, "check-sync");
        const ours = JSON.parse(readFileSync(lockPath, "utf8")) as Record<string, unknown>;
        const foreign = { ...ours, owner: "foreign-owner", pid: process.pid };
        writeFileSync(lockPath, JSON.stringify(foreign));
        process.kill(holder.proc.pid, "SIGTERM");
        await waitExit(holder.proc, "holder after SIGTERM");
        expect(holder.proc.signalCode).toBe("SIGTERM");
        expect(existsSync(lockPath)).toBe(true);
        expect((JSON.parse(readFileSync(lockPath, "utf8")) as { owner: string }).owner).toBe("foreign-owner");
      } finally {
        if (holder.proc.exitCode === null && holder.proc.signalCode === null) {
          holder.proc.kill("SIGKILL");
          await holder.proc.exited;
        }
        rmSync(dir, { recursive: true, force: true });
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);

  test("--json: the waiting line is on stderr once and stdout is byte-identical", async () => {
    const root = mkdtempSync(join(tmpdir(), "octx964-json-"));
    try {
      makeRepo(root, 5);
      const baseline = spawnCli(root, ["check", "--json"]);
      await waitExit(baseline.proc, "baseline check --json");
      const baselineOut = await baseline.stdout;
      const baselineErr = await baseline.stderr;
      expect(baseline.proc.exitCode).toBe(0);
      expect(baselineErr).toBe("");

      const commonDir = commonDirOf(root);
      rmAdvisory(root);
      const dir = mkdtempSync(join(tmpdir(), "octx964-holder-"));
      const ready = join(dir, "ready");
      const script = writeHolderScript(dir, commonDir, ready, 3_000);
      const holder = spawnProcess([process.execPath, script], dir);
      try {
        await waitFor("holder ready", () => existsSync(ready));
        const waiter = spawnCli(root, ["check", "--json"]);
        await waitExit(waiter.proc, "waiter check --json", 15_000);
        const [out, err] = await Promise.all([waiter.stdout, waiter.stderr]);
        expect(waiter.proc.exitCode).toBe(0);
        expect(out).toBe(baselineOut);
        const lines = err.split("\n").filter((line) => line !== "");
        expect(lines).toHaveLength(1);
        expect(lines[0]).toContain(WAIT_MARKER);
        expect(lines[0]).toContain(advisoryLockPath(commonDir, "check-sync"));
        expect(lines[0]).toContain(`pid ${holder.proc.pid}`);
        expect(lines[0]).toContain("since ");
        expect(lines[0]).toContain(`waiting at most ${Math.round(ADVISORY_MAX_WAIT_MS / 1000)}s`);
      } finally {
        await waitExit(holder.proc, "json holder");
        rmSync(dir, { recursive: true, force: true });
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);

  test.skipIf(!HAS_PTY && !process.env.CI)(
    "through bin/opum-context.cjs in a real terminal, Ctrl-C releases the lock and ends by SIGINT",
    async () => {
      rmAdvisory(bigRoot);
      writeFileSync(join(bigRoot, "README.md"), `hello pty ${Date.now()}\n`);
      const dir = mkdtempSync(join(tmpdir(), "octx964-pty-"));
      try {
        const launcher = join(dir, "opum-context.cjs");
        writeFileSync(launcher, readFileSync(LAUNCHER));
        const pkg = join(dir, "node_modules", "@opum-ai", `context-${process.platform}-${process.arch}`);
        mkdirSync(join(pkg, "bin"), { recursive: true });
        writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "fake", version: "0.0.0" }));
        const native = join(pkg, "bin", "opum-context");
        writeFileSync(native, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(CLI)} "$@"\n`);
        chmodSync(native, 0o755);

        let terminalOutput = "";
        const proc = Bun.spawn(["node", launcher, "check", "--plain"], {
          cwd: bigRoot,
          env: { ...process.env, NODE_PATH: dir },
          terminal: {
            cols: 100,
            rows: 30,
            data: (_term, data) => {
              terminalOutput += new TextDecoder().decode(data);
            },
          },
        });
        try {
          const running: Running = { proc, stdout: Promise.resolve(""), stderr: Promise.resolve("") };
          await waitLock(bigRoot, running, "launcher check");
          await Bun.sleep(20);
          if (proc.terminal === undefined) throw new Error("Bun did not attach a terminal to the launcher");
          proc.terminal.write("\x03");
          const exited = await Promise.race([proc.exited.then(() => true), Bun.sleep(8_000).then(() => false)]);
          if (!exited)
            throw new Error(`launcher did not exit after Ctrl-C; terminal output: ${JSON.stringify(terminalOutput)}`);
          expect(proc.signalCode).toBe("SIGINT");
          expect(existsSync(lockPathOf(bigRoot))).toBe(false);
        } finally {
          if (proc.exitCode === null && proc.signalCode === null) {
            try {
              proc.kill("SIGKILL");
            } catch {}
            await proc.exited;
          }
          try {
            proc.terminal?.close();
          } catch {}
          rmAdvisory(bigRoot);
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
    30_000,
  );
});

const REAL_GIT = Bun.which("git");

/** A `git` executable that kills ITSELF with SIGINT at the named invocation, else execs real git. */
function writeKillingGit(dir: string, kill: "rev-parse HEAD" | "ls-files"): string {
  if (REAL_GIT === null) throw new Error("git is not on PATH");
  const bin = join(dir, "killing-git-bin");
  mkdirSync(bin, { recursive: true });
  const match =
    kill === "rev-parse HEAD"
      ? 'for a in "$@"; do if [ "$a" = "rev-parse" ]; then for b in "$@"; do if [ "$b" = "HEAD" ]; then kill -INT $$; fi; done; fi; done'
      : 'case "$*" in *"--error-unmatch"*) kill -INT $$;; esac';
  const script = join(bin, "git");
  writeFileSync(script, `#!/bin/sh\n${match}\nexec ${JSON.stringify(REAL_GIT)} "$@"\n`);
  chmodSync(script, 0o755);
  return bin;
}

/** A `git` executable that sends SIGINT to its parent CLI when `command` runs, else execs real git. */
function writeSignalingGit(dir: string, command: string): string {
  if (REAL_GIT === null) throw new Error("git is not on PATH");
  const bin = join(dir, "signaling-git-bin");
  mkdirSync(bin, { recursive: true });
  const script = join(bin, "git");
  writeFileSync(
    script,
    `#!/bin/sh\nfor a in "$@"; do if [ "$a" = ${JSON.stringify(command)} ]; then kill -INT $PPID; fi; done\nexec ${JSON.stringify(REAL_GIT)} "$@"\n`,
  );
  chmodSync(script, 0o755);
  return bin;
}

/** A committed OKF 0.2 bundle whose page carries `stale_after`, so `check` resolves HEAD's date. */
function makeDateSensitiveRepo(dir: string): void {
  mkdirSync(join(dir, "docs", "reference"), { recursive: true });
  writeFileSync(join(dir, "README.md"), "hello\n");
  writeFileSync(
    join(dir, "docs", "index.md"),
    '---\ntype: Reference\nokf_version: "0.2"\nsummary: The docs index.\n---\n\n# Docs\n\nRoot.\n',
  );
  writeFileSync(
    join(dir, "docs", "reference", "lifecycle.md"),
    "---\ntype: Reference\nstatus: stable\nsummary: A lifecycle reference.\nstale_after: 2099-01-01\n---\n\n# Lifecycle\n",
  );
  expect(git(dir, "init", "--initial-branch=main").exitCode).toBe(0);
  expect(git(dir, "config", "core.autocrlf", "false").exitCode).toBe(0);
  expect(git(dir, "add", "-A").exitCode).toBe(0);
  expect(git(dir, "commit", "-m", "init").exitCode).toBe(0);
}

const CONSTANTS_DOC = `---
type: Constants
title: Project constants
summary: Named concrete values for the project.
version: 2.1.0
last_reviewed: "2026-09-01"
owner: platform team
---

# Project constants

## Service

### service.http-port

- value: \`8080\`
- meaning: The port the HTTP server listens on.
- source_of_truth: config/app.json#server.port
- status: active
`;

/** A committed bundle with a Constants page whose source_of_truth is a tracked file. */
function makeConstantsRepo(dir: string): void {
  mkdirSync(join(dir, "docs", "constants"), { recursive: true });
  mkdirSync(join(dir, "config"), { recursive: true });
  writeFileSync(join(dir, "README.md"), "hello\n");
  writeFileSync(join(dir, "docs", "index.md"), "# Docs\n\nRoot.\n");
  writeFileSync(join(dir, "docs", "constants", "project.md"), CONSTANTS_DOC);
  writeFileSync(join(dir, "config", "app.json"), '{ "server": { "port": 8080 } }\n');
  expect(git(dir, "init", "--initial-branch=main").exitCode).toBe(0);
  expect(git(dir, "config", "core.autocrlf", "false").exitCode).toBe(0);
  expect(git(dir, "add", "-A").exitCode).toBe(0);
  expect(git(dir, "commit", "-m", "init").exitCode).toBe(0);
}

describe.skipIf(!posix)("a killed git is never an answer; a late signal publishes nothing (OCTX-964)", () => {
  test("sync: a git killed at rev-parse HEAD says so, exits with an error, log.md is unchanged, and no result is published; a waiter then runs its own", async () => {
    const root = mkdtempSync(join(tmpdir(), "octx964-killed-sync-"));
    const tools = mkdtempSync(join(tmpdir(), "octx964-tools-"));
    try {
      makeRepo(root, 5);
      const baseline = spawnCli(root, ["sync", "--plain"]);
      await waitExit(baseline.proc, "baseline sync");
      expect(baseline.proc.exitCode).toBe(0);
      const logPath = join(root, "docs", "log.md");
      expect(existsSync(logPath)).toBe(true);
      const baselineLog = readFileSync(logPath, "utf8");
      const pagePath = join(root, "docs", "page-00000.md");
      writeFileSync(pagePath, readFileSync(pagePath, "utf8").replace("Body 00000.", "Body 00000 changed."));
      expect(git(root, "add", "-A").exitCode).toBe(0);
      expect(git(root, "commit", "-m", "later change").exitCode).toBe(0);
      rmAdvisory(root);

      const bin = writeKillingGit(tools, "rev-parse HEAD");
      const killed = spawnCliWithPath(root, ["sync", "--plain"], bin);
      await waitExit(killed.proc, "sync with killed git");
      const [out, err] = await Promise.all([killed.stdout, killed.stderr]);
      expect(killed.proc.exitCode).not.toBe(0);
      expect(out).not.toContain("docs/log.md");
      expect(err).toContain("terminated by SIGINT");
      expect(err).toContain("git rev-parse HEAD");
      expect(readFileSync(logPath, "utf8")).toBe(baselineLog);
      expect(existsSync(advisoryResultPath(commonDirOf(root), "sync"))).toBe(false);
      expect(existsSync(lockPathOf(root))).toBe(false);

      const waiter = spawnCli(root, ["sync", "--plain"]);
      await waitExit(waiter.proc, "waiter sync");
      const [waiterOut, waiterErr] = await Promise.all([waiter.stdout, waiter.stderr]);
      expect(waiter.proc.exitCode).toBe(0);
      expect(waiterErr).toBe("");
      expect(waiterOut).toContain("docs/log.md");
      const repaired = readFileSync(logPath, "utf8");
      expect(repaired).toContain("later change");
      expect(repaired).not.toBe(baselineLog);
      expect(existsSync(advisoryResultPath(commonDirOf(root), "sync"))).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(tools, { recursive: true, force: true });
    }
  }, 60_000);

  test("check: a git killed at rev-parse HEAD says so, exits with an error, and publishes no result; a waiter then runs its own", async () => {
    const root = mkdtempSync(join(tmpdir(), "octx964-killed-check-head-"));
    const tools = mkdtempSync(join(tmpdir(), "octx964-tools-"));
    try {
      makeDateSensitiveRepo(root);
      const bin = writeKillingGit(tools, "rev-parse HEAD");
      const killed = spawnCliWithPath(root, ["check", "--plain"], bin);
      await waitExit(killed.proc, "check with killed HEAD git");
      const [out, err] = await Promise.all([killed.stdout, killed.stderr]);
      expect(killed.proc.exitCode).not.toBe(0);
      expect(out).not.toContain("0 errors");
      expect(err).toContain("terminated by SIGINT");
      expect(err).toContain("git rev-parse HEAD");
      expect(existsSync(advisoryResultPath(commonDirOf(root), "check"))).toBe(false);
      expect(existsSync(lockPathOf(root))).toBe(false);

      const waiter = spawnCli(root, ["check", "--plain"]);
      await waitExit(waiter.proc, "waiter check");
      const [waiterOut, waiterErr] = await Promise.all([waiter.stdout, waiter.stderr]);
      expect(waiter.proc.exitCode).toBe(0);
      expect(waiterErr).toBe("");
      expect(waiterOut).toContain("0 errors");
      expect(existsSync(advisoryResultPath(commonDirOf(root), "check"))).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(tools, { recursive: true, force: true });
    }
  }, 60_000);

  test("check: a git killed at ls-files is never 'untracked'; it says so, publishes no result, and a waiter reads the tracked source", async () => {
    const root = mkdtempSync(join(tmpdir(), "octx964-killed-check-ls-"));
    const tools = mkdtempSync(join(tmpdir(), "octx964-tools-"));
    try {
      makeConstantsRepo(root);
      const bin = writeKillingGit(tools, "ls-files");
      const killed = spawnCliWithPath(root, ["check", "--plain"], bin);
      await waitExit(killed.proc, "check with killed ls-files git");
      const [out, err] = await Promise.all([killed.stdout, killed.stderr]);
      expect(killed.proc.exitCode).not.toBe(0);
      expect(out).not.toContain("0 errors");
      expect(out).not.toContain("not tracked by git");
      expect(
        err,
        JSON.stringify({ exitCode: killed.proc.exitCode, signalCode: killed.proc.signalCode, out, err }),
      ).toContain("terminated by SIGINT");
      expect(err).toContain("git ls-files --error-unmatch");
      expect(existsSync(advisoryResultPath(commonDirOf(root), "check"))).toBe(false);
      expect(existsSync(lockPathOf(root))).toBe(false);

      const waiter = spawnCli(root, ["check", "--plain"]);
      await waitExit(waiter.proc, "waiter check");
      const [waiterOut, waiterErr] = await Promise.all([waiter.stdout, waiter.stderr]);
      expect(waiter.proc.exitCode).toBe(0);
      expect(waiterErr).toBe("");
      expect(waiterOut).toContain("0 errors");
      expect(waiterOut).not.toContain("not tracked by git");
      expect(existsSync(advisoryResultPath(commonDirOf(root), "check"))).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(tools, { recursive: true, force: true });
    }
  }, 60_000);

  test("a signal sent during the last step before publication publishes nothing", async () => {
    const commonDir = mkdtempSync(join(tmpdir(), "octx964-late-common-"));
    const dir = mkdtempSync(join(tmpdir(), "octx964-late-"));
    try {
      const script = join(dir, "late.ts");
      writeFileSync(
        script,
        `import { writeFileSync } from "node:fs";
import { withAdvisoryResult } from ${JSON.stringify(MODULE_URL)};
const outcome = await withAdvisoryResult({
  commonDir: ${JSON.stringify(commonDir)},
  lockName: "check-sync",
  resultName: "check",
  inputHash: "late-signal-hash",
  reusable: true,
  compute: async () => {
    process.kill(process.pid, "SIGINT");
    return 0;
  },
});
writeFileSync(${JSON.stringify(join(dir, "survived.txt"))}, JSON.stringify(outcome));
`,
      );
      const child = spawnProcess([process.execPath, script], dir);
      await waitExit(child.proc, "late-signal child");
      await Promise.all([child.stdout, child.stderr]);
      expect(child.proc.signalCode).toBe("SIGINT");
      expect(existsSync(join(dir, "survived.txt"))).toBe(false);
      expect(existsSync(advisoryResultPath(commonDir, "check"))).toBe(false);
      expect(existsSync(advisoryLockPath(commonDir, "check-sync"))).toBe(false);
    } finally {
      rmSync(commonDir, { recursive: true, force: true });
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  test("sync: a signal already delivered before its first write ends it with log.md unchanged and no result published", async () => {
    const root = mkdtempSync(join(tmpdir(), "octx964-late-sync-"));
    const tools = mkdtempSync(join(tmpdir(), "octx964-tools-"));
    try {
      makeRepo(root, 5);
      const baseline = spawnCli(root, ["sync", "--plain"]);
      await waitExit(baseline.proc, "baseline sync");
      expect(baseline.proc.exitCode).toBe(0);
      const logPath = join(root, "docs", "log.md");
      const baselineLog = readFileSync(logPath, "utf8");
      const pagePath = join(root, "docs", "page-00000.md");
      writeFileSync(pagePath, readFileSync(pagePath, "utf8").replace("Body 00000.", "Body 00000 later."));
      expect(git(root, "add", "-A").exitCode).toBe(0);
      expect(git(root, "commit", "-m", "late signal change").exitCode).toBe(0);
      rmAdvisory(root);

      const bin = writeSignalingGit(tools, "rev-list");
      const proc = spawnCliWithPath(root, ["sync", "--plain"], bin);
      await waitExit(proc.proc, "signaled sync");
      await Promise.all([proc.stdout, proc.stderr]);
      expect(proc.proc.signalCode).toBe("SIGINT");
      expect(readFileSync(logPath, "utf8")).toBe(baselineLog);
      expect(existsSync(advisoryResultPath(commonDirOf(root), "sync"))).toBe(false);
      expect(existsSync(lockPathOf(root))).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(tools, { recursive: true, force: true });
    }
  }, 60_000);

  test("without git on PATH, a plain-bundle check answers as before", async () => {
    const root = mkdtempSync(join(tmpdir(), "octx964-nogit-"));
    const emptyBin = mkdtempSync(join(tmpdir(), "octx964-emptybin-"));
    try {
      mkdirSync(join(root, "docs"), { recursive: true });
      writeFileSync(join(root, "docs", "index.md"), "# Docs\n\nRoot.\n");
      writeFileSync(
        join(root, "docs", "page.md"),
        "---\ntype: Reference\ntitle: Page\ndescription: Page for the test\nsummary: Page for the test\n---\n\nBody.\n",
      );
      const proc = spawnProcess([process.execPath, CLI, "check", "--plain"], root, {
        ...process.env,
        PATH: emptyBin,
      });
      await waitExit(proc.proc, "check without git");
      const [out, err] = await Promise.all([proc.stdout, proc.stderr]);
      expect(proc.proc.exitCode).toBe(0);
      expect(out).toContain("0 errors");
      expect(err).toBe("");
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(emptyBin, { recursive: true, force: true });
    }
  }, 30_000);

  test("in a repository with no commits, check and sync answer as before", async () => {
    const root = mkdtempSync(join(tmpdir(), "octx964-unborn-"));
    try {
      mkdirSync(join(root, "docs"), { recursive: true });
      writeFileSync(join(root, "README.md"), "hello\n");
      writeFileSync(join(root, "docs", "index.md"), "# Docs\n\nRoot.\n");
      writeFileSync(
        join(root, "docs", "page.md"),
        "---\ntype: Reference\ntitle: Page\ndescription: Page for the test\nsummary: Page for the test\n---\n\nBody.\n",
      );
      expect(git(root, "init", "--initial-branch=main").exitCode).toBe(0);
      const check = spawnCli(root, ["check", "--plain"]);
      await waitExit(check.proc, "unborn check");
      const [checkOut, checkErr] = await Promise.all([check.stdout, check.stderr]);
      expect(check.proc.exitCode).toBe(0);
      expect(checkOut).toContain("0 errors");
      expect(checkErr).toBe("");
      const sync = spawnCli(root, ["sync", "--plain"]);
      await waitExit(sync.proc, "unborn sync");
      await Promise.all([sync.stdout, sync.stderr]);
      expect(sync.proc.exitCode).toBe(0);
      expect(existsSync(join(root, "docs", "log.md"))).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);
});
