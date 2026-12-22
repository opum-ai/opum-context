/**
 * OCTX-953: why does "SIGKILL of native lore leaves no native quest" (test/bin-lore.test.ts) leave a survivor?
 *
 *   bun scripts/diagnose/kill-diagnosis.ts --arm <arm> --iterations <n> [--minutes <m>] [--out <dir>]
 *
 * Every arm runs the chain of that test: node bin/opum-context.cjs -> stub native lore -> stub quest wrapper
 * -> stub native quest. It SIGKILLs native lore and looks at every survivor BEFORE it kills anything.
 *   idle      the real src/core/lifeline.ts, nothing else running
 *   load      the same, with two busy processes per CPU
 *   isolate   the same, inside `bun test --isolate` after test/bin-lore.test.ts and test/octx799-lifeline.test.ts
 *   traced    a COPY of the lifeline whose watcher writes an event trace (KILL_DIAG_TRACE), under load
 *   shipped   the real lifeline, but a quest wrapper of the SHIPPED shape (node, forwards SIGTERM, arms no
 *             reaper of its own, as opum-tasks bin/opum-tasks.cjs), under load
 *   unarmed   the real lifeline and the test's stubs, but the quest wrapper stub arms nothing, so only native
 *             quest's OWN lifeline can end it: survivors here would be the shipped module's fault; under load
 *
 * Classes, in the order they are decided:
 *   H5-PID-REUSED     the pid now belongs to a process with another start time
 *   H3-ZOMBIE         state Z: dead, not reaped, and kill(pid, 0) still succeeds
 *   H6-STOPPED        state T: SIGSTOPped by a reaper that died before it sent the SIGKILL
 *   H4-NOT-ARMED      armLifeline() returned false
 *   H1-NO-STREAM      (traced only) the watcher never reached its stream on fd 3
 *   H2-PIPE-HELD      the peer of fd 3 is still open in some process
 *   H6-REAPER-HUNG    (traced only) the watcher saw the close and began to reap, and is still here
 *   LIVE-UNEXPLAINED  none of the above
 *
 * Exit 1: a control did not read as expected, or fewer iterations ran than planned (zero included).
 * A survivor is the datum this looks for, so it is counted and printed and does not fail the run.
 */
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { cpus, tmpdir } from "node:os";
import { join } from "node:path";

const REPO = join(import.meta.dir, "..", "..");
const LAUNCHER = join(REPO, "bin", "opum-context.cjs");
const LIFELINE = join(REPO, "src", "core", "lifeline.ts");
const PKG_NAME = `@opum-ai/context-${process.platform}-${process.arch}`;
const LINUX = process.platform === "linux";
const SURVIVOR_MS = 5000;
const RECHECK_MS = 15000;

type Shape = "test" | "shipped" | "unarmed";
type Role = "questWrapper" | "nativeQuest";
interface Chain {
  dir: string;
  wrapper: ChildProcess;
  lore: number;
  questWrapper: number;
  nativeQuest: number;
  armed: Record<string, boolean>;
  starts: Record<Role, string>;
}
interface Survivor {
  iteration: number;
  role: Role;
  pid: number;
  class: string;
  stateAfter15s?: string;
  evidence: Record<string, unknown>;
}
interface Result {
  arm: string;
  planned: number;
  ran: number;
  setupFailures: number;
  survivedIterations: number;
  classes: Record<string, number>;
  survivors: Survivor[];
}

const tryRead = <T>(read: () => T): T | string => {
  try {
    return read();
  } catch (error) {
    return `unread: ${(error as Error).message}`;
  }
};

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
    await Bun.sleep(10);
  }
  return predicate();
}

