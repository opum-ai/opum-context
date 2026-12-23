/**
 * OCTX-953: why `reap` in src/core/lifeline.ts freezes before it kills, the gap that leaves, and a
 * watcher that does not start.
 *
 * Each fixture runs a COPY of the real module with exact, once-only text changes; the order of the
 * signals is the module's own. The process table is replaced by a file in which every fixture process
 * enters itself, with the time a real `ps` takes: that makes the moments below certain instead of
 * likely. The real table is covered by test/octx799-lifeline.test.ts.
 *
 * The fixtures arm in shared mode, where the group kill does not cover up a process the walk missed.
 */
import { expect, test } from "bun:test";
import { type ChildProcess, spawn } from "node:child_process";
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
import { tmpdir } from "node:os";
import { join } from "node:path";

const LIFELINE = join(import.meta.dir, "..", "src", "core", "lifeline.ts");
const posix = process.platform !== "win32";
const WALK_MS = 20;

type Change = readonly [from: string, to: string];

function lifelineCopy(dir: string, changes: readonly Change[]): string {
  let text = readFileSync(LIFELINE, "utf8");
  for (const [from, to] of changes) {
    if (text.split(from).length !== 2) throw new Error(`not found exactly once in lifeline.ts: ${from}`);
    text = text.replace(from, () => to);
  }
  const path = join(dir, "lifeline.ts");
  writeFileSync(path, text);
  return path;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function until(what: string, predicate: () => boolean, ms = 10_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(10);
  }
}

/** The complete lines of a file, each split into numbers. */
function rows(path: string): number[][] {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .split("\n")
    .slice(0, -1)
    .map((line) => line.split(" ").map(Number));
}

/** Reads the table, then runs `afterRead`: what happens there is what the walk has not seen. */
function tableFromFile(table: string, afterRead = ""): Change {
  return [
    "function descendants(root) {\n  const { rows, self } = processTable();",
    `const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
let walks = 0;
function descendants(root) {
  walks++;
  const self = 0;
  const entries = readFileSync(${JSON.stringify(table)}, "utf8").split("\\n").slice(0, -1).map((line) => line.split(" ").map(Number));
  sleep(${WALK_MS});
  // As the kernel has it: a dead process has no row, and the child of a dead one names pid 1.
  const lives = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  const rows = entries.filter(([pid]) => lives(pid)).map(([pid, parent]) => [pid, lives(parent) ? parent : 1]);
  ${afterRead}`,
  ];
}

/** A shell process that enters itself in the table and then does `rest`. */
const entered = (table: string, rest: string) => `echo $$ $PPID >> '${table}'; ${rest}`;

interface Rig {
  dir: string;
  table: string;
  native: ChildProcess;
  gone: () => boolean;
}

/** Start a native that arms the changed module and then runs `body`. This test process is its launcher. */
function startNative(dir: string, table: string, changes: readonly Change[], body: string): Rig {
  const module = lifelineCopy(dir, changes);
  const script = join(dir, "native.ts");
  writeFileSync(
    script,
    `import { armLifeline } from ${JSON.stringify(module)};
import { spawnSync } from "node:child_process";
if (!armLifeline()) throw new Error("not armed");
${body}`,
  );
  const native = spawn(process.execPath, [script], {
    stdio: ["ignore", "ignore", "ignore", "pipe"],
    env: { ...process.env, OPUM_CONTEXT_LIFELINE: `${process.pid}:shared` },
  });
  native.stdio[3]?.on("error", () => {});
  return { dir, table, native, gone: () => native.exitCode !== null || native.signalCode !== null };
}

/** What the death of the launcher does to the native: its fd 3 reads EOF. */
const launcherDies = (rig: Rig) => (rig.native.stdio[3] as { destroy(): void }).destroy();

async function withDir(run: (dir: string, table: string) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "octx953-"));
  const table = join(dir, "table");
  writeFileSync(table, "");
  try {
    await run(dir, table);
  } finally {
    for (const [pid] of rows(table)) {
      if (pid === undefined || !alive(pid)) continue;
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // Gone meanwhile.
      }
    }
    rmSync(dir, { recursive: true, force: true });
  }
}

