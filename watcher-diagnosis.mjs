// OCTX-953: does the command go on when its watcher throws? Prints one line per variant.
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { spawn, execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
const bun = process.env.BUN ?? process.execPath;
const source = readFileSync("src/core/lifeline.ts", "utf8");
const throwing = (s) => s.replace("const own = __OWN__;", 'const own = __OWN__;\nthrow new Error("no watcher today");');
const late = (s) => s.replace("const own = __OWN__;", 'const own = __OWN__;\nsetTimeout(() => { throw new Error("late"); }, 100);');
const handler = "worker.onerror = (event) => reportNotStarted(event.message);";
if (!source.includes(handler) || throwing(source) === source) throw new Error("the source changed");
const on = (s, body) => s.replace(handler, body);
const end = (code) => `await Bun.sleep(1000);\nconsole.log("the command's own output");\n${code}`;
const variants = {
  "control: watcher does not throw": [source, end("process.exitCode = 3;")],
  "as shipped": [throwing(source), end("process.exitCode = 3;")],
  "handler does nothing (0.15.1)": [on(throwing(source), "worker.onerror = () => {};"), end("process.exitCode = 3;")],
  "handler + terminate": [on(throwing(source), "worker.onerror = (event) => { reportNotStarted(event.message); worker.terminate(); };"), end("process.exitCode = 3;")],
  "handler + preventDefault": [on(throwing(source), "worker.onerror = (event) => { event.preventDefault(); reportNotStarted(event.message); };"), end("process.exitCode = 3;")],
  "without unref": [throwing(source).replace("(worker as unknown as { unref(): void }).unref();", ""), end("process.exitCode = 3;")],
  "throws after 100 ms": [late(source), end("process.exitCode = 3;")],
  "command ends with process.exit": [throwing(source), end("process.exit(3);")],
  "no sleep in the command": [throwing(source), 'console.log("the command\'s own output"); process.exitCode = 3;'],
  "file watcher throws inside try": [source.replace("const own = __OWN__;", "try { throw new Error('x'); } catch {}\nconst own = __OWN__;"), end("process.exitCode = 3;")],
};
const threads = (pid) => { try { return execFileSync("sh", ["-c", `for t in /proc/${pid}/task/*; do printf '%s:%s:%s ' "$(cat $t/comm)" "$(cat $t/wchan 2>/dev/null)" "$(cut -d' ' -f3 $t/stat)"; done`], { encoding: "utf8" }); } catch (e) { return "?"; } };
function run(cmd, args, fd3) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const child = spawn(cmd, args, { env: { ...process.env, OPUM_CONTEXT_LIFELINE: `${process.pid}:shared` }, stdio: ["ignore", "pipe", "pipe", ...(fd3 ? ["pipe"] : [])] });
    let out = "", err = "", info = "", hung = false;
    child.stdout.on("data", (d) => (out += d)); child.stderr.on("data", (d) => (err += d));
    const timer = setTimeout(() => { hung = true; info = threads(child.pid); child.kill("SIGKILL"); }, 3500);
    child.on("close", (code) => { clearTimeout(timer); resolve({ hung, code, ms: Date.now() - t0, out: out.trim(), err: err.trim().split("\n")[0]?.slice(0, 110), info }); });
  });
}
console.log("driver", process.argv0, process.version, "child", execFileSync(bun, ["--version"], { encoding: "utf8" }).trim(), process.platform);
for (const [name, [lib, main]] of Object.entries(variants)) {
  const dir = mkdtempSync(join(tmpdir(), "wd-"));
  writeFileSync(join(dir, "lifeline.ts"), lib);
  writeFileSync(join(dir, "native.ts"), `import { armLifeline } from "./lifeline.ts";\narmLifeline();\n${main}`);
  execFileSync(bun, ["build", "--compile", join(dir, "native.ts"), "--outfile", join(dir, "native")], { stdio: "ignore" });
  for (const [how, cmd, args] of [["script", bun, [join(dir, "native.ts")]], ["compiled", join(dir, "native"), []]]) for (const fd3 of [false, true]) {
    const r = []; for (let i = 0; i < 2; i++) r.push(await run(cmd, args, fd3));
    console.log(`${name} | ${how} | fd3 ${fd3} | hung ${r.filter((x) => x.hung).length}/2 | codes ${r.map((x) => x.code)} | ms ${r.map((x) => x.ms)} | out ${r.filter((x) => x.out !== "").length}/2 | err ${r[0].err ?? ""}`);
    if (r[0].info) console.log("    threads", r[0].info);
  }
}
