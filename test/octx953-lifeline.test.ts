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
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
