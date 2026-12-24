// Measurement on a branch that never merges: the packed programs of 1.0.0 do not load configuration from the
// current folder. Installed with npm from a local registry; started directly, through the launcher, through
// `opum`, and Context calling Tasks. The control is compiled here with both options on and must load them.
// usage: node current-folder.mjs <tarballs> <opum-context source> <opum-tasks source> <bun>
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
const [dir, contextSource, tasksSource, bun] = process.argv.slice(2).map((p) => resolve(p));
const win = process.platform === "win32", exe = win ? ".exe" : "", nodeDir = dirname(process.execPath), root = realpathSync.native(mkdtempSync(join(tmpdir(), "opum folder ")));
const npmCli = [join(nodeDir, "node_modules/npm/bin/npm-cli.js"), join(nodeDir, "../lib/node_modules/npm/bin/npm-cli.js")].find(existsSync);
const run = (c, a, o = {}) => new Promise((done) => { const p = spawn(c, a, { stdio: ["ignore", "pipe", "pipe"], ...o }); let out = "", err = ""; p.stdout.on("data", (d) => { out += d; }); p.stderr.on("data", (d) => { err += d; }); p.on("error", (e) => done({ s: null, out, err: err + e })); p.on("close", (s) => done({ s, out, err })); });
const must = (r, what) => { if (r.s !== 0) { console.log(`NOT RUN ${what}: exit ${r.s}\n${r.out}\n${r.err}`); process.exit(3); } return r; };
const packages = new Map();
for (const f of readdirSync(dir).filter((x) => x.endsWith(".tgz"))) {
  const got = spawnSync(win ? join(process.env.SystemRoot, "System32", "tar.exe") : "tar", ["-xOzf", f, "package/package.json"], { cwd: dir, encoding: "utf8" }); const m = JSON.parse(got.stdout); const bytes = readFileSync(join(dir, f));
  packages.set(m.name, { m, bytes, f, integrity: `sha512-${createHash("sha512").update(bytes).digest("base64")}` });
}
let origin; const server = createServer((q, s) => {
  const p = decodeURIComponent(new URL(q.url, "http://x").pathname); const tar = /^\/-\/(.+\.tgz)$/.exec(p);
  if (tar) { const hit = [...packages.values()].find((x) => x.f === tar[1]); if (hit) return s.end(hit.bytes); }
  const x = packages.get(p.slice(1)); if (!x) { s.statusCode = 404; return s.end("{}"); }
  s.setHeader("content-type", "application/json"); s.end(JSON.stringify({ name: x.m.name, "dist-tags": { latest: x.m.version }, versions: { [x.m.version]: { ...x.m, dist: { tarball: `${origin}/-/${x.f}`, integrity: x.integrity } } } }));
});
await new Promise((r) => server.listen(0, "127.0.0.1", r)); origin = `http://127.0.0.1:${server.address().port}`;
const prefix = join(root, "prefix"), home = join(root, "home"), rc = join(root, "npmrc"); for (const d of [prefix, home]) mkdirSync(d);
writeFileSync(rc, `@opum-ai:registry=${origin}/\nprefix=${prefix}\ncache=${join(root, "cache")}\nupdate-notifier=false\nfund=false\naudit=false\n`);
const env = { ...process.env }; const path = Object.entries(env).find(([k]) => k.toLowerCase() === "path")[1];
for (const k of Object.keys(env)) if (k.toLowerCase() === "path" || /^(OPUM|QUEST|LORE|npm_config)_/i.test(k) || /^(home|userprofile)$/i.test(k)) delete env[k];
Object.assign(env, { HOME: home, USERPROFILE: home, NPM_CONFIG_USERCONFIG: rc, OPUM_CONTEXT_QUEST_ACTOR: "test", OPUM_CONTEXT_QUEST_ACTOR_KIND: "human" });
const bin = win ? prefix : join(prefix, "bin"); env.PATH = [bin, nodeDir, path].join(delimiter);
must(await run(process.execPath, [npmCli, "install", "-g", "@opum-ai/core", "@opum-ai/context", "@opum-ai/tasks"], { cwd: root, env }), "npm install");
const lib = join(prefix, win ? "" : "lib", "node_modules", "@opum-ai"); const start = (n) => { const d = join(lib, n); return join(d, Object.values(JSON.parse(readFileSync(join(d, "package.json"), "utf8")).bin)[0]); };
const nativeOf = (n) => { const name = `${n}-${process.platform}-${process.arch}`; const d = [join(lib, name), join(lib, n, "node_modules", "@opum-ai", name)].find(existsSync); if (!d) { console.log(`NOT RUN no ${name}`); process.exit(3); } return join(d, "bin", readdirSync(join(d, "bin")).find((f) => f.startsWith(`opum-${n}`))); };
// The controls, compiled from the same commits with both options on.
const compile = async (source, entry, name) => { const d = join(root, `control-${name}`); mkdirSync(d); const out = join(d, `opum-${name}${exe}`); must(await run(bun, ["build", "--compile", "--compile-autoload-bunfig", "--compile-autoload-dotenv", entry, `--outfile=${out}`], { cwd: source }), `compile the control of ${name}`); return out; };
// Context: the product's own build, with only the two options turned on.
const contextControl = async () => {
  const d = join(root, "control-context"); mkdirSync(d); const out = join(d, `opum-context${exe}`); const target = `bun-${win ? "windows" : process.platform}-${process.arch}${process.arch === "x64" ? "-baseline" : ""}`; const file = join(root, "control-context.ts");
  writeFileSync(file, `import { packageBuildConfig } from ${JSON.stringify(join(contextSource, "benchmark/ladybug/package-build.ts"))};\nconst c = packageBuildConfig("src/compiled.ts", ${JSON.stringify(target)}, ${JSON.stringify(out)});\nif (c.compile.autoloadBunfig !== false || c.compile.autoloadDotenv !== false) throw new Error("the product's build has the options on");\nc.compile.autoloadBunfig = true; c.compile.autoloadDotenv = true;\nconst r = await Bun.build(c); if (!r.success) { console.error(r.logs); process.exit(1); }\n`);
  must(await run(bun, [file], { cwd: contextSource }), "compile the control of context"); return out;
};
const controls = { context: await contextControl(), tasks: await compile(tasksSource, "src/cli/main.ts", "tasks") };
// A workspace that both programs know, then the two files in it. The variable names a second, empty task store.
const repo = join(root, "repo"); mkdirSync(repo); const node = (n, a, o = {}) => run(process.execPath, [start(n), ...a], { cwd: repo, env, ...o });
for (const a of [["init", "-q"], ["config", "user.email", "t@example.invalid"], ["config", "user.name", "t"]]) must(await run("git", a, { cwd: repo, env }), "git");
must(await node("tasks", ["init", "--name", "T", "--task-id-prefix", "TST", "--skill-source", "none"]), "tasks init"); must(await node("context", ["init", "--yes", "--tracker", "quest", "--claude"]), "context init");
must(await node("tasks", ["task", "create", "First", "--actor", "test", "--actor-kind", "human"]), "task create"); must(await node("context", ["new", "story", "First story"]), "new story"); must(await node("context", ["link", "stories/first-story", "TST-1"]), "link"); must(await node("context", ["sync"]), "sync"); must(await node("context", ["check"]), "check");
const other = join(root, "configured"); cpSync(repo, other, { recursive: true }); const marker = join(root, "loaded.txt"); const store = join(root, "empty store"); mkdirSync(store);
writeFileSync(join(other, "bunfig.toml"), 'preload = ["./loaded.js"]\n'); writeFileSync(join(other, "loaded.js"), `import { appendFileSync } from "node:fs";\nappendFileSync(${JSON.stringify(marker)}, "loaded ");\n`);
writeFileSync(join(other, ".env"), `OPUM_TASKS_TASK_STORE=${JSON.stringify(store.replaceAll("\\", "/"))}\nOPUM_CONTEXT_AGENT_PLUGINS=off\n`);
let rows = 0, wrong = 0; const took = () => { const t = existsSync(marker) ? readFileSync(marker, "utf8").trim() : ""; rmSync(marker, { force: true }); return t; };
const commands = { tasks: [["--version"], ["task", "list", "--json"]], context: [["--version"], ["agents", "--check", "--target", "claude"], ["rollup", "stories/first-story", "--json"], ["check"]] };
const variable = (t) => t.includes("OPUM_CONTEXT_AGENT_PLUGINS=off");
for (const n of ["tasks", "context"]) {
  const ways = [["control", controls[n], []], ["program", nativeOf(n), []], ["launcher", process.execPath, [start(n)]], ["through opum", process.execPath, [start("core"), n]]];
  for (const [way, file, first] of ways) for (const args of commands[n]) {
    const plain = await run(file, [...first, ...args], { cwd: repo, env }); took(); const there = await run(file, [...first, ...args], { cwd: other, env }); const loaded = took(); const same = plain.s === there.s && plain.out.replaceAll(repo, "") === there.out.replaceAll(other, "") && plain.err.replaceAll(repo, "") === there.err.replaceAll(other, "");
    const ran = plain.s === 0 && `${plain.out}${plain.err}`.trim() !== "" && (args[0] !== "--version" || plain.out.trim() === "1.0.0") && (args[1] !== "list" || plain.out.includes("TST-1")) && (args[0] !== "rollup" || plain.out.includes("TST-1"));
    const needsEnv = args[1] === "list" || args[0] === "agents"; const ok = way === "control" ? loaded !== "" && (!needsEnv || !same || variable(there.out + there.err)) : ran && loaded === "" && same && !variable(there.out + there.err);
    rows += 1; if (!ok) wrong += 1; console.log(`${ok ? "AS EXPECTED" : "WRONG"} | ${n} | ${way} | ${args.join(" ")} | loaded: ${loaded || "nothing"} | same as without the files: ${same} | exit ${there.s}${ok ? "" : ` | ${there.out.slice(0, 300)} ${there.err.slice(0, 300)} | plain ${plain.s} ${plain.out.slice(0, 200)} ${plain.err.slice(0, 200)}`}`);
  }
}
// Context calls Tasks: once the installed one, once the control in its place (which must load).
for (const [way, first] of [["control", dirname(controls.tasks)], ["installed", bin]]) for (const args of [["rollup", "stories/first-story", "--json"], ["check"], ["sync"]]) {
  const e = { ...env, PATH: [first, env.PATH].join(delimiter) }; took(); const r = await node("context", args, { cwd: other, env: e }); const loaded = took(); const ok = way === "control" ? loaded !== "" : loaded === "" && r.s === 0 && (args[0] !== "rollup" || r.out.includes("TST-1")); rows += 1; if (!ok) wrong += 1;
  console.log(`${ok ? "AS EXPECTED" : "WRONG"} | context calls tasks (${way}) | ${args.join(" ")} | loaded: ${loaded || "nothing"} | exit ${r.s}${ok ? "" : ` | ${r.out.slice(0, 300)} ${r.err.slice(0, 300)}`}`);
}
server.close(); console.log(`${wrong ? "RED" : "GREEN"} ${process.platform}-${process.arch}: ${rows} rows, ${wrong} wrong; ${[...packages].map(([k, p]) => `${k}@${p.m.version} ${p.integrity.slice(0, 20)}`).join(", ")}`); process.exit(wrong ? 1 : 0);