test.skipIf(!posix)(
  "(a) the main thread, blocked in a synchronous call, starts no next child that outlives the reap",
  () =>
    withDir(async (dir, table) => {
      const child = entered(table, "exec sleep 60");
      const rig = startNative(
        dir,
        table,
        [tableFromFile(table)],
        `for (;;) spawnSync("sh", ["-c", ${JSON.stringify(child)}]);`,
      );
      try {
        await until("the first child", () => rows(table).length === 1);
        launcherDies(rig);
        await until("the end of the native", rig.gone);
        await Bun.sleep(300); // a child started last has entered itself by now
        expect(rows(table).filter(([pid]) => alive(pid as number))).toEqual([]);
      } finally {
        rig.native.kill("SIGKILL");
      }
    }),
  30_000,
);

test.skipIf(!posix)(
  "(b) no child that a descendant starts while a walk is under way outlives the reap",
  () =>
    withDir(async (dir, table) => {
      const go = join(dir, "go");
      writeFileSync(join(dir, "newborn.sh"), entered(table, "exec sleep 60"));
      const parent = entered(
        table,
        `i=1; while :; do if [ -e '${go}'$i ]; then sh '${join(dir, "newborn.sh")}' & i=$((i+1)); fi; sleep 0.01; done`,
      );
      // Every walk: once it has read the table, the descendant is asked for a child, and gets 300 ms for it.
      const during = `const lines = () => readFileSync(${JSON.stringify(table)}, "utf8").split("\\n").length;
  const before = lines();
  writeFileSync(${JSON.stringify(go)} + walks, "");
  for (let i = 0; i < 60 && lines() === before; i++) sleep(5);`;
      const rig = startNative(
        dir,
        table,
        [
          tableFromFile(table, during),
          [
            'import { createReadStream, readdirSync, readFileSync } from "node:fs";',
            'import { createReadStream, readdirSync, readFileSync, writeFileSync } from "node:fs";',
          ],
        ],
        `spawnSync("sh", ["-c", ${JSON.stringify(parent)}]);`,
      );
      try {
        await until("the descendant", () => rows(table).length === 1);
        launcherDies(rig);
        await until("the end of the native", rig.gone);
        await Bun.sleep(300); // a child started last has entered itself by now
        expect(rows(table).length).toBeGreaterThan(1); // the first walk did meet a newborn
        expect(rows(table).filter(([pid]) => alive(pid as number))).toEqual([]);
      } finally {
        rig.native.kill("SIGKILL");
      }
    }),
  30_000,
);

/**
 * THE KNOWN GAP, held open: the native is killed between its first SIGSTOP and its first SIGKILL. This
 * states what happens today, so that a repair turns it red and has to say so here.
 */
test.skipIf(!posix)(
  "KNOWN GAP: a SIGKILL of the native between the freeze and the kill leaves its descendant stopped",
  () =>
    withDir(async (dir, table) => {
      const ticks = join(dir, "ticks");
      const frozen = join(dir, "frozen");
      const child = entered(table, `while :; do echo 1 >> '${ticks}'; sleep 0.02; done`);
      const rig = startNative(
        dir,
        table,
        [
          tableFromFile(table, `if (walks === 2) { writeFileSync(${JSON.stringify(frozen)}, ""); sleep(20000); }`),
          [
            'import { createReadStream, readdirSync, readFileSync } from "node:fs";',
            'import { createReadStream, readdirSync, readFileSync, writeFileSync } from "node:fs";',
          ],
        ],
        `spawnSync("sh", ["-c", ${JSON.stringify(child)}]);`,
      );
      try {
        await until("the ticking descendant", () => rows(ticks).length > 2);
        const pid = rows(table)[0]?.[0] as number;
        launcherDies(rig);
        await until("the freeze", () => existsSync(frozen));
        rig.native.kill("SIGKILL");
        await until("the end of the native", rig.gone);
        const before = rows(ticks).length;
        await Bun.sleep(500);
        expect(alive(pid)).toBe(true);
        expect(rows(ticks).length).toBe(before);
        // Stopped and not dead: it goes on when somebody continues it.
        process.kill(pid, "SIGCONT");
        await until("the next tick", () => rows(ticks).length > before);
      } finally {
        rig.native.kill("SIGKILL");
      }
    }),
  30_000,
);

const WARNING = "warning: the protection against left-over processes did not start: ";