/** state, ppid, pgid and start time of a pid; undefined when there is no such process. */
function stat(pid: number): { state: string; ppid: number; pgid: number; start: string } | undefined {
  if (LINUX) {
    try {
      const text = readFileSync(`/proc/${pid}/stat`, "utf8");
      const rest = text.slice(text.lastIndexOf(")") + 2).split(" ");
      return { state: String(rest[0]), ppid: Number(rest[1]), pgid: Number(rest[2]), start: String(rest[19]) };
    } catch {
      return undefined;
    }
  }
  const out = spawnSync("/bin/ps", ["-o", "stat=,ppid=,pgid=,lstart=", "-p", String(pid)], { encoding: "utf8" });
  const match = /^\s*(\S)\S*\s+(\d+)\s+(\d+)\s+(.+?)\s*$/.exec(out.stdout);
  return match
    ? { state: String(match[1]), ppid: Number(match[2]), pgid: Number(match[3]), start: String(match[4]) }
    : undefined;
}

/** Everything /proc says about a survivor. Reads only: it signals nothing. */
function snapshot(pid: number): { evidence: Record<string, unknown>; peerHeld: boolean | undefined } {
  const evidence: Record<string, unknown> = { stat: stat(pid) };
  if (!LINUX) return { evidence, peerHeld: undefined };
  const base = `/proc/${pid}`;
  const parent = stat(pid)?.ppid;
  evidence.parentComm = parent === undefined ? "" : tryRead(() => readFileSync(`/proc/${parent}/comm`, "utf8").trim());
  evidence.signals = tryRead(() =>
    readFileSync(`${base}/status`, "utf8")
      .split("\n")
      .filter((line) => /^(State|SigPnd|ShdPnd|SigBlk|SigIgn|SigCgt|Threads)/.test(line)),
  );
  evidence.fds = tryRead(() =>
    readdirSync(`${base}/fd`).map((fd) => `${fd} -> ${tryRead(() => readlinkSync(`${base}/fd/${fd}`))}`),
  );
  evidence.fdinfo3 = tryRead(() => readFileSync(`${base}/fdinfo/3`, "utf8").trim());
  evidence.tasks = tryRead(() =>
    readdirSync(`${base}/task`).map((tid) => {
      const read = (name: string) => tryRead(() => readFileSync(`${base}/task/${tid}/${name}`, "utf8").trim());
      const line = read("stat");
      return `${tid} ${read("comm")} ${line.slice(line.lastIndexOf(")") + 2, line.lastIndexOf(")") + 3)} wchan=${read("wchan")} syscall=${read("syscall")}`;
    }),
  );
  const link = tryRead(() => readlinkSync(`${base}/fd/3`));
  const inode = /\[(\d+)\]/.exec(link)?.[1];
  if (inode === undefined) return { evidence, peerHeld: undefined };
  const holders: string[] = [];
  for (const name of readdirSync("/proc").filter((entry) => /^\d+$/.test(entry))) {
    try {
      for (const fd of readdirSync(`/proc/${name}/fd`)) {
        if (readlinkSync(`/proc/${name}/fd/${fd}`) === link) holders.push(`${name}:${fd}`);
      }
    } catch {
      // Gone meanwhile, or another user's process: it cannot hold our descriptor.
    }
  }
  evidence.fd3 = link;
  evidence.fd3Holders = holders;
  if (link.startsWith("pipe:")) return { evidence, peerHeld: holders.some((holder) => !holder.startsWith(`${pid}:`)) };
  // node and bun make an extra stdio "pipe" a socketpair, whose other end has an inode of its own; ss names it.
  // A row reads "... <local address> <local inode> <peer address> <peer inode> [users:(...)]".
  const inodes = (line: string) => /\s(\d+)\s+\S+\s+(\d+)\s*(?:users:.*)?$/.exec(line);
  const ss = spawnSync("ss", ["-xpnaH"], { encoding: "utf8" });
  if (ss.status !== 0) {
    evidence.ss = `unread: status ${ss.status} ${ss.error?.message ?? ss.stderr}`;
    return { evidence, peerHeld: undefined };
  }
  const rows = ss.stdout.split("\n").filter((line) => line.split(/\s+/).includes(inode));
  evidence.ss = rows;
  const own = rows.map(inodes).find((match) => match?.[1] === inode);
  const peer = own?.[2];
  if (peer === undefined) return { evidence, peerHeld: undefined };
  return { evidence, peerHeld: peer !== "0" && rows.some((line) => inodes(line)?.[1] === peer) };
}

