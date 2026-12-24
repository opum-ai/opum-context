/**
 * OCTX-799 / DEC-282 (a2) item 2: the native half of the wrapper's lifeline.
 *
 * The wrapper (bin/lore.cjs) keeps the parent end of a pipe whose other
 * end is this process's fd 3. When the wrapper dies by ANY signal, including
 * SIGKILL, fd 3 reads EOF and this process takes its descendants, and in own
 * mode its whole group, down with it.
 *
 * Armed only when OPUM_CONTEXT_LIFELINE is "<pid>:<own|shared>" and <pid> is OUR
 * parent: a nested lore run, or a variable a person set, never arms it on
 * a stray fd 3. The variable is deleted before anything can spawn.
 *
 * The watcher is a Worker, because this thread can be blocked in a synchronous
 * call (git runs under spawnSync) and would never see the EOF. It is built from
 * a Blob URL so no second compile entrypoint, and so no release-script change,
 * is needed. `net.Socket` on fd 3 never sees the EOF under Bun;
 * `createReadStream` does.
 *
 * Residuals, stated rather than hidden:
 *   - pid reuse between the descendant walk and the signal: a descendant that
 *     exits in that window can have its pid reused by an unrelated process of
 *     the same user, which would then be stopped or killed. The window is tiny.
 *   - a double-forked daemon that is reparented to pid 1 is no longer our
 *     descendant, so in shared mode it escapes (own mode reaches it only when it
 *     stayed in the native's group).
 *   - the invariant that no module may spawn a process at import time before
 *     armLifeline() runs: the variable is deleted there, and it is this module
 *     being evaluated before the rest of the import graph (src/compiled.ts imports
 *     it first) that captures the launch parent early.
 *   - win32 (DEC-282 (a20) item 2): not armed. It has no process groups and no
 *     killpg, so a native process can outlive a wrapper that is killed. The
 *     post-1.0.0 win32 task (OCTX-842) measures first and reports before it builds.
 *   - a SIGKILL of this process while it reaps: see THE GAP at `reap` (OCTX-953).
 */
import { writeSync } from "node:fs";
import { planStart } from "../adapters/start-program";

/** The parent at the moment this module is evaluated, before the rest of the
 * import graph runs. If the wrapper dies while the graph is still loading, this
 * native is reparented and `process.ppid` no longer names it; the captured value
 * still does, so the lifeline arms and reads the already-closed pipe's EOF. */