for (const [name, changes, prelude, reason] of [
  [
    "a watcher that throws",
    [["const own = __OWN__;", 'const own = __OWN__;\nthrow new Error("no watcher\\ntoday");']],
    "",
    "no watcher today",
  ],
  [
    "a Worker that cannot be made",
    [],
    'globalThis.Worker = class { constructor() { throw new Error("no worker\\ntoday"); } };',
    "no worker today",
  ],
] as const satisfies readonly (readonly [string, readonly Change[], string, string])[]) {
  test.skipIf(!posix)(`${name} is one line on stderr, nothing on stdout, and the command goes on`, () =>
    withDir(async (dir) => {
      const module = lifelineCopy(dir, changes);
      const script = join(dir, "native.ts");
      writeFileSync(
        script,
        `import { armLifeline } from ${JSON.stringify(module)};
${prelude}
armLifeline();
await Bun.sleep(1000);
console.log("the command's own output");
process.exitCode = 3;`,
      );
      const native = Bun.spawn([process.execPath, script], {
        env: { ...process.env, OPUM_CONTEXT_LIFELINE: `${process.pid}:shared` },
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      });
      const [stdout, stderr, code] = await Promise.all([
        new Response(native.stdout).text(),
        new Response(native.stderr).text(),
        native.exited,
      ]);
      expect(stdout).toBe("the command's own output\n");
      expect(stderr.startsWith(WARNING)).toBe(true);
      expect(stderr).toContain(reason);
      expect(stderr.trimEnd().split("\n")).toHaveLength(1);
      expect(code).toBe(3);
    }),
  );
}

