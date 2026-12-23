/**
 * OCTX-965 build 3: lifeline's ps list is checked after it ends (full disk and short read), and an
 * empty or incomplete list is NOT KNOWN rather than "no process left".
 *
 * Each test runs a copy of the real worker text with a stand-in for ps, closing the lifeline pipe
 * so the worker reaps. The stand-in logs every invocation, which is how the one pipe attempt is
 * proved, and the native's stderr carries the one warning line when the pipe list is unknown too.
 */
import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const LIFELINE = join(import.meta.dir, "..", "src", "core", "lifeline.ts");
const posix = process.platform !== "win32";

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

async function until(what: string, predicate: () => boolean, ms = 10_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(10);
  }
}

async function runWorker(options: {
  readonly mode: "empty" | "incomplete" | "complete";
  readonly fileLimit?: boolean;
}): Promise<{ calls: number; stderr: string }> {
  const dir = mkdtempSync(join(tmpdir(), "octx965-lifeline-"));
  const log = join(dir, "ps.log");
  const tmp = join(dir, "tmp");
  mkdirSync(tmp, { recursive: true });
  writeFileSync(log, "");
  const ps = join(dir, "ps");
  writeFileSync(
    ps,
    `#!/bin/sh
printf 'call\\n' >> "$OCTX965_PS_LOG"
case "$OCTX965_PS_MODE" in
  empty) exit 0;;
  incomplete) printf '  1 1\\n  2'; exit 0;;
  complete) printf '  1 1\\n'; exit 0;;
esac
exit 0
`,
  );
  chmodSync(ps, 0o755);
  const module = lifelineCopy(dir, [
    ['const command = process.platform === "darwin" ? "/bin/ps" : "ps";', `const command = ${JSON.stringify(ps)};`],
    ['if (process.platform === "linux") {', "if (false) {"],
  ]);
  const ready = join(dir, "ready");
  const script = join(dir, "native.ts");
  writeFileSync(
    script,
    `import { armLifeline } from ${JSON.stringify(module)};
import { writeFileSync } from "node:fs";
if (!armLifeline()) throw new Error("not armed");
Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 150);
writeFileSync(${JSON.stringify(ready)}, "ready");
setInterval(() => {}, 1000);
`,
  );
  const env = {
    ...process.env,
    OPUM_CONTEXT_LIFELINE: `${process.pid}:shared`,
    TMPDIR: tmp,
    TMP: tmp,
    TEMP: tmp,
    OCTX965_PS_LOG: log,
    OCTX965_PS_MODE: options.mode,
  };
  const child = options.fileLimit
    ? spawn("sh", ["-c", 'trap "" XFSZ; ulimit -f 1; exec "$0" "$1"', process.execPath, script], {
        stdio: ["ignore", "ignore", "pipe", "pipe"],
        env,
      })
    : spawn(process.execPath, [script], {
        stdio: ["ignore", "ignore", "pipe", "pipe"],
        env,
      });
  let stderr = "";
  child.stderr?.on("data", (chunk: Buffer) => {
    stderr += chunk.toString();
  });
  const closed = new Promise<void>((resolve) => child.on("close", () => resolve()));
  try {
    await until("ready", () => existsSync(ready));
    (child.stdio[3] as { destroy(): void }).destroy();
    await until("the end of the native", () => child.exitCode !== null || child.signalCode !== null);
    await Promise.race([closed, Bun.sleep(1000)]);
    await Bun.sleep(20);
    const calls = readFileSync(log, "utf8")
      .split("\n")
      .filter((line) => line.length > 0).length;
    return { calls, stderr };
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      try {
        child.kill("SIGKILL");
      } catch {
        // Gone meanwhile.
      }
    }
    rmSync(dir, { recursive: true, force: true });
  }
}

const WARNING = "warning: the list of processes could not be read, so some may still run";

test.skipIf(!posix)("an empty ps list is NOT KNOWN: the pipe is tried, and stderr warns", async () => {
  const result = await runWorker({ mode: "empty" });
  expect(result.calls).toBe(2);
  expect(result.stderr).toContain(WARNING);
  expect(result.stderr.trimEnd().split("\n")).toHaveLength(1);
});

test.skipIf(!posix)("an incomplete last line makes the whole list NOT KNOWN: pipe tried, stderr warns", async () => {
  const result = await runWorker({ mode: "incomplete" });
  expect(result.calls).toBe(2);
  expect(result.stderr).toContain(WARNING);
  expect(result.stderr.trimEnd().split("\n")).toHaveLength(1);
});

test.skipIf(!posix)("a failed write at the end of the ps file leads to the pipe attempt", async () => {
  const result = await runWorker({ mode: "complete", fileLimit: true });
  expect(result.calls).toBe(2);
  expect(result.stderr).toBe("");
});