function classify(
  pid: number,
  start: string,
  armed: boolean | undefined,
  trace: string[] | undefined,
  peerHeld: boolean | undefined,
): string {
  const now = stat(pid);
  if (now === undefined) return "GONE-WHILE-READING";
  if (now.start !== start) return "H5-PID-REUSED";
  if (now.state === "Z") return "H3-ZOMBIE";
  if (now.state === "T") return "H6-STOPPED";
  if (armed === false) return "H4-NOT-ARMED";
  if (trace !== undefined && !trace.some((line) => line.includes(" stream"))) return "H1-NO-STREAM";
  if (peerHeld) return "H2-PIPE-HELD";
  if (trace?.some((line) => line.includes(" reap"))) return "H6-REAPER-HUNG";
  return "LIVE-UNEXPLAINED";
}

/** A copy of the lifeline module with exact, once-only text changes; src/ is never touched. */
function lifelineCopy(dir: string, name: string, changes: readonly (readonly [string, string])[]): string {
  let text = readFileSync(LIFELINE, "utf8");
  for (const [from, to] of changes) {
    if (text.split(from).length !== 2) throw new Error(`lifeline copy ${name}: not found exactly once: ${from}`);
    text = text.replace(from, () => to);
  }
  const path = join(dir, name);
  writeFileSync(path, text);
  return path;
}

const STREAM = 'const lifeline = createReadStream("", { fd: 3, autoClose: true });';
const TRACE_CHANGES = [
  [
    "const own = __OWN__;",
    `import { appendFileSync } from "node:fs";
const own = __OWN__;
const note = (what) => {
  if (!process.env.KILL_DIAG_TRACE) return;
  try { appendFileSync(process.env.KILL_DIAG_TRACE, Date.now() + " " + process.pid + " " + what + "\\n"); } catch {}
};
note("worker");`,
  ],
  ["function reap() {", 'function reap() {\n  note("reap");'],
  [
    '{ frozen.add(pid); try { process.kill(pid, "SIGSTOP"); } catch {} }',
    '{ frozen.add(pid); note("stop " + pid); try { process.kill(pid, "SIGSTOP"); } catch {} }',
  ],
  ["for (const pid of frozen) {", 'for (const pid of frozen) { note("kill " + pid);'],
  [
    STREAM,
    `${STREAM}\nnote("stream");\nlifeline.on("open", () => note("open"));\nlifeline.on("end", () => note("end"));`,
  ],
  ['lifeline.on("error", () => {});', 'lifeline.on("error", (error) => note("error " + error));'],
] as const;
/** H1 by construction: the watcher starts and never registers its stream. */
const INERT_CHANGES = [
  TRACE_CHANGES[0],
  [STREAM, "const lifeline = { on() {} };\nsetInterval(() => {}, 1000);"],
] as const;
/** H6 by construction: hold the reaper between its last SIGSTOP and its first SIGKILL. */
const HELD_CHANGES = [
  ["  } finally {", "    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1500);\n  } finally {"],
] as const;

/** The first statement of the launcher's group sweep. */
const SWEEP = "    swept = true;";

