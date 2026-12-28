/**
 * The program makes no other network calls and loads no outside files into its database. This
 * reads the source and every dependency file the bundler puts into the program.
 * A check of source text can't be complete.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as ts from "typescript";
import { removeScratch } from "./helpers";

const repo = join(import.meta.dir, "..");

/** Network, DNS, br and module-loader modules, and Bun's own: any import of one is a finding. */
const MODULES = /^((node:)?(http|https|http2|tls|net|dgram|dns|zlib|module|undici|ws)(\/.*)?|bun(:.*)?)$/;
/** Network and stream globals. */
const GLOBALS = new Set(["fetch", "WebSocket", "DecompressionStream", "XMLHttpRequest", "EventSource"]);
/** Names that hold the globals. */
const HOLDERS = new Set(["globalThis", "global", "self", "window", "Bun"]);
/** The members of Bun the program uses: any other member is a finding. */
const BUN_ALLOWED = new Set(["Glob", "TOML", "gc", "sleepSync", "spawn"]);

interface Finding {
  file: string;
  what: string;
}

/** Allowed uses: each with the reason and how often it occurs. One more, or one fewer, fails. */
const ALLOWED: (Finding & { count: number; reason: string })[] = [
  {
    file: "src/commands/check.ts",
    what: "import node:dns/promises",
    count: 1,
    reason: "check --external looks a host name up before it asks it",
  },
  { file: "src/commands/check.ts", what: "use of dnsLookup", count: 1, reason: "that one lookup" },
  {
    file: "src/scripts/upstream-backlog-watch.ts",
    what: "fetch",
    count: 2,
    reason: "a repository script that a scheduled workflow runs; it is not part of the program (checked below)",
  },
  ...["registries", "core"].map((name) => ({
    file: `node_modules/zod/v4/core/${name}.js`,
    what: "globalThis without a named member",
    count: 1,
    reason: "zod keeps a registry of its own on the global object",
  })),
];

/** A dependency's path from its package folder on: an isolated install puts a store path before it. */
const inPackage = (path: string) => path.slice(Math.max(0, path.lastIndexOf("node_modules/")));

/** The findings no allowance covers. */
function unallowed(found: Finding[]): Finding[] {
  const left = ALLOWED.map((a) => a.count);
  return found.filter((f) => {
    const i = ALLOWED.findIndex((a) => a.file === inPackage(f.file) && a.what === f.what);
    if (i < 0 || left[i] === 0) return true;
    left[i] = (left[i] as number) - 1;
    return false;
  });
}

function parse(file: string, text: string): ts.SourceFile {
  return ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
}

function walk(node: ts.Node, visit: (node: ts.Node) => void): void {
  visit(node);
  ts.forEachChild(node, (child) => walk(child, visit));
}

/** The outermost node that is this one with only brackets, casts and assertions around it. */
function unwrapped(node: ts.Node): ts.Node {
  let outer = node;
  while (
    ts.isParenthesizedExpression(outer.parent) ||
    ts.isAsExpression(outer.parent) ||
    ts.isTypeAssertionExpression(outer.parent) ||
    ts.isNonNullExpression(outer.parent) ||
    ts.isSatisfiesExpression(outer.parent)
  ) {
    outer = outer.parent;
  }
  return outer;
}

/**
 * Whether this expression is called with `decompress: false` in an options literal that nothing
 * later in the literal overrides.
 */
function calledWithoutDecompression(node: ts.Node): boolean {
  const callee = unwrapped(node);
  const call = callee.parent;
  if (!ts.isCallExpression(call) || call.expression !== callee) return false;
  const options = call.arguments[1];
  if (options === undefined || !ts.isObjectLiteralExpression(options)) return false;
  const last = [...options.properties]
    .reverse()
    .find((p) => ts.isSpreadAssignment(p) || p.name?.getText() === "decompress");
  return last !== undefined && ts.isPropertyAssignment(last) && last.initializer.kind === ts.SyntaxKind.FalseKeyword;
}

