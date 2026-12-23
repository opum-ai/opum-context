// speed.mjs <old program> <new program> <repository>: check and sync, alternating, 25 rounds after 3 to warm up; medians
import { spawnSync } from "node:child_process"; import { performance } from "node:perf_hooks";
const [, , oldP, newP, repo] = process.argv; const t = {};
for (let r = 0; r < 28; r++) for (const cmd of ["check", "sync"]) for (const [n, p] of r % 2 ? [["old", oldP], ["new", newP]] : [["new", newP], ["old", oldP]]) {
  const a = performance.now(); const x = spawnSync(p, [cmd], { cwd: repo, stdio: ["ignore", "ignore", "pipe"] }); const ms = performance.now() - a;
  if (x.status !== 0) { console.log("SPEED FAIL", n, cmd, x.status, String(x.stderr).slice(0, 300)); process.exit(1); }
  if (r >= 3) (t[cmd + " " + n] ??= []).push(ms);
}
const med = (x) => x.sort((a, b) => a - b)[x.length >> 1];
for (const cmd of ["check", "sync"]) { const o = med(t[cmd + " old"]), w = med(t[cmd + " new"]); console.log("SPEED", process.platform, process.arch, cmd, "old", o.toFixed(1), "ms new", w.toFixed(1), "ms", ((w / o - 1) * 100).toFixed(1) + " %"); }
