import { spawnSync } from "node:child_process";
const mode = process.argv[2], secs = Number(process.argv[3]); const end = Date.now() + secs * 1000;
const args = ["rev-parse", "HEAD"]; let n = 0, empty = 0, bad = 0, thrown = 0; const seen = [];
while (Date.now() < end) {
  let code, out, sig = null, err = "";
  try {
    if (mode === "bunsync") { const r = Bun.spawnSync(["git", ...args], { stdout: "pipe", stderr: "pipe" }); code = r.exitCode; out = r.stdout.toString(); err = r.stderr.toString(); sig = r.signalCode ?? null; }
    else if (mode === "bunasync") { const p = Bun.spawn(["git", ...args], { stdout: "pipe", stderr: "pipe" }); [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]); }
    else { const r = spawnSync("git", args); code = r.status; out = String(r.stdout); err = String(r.stderr); }
  } catch (e) { thrown++; continue; }
  n++; if (code !== 0) bad++; else if (out.trim().length !== 40) { empty++; if (seen.length < 3) seen.push({ n, len: out.length, err: err.slice(0, 80), sig }); }
}
console.log(mode, typeof Bun === "undefined" ? "node " + process.version : "bun " + Bun.version, "calls", n, "EMPTY WITH EXIT 0:", empty, "nonzero", bad, "thrown", thrown, JSON.stringify(seen));