/** Whether an identifier reads the value of that name, rather than naming a member or a declaration. */
function readsGlobal(node: ts.Identifier): boolean {
  const parent = node.parent;
  if (ts.isPropertyAccessExpression(parent) && parent.name === node) return false;
  if (ts.isQualifiedName(parent) && parent.right === node) return false;
  if (ts.isBindingElement(parent) && parent.propertyName === node) return false;
  if (ts.isImportSpecifier(parent) || ts.isExportSpecifier(parent)) return false;
  if (ts.isImportClause(parent) || ts.isNamespaceImport(parent)) return false;
  if (ts.isShorthandPropertyAssignment(parent)) return true;
  // A declaration of a member, variable or parameter of the same name is not a use.
  return (parent as ts.NamedDeclaration).name !== node;
}

/** Whether the node is part of a type, which does nothing when the program runs. */
function inType(node: ts.Node): boolean {
  for (let n = node.parent; n && !ts.isStatement(n); n = n.parent) {
    if (ts.isTypeQueryNode(n) || ts.isTypeReferenceNode(n)) return true;
  }
  return false;
}

/** What is wrong with this use of a name that holds the globals, or null. */
function holderUse(node: ts.Node, holder: string): string | null {
  const outer = unwrapped(node);
  const parent = outer.parent;
  if (ts.isTypeOfExpression(parent)) return null;
  let member: string | null = null;
  if (ts.isPropertyAccessExpression(parent) && parent.expression === outer) member = parent.name.text;
  else if (ts.isElementAccessExpression(parent) && parent.expression === outer) {
    if (ts.isStringLiteralLike(parent.argumentExpression)) member = parent.argumentExpression.text;
  }
  // An alias, an argument, a destructuring or a computed member: what is reached can't be read.
  if (member === null) return `${holder} without a named member`;
  if (HOLDERS.has(member)) return holderUse(parent, member);
  if (holder === "Bun") return BUN_ALLOWED.has(member) ? null : `Bun.${member}`;
  if (!GLOBALS.has(member) || (member === "fetch" && calledWithoutDecompression(parent))) return null;
  return `${holder}.${member}`;
}

function scanNetwork(file: string, text: string): Finding[] {
  const found: Finding[] = [];
  const add = (what: string) => found.push({ file, what });
  const source = parse(file, text);
  /** Names the file declares itself; `self`, `window` and `global` may be one of these. */
  const declared = new Set<string>();
  /** Names bound by an import of a listed module: each use is its own finding. */
  const imported = new Set<string>();
  walk(source, (node) => {
    if (
      (ts.isVariableDeclaration(node) || ts.isParameter(node) || ts.isBindingElement(node)) &&
      ts.isIdentifier(node.name)
    ) {
      declared.add(node.name.text);
    }
  });
  const moduleName = (name: ts.Node | undefined): boolean => {
    if (name === undefined) return false;
    if (!ts.isStringLiteralLike(name)) add("a module name that is not a literal");
    else if (MODULES.test(name.text)) add(`import ${name.text}`);
    else return false;
    return true;
  };
  walk(source, (node) => {
    if (ts.isImportDeclaration(node) && !node.importClause?.isTypeOnly) {
      if (!moduleName(node.moduleSpecifier)) return;
      const clause = node.importClause;
      if (clause?.name) imported.add(clause.name.text);
      const bindings = clause?.namedBindings;
      if (bindings && ts.isNamespaceImport(bindings)) imported.add(bindings.name.text);
      if (bindings && ts.isNamedImports(bindings)) {
        for (const e of bindings.elements) if (!e.isTypeOnly) imported.add(e.name.text);
      }
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && !node.isTypeOnly) {
      moduleName(node.moduleSpecifier);
    } else if (
      ts.isCallExpression(node) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) && node.expression.text === "require"))
    ) {
      moduleName(node.arguments[0]);
    } else if (ts.isPropertyAccessExpression(node) && node.name.text === "getBuiltinModule") {
      add("getBuiltinModule");
    }
  });
  walk(source, (node) => {
    if (!ts.isIdentifier(node) || !readsGlobal(node) || (inType(node) && !GLOBALS.has(node.text))) return;
    if (imported.has(node.text)) add(`use of ${node.text}`);
    else if (HOLDERS.has(node.text)) {
      if (node.text !== "Bun" && node.text !== "globalThis" && declared.has(node.text)) return;
      const wrong = holderUse(node, node.text);
      if (wrong !== null) add(wrong);
    } else if (GLOBALS.has(node.text) && !(node.text === "fetch" && calledWithoutDecompression(node))) {
      add(node.text);
    }
  });
  return found;
}