function writeStubs(dir: string, module: string, shape: Shape, lateSweep: boolean): void {
  const pidFile = (name: string) => JSON.stringify(join(dir, name));
  const head = [
    `import { armLifeline } from ${JSON.stringify(module)};`,
    'import { spawn } from "node:child_process";',
    'import { writeFileSync } from "node:fs";',
    "const armed = armLifeline();",
  ];
  const child = (script: string, detached: boolean) => [
    `spawn(process.execPath, [${JSON.stringify(join(dir, script))}], {`,
    `  stdio: ["ignore", "ignore", "ignore", "pipe"], detached: ${detached},`,
    "  env: { ...process.env, OPUM_CONTEXT_LIFELINE: process.pid + ':own' },",
    "});",
  ];
  const record = (name: string) => `writeFileSync(${pidFile(name)}, JSON.stringify({ pid: process.pid, armed }));`;
  const idle = "setInterval(() => {}, 1000);\n";
  const shipped = shape === "shipped";
  writeFileSync(
    join(dir, "stub-lore.ts"),
    [
      ...head,
      record("lore.pid"),
      ...(shipped
        ? [`spawn("node", [${JSON.stringify(join(dir, "stub-quest-wrapper.cjs"))}], { stdio: "ignore" });`]
        : child("stub-quest-wrapper.ts", false)),
      idle,
    ].join("\n"),
  );
  writeFileSync(
    join(dir, "stub-quest-wrapper.ts"),
    [
      ...(shape === "unarmed" ? [...head.slice(1, 3), "const armed = false;"] : head),
      record("quest-wrapper.pid"),
      ...child("stub-native-quest.ts", true),
      idle,
    ].join("\n"),
  );
  // opum-tasks bin/opum-tasks.cjs: handlers before the spawn, forward to the group, SIGKILL the group on exit.
  writeFileSync(
    join(dir, "stub-quest-wrapper.cjs"),
    `const { spawn } = require("node:child_process");
let child;
const signalGroup = (signal) => { try { process.kill(-child.pid, signal); } catch {} };
for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) process.on(signal, () => {
  if (child && child.exitCode === null && child.signalCode === null) signalGroup(signal);
});
process.on("exit", () => signalGroup("SIGKILL"));
child = spawn(${JSON.stringify(process.execPath)}, [${JSON.stringify(join(dir, "stub-native-quest.ts"))}], {
  stdio: ["inherit", "inherit", "inherit", "pipe"], detached: true,
  env: { ...process.env, OPUM_CONTEXT_LIFELINE: process.pid + ":own" },
});
const lifeline = child.stdio[3];
lifeline.on("error", () => {});
child.on("exit", () => lifeline.destroy());
child.once("close", (status) => process.exit(status ?? 1));
require("node:fs").writeFileSync(${pidFile("quest-wrapper.pid")}, JSON.stringify({ pid: process.pid, armed: true }));
`,
  );
  writeFileSync(join(dir, "stub-native-quest.ts"), [...head, record("quest-native.pid"), idle].join("\n"));
  const pkgDir = join(dir, PKG_NAME);
  mkdirSync(join(pkgDir, "bin"), { recursive: true });
  writeFileSync(join(pkgDir, "package.json"), JSON.stringify({ name: PKG_NAME, version: "0.0.0" }));
  const binary = join(pkgDir, "bin", "opum-context");
  writeFileSync(
    binary,
    `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(join(dir, "stub-lore.ts"))}\n`,
  );
  chmodSync(binary, 0o755);
  const launcher = readFileSync(LAUNCHER, "utf8");
  if (launcher.split(SWEEP).length !== 2) throw new Error("launcher: the sweep was not found exactly once");
  // Control only: a late sweep, so that it always lands inside the held reaper's window.
  const late = `${SWEEP}\n    Atomics.wait(SLEEP, 0, 0, 500);`;
  writeFileSync(join(dir, "lore.cjs"), lateSweep ? launcher.replace(SWEEP, () => late) : launcher);
}

async function startChain(module: string, shape: Shape, lateSweep: boolean): Promise<Chain | undefined> {
  const dir = mkdtempSync(join(tmpdir(), "kill-diag-"));
  writeStubs(dir, module, shape, lateSweep);
  const wrapper = spawn("node", [join(dir, "lore.cjs")], {
    env: { ...process.env, NODE_PATH: dir, KILL_DIAG_TRACE: join(dir, "trace.log") },
    stdio: "ignore",
  });
  const read = (name: string): { pid: number; armed: boolean } | undefined => {
    try {
      return JSON.parse(readFileSync(join(dir, name), "utf8"));
    } catch {
      return undefined;
    }
  };
  const all = () => [read("lore.pid"), read("quest-wrapper.pid"), read("quest-native.pid")] as const;
  await waitFor(() => all().every((entry) => entry !== undefined), 15000);
  const [lore, questWrapper, nativeQuest] = all();
  // The start times identify the two processes; reading them on darwin costs a ps each, a few ms of delay.
  const starts = questWrapper && nativeQuest && [stat(questWrapper.pid), stat(nativeQuest.pid)];
  if (!lore || !questWrapper || !nativeQuest || !starts?.[0] || !starts[1]) {
    for (const entry of [nativeQuest, questWrapper, lore]) if (entry) killQuietly(entry.pid);
    wrapper.kill("SIGKILL");
    rmSync(dir, { recursive: true, force: true });
    return undefined;
  }
  return {
    dir,
    wrapper,
    lore: lore.pid,
    questWrapper: questWrapper.pid,
    nativeQuest: nativeQuest.pid,
    armed: { lore: lore.armed, questWrapper: questWrapper.armed, nativeQuest: nativeQuest.armed },
    starts: { questWrapper: starts[0].start, nativeQuest: starts[1].start },
  };
}

