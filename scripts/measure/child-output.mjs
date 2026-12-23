// loss.mjs <seconds>: compares length and digest of every synchronous answer with the known one;
// after a wrong answer it asks again at once, up to three times, and counts those too.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { childAnswer } from "../../repair/src/adapters/child-answer.ts";
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const dir = mkdtempSync(join(tmpdir(), "loss-")); let nr = 0;
const inFile = (run) => { const f = join(dir, String(nr++)); const fd = openSync(f, "wx", 0o600); let code; try { code = run(fd); } finally { closeSync(fd); } const out = readFileSync(f); rmSync(f); return [code, out]; };
const end = Date.now() + Number(process.argv[2]) * 1000, h = (b) => createHash("sha256").update(b).digest("hex");
const sets = { small: ["rev-parse", "HEAD"], over64k: ["ls-tree", "-r", "-l", "HEAD"], large: ["grep", "-h", "-e", ".", "HEAD", "--", "src/commands"] };
const known = {}; for (const [k, a] of Object.entries(sets)) known[k] = (await promisify(execFile)("git", a, { encoding: "buffer", maxBuffer: 1 << 28 })).stdout;
const hash = Object.fromEntries(Object.entries(known).map(([k, b]) => [k, h(b)]));
const inputHash = createHash("sha1").update(`blob ${known.large.length}\0`).update(known.large).digest("hex") + "\n";
const via = {
  helper: (a) => { const r = childAnswer("git", a); return [r.exitCode, r.stdout]; },
  helperin: (a) => { const r = childAnswer("git", a, { input: "x\n" }); return [r.exitCode, r.stdout]; },
  // the input direction: 1 MB goes in, git answers with its digest
  input: (a) => { const r = childAnswer("git", ["hash-object", "--stdin"], { input: known.large }); return [r.exitCode, r.stdout.toString() === inputHash ? known.large : r.stdout]; },
  inputpipe: (a) => { const r = spawnSync("git", ["hash-object", "--stdin"], { input: known.large }); return [r.status, String(r.stdout) === inputHash ? known.large : r.stdout]; },
  bun: (a) => { const r = Bun.spawnSync(["git", ...a], { stdout: "pipe", stderr: "pipe" }); return [r.exitCode, r.stdout]; },
  node: (a) => { const r = spawnSync("git", a, { maxBuffer: 1 << 28 }); return [r.status, r.stdout]; },
  stdin: (a) => { const r = spawnSync("git", a, { maxBuffer: 1 << 28, input: "x\n" }); return [r.status, r.stdout]; },
  bunfile: (a) => inFile((fd) => Bun.spawnSync(["git", ...a], { stdout: fd, stderr: "pipe" }).exitCode),
  nodefile: (a) => inFile((fd) => spawnSync("git", a, { stdio: ["ignore", fd, "pipe"] }).status),
  stdinfile: (a) => inFile((fd) => spawnSync("git", a, { input: "x\n", stdio: ["pipe", fd, "pipe"] }).status),
  async: async (a) => { const r = Bun.spawn(["git", ...a], { stdout: "pipe", stderr: "pipe" }); const [out, code] = await Promise.all([new Response(r.stdout).text().then((t) => Buffer.from(t)), r.exited]); return [code, out]; },
};
const c = {}, seen = [];
const ask = async (v, k) => { const [code, out] = await via[v](sets[k]); return code !== 0 ? "nonzero" : out.length === 0 ? "empty" : out.length !== known[k].length ? "short" : h(out) !== hash[k] ? "changed" : "good"; };
const add = (key) => { c[key] = (c[key] ?? 0) + 1; };
const use = process.argv[3].split(","); let i = 0; const order = process.argv[4] === "small" ? ["small", "small", "small", "small", "over64k", "large"] : ["large", "large", "small", "large", "large", "over64k"];
while (Date.now() < end) {
  const v = use[i % use.length], k = v.startsWith("input") ? "large" : order[Math.floor(i / use.length) % order.length]; i++;
  const r = await ask(v, k); add(`${v}/${k}/${r}`);
  if (r !== "good") { const again = []; for (let t = 0; t < 3; t++) again.push(await ask(v, k)); again.forEach((x, t) => add(`RETRY${t + 1}/${x}`)); seen.push(`${v}/${k}/${r}->${again.join(",")}`); }
}
console.log("LOSS " + JSON.stringify({ bun: Bun.version, calls: i, sizes: Object.fromEntries(Object.entries(known).map(([k, b]) => [k, b.length])), c, seen }));
rmSync(dir, { recursive: true });