/** Every string the file spells, with `+` chains and template holes joined into one. */
function strings(file: string, text: string): { text: string; node: ts.Node }[] {
  const found: { text: string; node: ts.Node }[] = [];
  const read = (node: ts.Node): string | null => {
    if (ts.isStringLiteralLike(node)) return node.text;
    if (ts.isTemplateExpression(node)) {
      return node.head.text + node.templateSpans.map((s) => `?${s.literal.text}`).join("");
    }
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
      const left = read(node.left);
      const right = read(node.right);
      return left === null && right === null ? null : `${left ?? "?"}${right ?? "?"}`;
    }
    return null;
  };
  walk(parse(file, text), (node) => {
    // A part of a `+` chain is read with the whole chain, once.
    const parent = node.parent;
    if (parent && ts.isBinaryExpression(parent) && parent.operatorToken.kind === ts.SyntaxKind.PlusToken) return;
    const value = read(node);
    if (value !== null) found.push({ text: value, node });
  });
  return found;
}

const LOADS = new RegExp(
  "(^|;)\\s*((EXPLAIN|PROFILE)\\s+)?(" +
    [
      "COPY\\s+[\\w?`]+(\\s*\\([^)]*\\))?\\s+FROM\\b",
      "LOAD\\s+(WITH\\s+HEADERS\\s*\\([\\s\\S]*?\\)\\s*)?FROM\\b",
      "LOAD\\s+EXTENSION\\b",
      "LOAD\\s+[\\w?]+\\s*(;|$)",
      "(FORCE\\s+)?INSTALL\\s+[\\w?'\"]+\\s*(;|$|FROM\\b)",
      "UPDATE\\s+EXTENSION\\b",
      "ATTACH\\s+(DATABASE\\s+)?['\"?]",
      "IMPORT\\s+DATABASE\\b",
    ].join("|") +
    ")",
  "i",
);

/** `LOAD FROM` may also follow other clauses of a statement. */
const LOADS_LATER =
  /^\s*(MATCH|OPTIONAL|WITH|UNWIND|CALL|CREATE|MERGE|RETURN)\b[\s\S]*\bLOAD\s+(WITH\s+HEADERS\s*\([\s\S]*?\)\s*)?FROM\b/i;

const DRIVER = "src/core/ladybug-driver.ts";