function killQuietly(pid: number): void {
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // Already gone.
  }
}

/** One kill. Returns the survivors, or undefined when the chain never came up. */
async function iterate(
  iteration: number,
  module: string,
  shape: Shape,
  traced: boolean,
  recheck: boolean,
  lateSweep: boolean,
): Promise<Survivor[] | undefined> {
  const chain = await startChain(module, shape, lateSweep);
  if (chain === undefined) return undefined;
  const killedAt = Date.now();
  process.kill(chain.lore, "SIGKILL");
  const roles: Role[] = ["questWrapper", "nativeQuest"];
  await waitFor(() => roles.every((role) => !alive(chain[role])), SURVIVOR_MS);
  const survivors: Survivor[] = [];
  for (const role of roles) {
    const pid = chain[role];
    if (!alive(pid)) continue;
    const { evidence, peerHeld } = snapshot(pid);
    const traceFile = join(chain.dir, "trace.log");
    const lines = existsSync(traceFile) ? readFileSync(traceFile, "utf8").trim().split("\n") : [];
    const own = traced ? lines.filter((line) => line.split(" ")[1] === String(pid)) : undefined;
    const name = classify(pid, chain.starts[role], chain.armed[role], own, peerHeld);
    evidence.chain = { lore: chain.lore, questWrapper: chain.questWrapper, nativeQuest: chain.nativeQuest };
    evidence.armed = chain.armed;
    evidence.peerHeld = peerHeld;
    evidence.killedAt = killedAt;
    if (traced) evidence.trace = lines;
    survivors.push({ iteration, role, pid, class: name, evidence });
  }
  // The test waits 15 s: show for the first survivors that they do not go away in that time either.
  if (recheck && survivors.length > 0) {
    await Bun.sleep(RECHECK_MS - SURVIVOR_MS);
    for (const survivor of survivors) survivor.stateAfter15s = stat(survivor.pid)?.state ?? "gone";
  }
  // Only what this iteration started, and only while the pid is still that process.
  for (const role of roles) if (stat(chain[role])?.start === chain.starts[role]) killQuietly(chain[role]);
  if (chain.wrapper.exitCode === null && chain.wrapper.signalCode === null) chain.wrapper.kill("SIGKILL");
  rmSync(chain.dir, { recursive: true, force: true });
  return survivors;
}

export async function runIterations(options: {
  arm: string;
  planned: number;
  module?: string;
  shape?: Shape;
  traced?: boolean;
  deadline?: number;
  quiet?: boolean;
  lateSweep?: boolean;
}): Promise<Result> {
  const { arm, planned, module = LIFELINE, shape = "test", traced = false, quiet = false, lateSweep = false } = options;
  const result: Result = {
    arm,
    planned,
    ran: 0,
    setupFailures: 0,
    survivedIterations: 0,
    classes: {},
    survivors: [],
  };
  while (result.ran < planned && result.setupFailures < 20) {
    if (options.deadline !== undefined && Date.now() > options.deadline) break;
    const survivors = await iterate(
      result.ran + 1,
      module,
      shape,
      traced,
      !quiet && result.survivedIterations < 3,
      lateSweep,
    );
    if (survivors === undefined) {
      result.setupFailures++;
      continue;
    }
    result.ran++;
    if (survivors.length > 0) result.survivedIterations++;
    for (const survivor of survivors) {
      result.classes[survivor.class] = (result.classes[survivor.class] ?? 0) + 1;
      result.survivors.push(survivor);
      if (!quiet) console.log(`SURVIVOR arm=${arm} ${JSON.stringify(survivor)}`);
    }
  }
  return result;
}

