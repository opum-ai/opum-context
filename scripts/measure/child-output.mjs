// loss.mjs <seconds>: compares length and digest of every synchronous answer with the known one;
// after a wrong answer it asks again at once, up to three times, and counts those too.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
const end = Date.now() + Number(process.argv[2]) * 1000, h = (b) => createHash("sha256").update(b).digest("hex");
const sets = { small: ["rev-parse", "HEAD"], over64k: ["ls-tree", "-r", "-l", "HEAD"], large: ["grep", "-h", "-e", ".", "HEAD", "--", "src/commands"] };
const known = {}; for (const [k, a] of Object.entries(sets)) known[k] = (await promisify(execFile)("git", a, { encoding: "buffer", maxBuffer: 1 << 28 })).stdout;
const hash = Object.fromEntries(Object.entries(known).map(([k, b]) => [k, h(b)]));
const via = {
  bun: (a) => { const r = Bun.spawnSync(["git", ...a], { stdout: "pipe", stderr: "pipe" }); return [r.exitCode, r.stdout]; },
  node: (a) => { const r = spawnSync("git", a, { maxBuffer: 1 << 28 }); return [r.status, r.stdout]; },
  stdin: (a) => { const r = spawnSync("git", a, { maxBuffer: 1 << 28, input: "x\n" }); return [r.status, r.stdout]; },
};
const c = {}, seen = [];
const ask = (v, k) => { const [code, out] = via[v](sets[k]); return code !== 0 ? "nonzero" : out.length === 0 ? "empty" : out.length !== known[k].length ? "short" : h(out) !== hash[k] ? "changed" : "good"; };
const add = (key) => { c[key] = (c[key] ?? 0) + 1; };
let i = 0; const order = ["small", "small", "small", "small", "over64k", "large"];
while (Date.now() < end) {
  const v = Object.keys(via)[i % 3], k = order[Math.floor(i / 3) % order.length]; i++;
  const r = ask(v, k); add(`${v}/${k}/${r}`);
  if (r !== "good") { const again = []; for (let t = 0; t < 3; t++) again.push(ask(v, k)); again.forEach((x, t) => add(`RETRY${t + 1}/${x}`)); seen.push(`${v}/${k}/${r}->${again.join(",")}`); }
}
console.log("LOSS " + JSON.stringify({ calls: i, sizes: Object.fromEntries(Object.entries(known).map(([k, b]) => [k, b.length])), c, seen }));