/** Whether a statement is the one allowed load, unchanged. */
function copiesOwnCsv(statement: ts.Node): boolean {
  if (!ts.isTemplateExpression(statement) || statement.templateSpans.length !== 2) return false;
  if (statement.head.text !== "COPY " || statement.templateSpans[0]?.literal.text !== " FROM ") return false;
  if (statement.templateSpans[1]?.expression.getText() !== "JSON.stringify(path)") return false;
  let scope: ts.Node | undefined = statement;
  while (scope && !ts.isFunctionDeclaration(scope)) scope = scope.parent;
  if (!scope) return false;
  const declarations: string[] = [];
  walk(scope, (node) => {
    if (ts.isVariableDeclaration(node) && node.name.getText() === "path" && node.initializer) {
      declarations.push(node.initializer.getText());
    }
  });
  const body = scope.getText();
  return (
    declarations.length === 1 &&
    /^join\(dirname\(databasePath\), `[^`]*\.csv`\)$/.test(declarations[0] ?? "") &&
    body.includes('openSync(path, "wx"') &&
    body.includes("writeSync(file, line)")
  );
}

/** The database statements that load something, and how many of them are the allowed one. */
function scanStatements(file: string, text: string): { findings: Finding[]; allowed: number } {
  const findings: Finding[] = [];
  let allowed = 0;
  for (const s of strings(file, text)) {
    // A comment before a statement, or inside it, does not hide it.
    const statement = s.text.replace(/\/\*[\s\S]*?\*\/|^\s*\/\/.*$/gm, "");
    if (!LOADS.test(statement) && !LOADS_LATER.test(statement)) continue;
    if (file === DRIVER && copiesOwnCsv(s.node)) allowed++;
    else findings.push({ file, what: s.text.slice(0, 80) });
  }
  return { findings, allowed };
}

const sourceFiles = (readdirSync(join(repo, "src"), { recursive: true }) as string[])
  .filter((f) => /\.(ts|tsx|js|mjs|cjs)$/.test(f))
  .map((f) => `src/${f.replaceAll("\\", "/")}`);
const read = (file: string) => readFileSync(join(repo, file), "utf8");

type Inputs = Record<string, { imports: { path: string; external?: boolean }[] }>;

const forwardSlashes = (path: string) => path.replaceAll("\\", "/");
const isCode = (path: string) => /\.(ts|js|mjs|cjs)$/.test(path);

/** What the bundle holds, read from its metafile with every path written with forward slashes. */
function readBundle(inputs: Inputs) {
  const paths = Object.keys(inputs).map(forwardSlashes);
  return {
    paths,
    dependencies: paths.filter((p) => p.startsWith("node_modules/") && isCode(p)),
    notCode: paths
      .filter((p) => !isCode(p))
      .map(inPackage)
      .sort(),
    allowedFiles: paths.filter((p) => ALLOWED.some((a) => a.file === p && a.what === "fetch")),
    external: Object.entries(inputs).flatMap(([from, i]) =>
      i.imports.filter((x) => x.external).map((x) => ({ from: forwardSlashes(from), name: x.path })),
    ),
  };
}

/** The code files of the bundle that are not among the files read, by name. */
const unread = (bundled: string[], files: Iterable<string>) => {
  const seen = new Set(files);
  return bundled.filter((p) => isCode(p) && !seen.has(p));
};

/** Reads and scans each file, and says which files it did read. */
function scanAll<T>(files: string[], scan: (file: string, text: string) => T) {
  const results = files.map((file) => ({ file, result: scan(file, read(file)) }));
  return { read: results.map((r) => r.file), results: results.map((r) => r.result) };
}

/** Bundled files that are not a dependency's: each must be among the source files. */
const own = (paths: string[]) => paths.filter((p) => !p.startsWith("node_modules/"));

/** The imports left to the runtime that are listed modules, without the one allowed lookup. */
const listedExternals = (external: { from: string; name: string }[]) =>
  external.filter(
    (x) => MODULES.test(x.name) && !(x.from === "src/commands/check.ts" && /^(node:)?dns\/promises$/.test(x.name)),
  );

let out: string;
let inputs: Inputs;

beforeAll(() => {
  out = mkdtempSync(join(tmpdir(), "program-bundle-"));
  const meta = join(out, "meta.json");
  const built = Bun.spawnSync(
    [process.execPath, "build", "src/compiled.ts", "--target=bun", `--metafile=${meta}`, `--outdir=${out}`],
    { cwd: repo },
  );
  expect(built.exitCode).toBe(0);
  inputs = (JSON.parse(readFileSync(meta, "utf8")) as { inputs: Inputs }).inputs;
}, 120_000);

afterAll(() => removeScratch(out), 60_000);

describe("the program makes no other network calls and loads no outside files into its database", () => {
  test("src has no other network call", () => {
    console.log(`read ${sourceFiles.length} source files`);
    expect(sourceFiles.length).toBeGreaterThanOrEqual(140);
    const scanned = scanAll(sourceFiles, scanNetwork);
    // Every bundled file outside node_modules was read: none lies elsewhere, and none was skipped.
    expect(unread(own(readBundle(inputs).paths), scanned.read)).toEqual([]);
    const found = scanned.results.flat();
    expect(unallowed(found)).toEqual([]);
    // Each allowance is still in use as often as it says, and the one call still says so.
    for (const a of ALLOWED.filter((a) => a.file.startsWith("src/"))) {
      expect(found.filter((f) => f.file === a.file && f.what === a.what).length).toBe(a.count);
    }
    expect(read("src/commands/check.ts")).toContain('redirect: "manual", decompress: false }');
    expect(readBundle(inputs).allowedFiles).toEqual([]);
  });

  test("no dependency inside the program makes a network call", () => {
    const bundle = readBundle(inputs);
    console.log(`read ${bundle.dependencies.length} dependency files of ${bundle.paths.length} bundled files`);
    expect(bundle.dependencies.length).toBeGreaterThanOrEqual(200);
    const scanned = scanAll(bundle.dependencies, scanNetwork);
    expect(
      unread(
        bundle.paths.filter((p) => p.startsWith("node_modules/")),
        scanned.read,
      ),
    ).toEqual([]);
    const found = scanned.results.flat();
    expect(unallowed(found)).toEqual([]);
    for (const a of ALLOWED.filter((a) => a.file.startsWith("node_modules/"))) {
      expect(found.filter((f) => inPackage(f.file) === a.file && f.what === a.what).length).toBe(a.count);
    }
    // What the bundle holds that is not read as code: a manifest, and the database's native library.
    expect(bundle.notCode).toEqual(["node_modules/@ladybugdb/core/lbugjs.node", "package.json"]);
    // What is left to the runtime is none of the listed modules, but for the one lookup.
    expect(bundle.external.length).toBeGreaterThan(0);
    expect(listedExternals(bundle.external)).toEqual([]);
  });

  test("no outside file is loaded into the database", () => {
    expect(sourceFiles.length).toBeGreaterThanOrEqual(140);
    const scanned = scanAll(sourceFiles, scanStatements);
    expect(unread(own(readBundle(inputs).paths), scanned.read)).toEqual([]);
    const scans = scanned.results;
    console.log(`read ${scans.length} source files`);
    expect(scans.flatMap((s) => s.findings)).toEqual([]);
    expect(scans.reduce((n, s) => n + s.allowed, 0)).toBe(1);
  });
});

describe("the guard itself", () => {
  test.each([
    ["an isolated install", "node_modules\\.bun\\@ladybugdb+core@0.19.0\\node_modules\\@ladybugdb\\core"],
    ["a hoisted install", "node_modules\\@ladybugdb\\core"],
  ])("reads Windows paths, %s", (_, core) => {
    const bundle = readBundle({
      "package.json": { imports: [] },
      [`${core}\\lbugjs.node`]: { imports: [] },
      [`${core}\\index.js`]: { imports: [{ path: "http", external: true }] },
      "src\\commands\\check.ts": { imports: [{ path: "dns/promises", external: true }] },
      "src\\scripts\\upstream-backlog-watch.ts": { imports: [] },
    });
    expect(bundle.notCode).toEqual(["node_modules/@ladybugdb/core/lbugjs.node", "package.json"]);
    expect(bundle.dependencies.length).toBe(1);
    expect(bundle.allowedFiles).toEqual(["src/scripts/upstream-backlog-watch.ts"]);
    expect(listedExternals(bundle.external).map((x) => x.name)).toEqual(["http"]);
  });

  test("a bundled file outside both folders, or a source file skipped, is found", () => {
    const paths = readBundle(inputs).paths;
    expect(unread(own(paths), sourceFiles)).toEqual([]);
    expect(unread(own([...paths, "other/net.ts"]), sourceFiles)).toEqual(["other/net.ts"]);
    const without = sourceFiles.filter((f) => f !== "src/commands/check.ts");
    expect(unread(own(paths), without)).toEqual(["src/commands/check.ts"]);
  });

  test("a second lookup, or a second import of it, is a finding", () => {
    const file = "src/commands/check.ts";
    const source = read(file);
    expect(unallowed(scanNetwork(file, source))).toEqual([]);
    for (const [added, what] of [
      ['dnsLookup("host");', "use of dnsLookup"],
      ['import { resolve4 } from "node:dns/promises";', "import node:dns/promises"],
      ['await import("node:dns");', "import node:dns"],
    ] as const) {
      expect(unallowed(scanNetwork(file, `${source}\n${added}`))).toEqual([{ file, what }]);
    }
    expect(unallowed(scanNetwork("src/other.ts", 'import { lookup } from "node:dns/promises";')).length).toBe(1);
  });

  test.each([
    'await fetch("u");',
    'await fetch("u", { redirect: "manual" });',
    'await fetch("u", { decompress: false, ...rest });',
    'await fetch("u", { ...rest, decompress: true });',
    'await globalThis.fetch("u");',
    'await globalThis["fetch"]("u");',
    "globalThis[name]();",
    "const get = fetch;",
    "type Fetcher = typeof fetch;",
    "run({ fetch });",
    "const { fetch: get } = globalThis;",
    'import http from "node:http";',
    'import { request } from "https";',
    'export * from "node:http2";',
    'const tls = require("node:tls");',
    'const net = await import("net");',
    'import { brotliDecompressSync } from "node:zlib";',
    "await import(name);",
    'process.getBuiltinModule("http");',
    'new DecompressionStream("brotli");',
    'new WebSocket("u");',
    "await Bun.connect(options);",
    "const { connect } = Bun;",
    'import { fetch as get } from "bun";',
    '(globalThis as any).fetch("u");',
    'globalThis!.fetch("u");',
    '(globalThis satisfies object).fetch("u");',
    'const g = globalThis; g.fetch("u");',
    'const g = global; g.fetch("u");',
    'Reflect.get(globalThis, "fetch")("u");',
    "const { fetch: get } = globalThis as any;",
    'globalThis.globalThis.fetch("u");',
    'globalThis.Bun.fetch("u");',
    'const b = Bun; b.fetch("u");',
    'import bun from "bun";',
    'require("bun").fetch("u");',
    'const { fetch: get } = await import("bun");',
    "Bun.gunzipSync(bytes);",
    "Bun.inflateSync(bytes);",
    "Bun.zstdDecompress(bytes);",
    "Bun.zstdDecompressSync(bytes);",
    "new Bun.Archive(bytes);",
    "Bun.s3.file(name);",
    "new Bun.S3Client(options);",
    "new Bun.RedisClient(url);",
    "Bun.redis.get(key);",
    "Bun.sql`select 1`;",
    "Bun.listen(options);",
    "Bun.serve(options);",
    'Bun["fetch"]("u");',
    'import { lookup } from "node:dns";',
    'import { Database } from "bun:sqlite";',
    'import { createRequire } from "node:module";',
  ])("finds %s", (code) => {
    expect(scanNetwork("x.ts", code).length).toBeGreaterThan(0);
  });

  test.each([
    'await fetch("u", { decompress: false });',
    'await globalThis.fetch("u", { ...rest, decompress: false });',
    "git.fetch(cwd, ref); options.fetch(url);",
    "interface Git { fetch(cwd: string): void }",
    'import type { Server } from "node:net";',
    '// fetch("u")\nconst s = "fetch(u)";',
    '(globalThis as any).fetch("u", { decompress: false });',
    'new Bun.Glob("*"); Bun.TOML.parse(s); Bun.gc(true); Bun.sleepSync(1); Bun.spawn(["git"]);',
    'const bun = typeof Bun !== "undefined";',
    "const plugin: Bun.BunPlugin = make();",
    "let self = 0; self = 1;",
    "globalThis.process.exit(0);",
  ])("accepts %s", (code) => {
    expect(scanNetwork("x.ts", code)).toEqual([]);
  });

  test.each([
    'q("COPY t FROM \\"data.parquet\\"");',
    "q(`COPY ${t} FROM ${JSON.stringify(path)} (header=false)`);",
    'q("LOAD FROM \\"https://host/a.csv\\" RETURN *");',
    'q("load with headers (a int64, b int64) from " + url);',
    'q("LOAD WITH HEADERS (a DECIMAL(10, 2), b STRING) FROM \\"x.csv\\" RETURN *");',
    'q("UNWIND [1] AS x LOAD WITH HEADERS (a INT64, b INT64) FROM \\"x.csv\\" RETURN *");',
    'q("INSTALL httpfs");',
    'q("LOAD EXTENSION httpfs");',
    'q("LOAD httpfs;");',
    "q(`ATTACH '${path}' AS other (dbtype duckdb)`);",
    'q("IMPORT DATABASE \\"dir\\"");',
    'q("MATCH (n) LOAD FROM \\"x.parquet\\" RETURN *");',
    'q("WITH 1 AS x LOAD FROM \\"x.parquet\\" RETURN *");',
    'q("/* rows */ COPY t FROM \\"x.parquet\\"");',
    'q("// rows\\nLOAD FROM \\"x.parquet\\" RETURN *");',
  ])("finds the statement in %s", (code) => {
    expect(scanStatements("x.ts", code).findings.length).toBe(1);
  });

  test("the guard refuses the one load statement when its file changes", () => {
    const source = read(DRIVER);
    expect(scanStatements(DRIVER, source)).toEqual({ findings: [], allowed: 1 });
    for (const [from, to] of [
      ["${randomUUID()}.csv`", "${randomUUID()}.parquet`"],
      ['openSync(path, "wx"', 'openSync(path, "r"'],
      ["writeSync(file, line)", "void line"],
    ] as const) {
      expect(source).toContain(from);
      expect(scanStatements(DRIVER, source.replace(from, to)).findings.length).toBe(1);
    }
  });
});