const LAUNCH_PARENT = process.ppid;
const WATCHER_SOURCE = String.raw`
import { createReadStream, readdirSync, readFileSync } from "node:fs";
import { closeSync, fstatSync, ftruncateSync, openSync, readSync, unlinkSync, write, writeSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
const own = __OWN__;
let warned = false;
// Once per clean-up, and never a blocking write: a full stderr nobody reads must not stop the kill
// phase. The short wait lets the line out before this process is killed.
function warnUnknown() {
  if (warned) return;
  warned = true;
  try {
    write(2, "warning: the list of processes could not be read, so some may still run\n", () => {});
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
  } catch {}
}
function processTable() {
  // [pid, ppid] for every process. Linux reads /proc directly, so the walk does
  // not depend on procps being installed; other platforms ask ps, and the ps
  // process itself is excluded from what gets killed.
  if (process.platform === "linux") {
    const rows = [];
    for (const name of readdirSync("/proc")) {
      if (!/^\d+$/.test(name)) continue;
      try {
        const stat = readFileSync("/proc/" + name + "/stat", "utf8");
        // "pid (comm) state ppid ...": comm may hold spaces and parentheses.
        const rest = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
        rows.push([Number(name), Number(rest[1])]);
      } catch {}
    }
    return { rows, self: 0 };
  }
  // The program is started by its full path.
  const command = __PS_COMMAND__;
  const args = ["-A", "-o", "pid=,ppid="];
  const startEnv = { ...process.env, NoDefaultCurrentDirectoryInExePath: "1" };
  const path = tmpdir() + "/opum-context-" + randomUUID();
  let stdout = "";
  let self = 0;
  let fromFile = false;
  let fd = -1;
  try {
    fd = openSync(path, "wx+", 0o600);
    try { unlinkSync(path); } catch {}
    const result = spawnSync(command, args, { env: startEnv, stdio: ["ignore", fd, "ignore"] });
    self = result.pid;
    const size = fstatSync(fd).size;
    // A full disk can cut ps's write short without ps reporting it: write 8192 bytes at the end of
    // the file by position and cut it back (as writeAfterChild does), then read every measured byte.
    const probe = new Uint8Array(8192);
    let written = 0;
    while (written < probe.length) {
      const n = writeSync(fd, probe, written, probe.length - written, size + written);
      if (n <= 0) throw new Error("could not write to the temporary stdout file");
      written += n;
    }
    ftruncateSync(fd, size);
    const buf = new Uint8Array(size);
    let off = 0;
    while (off < size) {
      const n = readSync(fd, buf, off, size - off, off);
      if (n === 0) break;
      off += n;
    }
    if (off < size) throw new Error("the temporary file ended at " + off + " of " + size + " bytes");
    stdout = new TextDecoder().decode(buf);
    fromFile = true;
  } catch {
    // fall through to the one pipe attempt below
  } finally {
    if (fd >= 0) { try { closeSync(fd); } catch {} }
    try { unlinkSync(path); } catch {}
  }
  const parse = (text) => {
    const out = [];
    for (const line of String(text).split("\n")) {
      const match = /^\s*(\d+)\s+(\d+)\s*$/.exec(line);
      if (match) out.push([Number(match[1]), Number(match[2])]);
    }
    return out;
  };
  // A whole list holds this process: an empty one, one whose last line has no newline, or one cut at
  // a line end before this process's row, is NOT KNOWN. Rows of such a list are never used.
  const known = (text) => {
    if (typeof text !== "string" || text.trim() === "" || !text.endsWith("\n")) return null;
    const listed = parse(text);
    return listed.some((row) => row[0] === process.pid) ? listed : null;
  };
  let rows = fromFile ? known(stdout) : null;
  if (rows === null) {
    const listing = spawnSync(command, args, { env: startEnv, encoding: "utf8" });
    self = listing.pid;
    rows = known(listing.stdout);
  }
  if (rows === null) {
    rows = [];
    warnUnknown();
  }
  return { rows, self };
}
function descendants(root) {
  const { rows, self } = processTable();
  const children = new Map();
  for (const [pid, parent] of rows) {
    if (pid === self) continue;
    if (!children.has(parent)) children.set(parent, []);
    children.get(parent).push(pid);
  }
  const ordered = [];
  const walk = (pid) => {
    for (const child of children.get(pid) ?? []) {
      walk(child);
      ordered.push(child);
    }
  };
  walk(root);
  return ordered;
}
function reap() {
  // Both modes walk descendants: a child started detached (its own group) is out
  // of reach of the group kill but its ppid is still this process.
  //
  // WHY IT FREEZES. Two things must not happen while we look for processes:
  //  (a) Killing a child unblocks this process's main thread, which waits for it
  //      in a synchronous call and then starts the next one. A stopped child does
  //      not unblock it. So no walk may lie between the first SIGKILL and our own
  //      death: with 5 ms there, a new child was left in 19 of 20 runs (OCTX-953).
  //  (b) A descendant can start a child after the walk has read the table. Once
  //      that descendant is dead its child names pid 1 as its parent, and no later
  //      walk from here finds it. A stopped descendant starts nothing and stays
  //      the parent, so the next walk finds the child.
  // Hence: SIGSTOP, walk again until nothing is new, then SIGKILL the tree and this
  // process in one go, with no walk in between.
  //
  // THE GAP THAT REMAINS (OCTX-953). From the first SIGSTOP to the last SIGKILL,
  // which is at least one walk, a SIGKILL of THIS process leaves the descendants
  // stopped so far stopped for ever: nobody is left to kill or to continue them.
  // (b) needs a walk while they are stopped, so no order of these steps closes it.
  // The shipped launchers do not run this code themselves, so the launcher's sweep
  // of our group does not meet a reaper there.
  const frozen = new Set();
  try {
    for (let round = 0; round < 5; round++) {
      const fresh = descendants(process.pid).filter((pid) => !frozen.has(pid));
      if (fresh.length === 0) break;
      for (const pid of fresh) { frozen.add(pid); try { process.kill(pid, "SIGSTOP"); } catch {} }
    }
  } finally {
    // A throw while walking (an unreadable /proc, say) must never leave a
    // descendant SIGSTOPped: the kill phase always runs.
    for (const pid of frozen) { try { process.kill(pid, "SIGKILL"); } catch {} }
    // Own mode: the group is ours alone. Shared mode: it is the caller's, and
    // killing it would kill the caller.
    if (own) { try { process.kill(-process.pid, "SIGKILL"); } catch {} }
    try { process.kill(process.pid, "SIGKILL"); } catch {}
  }
  process.exit(1);
}
const lifeline = createReadStream("", { fd: 3, autoClose: true });
lifeline.on("data", () => {});
lifeline.on("error", () => {});
lifeline.on("close", reap);
`;

function lifelinePsCommand(env: NodeJS.ProcessEnv, platform: string): string {
  if (platform === "darwin" || platform === "linux") return "/bin/ps";
  try {
    return (
      planStart("ps", ["-A", "-o", "pid=,ppid="], env, { platform: platform as NodeJS.Platform }).argv[0] ?? "/bin/ps"
    );
  } catch {
    return "/bin/ps";
  }
}

export function armLifeline(
  env: NodeJS.ProcessEnv = process.env,
  parentPid: number = LAUNCH_PARENT,
  platform: string = process.platform,
): boolean {
  const value = env.OPUM_CONTEXT_LIFELINE;
  delete env.OPUM_CONTEXT_LIFELINE;
  const match = /^(\d+):(own|shared)$/.exec(value ?? "");
  if (!match || Number(match[1]) !== parentPid || platform === "win32") return false;
  const source = WATCHER_SOURCE.replace("__OWN__", String(match[2] === "own")).replace("__PS_COMMAND__", () =>
    JSON.stringify(lifelinePsCommand(env, platform)),
  );
  try {
    const worker = new Worker(URL.createObjectURL(new Blob([source], { type: "text/javascript" })));
    // A worker that fails to load must not take the run down with it; the
    // lifeline is then inert, and says so.
    worker.onerror = (event) => reportNotStarted(event.message);
    // Bun's Worker has unref(); the web Worker typing does not declare it.
    (worker as unknown as { unref(): void }).unref();
  } catch (error) {
    reportNotStarted(error instanceof Error ? error.message : String(error));
    return false;
  }
  return true;
}

/** One line on stderr, never on stdout; the command goes on. Written synchronously, so that a stderr
 * nobody reads any more is an error caught here and not an event that ends the command. */
function reportNotStarted(reason: string): void {
  const line = reason.replace(/\s+/g, " ").trim() || "unknown error";
  try {
    writeSync(2, `warning: the protection against left-over processes did not start: ${line}\n`);
  } catch {
    // No stderr to say it on.
  }
}