// Point 4: the warning is stderr-only; a command's `--json` document on stdout stays valid JSON.
test.skipIf(!posix)("the not-started warning leaves stdout a valid --json document", () =>
  withDir(async (dir) => {
    const workspace = join(dir, "ws");
    mkdirSync(join(workspace, "docs", "reference"), { recursive: true });
    writeFileSync(join(workspace, "docs", "index.md"), "# Docs\n\nRoot.\n");
    writeFileSync(
      join(workspace, "docs", "reference", "orders.md"),
      "---\ntype: Reference\ntitle: Orders\nsummary: Orders reference.\n---\n# Orders\n\nBody.\n",
    );
    const preload = join(dir, "no-worker.cjs");
    writeFileSync(preload, 'globalThis.Worker = class { constructor() { throw new Error("no worker\\ntoday"); } };\n');
    const compiled = join(import.meta.dir, "..", "src", "compiled.ts");
    const native = Bun.spawn([process.execPath, "--preload", preload, compiled, "check", "--json"], {
      cwd: workspace,
      env: {
        ...process.env,
        NO_COLOR: "1",
        OPUM_CONTEXT_AGENT_PLUGINS: "off",
        OPUM_CONTEXT_LIFELINE: `${process.pid}:shared`,
      },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, code] = await Promise.all([
      new Response(native.stdout).text(),
      new Response(native.stderr).text(),
      native.exited,
    ]);
    expect(JSON.parse(stdout)).toMatchObject({ kind: "check.report" });
    expect(stderr.startsWith(WARNING)).toBe(true);
    expect(stderr).toContain("no worker today");
    expect(stderr.trimEnd().split("\n")).toHaveLength(1);
    expect(code).toBe(0);
  }),
);

// OCTX-953: the launcher holds the lifeline pipe on fd 3; when a terminal closes under a running
// `check`, the native dies and the pipe closes, and Node's Socket._destroy reads process.stderr.
// On macOS that lazy tty open blocks for ever once the terminal's other end is gone, so without the
// launcher's early `void process.stderr` the launcher never ends. The terminal is closed at six
// moments during a 400-page `check`; both the launcher and the native must end within 5 seconds.
const LAUNCHER = join(import.meta.dir, "..", "bin", "opum-context.cjs");
const CLI_ENTRY = join(import.meta.dir, "..", "src", "cli.ts");
const PKG_NAME = `@opum-ai/context-${process.platform}-${process.arch}`;

function canOpenTerminal(): boolean {
  try {
    const terminal = new Bun.Terminal({ cols: 80, rows: 24, data() {} });
    terminal.close();
    return true;
  } catch {
    return false;
  }
}
const CAN_OPEN_TERMINAL = posix && canOpenTerminal();

test.skipIf(!posix || (!CAN_OPEN_TERMINAL && !process.env.CI))(
  "closing the terminal ends the launcher and the native program at six moments during check",
  () =>
    withDir(async (dir) => {
      const workspace = join(dir, "ws");
      mkdirSync(join(workspace, "docs", "reference"), { recursive: true });
      writeFileSync(join(workspace, "docs", "index.md"), "# Docs\n\nRoot.\n");
      const PAGES = 400;
      for (let i = 0; i < PAGES; i++) {
        const name = `page-${String(i).padStart(3, "0")}.md`;
        const previous = i === 0 ? "../index.md" : `../reference/page-${String(i - 1).padStart(3, "0")}.md`;
        writeFileSync(
          join(workspace, "docs", "reference", name),
          [
            "---",
            "type: Reference",
            `title: Page ${i}`,
            `summary: Reference page ${i}.`,
            "---",
            `# Page ${i}`,
            "",
            `Body text for page ${i}. `.repeat(400),
            `See [previous](${previous}).`,
            "",
          ].join("\n"),
        );
      }

      // The launcher gets its native program from a fake platform package under NODE_PATH, as in
      // test/bin-lore.test.ts. The native is the real CLI entry with the real lifeline; it writes
      // its pid immediately before `main()`, so the moments below are measured from check's start.
      const fixtureDir = join(dir, "fixture");
      mkdirSync(fixtureDir, { recursive: true });
      const launcher = join(fixtureDir, "opum-context.cjs");
      copyFileSync(LAUNCHER, launcher);
      const pkgDir = join(fixtureDir, PKG_NAME);
      mkdirSync(join(pkgDir, "bin"), { recursive: true });
      writeFileSync(join(pkgDir, "package.json"), JSON.stringify({ name: PKG_NAME, version: "0.0.0" }));
      const pidFile = join(fixtureDir, "native.pid");
      const nativeScript = join(fixtureDir, "native.ts");
      writeFileSync(
        nativeScript,
        [
          `import { armLifeline } from ${JSON.stringify(LIFELINE)};`,
          `import { main } from ${JSON.stringify(CLI_ENTRY)};`,
          'import { writeFileSync } from "node:fs";',
          "armLifeline();",
          `writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));`,
          "await main();",
          "",
        ].join("\n"),
      );
      const nativeBin = join(pkgDir, "bin", "opum-context");
      writeFileSync(
        nativeBin,
        `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(nativeScript)} "$@"\n`,
      );
      chmodSync(nativeBin, 0o755);

      const stateOf = (pid: number): string =>
        Bun.spawnSync(["ps", "-o", "stat=", "-p", String(pid)], { stdout: "pipe", stderr: "ignore" })
          .stdout.toString()
          .trim();
      const ended = (pid: number): boolean => {
        const state = stateOf(pid);
        return state === "" || state.startsWith("Z");
      };

      for (const delay of [20, 40, 60, 80, 100, 120]) {
        rmSync(pidFile, { force: true });
        const proc = Bun.spawn(["node", launcher, "check", "--json"], {
          cwd: workspace,
          env: {
            ...process.env,
            NODE_PATH: fixtureDir,
            NO_COLOR: "1",
            OPUM_CONTEXT_AGENT_PLUGINS: "off",
          },
          terminal: { cols: 80, rows: 24, data() {} },
        });
        const terminal = proc.terminal;
        if (terminal === undefined) throw new Error("Bun.spawn did not attach a terminal");
        let nativePid = 0;
        let launcherEnded = false;
        void proc.exited.then(
          () => {
            launcherEnded = true;
          },
          () => {
            launcherEnded = true;
          },
        );
        try {
          const startDeadline = Date.now() + 15_000;
          while (Date.now() < startDeadline && nativePid <= 0) {
            if (existsSync(pidFile)) {
              const parsed = Number(readFileSync(pidFile, "utf8"));
              if (Number.isInteger(parsed) && parsed > 0) nativePid = parsed;
            }
            if (nativePid <= 0) await Bun.sleep(5);
          }
          expect(nativePid).toBeGreaterThan(0);
          await Bun.sleep(delay);
          expect(ended(nativePid), `check ended before the terminal was closed at ${delay} ms`).toBe(false);
          terminal.close();
          const endDeadline = Date.now() + 5000;
          while (Date.now() < endDeadline && !(launcherEnded && ended(nativePid))) await Bun.sleep(10);
          expect(launcherEnded, `launcher still alive 5 s after the terminal closed at ${delay} ms`).toBe(true);
          expect(ended(nativePid), `native program still alive 5 s after the terminal closed at ${delay} ms`).toBe(
            true,
          );
        } finally {
          try {
            if (!terminal.closed) terminal.close();
          } catch {}
          if (nativePid > 0 && !ended(nativePid)) {
            try {
              process.kill(nativePid, "SIGKILL");
            } catch {}
          }
          if (!launcherEnded) {
            try {
              proc.kill("SIGKILL");
            } catch {}
          }
          await Promise.race([proc.exited.catch(() => {}), Bun.sleep(1000)]);
        }
      }
    }),
  120_000,
);