/** The detector must name each known cause; a clean count from a blind detector is worth nothing. */
async function controls(): Promise<boolean> {
  const dir = mkdtempSync(join(tmpdir(), "kill-diag-control-"));
  let ok = true;
  const report = (name: string, want: string, got: string) => {
    const pass = got === want;
    if (!pass) ok = false;
    console.log(`CONTROL ${name}: want ${want}, got ${got}: ${pass ? "ok" : "WRONG"}`);
  };
  const classesOf = async (module: string, traced: boolean, lateSweep: boolean) => {
    const result = await runIterations({ arm: "control", planned: 3, module, traced, quiet: true, lateSweep });
    return `${result.ran} ran, ${JSON.stringify(result.classes)}`;
  };
  try {
    report(
      "inert lifeline",
      '3 ran, {"H1-NO-STREAM":3}',
      await classesOf(lifelineCopy(dir, "inert.ts", INERT_CHANGES), true, false),
    );
    report(
      "reaper held between SIGSTOP and SIGKILL",
      '3 ran, {"H6-STOPPED":3}',
      await classesOf(lifelineCopy(dir, "held.ts", HELD_CHANGES), false, true),
    );
    // The shell becomes a `sleep` that never waits for the child it started, so that child stays a zombie.
    const pidFile = join(dir, "zombie.pid");
    const parent = spawn("/bin/sh", ["-c", `/bin/sleep 0.5 & echo $! > '${pidFile}'; exec /bin/sleep 60`], {
      stdio: "ignore",
    });
    await waitFor(() => existsSync(pidFile) && readFileSync(pidFile, "utf8").endsWith("\n"), 5000);
    const zombie = Number(readFileSync(pidFile, "utf8"));
    const start = stat(zombie)?.start ?? "";
    await Bun.sleep(1500);
    report(
      "zombie",
      "alive=true H3-ZOMBIE",
      `alive=${alive(zombie)} ${classify(zombie, start, true, undefined, false)}`,
    );
    report("pid reuse", "H5-PID-REUSED", classify(process.pid, "another start time", true, undefined, false));
    parent.kill("SIGKILL");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  return ok;
}

/** `bun test --isolate` runs of the two neighbour files and then a generated file that iterates the chain. */
async function isolateArm(planned: number, deadline: number, out: string): Promise<Result> {
  const total: Result = {
    arm: "isolate",
    planned,
    ran: 0,
    setupFailures: 0,
    survivedIterations: 0,
    classes: {},
    survivors: [],
  };
  const chunk = 50;
  for (let round = 1; total.ran < planned && Date.now() < deadline; round++) {
    const want = Math.min(chunk, planned - total.ran);
    const dir = mkdtempSync(join(tmpdir(), "kill-diag-isolate-"));
    const file = join(dir, "zz-kill.test.ts");
    const json = join(dir, "result.json");
    writeFileSync(
      file,
      `import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { runIterations } from ${JSON.stringify(import.meta.path)};
test("kill diagnosis", async () => {
  const result = await runIterations({ arm: "isolate", planned: ${want}, deadline: ${deadline} });
  writeFileSync(${JSON.stringify(json)}, JSON.stringify(result));
  expect(result.ran).toBeGreaterThan(0);
}, 900000);
`,
    );
    const log = join(out, `isolate-${round}.log`);
    const args = ["test", "--isolate", "--max-concurrency=1", "--timeout=10000"];
    const files = ["./test/bin-lore.test.ts", "./test/octx799-lifeline.test.ts", file];
    const run = spawnSync(process.execPath, [...args, ...files], {
      cwd: REPO,
      encoding: "utf8",
      maxBuffer: 1 << 28,
      timeout: Math.max(1000, deadline + 60000 - Date.now()),
      killSignal: "SIGKILL",
    });
    const text = `${run.stdout}${run.stderr}`;
    writeFileSync(log, text);
    const raced = text.includes("epoll_ctl");
    const own = text.split("\n").filter((line) => line.startsWith("(fail)"));
    const got: Result | undefined = existsSync(json) ? JSON.parse(readFileSync(json, "utf8")) : undefined;
    console.log(
      `ISOLATE round=${round} exit=${run.status} epoll_eexist=${raced} iterations=${got?.ran ?? 0}/${want} fails=${JSON.stringify(own)}`,
    );
    for (const line of text.split("\n")) if (line.startsWith("SURVIVOR")) console.log(line);
    rmSync(dir, { recursive: true, force: true });
    if (got === undefined) {
      // The epoll race or a neighbour's hang ended the process: visible above, and it counts for nothing.
      if (++total.setupFailures >= 10) break;
      continue;
    }
    total.ran += got.ran;
    total.setupFailures += got.setupFailures;
    total.survivedIterations += got.survivedIterations;
    total.survivors.push(...got.survivors);
    for (const [name, count] of Object.entries(got.classes)) total.classes[name] = (total.classes[name] ?? 0) + count;
  }
  return total;
}

async function main(): Promise<number> {
  const option = (name: string, fallback: string): string => {
    const at = process.argv.indexOf(`--${name}`);
    return at < 0 ? fallback : (process.argv[at + 1] ?? fallback);
  };
  const arm = option("arm", "");
  const planned = Number(option("iterations", "0"));
  const minutes = Number(option("minutes", "15"));
  const out = option("out", tmpdir());
  if (!["idle", "load", "isolate", "traced", "shipped", "unarmed"].includes(arm) || !(planned > 0) || !(minutes > 0)) {
    console.error(
      "usage: --arm idle|load|isolate|traced|shipped|unarmed --iterations <n> [--minutes <m>] [--out <dir>]",
    );
    return 1;
  }
  mkdirSync(out, { recursive: true });
  const deadline = Date.now() + minutes * 60000;
  console.log(
    `HOST ${process.platform}-${process.arch} bun=${Bun.version} node=${spawnSync("node", ["--version"], { encoding: "utf8" }).stdout.trim()} cpus=${cpus().length}`,
  );
  if (!(await controls())) {
    console.error("FAIL: a control did not read as expected; no count from this detector may be used");
    return 1;
  }
  const busy: ChildProcess[] = [];
  const scratch = mkdtempSync(join(tmpdir(), "kill-diag-arm-"));
  let result: Result;
  try {
    if (arm !== "idle" && arm !== "isolate") {
      for (let i = 0; i < cpus().length * 2; i++) busy.push(spawn("node", ["-e", "for (;;);"], { stdio: "ignore" }));
    }
    if (arm === "isolate") result = await isolateArm(planned, deadline, out);
    else {
      const traced = arm === "traced";
      const module = traced ? lifelineCopy(scratch, "traced.ts", TRACE_CHANGES) : LIFELINE;
      result = await runIterations({
        arm,
        planned,
        module,
        traced,
        deadline,
        shape: arm === "shipped" || arm === "unarmed" ? arm : "test",
      });
    }
  } finally {
    for (const child of busy) child.kill("SIGKILL");
    rmSync(scratch, { recursive: true, force: true });
  }
  writeFileSync(join(out, `kill-diagnosis-${arm}.json`), JSON.stringify(result, null, 1));
  console.log(
    `RESULT arm=${arm} ran=${result.ran}/${planned} survived=${result.survivedIterations} classes=${JSON.stringify(result.classes)} setup_failures=${result.setupFailures}`,
  );
  if (result.ran < planned) {
    console.error(`FAIL: ${result.ran} of ${planned} planned iterations ran`);
    return 1;
  }
  return 0;
}

if (import.meta.main) process.exit(await main());
